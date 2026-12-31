import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { EnrollApi } from "@remotebox/protocol/enroll";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { Machines, runtime, Stage } from "./stage.ts";

// Nothing here is faked: the stage is deployed, the machines run the real
// binary, and the approvals use the owner's own login. The tests build on each
// other, in order.

const NODE = "devbox";
const OTHER_NODE = "e2e-other";
const PORT = 4891;
const FILE_BYTES = 20_000_000;

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>;

setDefaultTimeout(150_000);
const scope = Scope.makeUnsafe();
const run = <A, E>(effect: Effect.Effect<A, E, Services | Scope.Scope>) =>
  runtime.runPromise(Scope.provide(effect, scope));

type Machine = Effect.Success<ReturnType<Machines["Service"]["start"]>>;
let machine: Machine;

const Snapshot = Schema.Struct({
  jobId: Schema.String,
  status: Schema.String,
  output: Schema.String,
  logPath: Schema.String,
  timedOut: Schema.Boolean,
});

const page = Effect.fn("page")(function* (path: string) {
  const { owner } = yield* Stage;
  return yield* (yield* owner.get(path)).text;
});

const submit = Effect.fn("submit")(function* (
  action: string,
  fields: Record<string, string>,
  origin?: string,
) {
  const { owner, url } = yield* Stage;
  const response = yield* owner.execute(
    HttpClientRequest.post(`/enroll/${action}`).pipe(
      HttpClientRequest.setHeader("origin", origin ?? url),
      HttpClientRequest.bodyUrlParams(fields),
    ),
  );
  return { status: response.status, body: yield* response.text };
});

const execRaw = Effect.fn("execRaw")(function* (body: object) {
  const { owner } = yield* Stage;
  return yield* HttpClientRequest.post(`/nodes/${NODE}/exec`).pipe(
    HttpClientRequest.bodyJsonUnsafe(body),
    owner.execute,
  );
});

const exec = Effect.fn("exec")(function* (command: string, options: object = {}) {
  return yield* execRaw({
    command,
    cwd: "/tmp",
    mode: "foreground",
    timeoutMs: 30_000,
    onTimeout: "kill",
    ...options,
  }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Snapshot)),
  );
});

const startJob = Effect.fn("startJob")(function* (command: string) {
  return yield* execRaw({ command, cwd: "/tmp", mode: "background" }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Snapshot)),
  );
});

const nodeNames = Effect.gen(function* () {
  const { owner } = yield* Stage;
  const { nodes } = yield* owner.get("/nodes").pipe(
    Effect.flatMap(
      HttpClientResponse.schemaBodyJson(
        Schema.Struct({
          nodes: Schema.Array(
            Schema.Struct({ name: Schema.String, online: Schema.Boolean }),
          ),
        }),
      ),
    ),
  );
  return nodes.filter(({ online }) => online).map(({ name }) => name);
});

const device = Effect.gen(function* () {
  const { url } = yield* Stage;
  return (yield* HttpApiClient.make(EnrollApi, { baseUrl: url })).device;
});

beforeAll(async () => {
  machine = await run(Machines.use(({ start }) => start("first", NODE)));
}, 1_200_000);

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  await runtime.dispose();
});

test("a new machine connects after the owner approves its code", () =>
  run(
    Effect.gen(function* () {
      const { stranger, url } = yield* Stage;
      const code = yield* machine.userCode;

      expect((yield* stranger.get(`/enroll?code=${code}`)).status).not.toBe(200);
      const elsewhere = yield* submit("approve", { code }, "https://evil.example");
      expect(elsewhere.status).toBe(403);

      const typed = code.toLowerCase().replace("-", "");
      expect(yield* page(`/enroll?code=${typed}`)).toContain(`Add ${NODE}?`);
      expect((yield* submit("approve", { code })).body).toContain(`${NODE} added`);
      expect(yield* machine.waitUntilConnected).toContain(url);
      expect(yield* page(`/enroll?code=${code}`)).toContain(`${NODE} added`);
      expect(yield* machine.run("stat -c %a ~/.config/remotebox/node.json")).toBe("600");
      expect(yield* nodeNames).toContain(NODE);
    }),
  ));

