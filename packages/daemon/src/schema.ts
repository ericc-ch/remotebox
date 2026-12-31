import * as os from "node:os";
import * as CliError from "effect/cli/CliError";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

export const JobId = Schema.NonEmptyString.pipe(Schema.brand("JobId"));
export type JobId = typeof JobId.Type;

export const KillSignal = Schema.Literals(["SIGTERM", "SIGKILL", "SIGINT"]);
export type KillSignal = typeof KillSignal.Type;

/** Refuses a number that was meant as seconds. */
const MIN_TIMEOUT_MS = 1_000;
/** Cloudflare gives up on a request that stays silent much longer. */
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;

const expandHome = (cwd: string) =>
  cwd === "~" || cwd.startsWith("~/")
    ? `${os.homedir()}${cwd.slice(1)}`
    : cwd;

const Cwd = Schema.String.pipe(
  Schema.decode({
    decode: SchemaGetter.transform(expandHome),
    encode: SchemaGetter.passthrough(),
  }),
  Schema.check(
    Schema.isStartingWith("/", { message: "cwd must be an absolute path" }),
  ),
  Schema.withDecodingDefaultKey(Effect.sync(() => os.homedir())),
);

const OnTimeout = Schema.Literals(["kill", "keep_running"]);

const TimeoutMs = Schema.Int.pipe(
  Schema.decode({
    decode: SchemaGetter.transform((ms) =>
      Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, ms)),
    ),
    encode: SchemaGetter.passthrough(),
  }),
  Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_TIMEOUT_MS)),
);

const ExecFields = {
  command: Schema.NonEmptyString,
  cwd: Cwd,
  interactive: Schema.optional(Schema.Boolean),
};

export const ForegroundRequest = Schema.Struct({
  ...ExecFields,
  mode: Schema.Literal("foreground").pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("foreground")),
  ),
  timeoutMs: TimeoutMs,
  onTimeout: OnTimeout.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("kill")),
  ),
});

/** Has no timeout; a timeout or onTimeout sent anyway is accepted and ignored. */
export const BackgroundRequest = Schema.Struct({
  ...ExecFields,
  mode: Schema.Literal("background"),
  timeoutMs: Schema.optional(Schema.Unknown),
  onTimeout: Schema.optional(Schema.Unknown),
});

export const ExecRequest = Schema.Union([ForegroundRequest, BackgroundRequest]);
export type ExecRequest = typeof ExecRequest.Type;

export const JobSummary = Schema.Struct({
  jobId: JobId,
  pid: Schema.Int,
  command: Schema.String,
  cwd: Schema.String,
  status: Schema.Literals(["running", "exited"]),
  exitCode: Schema.optional(Schema.Int),
  signal: Schema.optional(Schema.String),
  logPath: Schema.String,
  startedAt: Schema.Int,
  durationMs: Schema.Int,
});
export type JobSummary = typeof JobSummary.Type;

export const JobSnapshot = Schema.Struct({
  ...JobSummary.fields,
  output: Schema.String,
  truncated: Schema.Boolean,
});
export type JobSnapshot = typeof JobSnapshot.Type;

export const ExecResponse = Schema.Struct({
  ...JobSnapshot.fields,
  /** Whether `timeoutMs` ran out, so `onTimeout` applied. */
  timedOut: Schema.Boolean,
});
export type ExecResponse = typeof ExecResponse.Type;

export const JobActionRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("status"),
  }),
  Schema.Struct({
    action: Schema.Literal("stdin"),
    input: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literal("eof"),
  }),
  Schema.Struct({
    action: Schema.Literal("kill"),
    signal: KillSignal,
  }),
]);
export type JobActionRequest = typeof JobActionRequest.Type;

export const JobListResponse = Schema.Struct({
  jobs: Schema.Array(JobSummary),
});
export type JobListResponse = typeof JobListResponse.Type;

export const TtlSeconds = Schema.Int.check(
  Schema.isBetween({ minimum: 5, maximum: 300 }),
);

export const ShareRequest = Schema.Struct({
  path: Schema.NonEmptyString,
  ttlSeconds: TtlSeconds,
});
export type ShareRequest = typeof ShareRequest.Type;

export const ReceiveRequest = Schema.Struct({
  path: Schema.NonEmptyString,
  ttlSeconds: TtlSeconds,
  overwrite: Schema.Boolean,
});
export type ReceiveRequest = typeof ReceiveRequest.Type;

export const ShareResponse = Schema.Struct({
  url: Schema.String,
  path: Schema.String,
  mimeType: Schema.String,
  bytes: Schema.Int,
  ttlSeconds: Schema.Int,
});
export type ShareResponse = typeof ShareResponse.Type;

export const ReceiveResponse = Schema.Struct({
  url: Schema.String,
  path: Schema.String,
  maxBytes: Schema.Int,
  ttlSeconds: Schema.Int,
});
export type ReceiveResponse = typeof ReceiveResponse.Type;

export const UploadCompletedResponse = Schema.Struct({
  ok: Schema.Literal(true),
  path: Schema.String,
  filename: Schema.String,
  bytes: Schema.Int,
});
export type UploadCompletedResponse = typeof UploadCompletedResponse.Type;

export const StatusResponse = Schema.Struct({
  node: Schema.String,
  publicUrl: Schema.String,
  connected: Schema.Boolean,
});
export type StatusResponse = typeof StatusResponse.Type;

export class JobNotFound extends Schema.TaggedError<JobNotFound, { readonly brand: unique symbol }>()(
  "JobNotFound",
  {
    jobId: Schema.String,
  },
  { httpApiStatus: 404 },
) {
  override get [CliError.userMessage]() {
    return this.message;
  }

  override get message() {
    return `No job ${this.jobId}. List jobs with: remotebox job list`;
  }
}

export class InvalidRequest extends Schema.TaggedError<InvalidRequest, { readonly brand: unique symbol }>()(
  "InvalidRequest",
  {
    message: Schema.String,
  },
  { httpApiStatus: 400 },
) {
  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class FileTooLarge extends Schema.TaggedError<FileTooLarge, { readonly brand: unique symbol }>()(
  "FileTooLarge",
  {
    path: Schema.String,
    bytes: Schema.Int,
    maxBytes: Schema.Int,
  },
  { httpApiStatus: 413 },
) {
  override get [CliError.userMessage]() {
    return this.message;
  }

  override get message() {
    return `${this.path} is ${this.bytes} bytes, over the ${this.maxBytes} byte limit`;
  }
}

export class ExecutionFailed extends Schema.TaggedError<ExecutionFailed, { readonly brand: unique symbol }>()(
  "ExecutionFailed",
  {
    message: Schema.String,
  },
  { httpApiStatus: 500 },
) {}
