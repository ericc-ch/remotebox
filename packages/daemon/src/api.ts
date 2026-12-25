import * as Effect from "effect/Effect";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Layer from "effect/Layer";
import { AccessAuth } from "./auth.ts";
import { JobManager } from "./jobs.ts";
import {
  ExecRequest,
  ExecutionFailed,
  HealthResponse,
  InvalidRequest,
  JobSnapshot,
} from "./schema.ts";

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
      ),
);

export const ApiLive = HttpApiBuilder.layer(RemoteboxApi).pipe(
  Layer.provide(ShellGroupLive),
  Layer.provide(AccessAuth.layer),
);
