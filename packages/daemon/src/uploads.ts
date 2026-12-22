import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as HashMap from "effect/HashMap";
import * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { DaemonConfig } from "./config.ts";
import {
  FileTooLarge,
  InvalidRequest,
  type MintUploadRequest,
  type MintUploadResponse,
  UploadCompletedResponse,
} from "./schema.ts";

const BLOCKED_PREFIXES = ["/etc/", "/proc/", "/sys/", "/dev/"] as const;
const MAX_ACTIVE_TOKENS = 256;
const TOKEN_BYTES = 32;

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
} as const;

class UploadConflict extends Data.TaggedError("UploadConflict")<{
  readonly path: string;
}> {}

interface UploadEntry {
  readonly filePath: string;
  readonly parentDir: string;
  readonly filename: string;
  readonly maxBytes: number;
  readonly overwrite: boolean;
  readonly createdAt: number;
  readonly expiresAt: number;
}

function isBlockedPath(realPath: string): boolean {
  for (const prefix of BLOCKED_PREFIXES) {
    if (realPath.startsWith(prefix)) return true;
  }
  const segments = realPath.split("/");
  return segments.some(
    (segment) => segment.startsWith(".") && segment.length > 1,
  );
}

function pruneExpired(
  map: HashMap.HashMap<string, UploadEntry>,
  now: number,
): HashMap.HashMap<string, UploadEntry> {
  return HashMap.filter(map, (entry) => entry.expiresAt > now);
}

function evictOldestIfFull(
  map: HashMap.HashMap<string, UploadEntry>,
): HashMap.HashMap<string, UploadEntry> {
  if (HashMap.size(map) < MAX_ACTIVE_TOKENS) return map;
  let oldestKey: string | undefined;
  let oldestCreatedAt = Number.POSITIVE_INFINITY;
  for (const [key, entry] of map) {
    if (entry.createdAt < oldestCreatedAt) {
      oldestCreatedAt = entry.createdAt;
      oldestKey = key;
    }
  }
  return oldestKey === undefined ? map : HashMap.remove(map, oldestKey);
}

