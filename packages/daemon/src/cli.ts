import * as BunHttpClient from "@effect/platform-bun/BunHttpClient";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Port } from "@remotebox/protocol/enroll";
import * as ByteSize from "effect/ByteSize";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Schema from "effect/Schema";
import { DaemonConfig, socketPathConfig } from "./config.ts";
import { DaemonLive } from "./daemon.ts";
import { version } from "../package.json";
import { enroll, leave } from "./enroll.ts";
import { LocalApi } from "./local-api.ts";
import {
  loadNodeConfig,
  NodeConfig,
  removeNodeConfig,
  saveNodeConfig,
} from "./node-config.ts";
import {
  type JobActionRequest,
  JobId,
  type JobSummary,
  TtlSeconds,
} from "./schema.ts";

type LocalClient = HttpApiClient.ForApi<typeof LocalApi>["local"];

const callDaemon = Effect.fn("callDaemon")(function* <A>(
  call: (
    client: LocalClient,
  ) => Effect.Effect<A, { readonly _tag: string; readonly message: string }>,
) {
  const socketPath = yield* socketPathConfig;
  const { local } = yield* HttpApiClient.make(LocalApi, {
    baseUrl: "http://localhost",
  }).pipe(Effect.provide(BunHttpClient.layerOptions({ unix: socketPath })));

  return yield* call(local).pipe(
    Effect.mapError((cause) =>
      cause._tag === "HttpClientError"
        ? new CliError.UserError({
            cause,
            userMessage: `Cannot reach the Remotebox daemon at ${socketPath}: ${cause.message}`,
          })
        : new CliError.UserError({ cause }),
    ),
  );
});

function describeJob(job: JobSummary): string {
  const outcome =
    job.status === "running"
      ? "running"
      : `exited ${job.signal ?? job.exitCode ?? "unknown"}`;
  return `${job.jobId}  ${outcome}  ${Duration.format(Duration.millis(job.durationMs))}  ${job.logPath}  ${firstLine(job.command)}`;
}

function firstLine(command: string): string {
  const line = command.trim().split("\n", 1)[0] ?? "";
  return line.length > 100 ? `${line.slice(0, 97)}...` : line;
}

const ttl = Flag.Int("ttl").pipe(
  Flag.withSchema(TtlSeconds),
  Flag.withMetavar("seconds"),
  Flag.withDescription(
    "Seconds until the link expires, 5 to 300 (default: 60)",
  ),
  Flag.withDefault(60),
);

const share = Command.make(
  "share",
  {
    file: Argument.String("file").pipe(
      Argument.withDescription("File to share. The daemon's --max-file-bytes limits its size"),
    ),
    ttl,
  },
  Effect.fn(function* ({ file, ttl }) {
    const path = yield* Path.Path;
    const link = yield* callDaemon((client) =>
      client.share({
        payload: { path: path.resolve(file), ttlSeconds: ttl },
      }),
    );
    yield* Console.log(link.url);
    yield* Console.error(
      `${link.path} (${link.mimeType}, ${ByteSize.format(ByteSize.bytes(link.bytes))}). Works once, expires in ${link.ttlSeconds}s.`,
    );
  }),
).pipe(
  Command.withShortDescription("Print a one-time download link for a file"),
  Command.withDescription(
    "Print a one-time download link for a file. The link goes to stdout and the details to stderr. It stops working after the first download or when it expires. Hidden files and system folders are refused, so copy such a file somewhere visible first.",
  ),
  Command.withExamples([
    { command: "remotebox share shot.png", description: "Share an image" },
    {
      command: "remotebox share build.zip --ttl 300",
      description: "Give a slow download more time to start",
    },
    {
      command: "curl -o shot.png <url>",
      description: "Fetch it, from the other machine",
    },
  ]),
);

