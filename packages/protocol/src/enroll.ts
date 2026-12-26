import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";

/** The local port a machine's daemon listens on, where its tunnel leads. */
export const Port = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 65_535 }),
);

/** What a machine gets from enrolling, and keeps in its `node.json`. */
export const NodeConfigFields = Schema.Struct({
  node: Schema.NonEmptyString,
  publicUrl: Schema.String,
  port: Port,
  tunnelToken: Schema.NonEmptyString,
  access: Schema.Struct({
    issuer: Schema.NonEmptyString,
    audience: Schema.NonEmptyString,
    email: Schema.NonEmptyString,
  }),
});
export type NodeConfigFields = typeof NodeConfigFields.Type;

export class InvalidNodeName extends Schema.TaggedError<InvalidNodeName, { readonly brand: unique symbol }>()(
  "InvalidNodeName",
  { node: Schema.String },
  { httpApiStatus: 400 },
) {
  override get message() {
    return `"${this.node}" can't be a machine name. Use lowercase letters, digits and dashes, and keep it short.`;
  }
}

export class TooManyRequests extends Schema.TaggedError<TooManyRequests, { readonly brand: unique symbol }>()(
  "TooManyRequests",
  {},
  { httpApiStatus: 429 },
) {
  override get message() {
    return "Too many requests. Try again in a minute.";
  }
}

/** Public endpoints: a machine that isn't enrolled can't sign in to Access. */
const DeviceGroup = HttpApiGroup.make("device")
  .add(
    HttpApiEndpoint.post("start", "/start", {
      payload: Schema.Struct({ node: Schema.String, port: Port }),
      success: Schema.Struct({
        deviceCode: Schema.String,
        userCode: Schema.String,
        verificationUrl: Schema.String,
        intervalSeconds: Schema.Int,
      }),
      error: [InvalidNodeName, TooManyRequests],
    }),
    HttpApiEndpoint.post("poll", "/poll", {
      payload: Schema.Struct({ deviceCode: Schema.String }),
      success: Schema.Union([
        Schema.Struct({ status: Schema.Literals(["pending", "closed"]) }),
        Schema.Struct({
          status: Schema.Literal("approved"),
          config: NodeConfigFields,
        }),
      ]),
      error: TooManyRequests,
    }),
    // Holding the tunnel's token proves a machine is the one it removes.
    HttpApiEndpoint.post("leave", "/leave", {
      payload: Schema.Struct({
        node: Schema.String,
        tunnelToken: Schema.String,
      }),
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: TooManyRequests,
    }),
  )
  .prefix("/enroll/device");

export const EnrollApi = HttpApi.make("remotebox-enroll").add(DeviceGroup);
