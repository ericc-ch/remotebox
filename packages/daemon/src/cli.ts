import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { socketPathConfig } from "./config.ts";
import { LocalApi } from "./local-api.ts";
import {
  type FileTooLarge,
  type InvalidRequest,
  type JobActionRequest,
  JobId,
  type JobNotFound,
  type JobSummary,
} from "./schema.ts";

const fail = (userMessage: string, cause: unknown = userMessage) =>
  new CliError.UserError({ cause, userMessage });

type LocalClient = HttpApiClient.ForApi<typeof LocalApi>["local"];
type DaemonError =
  | InvalidRequest
  | JobNotFound
  | FileTooLarge
  | { readonly _tag: string; readonly message: string };

function describeError(error: DaemonError, socketPath: string): string {
  if (error._tag === "JobNotFound" && "jobId" in error) {
    return `No job ${error.jobId}. List jobs with: remotebox jobs`;
  }
  if (error._tag === "FileTooLarge" && "maxBytes" in error) {
    return `${error.path} is ${error.bytes} bytes, over the ${error.maxBytes} byte limit`;
  }
  if (error._tag === "HttpClientError") {
    return `Cannot reach the Remotebox daemon at ${socketPath}: ${error.message}`;
  }
  return error.message;
}

const callDaemon = Effect.fn("callDaemon")(function* <A>(
  call: (client: LocalClient) => Effect.Effect<A, DaemonError>,
) {
  const socketPath = yield* socketPathConfig;
  const init: BunFetchRequestInit = { unix: socketPath };
  const { local } = yield* HttpApiClient.make(LocalApi, {
    baseUrl: "http://localhost",
  }).pipe(Effect.provide(FetchHttpClient.layer));

  return yield* call(local).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, init),
    Effect.mapError((error) => fail(describeError(error, socketPath), error)),
  );
});

const secondsLeft = (expiresAt: number) =>
  Effect.map(Clock.currentTimeMillis, (now) =>
    Math.max(0, Math.round((expiresAt - now) / 1000)),
  );

function summaryLine(job: JobSummary): string {
  const outcome =
    job.status === "running"
      ? "running"
      : `exited ${job.signal ?? job.exitCode ?? "unknown"}`;
  return `${job.jobId}  ${outcome}  ${(job.durationMs / 1000).toFixed(1)}s`;
}

function firstLine(command: string): string {
  const line = command.trim().split("\n", 1)[0] ?? "";
  return line.length > 100 ? `${line.slice(0, 97)}...` : line;
}

const ttl = Flag.Int("ttl").pipe(
  Flag.withDescription("Seconds until the link expires, 5 to 300 (default 60)"),
  Flag.optional,
);

const ttlSeconds = (value: Option.Option<number>) =>
  Option.isSome(value) ? { ttlSeconds: value.value } : {};

// The URL goes to stdout alone, so url=$(remotebox share file) works.
const share = Command.make(
  "share",
  {
    file: Argument.String("file").pipe(
      Argument.withDescription("File to share"),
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
      `${link.path} (${link.mimeType}, ${link.bytes} bytes). Works once, expires in ${yield* secondsLeft(link.expiresAt)}s.`,
    );
  }),
).pipe(Command.withDescription("Print a one-time download link for a file"));

const receive = Command.make(
  "receive",
  {
    file: Argument.String("path").pipe(
      Argument.withDescription("Where to save the upload"),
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
      `Saves to ${link.path} (max ${link.maxBytes} bytes). Works once, expires in ${yield* secondsLeft(link.expiresAt)}s. Upload with: curl -T <file> <url>`,
    );
  }),
).pipe(Command.withDescription("Print a one-time upload link for a path"));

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
).pipe(Command.withDescription("List running jobs"));

const job = Command.make(
  "job",
  {
    jobId: Argument.String("id").pipe(
      Argument.withDescription("Job id from exec or remotebox jobs"),
      Argument.withSchema(JobId),
    ),
    action: Argument.Literals("action", [
      "status",
      "tail",
      "input",
      "eof",
      "kill",
    ]).pipe(
      Argument.withDescription("What to do (default status)"),
      Argument.withDefault("status"),
    ),
    text: Argument.String("text").pipe(
      Argument.withDescription("Line to send, for input"),
      Argument.optional,
    ),
    bytes: Flag.Int("bytes").pipe(
      Flag.withDescription("How much output to print, for tail"),
      Flag.optional,
    ),
    signal: Flag.Literals("signal", ["SIGTERM", "SIGINT", "SIGKILL"]).pipe(
      Flag.withDescription("Signal to send, for kill"),
      Flag.withDefault("SIGTERM"),
    ),
    noNewline: Flag.Boolean("no-newline").pipe(
      Flag.withAlias("n"),
      Flag.withDescription("Send the text without a newline, for input"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn(function* ({ jobId, action, text, bytes, signal, noNewline }) {
    if (Option.isSome(text) && action !== "input") {
      return yield* fail(`Unexpected text after ${action}`);
    }

    let payload: JobActionRequest;
    switch (action) {
      case "status":
      case "eof":
        payload = { action };
        break;
      case "tail":
        payload = Option.isSome(bytes)
          ? { action, maxBytes: bytes.value }
          : { action };
        break;
      case "input":
        if (Option.isNone(text)) {
          return yield* fail("Pass the text to send: remotebox job <id> input <text>");
        }
        payload = {
          action: "stdin",
          input: noNewline ? text.value : `${text.value}\n`,
        };
        break;
      case "kill":
        payload = { action, signal };
        break;
    }

    const snapshot = yield* callDaemon((client) =>
      client.job({ params: { jobId }, payload }),
    );
    yield* Console.error(`${summaryLine(snapshot)}  ${snapshot.logPath}`);
    if (action !== "tail") return;
    if (snapshot.truncated) {
      yield* Console.error("Earlier output is in the log file.");
    }
    yield* Console.log(snapshot.output);
  }),
).pipe(
  Command.withDescription("Check, read, write to or stop a job started by exec"),
);

const remotebox = Command.make("remotebox").pipe(
  Command.withDescription("Files and background jobs on this machine"),
  Command.withSubcommands([share, receive, jobs, job]),
);

Command.run(remotebox, { version: "0.1.0" }).pipe(
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
