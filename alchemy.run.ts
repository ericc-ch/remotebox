import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const EXECUTOR_OAUTH_CALLBACK = "https://executor.sh/api/oauth/callback";

const NodeSpecSchema = Schema.Struct({
  bridge: Schema.Boolean,
  t3Subdomain: Schema.optionalKey(Schema.String),
});

const RemoteboxConfigSchema = Schema.Struct({
  zone: Schema.String,
  ownerEmail: Schema.optionalKey(Schema.String),
  /** Zero Trust team domain, such as `you.cloudflareaccess.com`. */
  accessTeam: Schema.String,
  defaultNode: Schema.String,
  bridgePort: Schema.optionalKey(Schema.Int),
  t3Origin: Schema.optionalKey(Schema.String),
  nodes: Schema.Record(Schema.String, NodeSpecSchema),
});

const RemoteboxConfigFromJson = Schema.fromJsonString(RemoteboxConfigSchema);

const envConfig = Config.all({
  configPath: Config.option(Config.String("REMOTEBOX_CONFIG")),
  xdgConfigHome: Config.option(Config.String("XDG_CONFIG_HOME")),
  home: Config.String("HOME"),
  ownerEmailOverride: Config.option(Config.String("REMOTEBOX_OWNER_EMAIL")),
  enableDcr: Config.Boolean("REMOTEBOX_ENABLE_DCR").pipe(
    Config.withDefault(true),
  ),
});

