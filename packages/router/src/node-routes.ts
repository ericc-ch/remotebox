import { HealthResponse } from "@remotebox/protocol/health";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { HttpMethod } from "effect/http/HttpMethod";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import { RouterConfig } from "./config.ts";
import { Nodes } from "./nodes.ts";

const HEALTH_TIMEOUT = "3 seconds";
const FORWARDED_HEADERS = ["accept", "content-type"];
const LOGIN_HEADER = "cf-access-jwt-assertion";
/** Carries the caller's Access login to the daemon. Access on the node hostnames puts the router's own in the usual header. */
const ASSERTION_HEADER = "x-remotebox-assertion";

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: { "cache-control": "no-store" },
  });

const loginHeaders = (headers: Headers.Headers) =>
  Option.match(Headers.get(headers, LOGIN_HEADER), {
    onNone: () => ({}),
    // The usual name too, for daemons from before enrollment.
    onSome: (login) => ({ [ASSERTION_HEADER]: login, [LOGIN_HEADER]: login }),
  });

const listNodes = Effect.gen(function* () {
  const { defaultNode } = yield* RouterConfig;
  const nodes = yield* Nodes;
  const { headers } = yield* HttpServerRequest.HttpServerRequest;

  const check = Effect.fn("checkHealth")(function* (name: string) {
    const client = yield* nodes.connect(name);
    if (Option.isNone(client)) {
      return { name, online: false, error: "Not enrolled" };
    }
    return yield* client.value
      .get("/health", { headers: loginHeaders(headers) })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(HealthResponse)),
        Effect.timeout(HEALTH_TIMEOUT),
        Effect.match({
          onFailure: ({ message }) => ({ name, online: false, error: message }),
          onSuccess: ({ uptimeMs, activeJobs }) => ({
            name,
            online: true,
            uptimeMs,
            activeJobs,
          }),
        }),
      );
  });

  return json({
    defaultNode,
    nodes: yield* Effect.forEach(yield* nodes.names(), check, {
      concurrency: "unbounded",
    }),
  });
});

const proxy = Effect.fn("proxy")(function* (
  node: string,
  path: string,
  options: { readonly forwardLogin: boolean },
) {
  const nodes = yield* Nodes;
  const client = yield* nodes.connect(node);
  if (Option.isNone(client)) {
    // Without a login, the caller doesn't get to see the names.
    if (!options.forwardLogin) return HttpServerResponse.empty({ status: 404 });
    const names = (yield* nodes.names()).join(", ");
    return json(
      { error: `Unknown node "${node}". Available nodes: ${names}` },
      404,
    );
  }

  const request = yield* HttpServerRequest.HttpServerRequest;
  // Both bodies stay native streams. Turning them into Effect streams would
  // move every chunk through JavaScript and lose their length.
  const { body } = yield* HttpServerRequest.toWeb(request);
  return yield* client.value
    .execute(
      // The router matches no other methods.
      HttpClientRequest.make(request.method as HttpMethod)(path, {
        headers: {
          ...Record.filter(request.headers, (_, name) =>
            FORWARDED_HEADERS.includes(name),
          ),
          ...(options.forwardLogin ? loginHeaders(request.headers) : {}),
        },
        body: body === null ? HttpBody.empty : HttpBody.raw(body),
      }),
    )
    .pipe(
      Effect.flatMap((response) =>
        Effect.fromOption(HttpClientResponse.toWeb(response)),
      ),
      Effect.map((response) =>
        HttpServerResponse.raw(response, { status: response.status }),
      ),
      Effect.catchTags({
        NodeUnreachable: ({ message }) => unreachable(node, message),
        HttpClientError: ({ message }) => unreachable(node, message),
      }),
    );
});

const unreachable = (node: string, reason: string) =>
  Effect.succeed(json({ error: `Node "${node}" is unreachable: ${reason}` }, 502));

const defaultNode = RouterConfig.useSync((config) => config.defaultNode);

const proxyToDefault = (options: { readonly forwardLogin: boolean }) =>
  Effect.gen(function* () {
    const { url } = yield* HttpServerRequest.HttpServerRequest;
    return yield* proxy(yield* defaultNode, url, options);
  });

const link = (kind: "dl" | "ul") => {
  const method = kind === "dl" ? "GET" : "PUT";
  return [
    HttpRouter.route(
      method,
      `/${kind}/:token`,
      proxyToDefault({ forwardLogin: false }),
      { redactedParams: ["token"] },
    ),
    HttpRouter.route(
      method,
      `/${kind}/:node/:token`,
      Effect.gen(function* () {
        const { node = "", token = "" } = yield* HttpRouter.params;
        return yield* proxy(node, `/${kind}/${encodeURIComponent(token)}`, {
          forwardLogin: false,
        });
      }),
      { redactedParams: ["token"] },
    ),
    // Access lets anyone reach these paths, so nothing under them falls through.
    HttpRouter.route(
      "*",
      `/${kind}/*`,
      Effect.succeed(HttpServerResponse.empty({ status: 404 })),
    ),
  ] as const;
};

const nodeParam = Effect.map(HttpRouter.params, ({ node = "" }) => node);

export const NodeRoutesLive = Layer.mergeAll(
  HttpRouter.addAll([
    HttpRouter.route("GET", "/nodes", listNodes),
    HttpRouter.route(
      "*",
      "/nodes/:node",
      Effect.flatMap(nodeParam, (node) =>
        proxy(node, "/health", { forwardLogin: true }),
      ),
    ),
    ...link("dl"),
    ...link("ul"),
    HttpRouter.route("*", "/*", proxyToDefault({ forwardLogin: true })),
  ]),
  // The prefix is cut from the request's url, which leaves the daemon's path.
  HttpRouter.addAll(
    [
      HttpRouter.route(
        "*",
        "/*",
        Effect.gen(function* () {
          const { url } = yield* HttpServerRequest.HttpServerRequest;
          return yield* proxy(yield* nodeParam, url, { forwardLogin: true });
        }),
      ),
    ],
    { prefix: "/nodes/:node" },
  ),
);
