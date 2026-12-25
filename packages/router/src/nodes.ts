import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { flow } from "effect/Function";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { type Env, RouterConfig } from "./config.ts";
import { Registry } from "./registry.ts";

const DAEMON_ORIGIN = "http://127.0.0.1:4891";

export class NodeUnreachable extends Schema.TaggedError<NodeUnreachable, { readonly brand: unique symbol }>()(
  "NodeUnreachable",
  { message: Schema.String },
) {}

/** The daemon sends neither of these, so they come from Cloudflare. */
const checkConnected = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const message =
    response.status === 530
      ? "the machine is not connected"
      : response.status >= 300 && response.status < 400
        ? "Access refused the router"
        : undefined;
  if (message === undefined) return response;
  // An unread body keeps its connection open.
  yield* Effect.ignore(response.arrayBuffer);
  return yield* new NodeUnreachable({ message });
});

/** How the router talks to each machine's daemon. */
export class Nodes extends Context.Service<Nodes>()("@remotebox/router/Nodes", {
  make: Effect.fn("Nodes.make")(function* (env: Env) {
    const { nodeClientId, nodeClientSecret, tunnelHost, vpcNodes } =
      yield* RouterConfig;
    const registry = yield* Registry;
    const http = (yield* HttpClient.HttpClient).pipe(
      HttpClient.transformResponse(Effect.flatMap(checkConnected)),
    );

    const names = Effect.fn("Nodes.names")(function* () {
      const enrolled = yield* registry.listNodes();
      return [
        ...new Set([...enrolled.map(({ name }) => name), ...vpcNodes]),
      ].toSorted();
    });

    const overTunnel = (tunnelId: string) =>
      http.pipe(
        HttpClient.mapRequest(
          flow(
            HttpClientRequest.prependUrl(`https://${tunnelHost(tunnelId)}`),
            HttpClientRequest.setHeaders({
              "cf-access-client-id": nodeClientId,
              "cf-access-client-secret": Redacted.value(nodeClientSecret),
            }),
          ),
        ),
      );

    const overVpc = (node: string) => {
      // alchemy.run.ts binds one for each name in NODE_NAMES.
      const vpc = env[`NODE_${node}`] as Pick<typeof globalThis, "fetch">;
      return http.pipe(
        HttpClient.mapRequest(HttpClientRequest.prependUrl(DAEMON_ORIGIN)),
        HttpClient.transformResponse(
          Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
            vpc.fetch(input, init),
          ),
        ),
      );
    };

    /** A client for the node's daemon. None if there is no such node. */
    const connect = Effect.fn("Nodes.connect")(function* (node: string) {
      const enrolled = yield* registry.findNode(node);
      if (Option.isSome(enrolled)) {
        return Option.some(overTunnel(enrolled.value.tunnelId));
      }
      return vpcNodes.includes(node)
        ? Option.some(overVpc(node))
        : Option.none();
    });

    return { names, connect };
  }),
}) {
  static readonly layer = (env: Env) => Layer.effect(this, this.make(env));
}