export class UploadStore extends Context.Service<UploadStore>()(
  "@pc-bridge/daemon/UploadStore",
  {
    make: Effect.gen(function* () {
      const config = yield* DaemonConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const storeRef = yield* Ref.make(HashMap.empty<string, UploadEntry>());

      const mint = Effect.fn("UploadStore.mint")(function* (
        request: MintUploadRequest,
      ) {
        const candidatePath = path.resolve(config.defaultCwd, request.path);
        const filename = path.basename(candidatePath);
        if (
          filename.length === 0 ||
          filename === "." ||
          filename === ".." ||
          filename.startsWith(".")
        ) {
          return yield* new InvalidRequest({
            message: `Invalid or hidden target filename: ${candidatePath}`,
          });
        }

        const parentCandidate = path.dirname(candidatePath);
        const parentDir = yield* fs.realPath(parentCandidate).pipe(
          Effect.mapError(
            (cause) =>
              new InvalidRequest({
                message: `Cannot resolve parent directory ${parentCandidate}: ${cause.message}`,
              }),
          ),
        );

        const parentInfo = yield* fs.stat(parentDir).pipe(
          Effect.mapError(
            (cause) =>
              new InvalidRequest({
                message: `Cannot stat parent directory ${parentDir}: ${cause.message}`,
              }),
          ),
        );

        if (parentInfo.type !== "Directory") {
          return yield* new InvalidRequest({
            message: `Parent path is not a directory: ${parentDir}`,
          });
        }

        const resolvedPath = path.join(parentDir, filename);
        if (isBlockedPath(resolvedPath)) {
          return yield* new InvalidRequest({
            message: `Access denied for hidden or system path: ${resolvedPath}`,
          });
        }

        const overwrite = request.overwrite ?? false;
        const alreadyExists = yield* fs.exists(resolvedPath).pipe(
          Effect.mapError(
            (cause) =>
              new InvalidRequest({
                message: `Cannot check path ${resolvedPath}: ${cause.message}`,
              }),
          ),
        );

        if (alreadyExists) {
          const existingRealPath = yield* fs.realPath(resolvedPath).pipe(
            Effect.mapError(
              (cause) =>
                new InvalidRequest({
                  message: `Cannot resolve existing path ${resolvedPath}: ${cause.message}`,
                }),
            ),
          );
          if (isBlockedPath(existingRealPath)) {
            return yield* new InvalidRequest({
              message: `Access denied for hidden or system path: ${existingRealPath}`,
            });
          }

          const existingInfo = yield* fs.stat(existingRealPath).pipe(
            Effect.mapError(
              (cause) =>
                new InvalidRequest({
                  message: `Cannot stat existing path ${existingRealPath}: ${cause.message}`,
                }),
            ),
          );
          if (existingInfo.type !== "File") {
            return yield* new InvalidRequest({
              message: `Target path exists and is not a regular file: ${resolvedPath}`,
            });
          }

          if (!overwrite) {
            return yield* new InvalidRequest({
              message: `File already exists: ${resolvedPath} (pass overwrite: true to replace)`,
            });
          }
        }

        const now = yield* Clock.currentTimeMillis;
        const ttlSeconds = Math.min(
          Math.max(request.ttlSeconds ?? config.defaultUploadTtlSeconds, 5),
          config.maxUploadTtlSeconds,
        );
        const expiresAt = now + ttlSeconds * 1000;
        const tokenBytes = yield* random.randomBytes(TOKEN_BYTES);
        const token = Base64Url.encode(tokenBytes);

        const entry: UploadEntry = {
          filePath: resolvedPath,
          parentDir,
          filename,
          maxBytes: config.maxUploadBytes,
          overwrite,
          createdAt: now,
          expiresAt,
        };

        yield* Ref.update(storeRef, (current) =>
          HashMap.set(
            evictOldestIfFull(pruneExpired(current, now)),
            token,
            entry,
          ),
        );

        return {
          token,
          path: resolvedPath,
          filename,
          maxBytes: config.maxUploadBytes,
          overwrite,
          expiresAt,
        } satisfies MintUploadResponse;
      });

      const consume = Effect.fn("UploadStore.consume")(function* (
        token: string,
      ) {
        const now = yield* Clock.currentTimeMillis;
        return yield* Ref.modify(storeRef, (current) => {
          const pruned = pruneExpired(current, now);
          const found = HashMap.get(pruned, token);
          const next = HashMap.remove(pruned, token);
          return [found, next] as const;
        });
      });

      return { mint, consume };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}

const decodeContentLength = Schema.decodeUnknownOption(Schema.FiniteFromString);
const encodeCompletedResponse = HttpServerResponse.schemaJson(
  UploadCompletedResponse,
);

const notFoundResponse = HttpServerResponse.empty({
  status: 404,
  headers: SECURITY_HEADERS,
});

const conflictResponse = HttpServerResponse.empty({
  status: 409,
  headers: SECURITY_HEADERS,
});

const payloadTooLargeResponse = HttpServerResponse.empty({
  status: 413,
  headers: SECURITY_HEADERS,
});

const badRequestResponse = HttpServerResponse.empty({
  status: 400,
  headers: SECURITY_HEADERS,
});

const internalErrorResponse = HttpServerResponse.empty({
  status: 500,
  headers: SECURITY_HEADERS,
});

export const UploadRouteLive = HttpRouter.add(
  "PUT",
  "/ul/:token",
  Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const token = params.token;
    if (!token) {
      return notFoundResponse;
    }

    const store = yield* UploadStore;
    const maybeEntry = yield* store.consume(token);
    if (Option.isNone(maybeEntry)) {
      return notFoundResponse;
    }

    const entry = maybeEntry.value;
    const request = yield* HttpServerRequest.HttpServerRequest;

    const declaredLength = Option.flatMap(
      Headers.get(request.headers, "content-length"),
      decodeContentLength,
    );
    if (Option.isSome(declaredLength) && declaredLength.value > entry.maxBytes) {
      return payloadTooLargeResponse;
    }

    const fs = yield* FileSystem.FileSystem;

    return yield* Effect.scoped(
      Effect.gen(function* () {
        if (!entry.overwrite) {
          const alreadyExists = yield* fs.exists(entry.filePath);
          if (alreadyExists) {
            return yield* new UploadConflict({ path: entry.filePath });
          }
        }

        const tmpFile = yield* fs.makeTempFileScoped({
          directory: entry.parentDir,
          prefix: ".remotebox-ul-",
        });

        yield* request.stream.pipe(
          Stream.mapAccumEffect(
            () => 0,
            (total, chunk) => {
              const next = total + chunk.byteLength;
              if (next > entry.maxBytes) {
                return Effect.fail(
                  new FileTooLarge({
                    path: entry.filePath,
                    bytes: next,
                    maxBytes: entry.maxBytes,
                  }),
                );
              }
              return Effect.succeed([next, [chunk]] as const);
            },
          ),
          Stream.run(fs.sink(tmpFile)),
        );

        const info = yield* fs.stat(tmpFile);
        yield* fs.rename(tmpFile, entry.filePath);

        return yield* encodeCompletedResponse(
          {
            ok: true,
            path: entry.filePath,
            filename: entry.filename,
            bytes: Number(info.size),
          },
          {
            status: 200,
            headers: SECURITY_HEADERS,
          },
        );
      }),
    ).pipe(
      Effect.catchTags({
        FileTooLarge: () => Effect.succeed(payloadTooLargeResponse),
        UploadConflict: () => Effect.succeed(conflictResponse),
        HttpServerError: () => Effect.succeed(badRequestResponse),
        PlatformError: () => Effect.succeed(internalErrorResponse),
        HttpBodyError: () => Effect.succeed(internalErrorResponse),
      }),
    );
  }),
  { redactedParams: ["token"] },
);
