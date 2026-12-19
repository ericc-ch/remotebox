import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

const ZONE = "ericc.ch";
const BRIDGE_PORT = 4891;
const T3_ORIGIN = "http://127.0.0.1:3773";
const DEFAULT_NODE = "gl503ge";
const EXECUTOR_OAUTH_CALLBACK = "https://executor.sh/api/oauth/callback";

interface NodeSpec {
  readonly bridge: boolean;
  readonly t3Subdomain?: string;
}

const NODES: Readonly<Record<string, NodeSpec>> = {
  gl503ge: { bridge: true, t3Subdomain: "t3" },
  hp240g5: { bridge: true },
  // Add future machines here, e.g.:
  // workbox: { bridge: true, t3Subdomain: "t3-workbox" },
};

export default Alchemy.Stack(
  "remotebox",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const stack = yield* Stack;
    const ownerEmail = yield* Config.String("REMOTEBOX_OWNER_EMAIL");
    const enableDcr = yield* Config.Boolean("REMOTEBOX_ENABLE_DCR").pipe(
      Config.withDefault(true),
    );

    const zone = yield* Cloudflare.Zone.Zone("Zone", { name: ZONE }).pipe(
      adopt(true),
    );

    const routerHost =
      stack.stage === "prod"
        ? `remotebox.${ZONE}`
        : `remotebox-${stack.stage}.${ZONE}`;

    const provisionedNodes = yield* Effect.forEach(
      Object.entries(NODES),
      ([nodeName, spec]) =>
        Effect.gen(function* () {
          const t3Host =
            spec.t3Subdomain !== undefined
              ? stack.stage === "prod"
                ? `${spec.t3Subdomain}.${ZONE}`
                : `${spec.t3Subdomain}-${stack.stage}.${ZONE}`
              : undefined;

          const tunnel = yield* Cloudflare.Tunnel.Tunnel(`Tunnel_${nodeName}`, {
            name: `remotebox-${nodeName}-${stack.stage}`,
            adopt: true,
            ...(t3Host !== undefined
              ? {
                  ingress: [
                    { hostname: t3Host, service: T3_ORIGIN },
                    { service: "http_status:404" },
                  ],
                }
              : {}),
          });

          if (t3Host !== undefined) {
            yield* Cloudflare.DNS.Record(`T3Host_${nodeName}`, {
              zoneId: zone.zoneId,
              name: t3Host,
              type: "CNAME",
              content: Output.interpolate`${tunnel.tunnelId}.cfargotunnel.com`,
              proxied: true,
            }).pipe(adopt(true));
          }

          const vpc = spec.bridge
            ? yield* Cloudflare.VpcService.VpcService(`Vpc_${nodeName}`, {
                name: `remotebox-${nodeName}-${stack.stage}`,
                httpPort: BRIDGE_PORT,
                host: {
                  ipv4: "127.0.0.1",
                  network: { tunnelId: tunnel.tunnelId },
                },
                adopt: true,
              })
            : undefined;

          return {
            name: nodeName,
            tunnelToken: tunnel.token,
            t3Host,
            vpc,
          };
        }),
    );

    const bridgeNodes = provisionedNodes.filter(
      (n): n is typeof n & { readonly vpc: Cloudflare.VpcService.VpcService } =>
        n.vpc !== undefined,
    );
    const bridgeNodeNames = bridgeNodes.map((n) => n.name);
    const vpcBindings = Object.fromEntries(
      bridgeNodes.map((n) => [`NODE_${n.name}`, n.vpc]),
    );
    const tunnelTokens = Object.fromEntries(
      provisionedNodes.map((n) => [n.name, n.tunnelToken]),
    );
    const t3Hosts = provisionedNodes
      .map((n) => n.t3Host)
      .filter((h): h is string => h !== undefined);

    const router = yield* Cloudflare.Worker("Router", {
      name: `remotebox-router-${stack.stage}`,
      main: "./apps/router/src/worker.ts",
      workersDev: false,
      domain: {
        name: routerHost,
        zoneId: zone.zoneId,
      },
      env: {
        DEFAULT_NODE,
        NODE_NAMES: bridgeNodeNames,
        ...vpcBindings,
      },
    });

    const allowOwner = yield* Cloudflare.Access.Policy("AllowOwner", {
      name: `remotebox-${stack.stage}-allow-owner`,
      decision: "allow",
      include: [{ email: ownerEmail }],
    });

    const application = yield* Cloudflare.Access.Application("App", {
      type: "self_hosted",
      name: `remotebox-${stack.stage}`,
      domain: routerHost,
      oauthConfiguration: {
        enabled: true,
        grant: {
          sessionDuration: "168h",
          accessTokenLifetime: "15m",
        },
        dynamicClientRegistration: {
          enabled: enableDcr,
          allowedUris: [EXECUTOR_OAUTH_CALLBACK],
        },
      },
      policies: [allowOwner],
    });

    const bypassDownloads = yield* Cloudflare.Access.Policy(
      "BypassDownloads",
      {
        name: `remotebox-${stack.stage}-bypass-downloads`,
        decision: "bypass",
        include: ["everyone"],
      },
    );

    const downloadsApp = yield* Cloudflare.Access.Application("DownloadsApp", {
      type: "self_hosted",
      name: `remotebox-${stack.stage}-downloads`,
      domain: `${routerHost}/dl`,
      appLauncherVisible: false,
      policies: [bypassDownloads],
    });

    const t3Rulesets =
      t3Hosts.length > 0
        ? yield* Effect.gen(function* () {
            const t3HostExpr =
              t3Hosts.length === 1
                ? `http.host eq "${t3Hosts[0]}"`
                : `http.host in {${t3Hosts.map((h) => `"${h}"`).join(" ")}}`;

            const rateLimit = yield* Cloudflare.Ruleset.Ruleset("T3RateLimit", {
              zone,
              phase: "http_ratelimit",
              description: `Remotebox T3 Code rate limits (${stack.stage})`,
              rules: [
                {
                  description: `Rate limit T3 OAuth and auth endpoints`,
                  expression: `(${t3HostExpr} and (http.request.uri.path eq "/oauth/mcp/register" or http.request.uri.path eq "/oauth/mcp/token" or http.request.uri.path eq "/oauth/mcp/revoke" or starts_with(http.request.uri.path, "/api/auth")))`,
                  action: "block",
                  ratelimit: {
                    characteristics: ["cf.colo.id", "ip.src"],
                    period: 10,
                    requestsPerPeriod: 15,
                    mitigationTimeout: 10,
                  },
                },
              ],
            });

            const waf = yield* Cloudflare.Ruleset.Ruleset("T3Waf", {
              zone,
              phase: "http_request_firewall_custom",
              description: `Remotebox T3 Code WAF rules (${stack.stage})`,
              rules: [
                {
                  description: `Block scanner probes on T3 hosts`,
                  expression: `(${t3HostExpr} and (lower(http.request.uri.path) contains "/.env" or lower(http.request.uri.path) contains "/.git" or lower(http.request.uri.path) contains "/wp-login" or lower(http.request.uri.path) contains "/xmlrpc.php" or lower(http.request.uri.path) contains "/phpmyadmin"))`,
                  action: "block",
                },
                {
                  description: `Restrict /oauth/mcp/register methods on T3 hosts`,
                  expression: `(${t3HostExpr} and http.request.uri.path eq "/oauth/mcp/register" and not http.request.method in {"POST" "OPTIONS"})`,
                  action: "block",
                },
              ],
            });

            return {
              rateLimitRulesetId: rateLimit.rulesetId,
              wafRulesetId: waf.rulesetId,
            };
          })
        : undefined;

    return {
      url: `https://${routerHost}`,
      workerUrl: router.url,
      nodes: bridgeNodeNames,
      t3Urls: t3Hosts.map((h) => `https://${h}`),
      tunnelTokens,
      accessApplicationId: application.applicationId,
      accessAud: application.aud,
      downloadsAccessApplicationId: downloadsApp.applicationId,
      ...t3Rulesets,
    };
  }),
);
