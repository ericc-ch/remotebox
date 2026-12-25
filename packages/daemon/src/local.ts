import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { DaemonConfig } from "./config.ts";
import { DownloadStore } from "./downloads.ts";
import { JobManager } from "./jobs.ts";
import { LocalApi } from "./local-api.ts";
import { InvalidRequest } from "./schema.ts";
import { UploadStore } from "./uploads.ts";

const publicBase = Effect.fn("publicBase")(function* (route: "dl" | "ul") {
  const { publicUrl, nodeName } = yield* DaemonConfig;
  if (Option.isNone(publicUrl) || Option.isNone(nodeName)) {
    return yield* new InvalidRequest({
      message:
        "Set REMOTEBOX_PUBLIC_URL and REMOTEBOX_NODE in daemon.env to create links",
    });
  }
  return `${publicUrl.value}/${route}/${encodeURIComponent(nodeName.value)}`;
});

const LocalGroupLive = HttpApiBuilder.group(LocalApi, "local", (handlers) =>
  handlers
    .handle("jobs", () =>
      Effect.gen(function* () {
        const jobs = yield* JobManager;
        return { jobs: yield* jobs.list() };
      }),
    )
    .handle("job", ({ params, payload }) =>
      Effect.gen(function* () {
        const jobs = yield* JobManager;
        return yield* jobs.act(params.jobId, payload);
      }),
    )
    .handle("share", ({ payload }) =>
      Effect.gen(function* () {
        const downloads = yield* DownloadStore;
        const base = yield* publicBase("dl");
        const { token, path, mimeType, bytes, expiresAt } =
          yield* downloads.mint(payload);
        return { url: `${base}/${token}`, path, mimeType, bytes, expiresAt };
      }),
    )
    .handle("receive", ({ payload }) =>
      Effect.gen(function* () {
        const uploads = yield* UploadStore;
        const base = yield* publicBase("ul");
        const { token, path, maxBytes, expiresAt } =
          yield* uploads.mint(payload);
        return { url: `${base}/${token}`, path, maxBytes, expiresAt };
      }),
    ),
);

const SocketServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const { socketPath } = yield* DaemonConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    yield* fs.makeDirectory(path.dirname(socketPath), {
      recursive: true,
      mode: 0o700,
    });
    // Bun can't bind over the socket an earlier daemon left behind.
    if (yield* fs.exists(socketPath)) {
      const info = yield* fs.stat(socketPath);
      if (info.type === "Socket") yield* fs.remove(socketPath);
    }

    return Layer.effectDiscard(fs.chmod(socketPath, 0o600)).pipe(
      Layer.provideMerge(BunHttpServer.layer({ unix: socketPath })),
    );
  }),
);

// exec is the only way into a remote machine, so a broken socket costs the CLI
// and never the daemon.
export const LocalLive = HttpRouter.serve(
  HttpApiBuilder.layer(LocalApi).pipe(Layer.provide(LocalGroupLive)),
).pipe(
  Layer.provide(SocketServerLive),
  Layer.catchCause((cause) =>
    Layer.effectDiscard(
      Effect.logError("remotebox CLI socket is unavailable", cause),
    ),
  ),
);
