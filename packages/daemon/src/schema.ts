import * as Schema from "effect/Schema";

export const JobId = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1)),
  Schema.brand("JobId"),
);
export type JobId = typeof JobId.Type;

export const KillSignal = Schema.Literals(["SIGTERM", "SIGKILL", "SIGINT"]);
export type KillSignal = typeof KillSignal.Type;

export const ExecRequest = Schema.Struct({
  command: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  cwd: Schema.optional(Schema.String.pipe(Schema.check(Schema.isMinLength(1)))),
  waitMs: Schema.optional(
    Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
  background: Schema.optional(Schema.Boolean),
  interactive: Schema.optional(Schema.Boolean),
});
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

export const JobActionRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("status"),
  }),
  Schema.Struct({
    action: Schema.Literal("tail"),
    maxBytes: Schema.optional(
      Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
    ),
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
    signal: Schema.optional(KillSignal),
  }),
]);
export type JobActionRequest = typeof JobActionRequest.Type;

export const JobListResponse = Schema.Struct({
  jobs: Schema.Array(JobSummary),
});
export type JobListResponse = typeof JobListResponse.Type;

export const ReadMediaRequest = Schema.Struct({
  path: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
});
export type ReadMediaRequest = typeof ReadMediaRequest.Type;

export const ReadMediaResponse = Schema.Struct({
  path: Schema.String,
  mimeType: Schema.String,
  bytes: Schema.Int,
  data: Schema.String,
});
export type ReadMediaResponse = typeof ReadMediaResponse.Type;

export const MintDownloadRequest = Schema.Struct({
  path: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  ttlSeconds: Schema.optional(
    Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(5))),
  ),
});
export type MintDownloadRequest = typeof MintDownloadRequest.Type;

export const MintDownloadResponse = Schema.Struct({
  token: Schema.String,
  path: Schema.String,
  filename: Schema.String,
  mimeType: Schema.String,
  bytes: Schema.Int,
  expiresAt: Schema.Int,
});
export type MintDownloadResponse = typeof MintDownloadResponse.Type;

export const MintUploadRequest = Schema.Struct({
  path: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  ttlSeconds: Schema.optional(
    Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(5))),
  ),
  overwrite: Schema.optional(Schema.Boolean),
});
export type MintUploadRequest = typeof MintUploadRequest.Type;

export const MintUploadResponse = Schema.Struct({
  token: Schema.String,
  path: Schema.String,
  filename: Schema.String,
  maxBytes: Schema.Int,
  overwrite: Schema.Boolean,
  expiresAt: Schema.Int,
});
export type MintUploadResponse = typeof MintUploadResponse.Type;

export const ShareResponse = Schema.Struct({
  url: Schema.String,
  path: Schema.String,
  mimeType: Schema.String,
  bytes: Schema.Int,
  expiresAt: Schema.Int,
});
export type ShareResponse = typeof ShareResponse.Type;

export const ReceiveResponse = Schema.Struct({
  url: Schema.String,
  path: Schema.String,
  maxBytes: Schema.Int,
  expiresAt: Schema.Int,
});
export type ReceiveResponse = typeof ReceiveResponse.Type;

export const UploadCompletedResponse = Schema.Struct({
  ok: Schema.Literal(true),
  path: Schema.String,
  filename: Schema.String,
  bytes: Schema.Int,
});
export type UploadCompletedResponse = typeof UploadCompletedResponse.Type;

export const HealthResponse = Schema.Struct({
  ok: Schema.Literal(true),
  uptimeMs: Schema.Int,
  activeJobs: Schema.Int,
});
export type HealthResponse = typeof HealthResponse.Type;

export class JobNotFound extends Schema.TaggedError<JobNotFound, { readonly brand: unique symbol }>()(
  "JobNotFound",
  {
    jobId: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class InvalidRequest extends Schema.TaggedError<InvalidRequest, { readonly brand: unique symbol }>()(
  "InvalidRequest",
  {
    message: Schema.String,
  },
  { httpApiStatus: 400 },
) {}

export class MediaTooLarge extends Schema.TaggedError<MediaTooLarge, { readonly brand: unique symbol }>()(
  "MediaTooLarge",
  {
    path: Schema.String,
    bytes: Schema.Int,
    maxBytes: Schema.Int,
  },
  { httpApiStatus: 413 },
) {}

export class FileTooLarge extends Schema.TaggedError<FileTooLarge, { readonly brand: unique symbol }>()(
  "FileTooLarge",
  {
    path: Schema.String,
    bytes: Schema.Int,
    maxBytes: Schema.Int,
  },
  { httpApiStatus: 413 },
) {}

export class ExecutionFailed extends Schema.TaggedError<ExecutionFailed, { readonly brand: unique symbol }>()(
  "ExecutionFailed",
  {
    message: Schema.String,
  },
  { httpApiStatus: 500 },
) {}
