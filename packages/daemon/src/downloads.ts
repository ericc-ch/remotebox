import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Mime from "effect/http/Mime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { DaemonConfig } from "./config.ts";
import {
  checkAllowed,
  emptyResponse,
  makeOneTimeLinks,
  SECURITY_HEADERS,
} from "./links.ts";
import { FileTooLarge, InvalidRequest, type ShareRequest } from "./schema.ts";

interface Download {
  readonly path: string;
  readonly mimeType: string;
}

/** Header values are Latin-1, so the real name goes in the encoded form (RFC 6266). */
function attachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16)}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export class DownloadStore extends Context.Service<DownloadStore>()(
  "@remotebox/daemon/DownloadStore",
  {
    make: Effect.gen(function* () {
      const config = yield* DaemonConfig;
      const fs = yield* FileSystem.FileSystem;
      const links = yield* makeOneTimeLinks<Download>();

      const mint = Effect.fn("DownloadStore.mint")(
        function* (request: ShareRequest) {
          const path = yield* fs.realPath(request.path);
          yield* checkAllowed(path);

          const info = yield* fs.stat(path);
          if (info.type !== "File") {
            return yield* new InvalidRequest({
              message: `Path is not a regular file: ${path}`,
            });
          }
          const bytes = Number(info.size);
          if (bytes > config.maxDownloadBytes) {
            return yield* new FileTooLarge({
              path,
              bytes,
              maxBytes: config.maxDownloadBytes,
            });
          }

          const ttlSeconds = Math.min(
            request.ttlSeconds ?? config.defaultDownloadTtlSeconds,
            config.maxDownloadTtlSeconds,
          );
          const mimeType = Option.getOrElse(
            Mime.getType(path),
            () => "application/octet-stream",
          );
          const token = yield* links.mint(
            { path, mimeType },
            Duration.seconds(ttlSeconds),
          );
          return { token, path, mimeType, bytes, ttlSeconds };
        },
        Effect.catchTag(
          "PlatformError",
          ({ message }) => new InvalidRequest({ message }),
        ),
      );

      return { mint, take: links.take };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}

export const DownloadRouteLive = HttpRouter.add(
  "GET",
  "/dl/:token",
  Effect.gen(function* () {
    const { token = "" } = yield* HttpRouter.params;
    const downloads = yield* DownloadStore;
    const download = yield* downloads.take(token);
    if (Option.isNone(download)) return emptyResponse(404);

    const path = yield* Path.Path;
    return yield* HttpServerResponse.file(download.value.path, {
      contentType: download.value.mimeType,
      headers: {
        ...SECURITY_HEADERS,
        "content-disposition": attachment(path.basename(download.value.path)),
      },
    }).pipe(
      Effect.catchTag("PlatformError", () =>
        Effect.succeed(emptyResponse(404)),
      ),
    );
  }),
  { redactedParams: ["token"] },
);
