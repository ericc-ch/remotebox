import * as Effect from "effect/Effect";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Layer from "effect/Layer";
import { AccessAuth } from "./auth.ts";
import { DownloadStore } from "./downloads.ts";
import { JobManager } from "./jobs.ts";
import { MediaReader } from "./media.ts";
import {
  ExecRequest,
  ExecutionFailed,
  FileTooLarge,
  HealthResponse,
  InvalidRequest,
  JobActionRequest,
  JobId,
  JobListResponse,
  JobNotFound,
  JobSnapshot,
  MediaTooLarge,
  MintDownloadRequest,
  MintDownloadResponse,
  MintUploadRequest,
  MintUploadResponse,
  ReadMediaRequest,
  ReadMediaResponse,
} from "./schema.ts";
import { UploadStore } from "./uploads.ts";

const ShellGroup = HttpApiGroup.make("shell")
  .add(
    HttpApiEndpoint.get("health", "/health", {
      success: HealthResponse,
    }),
    HttpApiEndpoint.post("exec", "/exec", {
      payload: ExecRequest,
      success: JobSnapshot,
      error: [InvalidRequest, ExecutionFailed],
    }),
    HttpApiEndpoint.get("listJobs", "/jobs", {
      success: JobListResponse,
    }),
    HttpApiEndpoint.post("jobAction", "/jobs/:jobId", {
      params: { jobId: JobId },
      payload: JobActionRequest,
      success: JobSnapshot,
      error: [JobNotFound, InvalidRequest, ExecutionFailed],
    }),
    HttpApiEndpoint.post("readMedia", "/media", {
      payload: ReadMediaRequest,
      success: ReadMediaResponse,
      error: [InvalidRequest, MediaTooLarge, ExecutionFailed],
    }),
    HttpApiEndpoint.post("mintDownload", "/downloads", {
      payload: MintDownloadRequest,
      success: MintDownloadResponse,
      error: [InvalidRequest, FileTooLarge, ExecutionFailed],
    }),
    HttpApiEndpoint.post("mintUpload", "/uploads", {
      payload: MintUploadRequest,
      success: MintUploadResponse,
      error: [InvalidRequest, ExecutionFailed],
    }),
  )
  .middleware(AccessAuth);

export const RemoteboxApi = HttpApi.make("remotebox").add(ShellGroup);

const ShellGroupLive = HttpApiBuilder.group(
  RemoteboxApi,
  "shell",
  (handlers) =>
    handlers
      .handle("health", () =>
        Effect.gen(function* () {
          const jobs = yield* JobManager;
          return yield* jobs.health();
        }),
      )
      .handle("exec", ({ payload }) =>
        Effect.gen(function* () {
          const jobs = yield* JobManager;
          return yield* jobs.exec(payload);
        }),
      )
      .handle("listJobs", () =>
        Effect.gen(function* () {
          const jobs = yield* JobManager;
          const items = yield* jobs.list();
          return { jobs: items };
        }),
      )
      .handle("jobAction", ({ params, payload }) =>
        Effect.gen(function* () {
          const jobs = yield* JobManager;
          return yield* jobs.act(params.jobId, payload);
        }),
      )
      .handle("readMedia", ({ payload }) =>
        Effect.gen(function* () {
          const media = yield* MediaReader;
          return yield* media.read(payload.path);
        }),
      )
      .handle("mintDownload", ({ payload }) =>
        Effect.gen(function* () {
          const downloads = yield* DownloadStore;
          return yield* downloads.mint(payload);
        }),
      )
      .handle("mintUpload", ({ payload }) =>
        Effect.gen(function* () {
          const uploads = yield* UploadStore;
          return yield* uploads.mint(payload);
        }),
      ),
);

export const ApiLive = HttpApiBuilder.layer(RemoteboxApi).pipe(
  Layer.provide(ShellGroupLive),
  Layer.provide(AccessAuth.layer),
);
