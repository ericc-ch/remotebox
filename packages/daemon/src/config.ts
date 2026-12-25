import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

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
  publicUrl: Config.option(Config.URL("REMOTEBOX_PUBLIC_URL")),
  nodeName: Config.option(Config.NonEmptyString("REMOTEBOX_NODE")),
  cfAccessIssuer: Config.String("CF_ACCESS_ISSUER"),
  cfAccessAud: Config.Array(Schema.Trim, "CF_ACCESS_AUD"),
  cfAccessEmail: Config.String("CF_ACCESS_EMAIL"),
  homeDir: Config.String("HOME").pipe(Config.withDefault(process.cwd())),
  xdgStateHome: Config.option(Config.String("XDG_STATE_HOME")),
  logDir: Config.option(Config.String("REMOTEBOX_LOG_DIR")),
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

export class DaemonConfig extends Context.Service<DaemonConfig>()(
  "@remotebox/daemon/DaemonConfig",
  {
    make: Effect.gen(function* () {
      const path = yield* Path.Path;
      const { homeDir, logDir, xdgStateHome, ...config } = yield* rawConfig;
      const stateHome = Option.getOrElse(xdgStateHome, () =>
        path.join(homeDir, ".local", "state"),
      );
      return {
        ...config,
        cfAccessIssuer: config.cfAccessIssuer.replace(/\/+$/, ""),
        cfAccessEmail: config.cfAccessEmail.toLowerCase(),
        defaultCwd: homeDir,
        logDir: Option.getOrElse(logDir, () =>
          path.join(stateHome, "remotebox"),
        ),
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