test("the owner can run commands on a machine they name", () =>
  run(
    Effect.gen(function* () {
      const { owner } = yield* Stage;
      expect((yield* exec("hostname; pwd")).output).toBe("first\n/tmp\n");
      expect((yield* exec("env")).output).not.toContain("TUNNEL_TOKEN");
      expect((yield* owner.post("/exec")).status).toBe(404);

      const unknown = yield* owner.get("/nodes/nope/health");
      expect(unknown.status).toBe(404);
      expect(yield* unknown.text).toContain(NODE);
    }),
  ));

test("exec fills in forgiving defaults and expands ~", () =>
  run(
    Effect.gen(function* () {
      const home = yield* machine.run('printf %s "$HOME"');
      const snapshot = (body: object) =>
        execRaw(body).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Snapshot)),
        );

      const defaults = yield* snapshot({ command: "pwd" });
      expect(defaults).toMatchObject({
        status: "exited",
        output: `${home}\n`,
        timedOut: false,
      });

      expect((yield* exec("pwd", { cwd: "~" })).output).toBe(`${home}\n`);
      yield* machine.run("mkdir -p ~/rb-home-test");
      expect((yield* exec("pwd", { cwd: "~/rb-home-test" })).output).toBe(
        `${home}/rb-home-test\n`,
      );

      // Out-of-range timeouts are clamped, not refused: 60 is raised to 1000,
      // so a 500ms command finishes, and 300000 is accepted.
      const slow = yield* exec("sleep 0.5; echo done", { timeoutMs: 60 });
      expect(slow).toMatchObject({ output: "done\n", timedOut: false });
      expect((yield* exec("echo clamped", { timeoutMs: 300_000 })).output).toBe(
        "clamped\n",
      );

      // Default mode is foreground and default onTimeout is kill.
      const killed = yield* snapshot({
        command: "echo started; sleep 300",
        timeoutMs: 2000,
      });
      expect(killed).toMatchObject({
        status: "exited",
        output: "started\n",
        timedOut: true,
      });

      // Background ignores timeoutMs and onTimeout instead of refusing them.
      const background = yield* snapshot({
        command: "sleep 300",
        mode: "background",
        timeoutMs: 60,
        onTimeout: "wait",
      });
      expect(background).toMatchObject({ status: "running", timedOut: false });
      yield* machine.run(`remotebox job kill ${background.jobId}`);

      const refusals: ReadonlyArray<readonly [object, string]> = [
        [{ command: "touch /tmp/ran", onTimeout: "wait" }, "keep_running"],
        [{ command: "touch /tmp/ran", cwd: "relative" }, "absolute path"],
      ];
      for (const [body, reason] of refusals) {
        const response = yield* execRaw(body);
        expect(response.status).toBe(400);
        expect(yield* response.text).toContain(reason);
      }
      expect(yield* machine.run("ls /tmp/ran 2>&1 || true")).toContain(
        "No such file",
      );
    }),
  ));

test("a timeout kills the command or leaves it running, as asked", () =>
  run(
    Effect.gen(function* () {
      const command = "echo started; sleep 300";
      const [killed, kept] = yield* Effect.all(
        [
          exec(command, { timeoutMs: 2000, onTimeout: "kill" }),
          exec(command, { timeoutMs: 2000, onTimeout: "keep_running" }),
        ],
        { concurrency: 2 },
      );
      expect(killed).toMatchObject({ status: "exited", timedOut: true, output: "started\n" });
      expect(kept).toMatchObject({ status: "running", timedOut: true, output: "started\n" });
      const running = yield* machine.run("remotebox job list --running");
      expect(running).toContain(kept.jobId);
      expect(running).not.toContain(killed.jobId);
      expect(yield* machine.run(`remotebox job kill ${kept.jobId}`)).toContain("exited SIGTERM");

      // It holds even when the caller doesn't wait for it.
      const left = yield* exec("sleep 301", { timeoutMs: 4000 }).pipe(Effect.timeoutOption("2 seconds"));
      expect(left._tag).toBe("None");
      expect(yield* machine.run("remotebox job list --running")).toContain("sleep 301");
      yield* Effect.sleep("4 seconds");
      expect(yield* machine.run("remotebox job list --running 2>&1")).not.toContain("sleep 301");
      expect(yield* machine.run("remotebox job list")).toContain(killed.jobId);
    }),
  ));

