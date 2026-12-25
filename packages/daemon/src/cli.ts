import { hostname } from "node:os";
import * as BunHttpClient from "@effect/platform-bun/BunHttpClient";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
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
import { socketPathConfig } from "./config.ts";
import { DaemonLive } from "./daemon.ts";
import { version } from "../package.json";
import { EnrollFailed, enroll, leave } from "./enroll.ts";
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

function summaryLine(job: JobSummary): string {
  const outcome =
    job.status === "running"
      ? "running"
      : `exited ${job.signal ?? job.exitCode ?? "unknown"}`;
  return `${job.jobId}  ${outcome}  ${Duration.format(Duration.millis(job.durationMs))}`;
}

function firstLine(command: string): string {
  const line = command.trim().split("\n", 1)[0] ?? "";
  return line.length > 100 ? `${line.slice(0, 97)}...` : line;
}

const ttl = Flag.Int("ttl").pipe(
  Flag.withSchema(TtlSeconds),
  Flag.withMetavar("seconds"),
  Flag.withDescription(
    "Seconds until the link expires, 5 to 300 (default 60)",
  ),
  Flag.optional,
);

const ttlSeconds = (value: Option.Option<number>) =>
  Option.isSome(value) ? { ttlSeconds: value.value } : {};

const share = Command.make(
  "share",
  {
    file: Argument.String("file").pipe(
      Argument.withDescription("File to share, up to 100 MB"),
    ),
    ttl,
  },
  Effect.fn(function* ({ file, ttl }) {
    const path = yield* Path.Path;
    const link = yield* callDaemon((client) =>
      client.share({
        payload: { path: path.resolve(file), ...ttlSeconds(ttl) },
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
        payload: { path: path.resolve(file), overwrite, ...ttlSeconds(ttl) },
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

const jobs = Command.make(
  "jobs",
  {
    all: Flag.Boolean("all").pipe(
      Flag.withAlias("a"),
      Flag.withDescription("Include finished jobs"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn(function* ({ all }) {
    const list = yield* callDaemon((client) => client.jobs());
    const shown = list.jobs.filter((job) => all || job.status === "running");
    if (shown.length === 0) {
      yield* Console.error(all ? "No jobs" : "No running jobs");
      return;
    }
    yield* Console.log(
      shown
        .map((job) => `${summaryLine(job)}  ${firstLine(job.command)}`)
        .join("\n"),
    );
  }),
).pipe(
  Command.withShortDescription("List running jobs"),
  Command.withDescription(
    "List running jobs, newest first: id, state, run time and command. The daemon remembers the last 100 jobs and forgets them when it restarts.",
  ),
  Command.withExamples([
    { command: "remotebox jobs", description: "What is running now" },
    { command: "remotebox jobs --all", description: "Finished jobs too" },
  ]),
);

const jobId = Argument.String("id").pipe(
  Argument.withDescription("The jobId from exec, or an id from remotebox jobs"),
  Argument.withSchema(JobId),
);

const actOnJob = Effect.fn("actOnJob")(function* (
  id: JobId,
  payload: JobActionRequest,
) {
  const snapshot = yield* callDaemon((client) =>
    client.job({ params: { jobId: id }, payload }),
  );
  yield* Console.error(`${summaryLine(snapshot)}  ${snapshot.logPath}`);
  return snapshot;
});

const jobTail = Command.make(
  "tail",
  {
    id: jobId,
    bytes: Flag.Int("bytes").pipe(
      Flag.withSchema(Schema.Int.check(Schema.isGreaterThan(0))),
      Flag.withMetavar("count"),
      Flag.withDescription(
        "Print only the last this many bytes (default: all that is kept, 32 KB)",
      ),
      Flag.optional,
    ),
  },
  Effect.fn(function* ({ id, bytes }) {
    const snapshot = yield* actOnJob(id, {
      action: "tail",
      ...(Option.isSome(bytes) ? { maxBytes: bytes.value } : {}),
    });
    if (snapshot.truncated) {
      yield* Console.error("Earlier output is in the log file.");
    }
    yield* Console.log(snapshot.output);
  }),
).pipe(
  Command.withShortDescription("Print a job's latest output"),
  Command.withDescription(
    "Print a job's latest output, stdout and stderr together. It returns at once and doesn't follow. The log file, whose path goes to stderr, holds the first 5 MB.",
  ),
  Command.withExamples([
    { command: "remotebox job tail <id>", description: "Output so far" },
    {
      command: "remotebox job tail <id> --bytes 2000",
      description: "Just the end",
    },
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
  Effect.asVoid(actOnJob(id, { action: "eof" })),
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
      Flag.withDescription("Signal to send first (default SIGTERM)"),
      Flag.withDefault("SIGTERM"),
    ),
  },
  ({ id, signal }) => Effect.asVoid(actOnJob(id, { action: "kill", signal })),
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

const job = Command.make("job", { id: jobId }, ({ id }) =>
  Effect.asVoid(actOnJob(id, { action: "status" })),
).pipe(
  Command.withShortDescription("Check, read, write to or stop a job"),
  Command.withDescription(
    "Show a job's state, or act on it with a subcommand. Every exec command is a job, and one that outlives exec's waitMs keeps running in the background.",
  ),
  Command.withExamples([
    { command: "remotebox job <id>", description: "Is it still running?" },
    { command: "remotebox job tail <id>", description: "Output so far" },
    { command: "remotebox job kill <id>", description: "Stop it" },
  ]),
  Command.withSubcommands([jobTail, jobInput, jobEof, jobKill]),
);

const enrollFlags = {
  name: Flag.String("name").pipe(
    Flag.withDescription("Name for this machine (default: its hostname)"),
    Flag.optional,
  ),
  url: Flag.String("url").pipe(
    Flag.withDescription(
      "Your router, such as https://remotebox.example.com. Only needed the first time",
    ),
    Flag.optional,
  ),
};

const enrollAndSave = Effect.fn("enrollAndSave")(function* (flags: {
  readonly name: Option.Option<string>;
  readonly url: Option.Option<string>;
}) {
  const saved = yield* loadNodeConfig();
  const url = Option.orElse(flags.url, () =>
    Option.map(saved, ({ publicUrl }) => publicUrl),
  );
  if (Option.isNone(url)) {
    return yield* new EnrollFailed({
      message:
        "Which router? Pass its address, such as --url https://remotebox.example.com",
    });
  }
  const name = Option.getOrElse(flags.name, () =>
    hostname().split(".", 1).join("").toLowerCase(),
  );
  const config = yield* enroll(url.value, name);
  const file = yield* saveNodeConfig(config);
  yield* Console.error(`Approved. Saved to ${file}`);
  return config;
});

const isRunning = callDaemon((client) => client.jobs()).pipe(
  Effect.as(true),
  Effect.orElseSucceed(() => false),
);

const login = Command.make("login", enrollFlags, (flags) =>
  Effect.gen(function* () {
    yield* enrollAndSave(flags);
    if (yield* isRunning) {
      yield* Console.error("Restart remotebox to use the new login.");
    }
  }),
).pipe(
  Command.withShortDescription("Add this machine, or add it again"),
  Command.withDescription(
    "Add this machine without starting it. Prints a link to approve in a browser. Using a name that is taken replaces the machine that has it.",
  ),
  Command.withExamples([
    {
      command: "remotebox login --url https://remotebox.example.com",
      description: "Add this machine to your router",
    },
    {
      command: "remotebox login --name desktop",
      description: "Add it again under another name",
    },
  ]),
);

const logout = Command.make(
  "logout",
  {},
  Effect.fn(function* () {
    const config = yield* loadNodeConfig();
    if (Option.isNone(config)) {
      yield* Console.error("This machine is not enrolled");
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
      yield* Console.log("Not enrolled. Run remotebox to add this machine.");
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
        "If this lasts, the machine may have been removed. Add it back with: remotebox login",
      );
    }
  }),
).pipe(Command.withShortDescription("Show whether this machine is connected"));

const run = Effect.fn("run")(function* (
  flags: Parameters<typeof enrollAndSave>[0],
) {
  if (yield* isRunning) {
    yield* Console.error(
      "remotebox is already running. See remotebox --help for what it can do.",
    );
    return;
  }
  const saved = yield* loadNodeConfig();
  const config = Option.isSome(saved)
    ? saved.value
    : yield* enrollAndSave(flags);
  yield* Effect.logInfo(`Starting as ${config.node}`);
  return yield* Layer.launch(
    DaemonLive.pipe(Layer.provide(Layer.succeed(NodeConfig, config))),
  );
});

const remotebox = Command.make("remotebox", enrollFlags, run).pipe(
  Command.withDescription(
    "Run this machine's side of Remotebox, adding the machine first if needed. The subcommands make one-time file links and handle background jobs. Each has its own --help with examples.",
  ),
  Command.withExamples([
    {
      command: "remotebox --url https://remotebox.example.com",
      description: "Add this machine to your router and connect it",
    },
    { command: "remotebox", description: "Connect it from then on" },
    {
      command: "remotebox share shot.png",
      description: "Get a file off this machine",
    },
    {
      command: "remotebox receive data.csv",
      description: "Put a file on this machine",
    },
    {
      command: "remotebox job tail <id>",
      description: "Read a background job's output",
    },
  ]),
  Command.withSubcommands([
    share,
    receive,
    jobs,
    job,
    login,
    logout,
    status,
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
