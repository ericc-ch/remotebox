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
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Schema from "effect/Schema";

const EXECUTOR_OAUTH_CALLBACK = "https://executor.sh/api/oauth/callback";

const RemoteboxConfigSchema = Schema.Struct({
  zone: Schema.String,
  ownerEmail: Schema.optionalKey(Schema.String),
  /** Zero Trust team domain, such as `you.cloudflareaccess.com`. */
  accessTeam: Schema.String,
  defaultNode: Schema.String,
});

const RemoteboxConfigFromJson = Schema.fromJsonString(RemoteboxConfigSchema);

const envConfig = Config.all({
  configPath: Config.option(Config.String("REMOTEBOX_CONFIG")),
  ownerEmailOverride: Config.option(Config.String("REMOTEBOX_OWNER_EMAIL")),
  /** What the router creates tunnels and DNS records with. */
  enrollToken: Config.Redacted("REMOTEBOX_ENROLL_TOKEN"),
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

    const configPath = Option.isSome(env.configPath)
      ? env.configPath.value
      : path.join(
          yield* UserDirectories.make()
            .config("remotebox")
            .pipe(Effect.orDie),
          "config.json",
        );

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

    const zone = yield* Cloudflare.Zone.Zone("Zone", { name: cfg.zone }).pipe(
      adopt(true),
    );

    const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;

    const routerLabel =
      stack.stage === "prod" ? "remotebox" : `remotebox-${stack.stage}`;
    const routerHost = `${routerLabel}.${cfg.zone}`;
    // One level deep, because the free certificate covers `*.zone` and no deeper.
    const nodeHostSuffix = `-${routerHost}`;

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

    const database = yield* Cloudflare.D1.Database("Registry", {
      name: `remotebox-${stack.stage}`,
      migrations: "./migrations",
    });

    // After the Access apps, so it is never reachable without them.
    const router = yield* Cloudflare.Worker("Router", {
      name: `remotebox-router-${stack.stage}`,
      main: "./packages/router/src/worker.ts",
      workersDev: false,
      domain: {
        name: routerHost,
        zoneId: zone.zoneId,
      },
      env: {
        DEFAULT_NODE: cfg.defaultNode,
        DB: database,
        START_LIMIT: Cloudflare.RateLimit("START_LIMIT", {
          namespaceId: 4892,
          simple: { limit: 5, period: 60 },
        }),
        ENROLL_LIMIT: Cloudflare.RateLimit("ENROLL_LIMIT", {
          namespaceId: 4891,
          simple: { limit: 60, period: 60 },
        }),
        NODE_HOST_SUFFIX: nodeHostSuffix,
        TUNNEL_PREFIX: `remotebox-${stack.stage}`,
        ACCOUNT_ID: accountId,
        ZONE_ID: zone.zoneId,
        CLOUDFLARE_API_TOKEN: env.enrollToken,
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
      },
    });

    return {
      url: `https://${routerHost}`,
      workerUrl: router.url,
      accessApplicationId: application.applicationId,
      accessAud: application.aud,
      downloadsAccessApplicationId: downloadsApp.applicationId,
      uploadsAccessApplicationId: uploadsApp.applicationId,
      enrollAccessApplicationId: enrollApp.applicationId,
      nodesAccessApplicationId: nodesApp.applicationId,
    };
  }),
);
