import { HealthResponse } from "@remotebox/protocol/health";
import * as Effect from "effect/Effect";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as Layer from "effect/Layer";
import { AccessAuth } from "./auth.ts";
import { JobManager } from "./jobs.ts";
import {
  ExecRequest,
  ExecResponse,
  ExecutionFailed,
  InvalidRequest,
} from "./schema.ts";

/** Says what is wrong with a request. By default the answer is an empty 400. */
class ExplainInvalid extends HttpApiMiddleware.Service<ExplainInvalid>()(
  "@remotebox/daemon/ExplainInvalid",
  { error: InvalidRequest },
) {
  static readonly layer = HttpApiMiddleware.layerSchemaErrorTransform(
    this,
    ({ cause }) =>
      Effect.gen(function* () {
        const error = new InvalidRequest({ message: cause.message });
        yield* Effect.logWarning("InvalidRequest", { message: error.message });
        return yield* error;
      }),
  );
}

const ShellGroup = HttpApiGroup.make("shell")
  .add(
    HttpApiEndpoint.get("health", "/health", {
      success: HealthResponse,
    }),
    HttpApiEndpoint.post("exec", "/exec", {
      payload: ExecRequest,
      success: ExecResponse,
      error: [InvalidRequest, ExecutionFailed],
    }),
  )
  .middleware(ExplainInvalid)
  .middleware(AccessAuth);

export const RemoteboxApi = HttpApi.make("remotebox").add(ShellGroup);

const ShellGroupLive = HttpApiBuilder.group(
  RemoteboxApi,
  "shell",
  (handlers) =>
    handlers
      .handle("health", () => JobManager.use((jobs) => jobs.health()))
      .handle("exec", ({ payload }) =>
        JobManager.use((jobs) => jobs.exec(payload)).pipe(
          Effect.tapError((error) =>
            error._tag === "InvalidRequest"
              ? Effect.logWarning("InvalidRequest", { message: error.message })
              : Effect.void,
          ),
        ),
      ),
);

export const ApiLive = HttpApiBuilder.layer(RemoteboxApi).pipe(
  Layer.provide(ShellGroupLive),
  Layer.provide([AccessAuth.layer, ExplainInvalid.layer]),
);
