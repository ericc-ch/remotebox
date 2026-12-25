import { expect, test } from "bun:test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Jwks from "effect/jose/Jwks";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { AccessAuth } from "../src/auth.ts";
import { NodeConfig } from "../src/node-config.ts";

const ISSUER = "https://team.cloudflareaccess.com";
const ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

const makeKey = () =>
  crypto.subtle.generateKey(
    {
      ...ALGORITHM,
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"],
  );

const base64Url = (data: string | ArrayBuffer) =>
  Buffer.from(data as string).toString("base64url");

const cloudflareKey = await makeKey();
const otherKey = await makeKey();
const publicKey = await crypto.subtle.exportKey("jwk", cloudflareKey.publicKey);
const keySet = Schema.decodeUnknownSync(Jwks.KeySet)({
  keys: [{ ...publicKey, kid: "key", alg: "RS256", use: "sig" }],
});

async function sign(claims: Record<string, unknown>, key = cloudflareKey) {
  const head = base64Url(JSON.stringify({ alg: "RS256", kid: "key" }));
  const body = base64Url(
    JSON.stringify({
      iss: ISSUER,
      aud: ["router-aud"],
      email: "You@example.com",
      exp: 4_102_444_800, // 2100
      ...claims,
    }),
  );
  const signature = await crypto.subtle.sign(
    ALGORITHM.name,
    key.privateKey,
    Buffer.from(`${head}.${body}`),
  );
  return `${head}.${body}.${base64Url(signature)}`;
}

const TestLive = AccessAuth.layer.pipe(
  Layer.provide(Jwks.layerLocal(keySet)),
  Layer.provide(Signature.layerWebCrypto),
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provide(
    Layer.succeed(NodeConfig, {
      node: "laptop",
      publicUrl: "https://remotebox.example.com",
      tunnelToken: "token",
      access: {
        issuer: ISSUER,
        audience: "router-aud",
        email: "you@example.com",
      },
    }),
  ),
);

const answer = (jwt: string) =>
  Effect.gen(function* () {
    const { cfAccessJwt } = yield* AccessAuth;
    // The middleware ignores which endpoint it guards.
    const options = { credential: Redacted.make(jwt) } as Parameters<
      typeof cfAccessJwt
    >[1];
    return yield* cfAccessJwt(
      Effect.succeed(HttpServerResponse.empty()),
      options,
    );
  }).pipe(
    Effect.as("accepted"),
    Effect.catchTag("Unauthorized", () => Effect.succeed("refused")),
    Effect.provide(TestLive),
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(new Request("http://localhost/exec")),
    ),
    Effect.provideService(HttpRouter.RouteContext, {} as never),
    Effect.provideService(HttpServerRequest.ParsedSearchParams, {}),
    Effect.scoped,
    Effect.runPromise,
  );

test("accepts the owner's login", async () => {
  expect(await answer(await sign({}))).toBe("accepted");
});

test.each([
  ["another app's login", { aud: ["nodes-aud"] }],
  ["another person", { email: "someone@example.com" }],
  ["the router's own identity", { email: undefined, common_name: "router" }],
  ["another issuer", { iss: "https://evil.cloudflareaccess.com" }],
  ["an expired login", { exp: 1 }],
])("refuses %s", async (_name, claims) => {
  expect(await answer(await sign(claims))).toBe("refused");
});

test("refuses a login Cloudflare didn't sign", async () => {
  expect(await answer(await sign({}, otherKey))).toBe("refused");
});

test("refuses a missing login", async () => {
  expect(await answer("")).toBe("refused");
});
