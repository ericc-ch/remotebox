import { EnrollApi, TooManyRequests } from "@remotebox/protocol/enroll";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Headers from "effect/http/Headers";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { Env } from "./config.ts";
import { Enrollment } from "./enrollment.ts";

const POLL_INTERVAL_SECONDS = 3;

const publicOrigin = Effect.map(
  HttpServerRequest.HttpServerRequest,
  (request) => new URL(request.originalUrl).origin,
);

const checkLimit = Effect.fn("checkLimit")(function* (limiter: RateLimit) {
  const { headers } = yield* HttpServerRequest.HttpServerRequest;
  const key = Option.getOrElse(
    Headers.get(headers, "cf-connecting-ip"),
    () => "unknown",
  );
  const { success } = yield* Effect.promise(() => limiter.limit({ key }));
  if (!success) return yield* new TooManyRequests();
});

/** What a machine calls to add or remove itself. */
export const DeviceApiLive = (env: Env) =>
  HttpApiBuilder.layer(EnrollApi).pipe(
    Layer.provide(
      HttpApiBuilder.group(
        EnrollApi,
        "device",
        Effect.fn(function* (handlers) {
          const enrollment = yield* Enrollment;
          return handlers.handleAll({
            start: Effect.fn(function* ({ payload }) {
              // Each start writes to D1, whose free daily writes the whole account shares.
              yield* checkLimit(env.START_LIMIT);
              const codes = yield* enrollment.start(payload.node);
              const origin = yield* publicOrigin;
              return {
                ...codes,
                verificationUrl: `${origin}/enroll?code=${codes.userCode}`,
                intervalSeconds: POLL_INTERVAL_SECONDS,
              };
            }),
            poll: Effect.fn(function* ({ payload }) {
              yield* checkLimit(env.ENROLL_LIMIT);
              const polled = yield* enrollment.poll(payload.deviceCode);
              if (polled.status !== "approved") return polled;
              const { status, ...config } = polled;
              const publicUrl = yield* publicOrigin;
              return { status, config: { ...config, publicUrl } };
            }, Effect.catchTag("CloudflareError", Effect.die)),
            leave: Effect.fn(function* ({ payload }) {
              yield* checkLimit(env.ENROLL_LIMIT);
              const removed = yield* enrollment.leave(
                payload.node,
                payload.tunnelToken,
              );
              return { removed };
            }, Effect.catchTag("CloudflareError", Effect.die)),
          });
        }),
      ),
    ),
  );
