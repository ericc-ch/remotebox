import * as Credentials from "@distilled.cloud/cloudflare/Credentials";
import * as Dns from "@distilled.cloud/cloudflare/dns";
import * as ZeroTrust from "@distilled.cloud/cloudflare/zero-trust";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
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

/** The tunnels and DNS records behind the machines' hostnames. */
export class Cloudflare extends Context.Service<Cloudflare>()(
  "@remotebox/router/Cloudflare",
  {
    make: Effect.gen(function* () {
      const { accountId, zoneId, tunnelPrefix, nodeHost } = yield* RouterConfig;
      const random = yield* SecureRandom.SecureRandom;
      const postTunnel = yield* ZeroTrust.createTunnelCloudflared;
      const configureTunnel = yield* ZeroTrust.putTunnelCloudflaredConfiguration;
      const getToken = yield* ZeroTrust.getTunnelCloudflaredToken;
      const removeTunnel = yield* ZeroTrust.deleteTunnelCloudflared;
      const listRecords = yield* Dns.listRecords;
      const createRecord = yield* Dns.createRecord;
      const patchRecord = yield* Dns.patchRecord;
      const deleteRecord = yield* Dns.deleteRecord;

      /** Also disconnects a machine that is still using it. A tunnel already gone is fine. */
      const deleteTunnel = Effect.fn("Cloudflare.deleteTunnel")(
        function* (tunnelId: string) {
          yield* removeTunnel({ accountId, tunnelId });
        },
        Effect.catchTag("NotFound", () => Effect.void),
        failedTo("delete the tunnel"),
      );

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
        yield* configureTunnel({
          accountId,
          tunnelId,
          config: {
            ingress: [
              { hostname: nodeHost(node), service: DAEMON_SERVICE },
              { service: "http_status:404" },
            ],
          },
        }).pipe(Effect.onError(() => Effect.ignore(deleteTunnel(tunnelId))));
        return tunnelId;
      }, failedTo("create a tunnel"));

      const getTunnelToken = Effect.fn("Cloudflare.getTunnelToken")(
        function* (tunnelId: string) {
          return yield* getToken({ accountId, tunnelId });
        },
        failedTo("read the tunnel's token"),
      );

      const findRecord = Effect.fn("Cloudflare.findRecord")(function* (
        node: string,
      ) {
        const { result } = yield* listRecords({
          zoneId,
          type: "CNAME",
          name: { exact: nodeHost(node) },
        });
        return result[0]?.id;
      });

      const pointDnsAtTunnel = Effect.fn("Cloudflare.pointDnsAtTunnel")(
        function* (node: string, tunnelId: string) {
          const record = {
            zoneId,
            type: "CNAME",
            name: nodeHost(node),
            content: `${tunnelId}.cfargotunnel.com`,
            proxied: true,
            ttl: 1,
          };
          const dnsRecordId = yield* findRecord(node);
          yield* dnsRecordId === undefined
            ? createRecord(record)
            : patchRecord({ ...record, dnsRecordId });
        },
        failedTo("set the DNS record"),
      );

      const deleteDns = Effect.fn("Cloudflare.deleteDns")(function* (
        node: string,
      ) {
        const dnsRecordId = yield* findRecord(node);
        if (dnsRecordId !== undefined) {
          yield* deleteRecord({ zoneId, dnsRecordId });
        }
      }, failedTo("delete the DNS record"));

      return {
        createTunnel,
        getTunnelToken,
        deleteTunnel,
        pointDnsAtTunnel,
        deleteDns,
      };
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
