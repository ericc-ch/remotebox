import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as HashMap from "effect/HashMap";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Mime from "effect/http/Mime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { DaemonConfig } from "./config.ts";
import {
  FileTooLarge,
  InvalidRequest,
  type MintDownloadRequest,
  type MintDownloadResponse,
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

interface DownloadEntry {
  readonly filePath: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

function isBlockedPath(realPath: string): boolean {
  for (const prefix of BLOCKED_PREFIXES) {
    if (realPath.startsWith(prefix)) return true;
  }
  const segments = realPath.split("/");
  return segments.some((segment) => segment.startsWith(".") && segment.length > 1);
}

function sanitizeHeaderFilename(name: string): string {
  return name.replace(/["\\\r\n]/g, "_");
}

function pruneExpired(
  map: HashMap.HashMap<string, DownloadEntry>,
  now: number,
): HashMap.HashMap<string, DownloadEntry> {
  return HashMap.filter(map, (entry) => entry.expiresAt > now);
}

function evictOldestIfFull(
  map: HashMap.HashMap<string, DownloadEntry>,
): HashMap.HashMap<string, DownloadEntry> {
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

export class DownloadStore extends Context.Service<DownloadStore>()(
  "@pc-bridge/daemon/DownloadStore",
  {
    make: Effect.gen(function* () {
      const config = yield* DaemonConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const storeRef = yield* Ref.make(HashMap.empty<string, DownloadEntry>());

      const mint = Effect.fn("DownloadStore.mint")(function* (
        request: MintDownloadRequest,
      ) {
        const candidatePath = path.resolve(config.defaultCwd, request.path);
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

        const bytes = Number(info.size);
        if (bytes > config.maxDownloadBytes) {
          return yield* new FileTooLarge({
            path: resolvedPath,
            bytes,
            maxBytes: config.maxDownloadBytes,
          });
        }

        const now = yield* Clock.currentTimeMillis;
        const ttlSeconds = Math.min(
          Math.max(request.ttlSeconds ?? config.defaultDownloadTtlSeconds, 5),
          config.maxDownloadTtlSeconds,
        );
        const expiresAt = now + ttlSeconds * 1000;
        const tokenBytes = yield* random.randomBytes(TOKEN_BYTES);
        const token = Base64Url.encode(tokenBytes);
        const filename = path.basename(resolvedPath);
        const mimeType = Option.getOrElse(
          Mime.getType(resolvedPath),
          () => "application/octet-stream",
        );

        const entry: DownloadEntry = {
          filePath: resolvedPath,
          filename,
          mimeType,
          bytes,
          createdAt: now,
          expiresAt,
        };

        yield* Ref.update(storeRef, (current) =>
          HashMap.set(evictOldestIfFull(pruneExpired(current, now)), token, entry),
        );

        return {
          token,
          path: resolvedPath,
          filename,
          mimeType,
          bytes,
          expiresAt,
        } satisfies MintDownloadResponse;
      });

      const consume = Effect.fn("DownloadStore.consume")(function* (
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

const notFoundResponse = HttpServerResponse.empty({
  status: 404,
  headers: SECURITY_HEADERS,
});

export const DownloadRouteLive = HttpRouter.add(
  "GET",
  "/dl/:token",
  Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const token = params.token;
    if (!token) {
      return notFoundResponse;
    }

    const store = yield* DownloadStore;
    const maybeEntry = yield* store.consume(token);
    if (Option.isNone(maybeEntry)) {
      return notFoundResponse;
    }

    const entry = maybeEntry.value;
    const safeName = sanitizeHeaderFilename(entry.filename);

    return yield* HttpServerResponse.file(entry.filePath, {
      status: 200,
      contentType: entry.mimeType,
      headers: {
        ...SECURITY_HEADERS,
        "content-disposition": `attachment; filename="${safeName}"`,
      },
    }).pipe(Effect.catchTag("PlatformError", () => Effect.succeed(notFoundResponse)));
  }),
  { redactedParams: ["token"] },
);