test("a job's output is read from its log, which keeps the newest part", () =>
  run(
    Effect.gen(function* () {
      const job = yield* startJob("echo ready; sleep 300");
      expect(job).toMatchObject({ status: "running", timedOut: false });
      const waitForLine = `timeout 5 grep -q ready <(tail -f ${job.logPath}) && echo yes`;
      expect(yield* machine.run(waitForLine)).toBe("yes");
      yield* machine.run(`remotebox job kill ${job.jobId}`);

      // 1.9 MB, and the machines keep 1 MB in a log.
      const { logPath } = yield* exec("seq 1 270000; echo END");
      expect(yield* machine.run(`tail -n 1 ${logPath}`)).toBe("END");
      expect(yield* machine.run(`head -n 1 ${logPath}`)).toContain(`${logPath}.1`);
      // Together the two files still have every line.
      expect(
        yield* machine.run(`cat ${logPath}.1 ${logPath} | grep -v remotebox | sort -un | grep -c .`),
      ).toBe("270001");
    }),
  ));

test("nobody else can", () =>
  run(
    Effect.gen(function* () {
      const { tunnelUrl, stranger } = yield* Stage;
      const forged = { "x-remotebox-assertion": "a.b.c" };
      expect((yield* stranger.get("/nodes", { headers: forged })).status).not.toBe(200);
      // Only the machine knows its hostname, from the tunnel its token is for.
      const { tunnelToken } = JSON.parse(
        yield* machine.run("cat ~/.config/remotebox/node.json"),
      );
      const { t: tunnelId } = JSON.parse(atob(tunnelToken));
      const direct = yield* HttpClient.get(`${tunnelUrl(tunnelId)}/health`, {
        headers: forged,
      });
      expect(direct.status).toBe(403);
      // Even on the machine itself, the daemon wants the owner's own login.
      const local = yield* machine.run(
        `for h in 'X-None: 1' 'X-Remotebox-Assertion: a.b.c'; do
           exec 3<>/dev/tcp/127.0.0.1/4891
           printf 'GET /health HTTP/1.1\\r\\nHost: x\\r\\n%s\\r\\nConnection: close\\r\\n\\r\\n' "$h" >&3
           head -1 <&3 | cut -d' ' -f2; exec 3>&-
         done`,
      );
      expect(local.split("\n")).toEqual(["401", "401"]);
    }),
  ));

test("files go both ways intact, and each link works once", () =>
  run(
    Effect.gen(function* () {
      const { stranger } = yield* Stage;
      const pathOf = (url: string) => new URL(url).pathname;
      const sha256 = (bytes: ArrayBuffer | Uint8Array) =>
        new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

      const download = Effect.gen(function* () {
        const sum = yield* machine.run(
          `head -c ${FILE_BYTES} /dev/urandom > /tmp/down.bin; sha256sum < /tmp/down.bin`,
        );
        const link = pathOf(yield* machine.run("remotebox share /tmp/down.bin"));
        const response = yield* stranger.get(link);
        expect(response.headers["content-length"]).toBe(`${FILE_BYTES}`);
        expect(sum).toStartWith(sha256(yield* response.arrayBuffer));
        expect((yield* stranger.get(link)).status).toBe(404);
      });

      const upload = Effect.gen(function* () {
        const bytes = new Uint8Array(FILE_BYTES);
        for (let at = 0; at < FILE_BYTES; at += 65_536) {
          crypto.getRandomValues(bytes.subarray(at, at + 65_536));
        }
        const link = pathOf(yield* machine.run("remotebox receive /tmp/up.bin"));
        const send = (body: Uint8Array) =>
          HttpClientRequest.put(link).pipe(
            HttpClientRequest.bodyUint8Array(body),
            stranger.execute,
          );
        expect((yield* send(bytes)).status).toBe(200);
        expect(yield* machine.run("sha256sum < /tmp/up.bin")).toStartWith(sha256(bytes));
        // Small, because cloudflared turns a refusal halfway through a body into a 502.
        expect((yield* send(bytes.subarray(0, 10))).status).toBe(404);
      });

      yield* Effect.all([download, upload], { concurrency: 2, discard: true });
      // A stranger learns nothing about which machines exist.
      const unknown = yield* stranger.get("/dl/nope/token");
      expect([unknown.status, yield* unknown.text]).toEqual([404, ""]);
      expect((yield* stranger.post("/dl/token")).status).toBe(404);
    }),
  ));

