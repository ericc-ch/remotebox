import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSecurity from "effect/http-api/HttpApiSecurity";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { DaemonConfig } from "./config.ts";

const MAX_JWT_LENGTH = 16_384;

const AccessClaims = Schema.Struct({
  email: Schema.String,
});

export class AccessAuth extends HttpApiMiddleware.Service<AccessAuth>()(
  "@pc-bridge/daemon/AccessAuth",
  {
    error: HttpApiError.Unauthorized,
    security: {
      cfAccessJwt: HttpApiSecurity.apiKey({
        in: "header",
        key: "Cf-Access-Jwt-Assertion",
      }),
    },
  },
) {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const config = yield* DaemonConfig;
      const jwks = yield* Jwks.Jwks;
      const signature = yield* Signature.Signature;

      return {
        cfAccessJwt: (httpEffect, { credential }) =>
          Effect.gen(function* () {
            if (Redacted.value(credential).length > MAX_JWT_LENGTH) {
              return yield* new HttpApiError.Unauthorized();
            }

            const verified = yield* Jwt.verifyWithKeySet(
              AccessClaims,
              credential,
              {
                algorithms: ["RS256"],
                issuer: config.cfAccessIssuer,
                audience: config.cfAccessAud,
                clockTolerance: "30 seconds",
                requiredClaims: ["exp"],
              },
            ).pipe(
              Effect.provideService(Jwks.Jwks, jwks),
              Effect.provideService(Signature.Signature, signature),
              Effect.tapError((cause) =>
                Effect.logWarning("CF Access JWT verification failed", {
                  error: String(cause),
                }),
              ),
              Effect.mapError(() => new HttpApiError.Unauthorized()),
            );

            if (verified.claims.email.toLowerCase() !== config.cfAccessEmail) {
              yield* Effect.logWarning("CF Access JWT email mismatch");
              return yield* new HttpApiError.Unauthorized();
            }

            return yield* httpEffect;
          }),
      };
    }),
  );
}
