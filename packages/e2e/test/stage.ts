import * as BunServices from "@effect/platform-bun/BunServices";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";

const IMAGE = "docker.io/library/debian:stable-slim";
const CONTAINER_PREFIX = "remotebox-e2e-";

/** Runs a command and gives back what it printed. */
const output = (command: string, args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.string(ChildProcess.make(command, args, { stderr: "inherit" })),
  ).pipe(Effect.map((text) => text.trim()));

/** Runs a command with its output shown. */
const show = (command: string, args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.exitCode(
      ChildProcess.make(command, args, {
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      }),
    ),
  );

/** The deployed stage under test, and the owner's real login to it. */
export class Stage extends Context.Service<Stage>()("@remotebox/e2e/Stage", {
  make: Effect.gen(function* () {
    const url = yield* Config.String("REMOTEBOX_E2E_URL");
    const getToken = output("cloudflared", ["access", "token", `--app=${url}`]);
    if (!(yield* getToken).startsWith("ey")) {
      yield* show("cloudflared", ["access", "login", url]);
    }
    const token = yield* getToken;
    // Redirects are answers here: to the login page, or back to /enroll.
    const http = yield* HttpClient.HttpClient;
    return {
      url,
      tunnelUrl: (tunnelId: string) =>
        url.replace("https://", `https://${tunnelId}-`),
      stranger: http.pipe(
        HttpClient.mapRequest(HttpClientRequest.prependUrl(url)),
      ),
      owner: http.pipe(
        HttpClient.mapRequest(HttpClientRequest.prependUrl(url)),
        HttpClient.mapRequest(
          HttpClientRequest.setHeader("cf-access-token", token),
        ),
      ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

/** Clean Debian containers running the real binary. All are removed at the end. */
export class Machines extends Context.Service<Machines>()(
  "@remotebox/e2e/Machines",
  {
    make: Effect.gen(function* () {
      const { url } = yield* Stage;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.resolve(import.meta.dir, "../../..");
      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: CONTAINER_PREFIX,
      });
      const binary = path.join(directory, "remotebox");
      yield* output("bun", [
        "compile",
        "--trim",
        path.join(root, "packages/daemon/src/cli.ts"),
        "--outfile",
        binary,
      ]);
      const certificates = yield* fs.realPath(
        "/etc/ssl/certs/ca-certificates.crt",
      );

      const start = Effect.fn("Machines.start")(function* (
        hostname: string,
        node: string,
      ) {
        const container = `${CONTAINER_PREFIX}${hostname}`;
        const args = [
          ["run", "--detach", "--name", container, "--hostname", hostname],
          ["--volume", `${binary}:/usr/local/bin/remotebox:ro`],
          [
            "--volume",
            `${certificates}:/etc/ssl/certs/ca-certificates.crt:ro`,
          ],
          [IMAGE, "bash", "-c"],
          `remotebox login --url ${url} --name ${node} && exec remotebox daemon --download-cloudflared --max-log-bytes 1000000`,
        ].flat();
        yield* Effect.acquireRelease(output("docker", args), () =>
          Effect.ignore(output("docker", ["rm", "--force", container])),
        );

        /** Runs a script on the machine itself. */
        const run = (script: string) =>
          output("docker", ["exec", container, "bash", "-c", script]);

        /** The code it is waiting on. */
        const userCode = output("bash", [
          "-c",
          `docker logs ${container} 2>&1 | sed -n 's/.*shows \\([A-Z-]*\\)\\..*/\\1/p' | tail -1`,
        ]).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("1 second"),
            while: (code) => code === "",
          }),
          Effect.timeout("30 seconds"),
        );

        const status = run("remotebox status 2>/dev/null");
        const waitUntilConnected = status.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("1 second"),
            while: (text) => !text.includes("  connected  "),
          }),
          Effect.timeout("90 seconds"),
        );

        const crashCloudflared = run(
          `for p in /proc/[0-9]*; do [[ $(readlink $p/exe) == *cloudflared* ]] && kill -9 \${p#/proc/}; done; true`,
        );

        /** Cloudflare lets some idle connections of a deleted tunnel linger, so this makes it connect again. */
        const canReconnect = crashCloudflared.pipe(
          Effect.andThen(Effect.sleep("10 seconds")),
          Effect.andThen(status),
          Effect.map((text) => text.includes("  connected  ")),
        );

        return {
          run,
          userCode,
          waitUntilConnected,
          crashCloudflared,
          canReconnect,
        };
      });

      return { start };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}

export const runtime = ManagedRuntime.make(
  Machines.layer.pipe(
    Layer.provideMerge(Stage.layer),
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provideMerge(
      Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" }),
    ),
    Layer.provideMerge(BunServices.layer),
  ),
);
