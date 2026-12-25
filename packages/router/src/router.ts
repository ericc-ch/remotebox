import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FindMyWay from "effect/http/FindMyWay";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import { Cloudflare } from "./cloudflare.ts";
import { type Env, RouterConfig } from "./config.ts";
import { DeviceApiLive } from "./device-api.ts";
import { Enrollment } from "./enrollment.ts";
import { NodeRoutesLive } from "./node-routes.ts";
import { Nodes } from "./nodes.ts";
import { OwnerRoutesLive } from "./owner-routes.ts";
import { Registry } from "./registry.ts";

// A redirect from a node is Access turning the router away, not a place to go.
const HttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" }),
  ),
);

/** Workers may drop a finished request's timers, and layers outlive requests. */
const SchedulerLive = Layer.succeed(
  Scheduler.Scheduler,
  new Scheduler.MixedScheduler("sync"),
);

export const makeRouter = (env: Env) =>
  HttpRouter.toWebHandler(
    Layer.mergeAll(DeviceApiLive(env), OwnerRoutesLive, NodeRoutesLive).pipe(
      Layer.provideMerge(Enrollment.layer),
      Layer.provide(Cloudflare.layer),
      Layer.provideMerge(Nodes.layer(env)),
      Layer.provideMerge(Registry.layer(env.DB)),
      Layer.provideMerge(RouterConfig.layer(env)),
      Layer.provide([
        HttpClientLive,
        Digest.layerWebCrypto,
        SecureRandom.layerWebCrypto,
        HttpServer.layerServices,
      ]),
      Layer.provideMerge(SchedulerLive),
    ),
    {
      // Access decides by the path as it was sent, so the router must too.
      routerConfig: FindMyWay.strictConfig,
    },
  );