const receive = Command.make(
  "receive",
  {
    file: Argument.String("path").pipe(
      Argument.withDescription(
        "File name to save as. Its folder must exist",
      ),
    ),
    overwrite: Flag.Boolean("overwrite").pipe(
      Flag.withDescription("Replace the file if it exists"),
      Flag.withDefault(false),
    ),
    ttl,
  },
  Effect.fn(function* ({ file, overwrite, ttl }) {
    const path = yield* Path.Path;
    const link = yield* callDaemon((client) =>
      client.receive({
        payload: { path: path.resolve(file), overwrite, ttlSeconds: ttl },
      }),
    );
    yield* Console.log(link.url);
    yield* Console.error(
      `Saves to ${link.path} (max ${ByteSize.format(ByteSize.bytes(link.maxBytes))}). Works once, expires in ${link.ttlSeconds}s. Upload with: curl -T <file> <url>`,
    );
  }),
).pipe(
  Command.withShortDescription("Print a one-time upload link for a path"),
  Command.withDescription(
    "Print a one-time upload link that saves to a path on this machine. The link goes to stdout and the details to stderr. An existing file is kept unless you pass --overwrite. Hidden files and system folders are refused.",
  ),
  Command.withExamples([
    {
      command: "remotebox receive ~/Downloads/data.csv",
      description: "Accept a new file",
    },
    {
      command: "remotebox receive notes.md --overwrite",
      description: "Replace a file",
    },
    {
      command: "curl -T data.csv <url>",
      description: "Send it, from the other machine",
    },
  ]),
);

