import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Jwks from "effect/jose/Jwks";
import * as Layer from "effect/Layer";
import { ApiLive } from "./api.ts";
import { DaemonConfig } from "./config.ts";
import { DownloadRouteLive, DownloadStore } from "./downloads.ts";
import { JobManager } from "./jobs.ts";
import { LocalLive } from "./local.ts";
import { UploadRouteLive, UploadStore } from "./uploads.ts";

const ServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* DaemonConfig;
    return BunHttpServer.layer({
      hostname: config.host,
      port: config.port,
      // Stopping the daemon stops its jobs too, so there is little to wait for
      // in an exec call that is still waiting on one.
      gracefulShutdownTimeout: "2 seconds",
    });
  }),
);

const JwksLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* DaemonConfig;
    return Jwks.layerRemote({
      url: `${config.cfAccessIssuer}/cdn-cgi/access/certs`,
    });
  }),
).pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" }),
  ),
);

const RoutesLive = Layer.mergeAll(ApiLive, DownloadRouteLive, UploadRouteLive);

const PublicLive = HttpRouter.serve(RoutesLive).pipe(
  Layer.provide(ServerLive),
  Layer.provide(JwksLive),
  Layer.provide(Signature.layerWebCrypto),
);

// The public port binds first, so a second daemon on it fails before it can
// replace the running daemon's socket.
const AppLive = LocalLive.pipe(
  Layer.provideMerge(PublicLive),
  Layer.provide(JobManager.layer),
  Layer.provide(DownloadStore.layer),
  Layer.provide(UploadStore.layer),
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provide(DaemonConfig.layer),
  Layer.provide(BunServices.layer),
);

BunRuntime.runMain(Layer.launch(AppLive));
