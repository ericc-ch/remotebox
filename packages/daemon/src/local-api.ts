import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import {
  ExecutionFailed,
  FileTooLarge,
  InvalidRequest,
  JobActionRequest,
  JobId,
  JobListResponse,
  JobNotFound,
  JobSnapshot,
  ShareRequest,
  ReceiveRequest,
  ReceiveResponse,
  ShareResponse,
  StatusResponse,
} from "./schema.ts";

/**
 * What the `remotebox` CLI can ask the daemon for. Served only on the user-only
 * Unix socket, so it carries no Access login and must never join the public API.
 */
const LocalGroup = HttpApiGroup.make("local").add(
  HttpApiEndpoint.get("status", "/status", {
    success: StatusResponse,
  }),
  HttpApiEndpoint.get("jobs", "/jobs", {
    success: JobListResponse,
  }),
  HttpApiEndpoint.post("job", "/jobs/:jobId", {
    params: { jobId: JobId },
    payload: JobActionRequest,
    success: JobSnapshot,
    error: [JobNotFound, InvalidRequest, ExecutionFailed],
  }),
  HttpApiEndpoint.post("share", "/share", {
    payload: ShareRequest,
    success: ShareResponse,
    error: [InvalidRequest, FileTooLarge, ExecutionFailed],
  }),
  HttpApiEndpoint.post("receive", "/receive", {
    payload: ReceiveRequest,
    success: ReceiveResponse,
    error: [InvalidRequest, ExecutionFailed],
  }),
);

export const LocalApi = HttpApi.make("remotebox-local").add(LocalGroup);