const jobList = Command.make(
  "list",
  {
    running: Flag.Boolean("running").pipe(
      Flag.withDescription("Leave out finished jobs"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn(function* ({ running }) {
    const { jobs } = yield* callDaemon((client) => client.jobs());
    const shown = jobs.filter((job) => !running || job.status === "running");
    if (shown.length === 0) {
      yield* Console.error(running ? "No running jobs" : "No jobs");
      return;
    }
    yield* Console.log(shown.map(describeJob).join("\n"));
  }),
).pipe(
  Command.withShortDescription("List jobs, newest first"),
  Command.withDescription(
    "List jobs, newest first: id, state, run time, log file and command. The daemon forgets them when it restarts, and the oldest finished ones past --max-jobs.",
  ),
  Command.withExamples([
    { command: "remotebox job list", description: "Finished jobs too" },
    { command: "remotebox job list --running", description: "Only running ones" },
  ]),
);

const jobId = Argument.String("id").pipe(
  Argument.withDescription(
    "The jobId from exec, or an id from remotebox job list",
  ),
  Argument.withSchema(JobId),
);

const actOnJob = Effect.fn("actOnJob")(function* (
  id: JobId,
  payload: JobActionRequest,
) {
  const job = yield* callDaemon((client) =>
    client.job({ params: { jobId: id }, payload }),
  );
  yield* Console.log(describeJob(job));
});

const jobStatus = Command.make("status", { id: jobId }, ({ id }) =>
  actOnJob(id, { action: "status" }),
).pipe(
  Command.withShortDescription("Show a job's state"),
  Command.withDescription(
    "Show a job's state, run time, log file and command. Read its output from the log file.",
  ),
  Command.withExamples([
    { command: "remotebox job status <id>", description: "Is it still running?" },
  ]),
);

const jobInput = Command.make(
  "input",
  {
    id: jobId,
    text: Argument.String("text").pipe(
      Argument.withDescription("Text to send, quoted if it has spaces"),
    ),
    newline: Flag.Boolean("newline").pipe(
      Flag.withDescription(
        "End the text with a newline (default). --no-newline leaves it out",
      ),
      Flag.withDefault(true),
    ),
  },
  Effect.fn(function* ({ id, text, newline }) {
    yield* actOnJob(id, {
      action: "stdin",
      input: newline ? `${text}\n` : text,
    });
  }),
).pipe(
  Command.withShortDescription("Send a line to a job's stdin"),
  Command.withDescription(
    "Send a line to a job's stdin. The job must have been started with interactive: true.",
  ),
  Command.withExamples([
    { command: "remotebox job input <id> yes", description: "Answer a prompt" },
    {
      command: "remotebox job input <id> q --no-newline",
      description: "Send one key",
    },
  ]),
);

const jobEof = Command.make("eof", { id: jobId }, ({ id }) =>
  actOnJob(id, { action: "eof" }),
).pipe(
  Command.withShortDescription("Close a job's stdin"),
  Command.withDescription(
    "Close a job's stdin, like Ctrl+D. Programs that read until the end of input finish after this.",
  ),
  Command.withExamples([
    { command: "remotebox job eof <id>", description: "No more input" },
  ]),
);

const jobKill = Command.make(
  "kill",
  {
    id: jobId,
    signal: Flag.Literals("signal", ["SIGTERM", "SIGINT", "SIGKILL"]).pipe(
      Flag.withDescription("Signal to send first (default: SIGTERM)"),
      Flag.withDefault("SIGTERM"),
    ),
  },
  ({ id, signal }) => actOnJob(id, { action: "kill", signal }),
).pipe(
  Command.withShortDescription("Stop a job"),
  Command.withDescription(
    "Stop a job and the processes it started, and wait until it ends. A job still running after 5 seconds gets SIGKILL.",
  ),
  Command.withExamples([
    { command: "remotebox job kill <id>", description: "Stop a server" },
    {
      command: "remotebox job kill <id> --signal SIGINT",
      description: "Stop it like Ctrl+C",
    },
  ]),
);

const job = Command.make("job").pipe(
  Command.withShortDescription("List, check, write to or stop jobs"),
  Command.withDescription(
    "Every command an agent runs through shell.exec is a job. One in the background, or that outlives its timeoutMs with onTimeout keep_running, carries on here. Its output is in its log file, so read that with tail, grep or cat.",
  ),
  Command.withSubcommands([jobList, jobStatus, jobInput, jobEof, jobKill]),
);

const isRunning = callDaemon((client) => client.status()).pipe(
  Effect.as(true),
  Effect.orElseSucceed(() => false),
);

const login = Command.make(
  "login",
  {
    url: Flag.String("url").pipe(
      Flag.withDescription("Your router, such as https://remotebox.example.com"),
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription(
        "What agents call this machine: lowercase letters, digits and dashes",
      ),
    ),
    port: Flag.Int("port").pipe(
      Flag.withSchema(Port),
      Flag.withDescription(
        "Local port for the daemon, where the tunnel will lead (default: 4891)",
      ),
      Flag.withDefault(4891),
    ),
  },
  Effect.fn(function* ({ url, name, port }) {
    const saved = yield* loadNodeConfig();
    if (Option.isSome(saved)) {
      return yield* new CliError.UserError({
        cause: "AlreadyAdded",
        userMessage: `This machine is already added as "${saved.value.node}". Remove it first with: remotebox logout`,
      });
    }
    const config = yield* enroll(url, { node: name, port });
    const file = yield* saveNodeConfig(config);
    yield* Console.error(
      `Approved. Saved to ${file}\nConnect it with: remotebox daemon`,
    );
  }),
).pipe(
  Command.withShortDescription("Add this machine to your router"),
  Command.withDescription(
    "Add this machine to your router. Prints a link to approve in a browser, and saves the login once you do. It doesn't connect the machine: remotebox daemon does. A name that is taken moves to this machine, which the approval page warns about.",
  ),
  Command.withExamples([
    {
      command:
        "remotebox login --url https://remotebox.example.com --name desktop",
      description: "Add this machine as desktop",
    },
  ]),
);

const logout = Command.make(
  "logout",
  {},
  Effect.fn(function* () {
    const config = yield* loadNodeConfig();
    if (Option.isNone(config)) {
      yield* Console.error("This machine is not added");
      return;
    }
    const removed = yield* leave(config.value);
    yield* removeNodeConfig();
    yield* Console.error(
      removed
        ? `Removed ${config.value.node}. Stop remotebox if it is still running.`
        : `The router had already dropped this machine. Deleted its login.`,
    );
  }),
).pipe(
  Command.withShortDescription("Remove this machine"),
  Command.withDescription(
    "Remove this machine from the router and delete its login. Its tunnel stops working at once.",
  ),
);

const status = Command.make(
  "status",
  {},
  Effect.fn(function* () {
    if (Option.isNone(yield* loadNodeConfig())) {
      yield* Console.log(
        "Not added. Add this machine with: remotebox login",
      );
      return;
    }
    const { node, publicUrl, connected } = yield* callDaemon((client) =>
      client.status(),
    );
    yield* Console.log(
      `${node}  ${connected ? "connected" : "not connected"}  ${publicUrl}`,
    );
    if (!connected) {
      yield* Console.error(
        "If this lasts, the machine may have been removed. Add it back with: remotebox logout, then remotebox login",
      );
    }
  }),
).pipe(Command.withShortDescription("Show whether this machine is connected"));

const count = (name: string, fallback: number, description: string) =>
  Flag.Int(name).pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThan(0))),
    Flag.withDescription(`${description} (default: ${fallback})`),
    Flag.withDefault(fallback),
  );

