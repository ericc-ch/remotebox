export interface Env {
  readonly DB: D1Database;
  readonly START_LIMIT: RateLimit;
  readonly ENROLL_LIMIT: RateLimit;
  readonly DEFAULT_NODE: string;
  /** What follows the node name in its hostname, such as `-remotebox.example.com`. */
  readonly NODE_HOST_SUFFIX: string;
  readonly TUNNEL_PREFIX: string;
  readonly ACCOUNT_ID: string;
  readonly ZONE_ID: string;
  readonly CLOUDFLARE_API_TOKEN: string;
  readonly ACCESS_ISSUER: string;
  readonly ACCESS_AUD: string;
  readonly ACCESS_EMAIL: string;
  /** Gets the router, and nothing else, past Access on the node hostnames. */
  readonly NODE_CLIENT_ID: string;
  readonly NODE_CLIENT_SECRET: string;
  /** Machines that haven't enrolled yet and are reached through `NODE_<name>` VPC bindings. */
  readonly NODE_NAMES: ReadonlyArray<string>;
  readonly [key: `NODE_${string}`]: Fetcher | string | ReadonlyArray<string> | undefined;
}

export const nodeHost = (env: Env, node: string): string =>
  `${node}${env.NODE_HOST_SUFFIX}`;

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
