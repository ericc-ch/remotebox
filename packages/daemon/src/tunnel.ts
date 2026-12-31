import * as CliError from "effect/cli/CliError";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { DaemonConfig } from "./config.ts";
import { NodeConfig } from "./node-config.ts";

const VERSION = "2026.12.2";
const SHA256: Partial<Record<NodeJS.Architecture, readonly [string, string]>> = {
  x64: [
    "amd64",
    "758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2",
  ],
  arm64: [
    "arm64",
    "4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947",
  ],
};

const FIRST_RESTART = Duration.seconds(2);
const SLOWEST_RESTART = Duration.seconds(30);

export class CloudflaredUnavailable extends Schema.TaggedError<CloudflaredUnavailable, { readonly brand: unique symbol }>()(
  "CloudflaredUnavailable",
  { message: Schema.String },
) {
  override get [CliError.userMessage]() {
    return this.message;
  }
}

/** A pinned release, downloaded the first time and kept in the data folder. */
const downloadCloudflared = Effect.fn("downloadCloudflared")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directories = yield* UserDirectories.UserDirectories;
  const file = path.join(
    yield* directories.data("remotebox"),
    `cloudflared-${VERSION}`,
  );
  if (yield* fs.exists(file)) return file;

  const release = SHA256[process.arch];
  if (release === undefined) {
    return yield* new CloudflaredUnavailable({
      message: `There is no cloudflared download for ${process.arch}. Install it and pass --cloudflared <path>`,
    });
  }
  const [arch, expected] = release;
  yield* Effect.logInfo(`Downloading cloudflared ${VERSION}`);
  const response = yield* HttpClient.get(
    `https://github.com/cloudflare/cloudflared/releases/download/${VERSION}/cloudflared-linux-${arch}`,
  ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
  const bytes = new Uint8Array(yield* response.arrayBuffer);
  const digest = yield* Digest.Digest;
  if ((yield* digest.digestHex(Digest.sha256, bytes)) !== expected) {
    return yield* new CloudflaredUnavailable({
      message: "The downloaded cloudflared does not match its checksum",
    });
  }
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  // Renamed into place, so a partial write is never run.
  yield* fs.writeFile(`${file}.new`, bytes, { mode: 0o755 });
  yield* fs.rename(`${file}.new`, file);
  return file;
});

/** Keeps cloudflared running. A restart leaves the daemon and its jobs alone. */
export class Tunnel extends Context.Service<Tunnel>()(
  "@remotebox/daemon/Tunnel",
  {
    make: Effect.gen(function* () {
      const { tunnelToken } = yield* NodeConfig;
      const config = yield* DaemonConfig;
      const metricsAddress = `127.0.0.1:${config.metricsPort}`;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const http = yield* HttpClient.HttpClient;

      const runOnce = Effect.gen(function* () {
        const cloudflared = Option.isSome(config.cloudflared)
          ? config.cloudflared.value
          : yield* downloadCloudflared();
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            cloudflared,
            [
              "tunnel",
              "--no-autoupdate",
              "--loglevel",
              "warn",
              "--metrics",
              metricsAddress,
              "run",
            ],
            {
              // Not an argument: every user can read those in ps.
              env: { TUNNEL_TOKEN: Redacted.make(tunnelToken) },
              extendEnv: true,
              stdin: "ignore",
              stdout: "inherit",
              stderr: "inherit",
              forceKillAfter: "5 seconds",
            },
          ),
        );
        const status = yield* handle.exitStatus;
        yield* Effect.logWarning(
          "cloudflared stopped, restarting with backoff",
          { status },
        );
      }).pipe(
        Effect.scoped,
        Effect.catch((error) =>
          Effect.logError("cloudflared could not run, trying again", error),
        ),
      );

      yield* runOnce.pipe(
        Effect.repeat(
          Schedule.min([
            Schedule.exponential(FIRST_RESTART),
            Schedule.spaced(SLOWEST_RESTART),
          ]),
        ),
        Effect.forkScoped,
      );

      const isConnected = Effect.fn("Tunnel.isConnected")(function* () {
        // cloudflared answers 503 while it has no connection.
        const response = yield* http.get(`http://${metricsAddress}/ready`);
        return response.status === 200;
      }, Effect.orElseSucceed(() => false));

      return { isConnected };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