const daemon = Command.make(
  "daemon",
  {
    cloudflared: Flag.File("cloudflared", { mustExist: true }).pipe(
      Flag.withDescription("Path of the cloudflared to run"),
      Flag.optional,
    ),
    downloadCloudflared: Flag.Boolean("download-cloudflared").pipe(
      Flag.withDescription(
        "Download a pinned cloudflared into ~/.local/share/remotebox the first time, and run that",
      ),
      Flag.withDefault(false),
    ),
    logDir: Flag.Directory("log-dir").pipe(
      Flag.withDescription(
        "Folder for the jobs' log files (default: ~/.local/state/remotebox)",
      ),
      Flag.optional,
    ),
    metricsPort: Flag.Int("metrics-port").pipe(
      Flag.withSchema(Port),
      Flag.withDescription(
        "Local port cloudflared reports its state on (default: 4892)",
      ),
      Flag.withDefault(4892),
    ),
    maxJobs: count(
      "max-jobs",
      100,
      "Jobs to remember. Past this, the oldest finished ones are forgotten and their logs deleted",
    ),
    maxOutputBytes: count(
      "max-output-bytes",
      32_768,
      "How much of the end of a command's output exec returns",
    ),
    maxLogBytes: count(
      "max-log-bytes",
      10 * 1024 * 1024,
      "Size at which a job's log moves to <log>.1, replacing the one there, and starts over",
    ),
    maxFileBytes: count(
      "max-file-bytes",
      100 * 1024 * 1024,
      "Largest file share and receive accept",
    ),
  },
  Effect.fn(function* ({ downloadCloudflared: _, logDir, ...limits }) {
    const node = yield* loadNodeConfig();
    if (Option.isNone(node)) {
      return yield* new CliError.UserError({
        cause: "NotAdded",
        userMessage:
          "This machine is not added yet. Add it with: remotebox login --url <router> --name <name>",
      });
    }
    if (yield* isRunning) {
      return yield* new CliError.UserError({
        cause: "AlreadyRunning",
        userMessage: "The daemon is already running. See: remotebox status",
      });
    }
    const directories = yield* UserDirectories.UserDirectories;
    const config = {
      ...limits,
      socketPath: yield* socketPathConfig,
      home: yield* directories.home,
      logDir: Option.isSome(logDir)
        ? logDir.value
        : yield* directories.state("remotebox"),
    };
    yield* Effect.logInfo(`Starting remotebox ${version} as ${node.value.node}`, config);
    return yield* Layer.launch(
      DaemonLive.pipe(
        Layer.provide(Layer.succeed(DaemonConfig, config)),
        Layer.provide(Layer.succeed(NodeConfig, node.value)),
      ),
    );
  }),
).pipe(
  Command.validate(({ cloudflared, downloadCloudflared }) =>
    Option.isSome(cloudflared) === downloadCloudflared
      ? Effect.fail(
          new CliError.ValidationError({
            message:
              "Say where cloudflared comes from: either --cloudflared <path> or --download-cloudflared",
          }),
        )
      : Effect.void,
  ),
  Command.withShortDescription("Connect this machine and run its jobs"),
  Command.withDescription(
    "Connect this machine and run the commands agents send. Runs in the foreground until stopped, and stopping it stops its jobs. Add the machine first with remotebox login.",
  ),
  Command.withExamples([
    {
      command: 'remotebox daemon --cloudflared "$(command -v cloudflared)"',
      description: "Use the installed cloudflared",
    },
    {
      command: "remotebox daemon --download-cloudflared",
      description: "Let it fetch its own",
    },
  ]),
);

const remotebox = Command.make("remotebox").pipe(
  Command.withDescription(
    "Give your cloud agents a shell on this machine. Each command has its own --help with examples.",
  ),
  Command.withExamples([
    {
      command:
        "remotebox login --url https://remotebox.example.com --name desktop",
      description: "Add this machine, once",
    },
    {
      command: "remotebox daemon --download-cloudflared",
      description: "Connect it",
    },
    {
      command: "remotebox share shot.png",
      description: "Get a file off this machine",
    },
    {
      command: "remotebox receive data.csv",
      description: "Put a file on this machine",
    },
    {
      command: "remotebox job list --running",
      description: "See what is running",
    },
  ]),
  Command.withSubcommands([
    login,
    logout,
    status,
    daemon,
    share,
    receive,
    job,
  ]),
);

Command.run(remotebox, { version }).pipe(
  Effect.provide([
    BunServices.layer,
    FetchHttpClient.layer,
    UserDirectories.layer,
  ]),
  BunRuntime.runMain,
);
