import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { NodeConfigFields } from "./node-config.ts";

export class EnrollFailed extends Data.TaggedError("EnrollFailed")<{
  readonly message: string;
}> {}

const Started = Schema.Struct({
  deviceCode: Schema.String,
  userCode: Schema.String,
  verificationUrl: Schema.String,
  intervalSeconds: Schema.Int,
});

const Polled = Schema.Union([
  Schema.Struct({ status: Schema.Literals(["pending", "closed"]) }),
  Schema.Struct({
    status: Schema.Literal("approved"),
    config: NodeConfigFields,
  }),
]);

const Refused = Schema.Struct({ error: Schema.String });

const post = Effect.fn("post")(function* <S extends Schema.Constraint>(
  routerUrl: string,
  action: string,
  body: unknown,
  schema: S,
) {
  const response = yield* HttpClientRequest.post(
    new URL(`/enroll/device/${action}`, routerUrl),
  ).pipe(HttpClientRequest.bodyJsonUnsafe(body), HttpClient.execute);
  if (response.status >= 400 && response.status < 500) {
    const { error } = yield* HttpClientResponse.schemaBodyJson(Refused)(
      response,
    );
    return yield* new EnrollFailed({ message: error });
  }
  const ok = yield* HttpClientResponse.filterStatusOk(response);
  return yield* HttpClientResponse.schemaBodyJson(schema)(ok);
});

/** Shows a code and waits until the owner approves it in a browser. */
export const enroll = Effect.fn("enroll")(function* (
  routerUrl: string,
  node: string,
) {
  const started = yield* post(routerUrl, "start", { node }, Started);
  yield* Console.error(
    `To add this machine as "${node}", open\n\n  ${started.verificationUrl}\n\nand check that it shows ${started.userCode}. Waiting...`,
  );

  const interval = Duration.seconds(started.intervalSeconds);
  const poll = post(
    routerUrl,
    "poll",
    { deviceCode: started.deviceCode },
    Polled,
  ).pipe(
    // The wait can outlast a network hiccup. A refusal is final.
    Effect.retry({
      schedule: Schedule.spaced(interval),
      times: 10,
      while: (error) => error._tag === "HttpClientError",
    }),
  );
  const result = yield* poll.pipe(
    Effect.repeat({
      schedule: Schedule.spaced(interval),
      while: ({ status }) => status === "pending",
    }),
  );
  if (result.status !== "approved") {
    return yield* new EnrollFailed({
      message: "The code was denied or expired. Run the command again.",
    });
  }
  return result.config;
});

/** Takes this machine off the router. False if the router no longer knew it. */
export const leave = Effect.fn("leave")(function* (config: NodeConfigFields) {
  const { removed } = yield* post(
    config.publicUrl,
    "leave",
    { node: config.node, tunnelToken: config.tunnelToken },
    Schema.Struct({ removed: Schema.Boolean }),
  );
  return removed;
});
