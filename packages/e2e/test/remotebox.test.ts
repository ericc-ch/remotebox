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

/** The stage's default node, so calls that name no node reach it too. */
const NODE = "devbox";
const OTHER_NODE = "e2e-other";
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

const exec = Effect.fn("exec")(function* (path: string, command: string) {
  const { owner } = yield* Stage;
  return yield* HttpClientRequest.post(path).pipe(
    HttpClientRequest.bodyJsonUnsafe({ command }),
    owner.execute,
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

test("the owner can run commands, by name and by default", () =>
  run(
    Effect.gen(function* () {
      const { owner } = yield* Stage;
      expect((yield* exec(`/nodes/${NODE}/exec`, "hostname")).output).toBe("first\n");
      expect((yield* exec("/exec", "hostname")).output).toBe("first\n");
      const environment = (yield* exec("/exec", "env")).output;
      expect(environment).not.toContain("TUNNEL_TOKEN");

      const unknown = yield* owner.get("/nodes/nope/health");
      expect(unknown.status).toBe(404);
      expect(yield* unknown.text).toContain(NODE);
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

test("the router's address is needed once, then remembered", () =>
  run(
    Effect.gen(function* () {
      const { url } = yield* Stage;
      expect(
        yield* machine.run("XDG_CONFIG_HOME=/tmp/none remotebox login 2>&1 || true"),
      ).toEndWith("Which router? Pass its address, such as --url https://remotebox.example.com");
      expect(
        yield* machine.run(`timeout 5 remotebox login --name ${OTHER_NODE} 2>&1 || true`),
      ).toContain(`${url}/enroll?code=`);
    }),
  ));

test("a job survives cloudflared crashing", () =>
  run(
    Effect.gen(function* () {
      const { jobId } = yield* HttpClientRequest.post("/exec").pipe(
        HttpClientRequest.bodyJsonUnsafe({ command: "sleep 300", waitMs: 0 }),
        (yield* Stage).owner.execute,
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Snapshot)),
      );
      yield* machine.crashCloudflared;
      const { output } = yield* exec("/exec", "remotebox jobs").pipe(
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
        payload: { node: OTHER_NODE },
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
        payload: { node: OTHER_NODE },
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
      expect(yield* page(`/enroll?code=${code}`)).toContain("already enrolled");
      expect((yield* submit("approve", { code })).status).toBe(200);
      yield* second.waitUntilConnected;
      expect((yield* exec("/exec", "hostname")).output).toBe("second\n");
      expect(yield* machine.canReconnect).toBe(false);
      expect((yield* exec("/exec", "hostname")).output).toBe("second\n");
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
      expect(yield* page("/enroll")).toContain("None enrolled");
      expect(yield* third.canReconnect).toBe(false);
    }),
  ));

test("bad names are refused, and guessing is slowed down", () =>
  run(
    Effect.gen(function* () {
      const client = yield* device;
      const attempts = yield* Effect.forEach(
        ["-a", "a-", "A", "a.b", "a/b", "a".repeat(64), "", "<b>", "a b", "é", "a_", "_a"],
        (node) => client.start({ payload: { node } }).pipe(Effect.flip),
      );
      const tags = new Set(attempts.map(({ _tag }) => _tag));
      expect([...tags].toSorted()).toEqual(["InvalidNodeName", "TooManyRequests"]);
    }),
  ));
