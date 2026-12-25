import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import type { HttpServerError } from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { DaemonConfig } from "./config.ts";
import {
  checkAllowed,
  emptyResponse,
  makeOneTimeLinks,
  SECURITY_HEADERS,
} from "./links.ts";
import {
  InvalidRequest,
  type ReceiveRequest,
  UploadCompletedResponse,
} from "./schema.ts";

class UploadTooLarge extends Schema.TaggedError<UploadTooLarge, { readonly brand: unique symbol }>()(
  "UploadTooLarge",
  {},
) {}

interface Upload {
  readonly path: string;
  readonly overwrite: boolean;
}

export class UploadStore extends Context.Service<UploadStore>()(
  "@remotebox/daemon/UploadStore",
  {
    make: Effect.gen(function* () {
      const config = yield* DaemonConfig;
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const links = yield* makeOneTimeLinks<Upload>();

      const mint = Effect.fn("UploadStore.mint")(
        function* (request: ReceiveRequest) {
          const parent = yield* fs.realPath(pathService.dirname(request.path));
          const path = pathService.join(
            parent,
            pathService.basename(request.path),
          );
          yield* checkAllowed(path);
          if ((yield* fs.stat(parent)).type !== "Directory") {
            return yield* new InvalidRequest({
              message: `Parent path is not a directory: ${parent}`,
            });
          }

          const overwrite = request.overwrite ?? false;
          if (yield* fs.exists(path)) {
            const existing = yield* fs.realPath(path);
            yield* checkAllowed(existing);
            if ((yield* fs.stat(existing)).type !== "File") {
              return yield* new InvalidRequest({
                message: `Target path exists and is not a regular file: ${path}`,
              });
            }
            if (!overwrite) {
              return yield* new InvalidRequest({
                message: `File already exists: ${path} (pass --overwrite to replace it)`,
              });
            }
          }

          const ttlSeconds = Math.min(
            request.ttlSeconds ?? config.defaultUploadTtlSeconds,
            config.maxUploadTtlSeconds,
          );
          const token = yield* links.mint(
            { path, overwrite },
            Duration.seconds(ttlSeconds),
          );
          return { token, path, maxBytes: config.maxUploadBytes, ttlSeconds };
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

const decodeContentLength = Schema.decodeUnknownOption(Schema.FiniteFromString);
const completedResponse = HttpServerResponse.schemaJson(
  UploadCompletedResponse,
);

export const UploadRouteLive = HttpRouter.add(
  "PUT",
  "/ul/:token",
  Effect.gen(function* () {
    const { token = "" } = yield* HttpRouter.params;
    const uploads = yield* UploadStore;
    const upload = yield* uploads.take(token);
    if (Option.isNone(upload)) return emptyResponse(404);

    const { maxUploadBytes } = yield* DaemonConfig;
    const { path, overwrite } = upload.value;
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const request = yield* HttpServerRequest.HttpServerRequest;

    return yield* Effect.gen(function* () {
      const declaredLength = Headers.get(request.headers, "content-length").pipe(
        Option.flatMap(decodeContentLength),
        Option.getOrElse(() => 0),
      );
      if (declaredLength > maxUploadBytes) return yield* new UploadTooLarge();

      const tmpFile = yield* fs.makeTempFileScoped({
        directory: pathService.dirname(path),
        prefix: ".remotebox-ul-",
      });
      yield* request.stream.pipe(
        Stream.limitBytes(ByteSize.bytes(maxUploadBytes), () =>
          Stream.fail<HttpServerError | UploadTooLarge>(new UploadTooLarge()),
        ),
        Stream.run(fs.sink(tmpFile)),
      );
      const { size } = yield* fs.stat(tmpFile);

      // rename replaces whatever is there, so without overwrite the name is
      // claimed first. That fails if a file showed up since the link was made.
      if (!overwrite) {
        yield* fs.writeFile(path, new Uint8Array(), { flag: "wx" });
      }
      yield* fs.rename(tmpFile, path);

      return yield* completedResponse(
        {
          ok: true,
          path,
          filename: pathService.basename(path),
          bytes: Number(size),
        },
        { headers: SECURITY_HEADERS },
      );
    }).pipe(
      Effect.scoped,
      Effect.catchReason("PlatformError", "AlreadyExists", () =>
        Effect.succeed(emptyResponse(409)),
      ),
      Effect.catchTags({
        UploadTooLarge: () => Effect.succeed(emptyResponse(413)),
        HttpServerError: () => Effect.succeed(emptyResponse(400)),
        PlatformError: () => Effect.succeed(emptyResponse(500)),
        HttpBodyError: () => Effect.succeed(emptyResponse(500)),
      }),
    );
  }),
  { redactedParams: ["token"] },
);
