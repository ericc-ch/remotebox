import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { DaemonConfig } from "./config.ts";
import { DownloadStore } from "./downloads.ts";
import { JobManager } from "./jobs.ts";
import { LocalApi } from "./local-api.ts";
import { NodeConfig } from "./node-config.ts";
import { Tunnel } from "./tunnel.ts";
import { UploadStore } from "./uploads.ts";

const publicLink = Effect.fn("publicLink")(function* (
  route: "dl" | "ul",
  token: string,
) {
  const { publicUrl, node } = yield* NodeConfig;
  return new URL(`/${route}/${node}/${token}`, publicUrl).href;
});

const LocalGroupLive = HttpApiBuilder.group(LocalApi, "local", (handlers) =>
  handlers
    .handle(
      "status",
      Effect.fnUntraced(function* () {
        const { node, publicUrl } = yield* NodeConfig;
        const tunnel = yield* Tunnel;
        return { node, publicUrl, connected: yield* tunnel.isConnected() };
      }),
    )
    .handle("jobs", () =>
      JobManager.use((manager) =>
        Effect.map(manager.list(), (jobs) => ({ jobs })),
      ),
    )
    .handle("job", ({ params, payload }) =>
      JobManager.use((manager) => manager.act(params.jobId, payload)),
    )
    .handle(
      "share",
      Effect.fnUntraced(function* ({ payload }) {
        const downloads = yield* DownloadStore;
        const { token, ...file } = yield* downloads.mint(payload);
        return { ...file, url: yield* publicLink("dl", token) };
      }),
    )
    .handle(
      "receive",
      Effect.fnUntraced(function* ({ payload }) {
        const uploads = yield* UploadStore;
        const { token, ...target } = yield* uploads.mint(payload);
        return { ...target, url: yield* publicLink("ul", token) };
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
