import { env } from "cloudflare:workers";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import { AccessAudience } from "./owner-routes.ts";
import { makeRouter } from "./router.ts";

const router = makeRouter(env);

export default {
  fetch(request, _env, ctx) {
    const response = router.handler(
      request,
      Context.make(AccessAudience, Option.fromNullishOr(ctx.access?.aud)),
    );
    // Lets an approval finish when the browser goes away.
    ctx.waitUntil(response);
    return response;
  },
} satisfies ExportedHandler;
