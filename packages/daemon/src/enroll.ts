import { EnrollApi, type NodeConfigFields } from "@remotebox/protocol/enroll";
import * as CliError from "effect/cli/CliError";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

export class EnrollFailed extends Schema.TaggedError<EnrollFailed, { readonly brand: unique symbol }>()(
  "EnrollFailed",
  { message: Schema.String },
) {
  override get [CliError.userMessage]() {
    return this.message;
  }
}

const connect = (routerUrl: string) =>
  HttpApiClient.make(EnrollApi, { baseUrl: routerUrl });

/** Shows a code and waits until the owner approves it in a browser. */
export const enroll = Effect.fn("enroll")(function* (
  routerUrl: string,
  { node, port }: { readonly node: string; readonly port: number },
) {
  const { device } = yield* connect(routerUrl);
  const started = yield* device.start({ payload: { node, port } }).pipe(
    Effect.catchTags({
      InvalidNodeName: ({ message }) => new EnrollFailed({ message }),
      TooManyRequests: ({ message }) => new EnrollFailed({ message }),
    }),
  );
  yield* Console.error(
    `To add this machine as "${node}", open\n\n  ${started.verificationUrl}\n\nand check that it shows ${started.userCode}. Waiting...`,
  );

  const interval = Duration.seconds(started.intervalSeconds);
  const result = yield* device
    .poll({ payload: { deviceCode: started.deviceCode } })
    .pipe(
      // The wait can outlast a network hiccup. A refusal is final.
      Effect.retry({
        schedule: Schedule.spaced(interval),
        times: 10,
        while: (error) => error._tag === "HttpClientError",
      }),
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
export const leave = Effect.fn("leave")(function* ({
  publicUrl,
  node,
  tunnelToken,
}: NodeConfigFields) {
  const { device } = yield* connect(publicUrl);
  const { removed } = yield* device.leave({ payload: { node, tunnelToken } });
  return removed;
});