test("the commands assume nothing", () =>
  run(
    Effect.gen(function* () {
      const { url } = yield* Stage;
      const answers = {
        "remotebox": "SUBCOMMANDS",
        "remotebox login": "--url",
        [`remotebox login --url ${url}`]: "--name",
        [`remotebox login --url ${url} --name ${OTHER_NODE}`]: `already added as "${NODE}"`,
        "remotebox daemon": "--download-cloudflared",
        "remotebox daemon --download-cloudflared": "already running",
        "XDG_CONFIG_HOME=/tmp/none remotebox daemon --download-cloudflared": "not added yet",
        "remotebox share /usr/bin/env --ttl 900": "300",
      };
      for (const [command, answer] of Object.entries(answers)) {
        expect(yield* machine.run(`${command} 2>&1 || true`)).toContain(answer);
      }
    }),
  ));

test("a job survives cloudflared crashing", () =>
  run(
    Effect.gen(function* () {
      const { jobId } = yield* startJob("sleep 300");
      yield* machine.crashCloudflared;
      const { output } = yield* exec("remotebox job list").pipe(
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }),
      );
      expect(output).toContain(`${jobId}  running`);
    }),
  ));

test("an approval finishes when the browser leaves, and its config is given once", () =>
  run(
    Effect.gen(function* () {
      const client = yield* device;
      const { deviceCode, userCode } = yield* client.start({
        payload: { node: OTHER_NODE, port: PORT },
      });
      const poll = client.poll({ payload: { deviceCode } });
      expect(yield* poll).toEqual({ status: "pending" });

      const left = yield* submit("approve", { code: userCode }).pipe(
        Effect.timeoutOption("600 millis"),
      );
      expect(left._tag).toBe("None");
      const polled = yield* poll.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("2 seconds"),
          while: ({ status }) => status === "pending",
        }),
      );
      if (polled.status !== "approved") throw new Error(polled.status);
      expect(yield* poll).toEqual({ status: "closed" });

      const leave = (tunnelToken: string) =>
        client.leave({ payload: { node: OTHER_NODE, tunnelToken } });
      expect(yield* leave("guess")).toEqual({ removed: false });
      expect(yield* leave(polled.config.tunnelToken)).toEqual({ removed: true });
    }),
  ));

test("a denied code is closed", () =>
  run(
    Effect.gen(function* () {
      const client = yield* device;
      const { deviceCode, userCode } = yield* client.start({
        payload: { node: OTHER_NODE, port: PORT },
      });
      yield* submit("deny", { code: userCode });
      expect(yield* client.poll({ payload: { deviceCode } })).toEqual({
        status: "closed",
      });
      expect((yield* submit("approve", { code: userCode })).status).toBe(404);
    }),
  ));

test("enrolling a taken name moves it to the new machine", () =>
  run(
    Effect.gen(function* () {
      const second = yield* Machines.use(({ start }) => start("second", NODE));
      const code = yield* second.userCode;
      expect(yield* page(`/enroll?code=${code}`)).toContain("already added");
      expect((yield* submit("approve", { code })).status).toBe(200);
      yield* second.waitUntilConnected;
      expect((yield* exec("hostname")).output).toBe("second\n");
      expect(yield* machine.canReconnect).toBe(false);
      expect((yield* exec("hostname")).output).toBe("second\n");
      machine = second;
    }),
  ));

test("a connected machine can remove itself", () =>
  run(
    Effect.gen(function* () {
      yield* machine.run("remotebox logout");
      expect(yield* nodeNames).not.toContain(NODE);
      expect(yield* machine.run("ls ~/.config/remotebox")).toBe("");
    }),
  ));

test("a connected machine can be removed on the page", () =>
  run(
    Effect.gen(function* () {
      const third = yield* Machines.use(({ start }) => start("third", NODE));
      yield* submit("approve", { code: yield* third.userCode });
      yield* third.waitUntilConnected;
      expect(yield* page(`/enroll/remove?node=${NODE}`)).toContain(`Remove ${NODE}?`);
      yield* submit("remove", { node: NODE });
      expect(yield* page("/enroll")).toContain("None added yet");
      expect(yield* third.canReconnect).toBe(false);
    }),
  ));

test("bad names are refused, and guessing is slowed down", () =>
  run(
    Effect.gen(function* () {
      const client = yield* device;
      const attempts = yield* Effect.forEach(
        ["-a", "a-", "A", "a.b", "a/b", "a".repeat(64), "", "<b>", "a b", "é", "a_", "_a"],
        (node) => client.start({ payload: { node, port: PORT } }).pipe(Effect.flip),
      );
      const tags = new Set(attempts.map(({ _tag }) => _tag));
      expect([...tags].toSorted()).toEqual(["InvalidNodeName", "TooManyRequests"]);
    }),
  ));
