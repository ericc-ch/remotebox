import * as Credentials from "@distilled.cloud/cloudflare/Credentials";
import * as Dns from "@distilled.cloud/cloudflare/dns";
import * as ZeroTrust from "@distilled.cloud/cloudflare/zero-trust";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { RouterConfig } from "./config.ts";

const DAEMON_SERVICE = "http://127.0.0.1:4891";

export class CloudflareError extends Schema.TaggedError<CloudflareError, { readonly brand: unique symbol }>()(
  "CloudflareError",
  { action: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    const { cause } = this;
    return `Cloudflare could not ${this.action}: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
}

const failedTo = (action: string) =>
  Effect.mapError((cause: unknown) => new CloudflareError({ action, cause }));

/** The machines' tunnels, each with its own hostname. */
export class Cloudflare extends Context.Service<Cloudflare>()(
  "@remotebox/router/Cloudflare",
  {
    make: Effect.gen(function* () {
      const { accountId, zoneId, tunnelPrefix, tunnelHost } = yield* RouterConfig;
      const random = yield* SecureRandom.SecureRandom;
      const postTunnel = yield* ZeroTrust.createTunnelCloudflared;
      const configureTunnel = yield* ZeroTrust.putTunnelCloudflaredConfiguration;
      const getToken = yield* ZeroTrust.getTunnelCloudflaredToken;
      const removeTunnel = yield* ZeroTrust.deleteTunnelCloudflared;
      const cascadingHttp = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.setUrlParam("cascade", "true")),
      );
      const listRecords = yield* Dns.listRecords;
      const createRecord = yield* Dns.createRecord;
      const deleteRecord = yield* Dns.deleteRecord;

      /**
       * Also disconnects a machine that is still using it, and removes its
       * hostname. A tunnel already gone is fine.
       */
      const deleteTunnel = Effect.fn("Cloudflare.deleteTunnel")(function* (
        tunnelId: string,
      ) {
        const { result } = yield* listRecords({
          zoneId,
          name: { exact: tunnelHost(tunnelId) },
        });
        yield* Effect.forEach(result, ({ id }) =>
          deleteRecord({ zoneId, dnsRecordId: id }),
        );
        yield* removeTunnel({ accountId, tunnelId }).pipe(
          // Without cascade, which the SDK has no option for, Cloudflare refuses
          // to delete a tunnel that a machine is connected to.
          Effect.provideService(HttpClient.HttpClient, cascadingHttp),
          Effect.catchTag("NotFound", () => Effect.void),
        );
      }, failedTo("delete the tunnel"));

      /** With its own hostname, which leads to the daemon. */
      const createTunnel = Effect.fn("Cloudflare.createTunnel")(function* (
        node: string,
      ) {
        // Tunnel names are unique, and a replaced node briefly has two.
        const suffix = (yield* random.uuidV4()).slice(0, 8);
        const { id } = yield* postTunnel({
          accountId,
          name: `${tunnelPrefix}-${node}-${suffix}`,
          configSrc: "cloudflare",
        });
        const tunnelId = yield* Effect.fromNullishOr(id);
        const hostname = tunnelHost(tunnelId);
        yield* configureTunnel({
          accountId,
          tunnelId,
          config: {
            ingress: [
              { hostname, service: DAEMON_SERVICE },
              { service: "http_status:404" },
            ],
          },
        }).pipe(
          Effect.andThen(
            createRecord({
              zoneId,
              type: "CNAME",
              name: hostname,
              content: `${tunnelId}.cfargotunnel.com`,
              proxied: true,
              ttl: 1,
              comment: `Remotebox machine ${node}`,
            }),
          ),
          Effect.onError(() => Effect.ignore(deleteTunnel(tunnelId))),
        );
        return tunnelId;
      }, failedTo("create a tunnel"));

      const getTunnelToken = Effect.fn("Cloudflare.getTunnelToken")(
        function* (tunnelId: string) {
          return yield* getToken({ accountId, tunnelId });
        },
        failedTo("read the tunnel's token"),
      );

      return { createTunnel, getTunnelToken, deleteTunnel };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.unwrap(
        RouterConfig.useSync(({ cloudflareApiToken }) =>
          Credentials.fromApiToken({ apiToken: cloudflareApiToken }),
        ),
      ),
    ),
  );
}
