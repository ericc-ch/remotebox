import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

declare global {
  namespace Cloudflare {
    /** What `alchemy.run.ts` binds, besides the settings `RouterConfig` reads. */
    interface Env {
      readonly DB: D1Database;
      readonly START_LIMIT: RateLimit;
      readonly ENROLL_LIMIT: RateLimit;
      readonly [key: `NODE_${string}`]: unknown;
    }
  }
}
export type Env = Cloudflare.Env;

export class RouterConfig extends Context.Service<RouterConfig>()(
  "@remotebox/router/RouterConfig",
  {
    make: Effect.gen(function* () {
      const config = yield* Config.all({
        defaultNode: Config.NonEmptyString("DEFAULT_NODE"),
        /** What follows the tunnel's ID in a machine's hostname, such as `-remotebox.example.com`. */
        nodeHostSuffix: Config.NonEmptyString("NODE_HOST_SUFFIX"),
        tunnelPrefix: Config.NonEmptyString("TUNNEL_PREFIX"),
        accountId: Config.NonEmptyString("ACCOUNT_ID"),
        zoneId: Config.NonEmptyString("ZONE_ID"),
        cloudflareApiToken: Config.Redacted("CLOUDFLARE_API_TOKEN"),
        access: Config.all({
          issuer: Config.NonEmptyString("ACCESS_ISSUER"),
          audience: Config.NonEmptyString("ACCESS_AUD"),
          email: Config.NonEmptyString("ACCESS_EMAIL"),
        }),
        /** Gets the router, and nothing else, past Access on the node hostnames. */
        nodeClientId: Config.NonEmptyString("NODE_CLIENT_ID"),
        nodeClientSecret: Config.Redacted("NODE_CLIENT_SECRET"),
        /** Machines that haven't enrolled yet and are reached through `NODE_<name>` VPC bindings. */
        vpcNodes: Config.Array(Schema.String, "NODE_NAMES"),
      });
      return {
        ...config,
        /**
         * Named after the tunnel, not the node: Cloudflare keeps sending a
         * hostname to its old tunnel for a while after it is pointed at a new one.
         */
        tunnelHost: (tunnelId: string) => `${tunnelId}${config.nodeHostSuffix}`,
      };
    }),
  },
) {
  static readonly layer = (env: Env) =>
    Layer.effect(this, this.make).pipe(
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
    );
}