export default Alchemy.Stack(
  "remotebox",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const stack = yield* Stack;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = yield* envConfig;

    const configPath = Option.getOrElse(env.configPath, () => {
      const configHome = Option.getOrElse(env.xdgConfigHome, () =>
        path.join(env.home, ".config"),
      );
      return path.join(configHome, "remotebox", "config.json");
    });

    const rawConfig = yield* fs.readFileString(configPath).pipe(Effect.orDie);
    const cfg = yield* Schema.decodeEffect(RemoteboxConfigFromJson)(
      rawConfig,
    ).pipe(Effect.orDie);

    const ownerEmail = yield* Option.match(env.ownerEmailOverride, {
      onSome: Effect.succeed,
      onNone: () =>
        cfg.ownerEmail !== undefined
          ? Effect.succeed(cfg.ownerEmail)
          : Config.String("REMOTEBOX_OWNER_EMAIL"),
    });

    const bridgePort = cfg.bridgePort ?? 4891;
    const t3Origin = cfg.t3Origin ?? "http://127.0.0.1:3773";

    const zone = yield* Cloudflare.Zone.Zone("Zone", { name: cfg.zone }).pipe(
      adopt(true),
    );

    const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;

    const routerLabel =
      stack.stage === "prod" ? "remotebox" : `remotebox-${stack.stage}`;
    const routerHost = `${routerLabel}.${cfg.zone}`;
    // One level deep, because the free certificate covers `*.zone` and no deeper.
    const nodeHostSuffix = `-${routerHost}`;

    const provisionedNodes = yield* Effect.forEach(
      Object.entries(cfg.nodes),
      ([nodeName, spec]) =>
        Effect.gen(function* () {
          const t3Host =
            spec.t3Subdomain !== undefined
              ? stack.stage === "prod"
                ? `${spec.t3Subdomain}.${cfg.zone}`
                : `${spec.t3Subdomain}-${stack.stage}.${cfg.zone}`
              : undefined;

          const tunnel = yield* Cloudflare.Tunnel.Tunnel(`Tunnel_${nodeName}`, {
            name: `remotebox-${nodeName}-${stack.stage}`,
            adopt: true,
            ...(t3Host !== undefined
              ? {
                  ingress: [
                    { hostname: t3Host, service: t3Origin },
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
                httpPort: bridgePort,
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
          enabled: env.enableDcr,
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

    const bypassUploads = yield* Cloudflare.Access.Policy("BypassUploads", {
      name: `remotebox-${stack.stage}-bypass-uploads`,
      decision: "bypass",
      include: ["everyone"],
    });

    const uploadsApp = yield* Cloudflare.Access.Application("UploadsApp", {
      type: "self_hosted",
      name: `remotebox-${stack.stage}-uploads`,
      domain: `${routerHost}/ul`,
      appLauncherVisible: false,
      policies: [bypassUploads],
    });

    const bypassEnroll = yield* Cloudflare.Access.Policy("BypassEnroll", {
      name: `remotebox-${stack.stage}-bypass-enroll`,
      decision: "bypass",
      include: ["everyone"],
    });

    // Only what a machine calls before it is enrolled. Approving stays behind the login.
    const enrollApp = yield* Cloudflare.Access.Application("EnrollApp", {
      type: "self_hosted",
      name: `remotebox-${stack.stage}-enroll`,
      domain: `${routerHost}/enroll/device`,
      appLauncherVisible: false,
      policies: [bypassEnroll],
    });

    const routerIdentity = yield* Cloudflare.Access.ServiceToken(
      "RouterIdentity",
      { name: `remotebox-${stack.stage}-router`, duration: "forever" },
    );

    const allowRouter = yield* Cloudflare.Access.Policy("AllowRouter", {
      name: `remotebox-${stack.stage}-allow-router`,
      decision: "non_identity",
      include: [{ serviceToken: routerIdentity.serviceTokenId }],
    });

    const nodesApp = yield* Cloudflare.Access.Application("NodesApp", {
      type: "self_hosted",
      name: `remotebox-${stack.stage}-nodes`,
      domain: `*${nodeHostSuffix}`,
      appLauncherVisible: false,
      policies: [allowRouter],
    });

    const enrollToken = yield* Cloudflare.ApiToken.AccountApiToken(
      "EnrollToken",
      {
        name: `remotebox-${stack.stage}-enroll`,
        policies: [
          {
            effect: "allow",
            permissionGroups: ["Cloudflare Tunnel Write"],
            resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
          },
          {
            effect: "allow",
            permissionGroups: ["DNS Write"],
            resources: zone.zoneId.pipe(
              Output.map((zoneId) => ({
                [`com.cloudflare.api.account.zone.${zoneId}`]: "*",
              })),
            ),
          },
        ],
      },
    );

    const database = yield* Cloudflare.D1.Database("Registry", {
      name: `remotebox-${stack.stage}`,
      migrations: "./migrations",
    });

    // After the Access apps, so it is never reachable without them.
    const router = yield* Cloudflare.Worker("Router", {
      name: `remotebox-router-${stack.stage}`,
      main: "./apps/router/src/worker.ts",
      workersDev: false,
      domain: {
        name: routerHost,
        zoneId: zone.zoneId,
      },
      env: {
        DEFAULT_NODE: cfg.defaultNode,
        DB: database,
        ENROLL_LIMIT: Cloudflare.RateLimit("ENROLL_LIMIT", {
          namespaceId: 4891,
          simple: { limit: 60, period: 60 },
        }),
        NODE_HOST_SUFFIX: nodeHostSuffix,
        TUNNEL_PREFIX: `remotebox-${stack.stage}`,
        ACCOUNT_ID: accountId,
        ZONE_ID: zone.zoneId,
        CLOUDFLARE_API_TOKEN: enrollToken.value,
        ACCESS_ISSUER: `https://${cfg.accessTeam}`,
        ACCESS_AUD: application.aud,
        ACCESS_EMAIL: ownerEmail,
        NODE_CLIENT_ID: routerIdentity.clientId,
        // Cloudflare shows it once, on creation, so it is missing only if state was lost.
        NODE_CLIENT_SECRET: routerIdentity.clientSecret.pipe(
          Output.mapEffect((secret) =>
            secret === undefined
              ? Effect.die(
                  "The router's service token secret is lost. Raise its clientSecretVersion.",
                )
              : Effect.succeed(secret),
          ),
        ),
        NODE_NAMES: bridgeNodeNames,
        ...vpcBindings,
      },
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
      uploadsAccessApplicationId: uploadsApp.applicationId,
      enrollAccessApplicationId: enrollApp.applicationId,
      nodesAccessApplicationId: nodesApp.applicationId,
      ...t3Rulesets,
    };
  }),
);
