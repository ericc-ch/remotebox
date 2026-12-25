import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { CloudflareError } from "./cloudflare.ts";
import { RouterConfig } from "./config.ts";
import { Enrollment, parseUserCode } from "./enrollment.ts";
import {
  addingPage,
  approvedPage,
  approvePage,
  managePage,
  messagePage,
  removePage,
} from "./pages.ts";
import { Registry } from "./registry.ts";

/** The Access application the request came in through. None unless Access let it in. */
export class AccessAudience extends Context.Reference<Option.Option<string>>(
  "@remotebox/router/AccessAudience",
  { defaultValue: Option.none },
) {}

/**
 * The other routes leave this to the daemon. Here the router itself acts, so
 * it checks that Access signed the owner in and that a form is its own.
 */
const OwnerOnly = HttpRouter.middleware(
  Effect.gen(function* () {
    const { access } = yield* RouterConfig;
    return (page) =>
      Effect.gen(function* () {
        const audience = yield* AccessAudience;
        if (!Option.contains(audience, access.audience)) {
          return messagePage("Sign in first", "Access did not identify you.", 403);
        }
        const request = yield* HttpServerRequest.HttpServerRequest;
        const { origin } = new URL(request.originalUrl);
        if (
          request.method === "POST" &&
          !Option.contains(Headers.get(request.headers, "origin"), origin)
        ) {
          return messagePage("Refused", "This came from another site.", 403);
        }
        return yield* page;
      });
  }),
).layer;

const CodeForm = Schema.Struct({ code: Schema.String });
const NodeForm = Schema.Struct({ node: Schema.String });

/** Where an enrollment stands. Also what a second click or a refresh shows. */
const enrollmentPage = Effect.fn("enrollmentPage")(function* (
  userCode: string,
) {
  const registry = yield* Registry;
  const found = yield* registry.findByUserCode(userCode);
  if (Option.isNone(found)) {
    return messagePage(
      "Code not found",
      "It may have expired. Run remotebox again for a new one.",
      404,
    );
  }
  const { node, status } = found.value;
  switch (status) {
    case "pending": {
      const existing = yield* registry.findNode(node);
      return approvePage(node, userCode, Option.isSome(existing));
    }
    case "approving":
      return addingPage(node, userCode);
    case "approved":
      return approvedPage(node);
  }
});

const showFailure = Effect.fnUntraced(function* (error: CloudflareError) {
  yield* Effect.logError(error);
  return messagePage("That didn't finish", error.message, 502);
});

const home = Effect.gen(function* () {
  const { code } = yield* HttpServerRequest.schemaSearchParams(
    Schema.Struct({ code: Schema.optionalKey(Schema.String) }),
  );
  if (code !== undefined) return yield* enrollmentPage(parseUserCode(code));
  const registry = yield* Registry;
  return managePage(yield* registry.listNodes());
});

const confirmRemove = Effect.gen(function* () {
  const { node } = yield* HttpServerRequest.schemaSearchParams(NodeForm);
  const registry = yield* Registry;
  return Option.match(yield* registry.findNode(node), {
    onNone: () =>
      messagePage("Machine not found", "It may already be removed.", 404),
    onSome: ({ name }) => removePage(name),
  });
});

const approve = Effect.gen(function* () {
  const { code } = yield* HttpServerRequest.schemaBodyUrlParams(CodeForm);
  const enrollment = yield* Enrollment;
  const approved = yield* enrollment.approve(code);
  return Option.isSome(approved)
    ? approvedPage(approved.value)
    : yield* enrollmentPage(code);
}).pipe(Effect.catchTag("CloudflareError", showFailure));

const deny = Effect.gen(function* () {
  const { code } = yield* HttpServerRequest.schemaBodyUrlParams(CodeForm);
  const registry = yield* Registry;
  yield* registry.deny(code);
  return messagePage("Denied", "The machine was not added.");
});

const remove = Effect.gen(function* () {
  const { node: name } = yield* HttpServerRequest.schemaBodyUrlParams(NodeForm);
  const registry = yield* Registry;
  const enrollment = yield* Enrollment;
  const node = yield* registry.findNode(name);
  if (Option.isSome(node)) yield* enrollment.remove(node.value);
  return HttpServerResponse.redirect("/enroll", { status: 303 });
}).pipe(Effect.catchTag("CloudflareError", showFailure));

// A browser that goes away, as on a double click, must not stop these halfway.
const uninterruptible = { uninterruptible: true };

/** The owner's side of adding and removing machines. */
export const OwnerRoutesLive = HttpRouter.addAll([
  HttpRouter.route("GET", "/enroll", home),
  HttpRouter.route("GET", "/enroll/remove", confirmRemove),
  HttpRouter.route("POST", "/enroll/approve", approve, uninterruptible),
  HttpRouter.route("POST", "/enroll/deny", deny),
  HttpRouter.route("POST", "/enroll/remove", remove, uninterruptible),
  HttpRouter.route("*", "/enroll/*", Effect.succeed(messagePage("Not found", "", 404))),
]).pipe(Layer.provide(OwnerOnly));
