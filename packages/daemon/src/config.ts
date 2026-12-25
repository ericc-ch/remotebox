import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

export interface DaemonConfigShape {
  readonly host: string;
  readonly port: number;
  readonly socketPath: string;
  readonly publicUrl: Option.Option<string>;
  readonly nodeName: Option.Option<string>;
  readonly cfAccessIssuer: string;
  readonly cfAccessAud: ReadonlyArray<string>;
  readonly cfAccessEmail: string;
  readonly defaultCwd: string;
  readonly logDir: string;
  readonly defaultWaitMs: number;
  readonly maxWaitMs: number;
  readonly maxOutputBytes: number;
  readonly maxLogBytes: number;
  readonly maxJobs: number;
  readonly maxMediaBytes: number;
  readonly maxDownloadBytes: number;
  readonly defaultDownloadTtlSeconds: number;
  readonly maxDownloadTtlSeconds: number;
  readonly maxUploadBytes: number;
  readonly defaultUploadTtlSeconds: number;
  readonly maxUploadTtlSeconds: number;
}

/** Path of the user-only socket between the daemon and the `remotebox` CLI. */
export const socketPathConfig = Config.String("REMOTEBOX_SOCKET").pipe(
  Config.orElse(() =>
    Config.String("XDG_RUNTIME_DIR").pipe(
      Config.withDefault(`/run/user/${process.getuid?.() ?? 0}`),
      Config.map((runtimeDir) => `${runtimeDir}/remotebox/daemon.sock`),
    ),
  ),
);

const rawConfig = Config.all({
  host: Config.String("REMOTEBOX_HOST").pipe(Config.withDefault("127.0.0.1")),
  port: Config.Port("REMOTEBOX_PORT").pipe(Config.withDefault(4891)),
  socketPath: socketPathConfig,
  publicUrl: Config.option(Config.String("REMOTEBOX_PUBLIC_URL")),
  nodeName: Config.option(Config.String("REMOTEBOX_NODE")),
  cfAccessIssuer: Config.String("CF_ACCESS_ISSUER"),
  cfAccessAud: Config.String("CF_ACCESS_AUD"),
  cfAccessEmail: Config.String("CF_ACCESS_EMAIL"),
  homeDir: Config.String("HOME").pipe(Config.withDefault(process.cwd())),
  xdgStateHome: Config.option(Config.String("XDG_STATE_HOME")),
  logDirOverride: Config.option(Config.String("REMOTEBOX_LOG_DIR")),
  defaultWaitMs: Config.Int("REMOTEBOX_DEFAULT_WAIT_MS").pipe(
    Config.withDefault(15_000),
  ),
  maxWaitMs: Config.Int("REMOTEBOX_MAX_WAIT_MS").pipe(
    Config.withDefault(60_000),
  ),
  maxOutputBytes: Config.Int("REMOTEBOX_MAX_OUTPUT_BYTES").pipe(
    Config.withDefault(32_768),
  ),
  maxLogBytes: Config.Int("REMOTEBOX_MAX_LOG_BYTES").pipe(
    Config.withDefault(5 * 1024 * 1024),
  ),
  maxJobs: Config.Int("REMOTEBOX_MAX_JOBS").pipe(Config.withDefault(100)),
  maxMediaBytes: Config.Int("REMOTEBOX_MAX_MEDIA_BYTES").pipe(
    Config.withDefault(10 * 1024 * 1024),
  ),
  maxDownloadBytes: Config.Int("REMOTEBOX_MAX_DOWNLOAD_BYTES").pipe(
    Config.withDefault(100 * 1024 * 1024),
  ),
  defaultDownloadTtlSeconds: Config.Int(
    "REMOTEBOX_DEFAULT_DOWNLOAD_TTL_SECONDS",
  ).pipe(Config.withDefault(60)),
  maxDownloadTtlSeconds: Config.Int(
    "REMOTEBOX_MAX_DOWNLOAD_TTL_SECONDS",
  ).pipe(Config.withDefault(300)),
  maxUploadBytes: Config.Int("REMOTEBOX_MAX_UPLOAD_BYTES").pipe(
    Config.withDefault(100 * 1024 * 1024),
  ),
  defaultUploadTtlSeconds: Config.Int(
    "REMOTEBOX_DEFAULT_UPLOAD_TTL_SECONDS",
  ).pipe(Config.withDefault(60)),
  maxUploadTtlSeconds: Config.Int("REMOTEBOX_MAX_UPLOAD_TTL_SECONDS").pipe(
    Config.withDefault(300),
  ),
});

export class DaemonConfig extends Context.Service<
  DaemonConfig,
  DaemonConfigShape
>()("@remotebox/daemon/DaemonConfig") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const cfg = yield* rawConfig;

      const stateBase = Option.getOrElse(cfg.xdgStateHome, () =>
        path.join(cfg.homeDir, ".local", "state"),
      );

      const logDir = Option.getOrElse(cfg.logDirOverride, () =>
        path.join(stateBase, "remotebox"),
      );

      return {
        host: cfg.host,
        port: cfg.port,
        socketPath: cfg.socketPath,
        publicUrl: Option.map(cfg.publicUrl, (url) => url.replace(/\/+$/, "")),
        nodeName: cfg.nodeName,
        cfAccessIssuer: cfg.cfAccessIssuer.replace(/\/+$/, ""),
        cfAccessAud: cfg.cfAccessAud
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
        cfAccessEmail: cfg.cfAccessEmail.toLowerCase(),
        defaultCwd: cfg.homeDir,
        logDir,
        defaultWaitMs: Math.min(cfg.defaultWaitMs, cfg.maxWaitMs),
        maxWaitMs: cfg.maxWaitMs,
        maxOutputBytes: cfg.maxOutputBytes,
        maxLogBytes: cfg.maxLogBytes,
        maxJobs: cfg.maxJobs,
        maxMediaBytes: cfg.maxMediaBytes,
        maxDownloadBytes: cfg.maxDownloadBytes,
        defaultDownloadTtlSeconds: Math.min(
          cfg.defaultDownloadTtlSeconds,
          cfg.maxDownloadTtlSeconds,
        ),
        maxDownloadTtlSeconds: cfg.maxDownloadTtlSeconds,
        maxUploadBytes: cfg.maxUploadBytes,
        defaultUploadTtlSeconds: Math.min(
          cfg.defaultUploadTtlSeconds,
          cfg.maxUploadTtlSeconds,
        ),
        maxUploadTtlSeconds: cfg.maxUploadTtlSeconds,
      } satisfies DaemonConfigShape;
    }),
  );
}
