import * as Config from "effect/Config";
import * as Context from "effect/Context";
import type * as Option from "effect/Option";

/** Path of the user-only socket between the daemon and the other commands. */
export const socketPathConfig = Config.String("REMOTEBOX_SOCKET").pipe(
  Config.orElse(() =>
    Config.String("XDG_RUNTIME_DIR").pipe(
      Config.withDefault(`/run/user/${process.getuid?.() ?? 0}`),
      Config.map((runtimeDir) => `${runtimeDir}/remotebox/daemon.sock`),
    ),
  ),
);

/** What `remotebox daemon` was started with. */
export class DaemonConfig extends Context.Service<
  DaemonConfig,
  {
    readonly socketPath: string;
    readonly home: string;
    readonly logDir: string;
    /** None to download it. */
    readonly cloudflared: Option.Option<string>;
    readonly metricsPort: number;
    readonly maxJobs: number;
    readonly maxOutputBytes: number;
    readonly maxLogBytes: number;
    readonly maxFileBytes: number;
  }
>()("@remotebox/daemon/DaemonConfig") {}
