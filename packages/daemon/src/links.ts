import * as Cache from "effect/Cache";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import { InvalidRequest } from "./schema.ts";

const BLOCKED_PREFIXES = ["/etc/", "/proc/", "/sys/", "/dev/"] as const;
const MAX_ACTIVE_LINKS = 256;
const TOKEN_BYTES = 32;

export const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
} as const;

export const emptyResponse = (status: number) =>
  HttpServerResponse.empty({ status, headers: SECURITY_HEADERS });

/** Fails for system paths and anything under a dotfile. Pass a real path, so a link can't hide one. */
export const checkAllowed = (realPath: string) =>
  BLOCKED_PREFIXES.some((prefix) => realPath.startsWith(prefix)) ||
  realPath.split("/").some((segment) => /^\..+/.test(segment))
    ? Effect.fail(
        new InvalidRequest({
          message: `Access denied for hidden or system path: ${realPath}`,
        }),
      )
    : Effect.void;

/** Values behind unguessable tokens. Each can be taken once, until its time runs out. */
export const makeOneTimeLinks = <A>() =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    // Used for its expiry and eviction. Values are only ever set, so a miss is a bad token.
    const cache = yield* Cache.makeWith(
      (
        _token: string,
      ): Effect.Effect<{ readonly value: A; readonly ttl: Duration.Duration }> =>
        Effect.die("one-time links have no lookup"),
      {
        capacity: MAX_ACTIVE_LINKS,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? exit.value.ttl : 0),
      },
    );

    const mint = Effect.fn("OneTimeLinks.mint")(function* (
      value: A,
      ttl: Duration.Duration,
    ) {
      const token = Base64Url.encode(yield* random.randomBytes(TOKEN_BYTES));
      yield* Cache.set(cache, token, { value, ttl });
      return token;
    });

    const take = Effect.fn("OneTimeLinks.take")(function* (token: string) {
      const entry = yield* Cache.getOption(cache, token);
      // Two requests can both read the entry, but only one can remove it.
      const taken = yield* Cache.invalidateWhen(cache, token, () => true);
      return taken
        ? Option.map(entry, ({ value }) => value)
        : Option.none<A>();
    });

    return { mint, take };
  });
