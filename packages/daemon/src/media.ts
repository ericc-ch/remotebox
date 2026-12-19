import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Mime from "effect/http/Mime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { DaemonConfig } from "./config.ts";
import {
  ExecutionFailed,
  InvalidRequest,
  MediaTooLarge,
  type ReadMediaResponse,
} from "./schema.ts";

const BLOCKED_PREFIXES = ["/etc/", "/proc/", "/sys/", "/dev/"] as const;

function isAllowedMediaType(mimeType: string): boolean {
  return mimeType.startsWith("image/") || mimeType === "application/pdf";
}

function isBlockedPath(realPath: string): boolean {
  for (const prefix of BLOCKED_PREFIXES) {
    if (realPath.startsWith(prefix)) return true;
  }
  const segments = realPath.split("/");
  return segments.some((segment) => segment.startsWith(".") && segment.length > 1);
}

export class MediaReader extends Context.Service<MediaReader>()(
  "@pc-bridge/daemon/MediaReader",
  {
    make: Effect.gen(function* () {
      const config = yield* DaemonConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const read = Effect.fn("MediaReader.read")(function* (
        requestedPath: string,
      ) {
        const candidatePath = path.resolve(config.defaultCwd, requestedPath);
        const resolvedPath = yield* fs.realPath(candidatePath).pipe(
          Effect.mapError(
            (cause) =>
              new InvalidRequest({
                message: `Cannot resolve path ${candidatePath}: ${cause.message}`,
              }),
          ),
        );

        if (isBlockedPath(resolvedPath)) {
          return yield* new InvalidRequest({
            message: `Access denied for hidden or system path: ${resolvedPath}`,
          });
        }

        const mimeType = Option.getOrElse(
          Mime.getType(resolvedPath),
          () => "application/octet-stream",
        );
        if (!isAllowedMediaType(mimeType)) {
          return yield* new InvalidRequest({
            message: `Unsupported media type ${mimeType}; only image/* and application/pdf are allowed`,
          });
        }

        const info = yield* fs.stat(resolvedPath).pipe(
          Effect.mapError(
            (cause) =>
              new InvalidRequest({
                message: `Cannot stat path ${resolvedPath}: ${cause.message}`,
              }),
          ),
        );
        if (info.type !== "File") {
          return yield* new InvalidRequest({
            message: `Path is not a regular file: ${resolvedPath}`,
          });
        }

        const chunks: Array<Uint8Array> = [];
        let totalBytes = 0;

        yield* fs.stream(resolvedPath).pipe(
          Stream.runForEach((chunk) =>
            Effect.gen(function* () {
              totalBytes += chunk.byteLength;
              if (totalBytes > config.maxMediaBytes) {
                return yield* new MediaTooLarge({
                  path: resolvedPath,
                  bytes: totalBytes,
                  maxBytes: config.maxMediaBytes,
                });
              }
              chunks.push(chunk);
            }),
          ),
          Effect.catchTag("PlatformError", (error) =>
            Effect.fail(
              new ExecutionFailed({
                message: `Failed reading ${resolvedPath}: ${error.message}`,
              }),
            ),
          ),
        );

        const combined = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }

        return {
          path: resolvedPath,
          mimeType,
          bytes: combined.byteLength,
          data: Base64.encode(combined),
        } satisfies ReadMediaResponse;
      });

      return { read };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
