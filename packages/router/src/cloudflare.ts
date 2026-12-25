import type { Env } from "./env.ts";

const DAEMON_SERVICE = "http://127.0.0.1:4891";

interface Envelope<A> {
  readonly success: boolean;
  readonly errors: ReadonlyArray<{ readonly code: number; readonly message: string }>;
  readonly result: A;
}

class CloudflareError extends Error {
  override readonly name = "CloudflareError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<A>(
  env: Env,
  method: string,
  path: string,
  body?: unknown,
): Promise<A> {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const envelope = await response.json<Envelope<A>>();
  if (!envelope.success) {
    const reasons = envelope.errors.map((e) => `${e.message} (${e.code})`);
    throw new CloudflareError(
      response.status,
      `Cloudflare ${method} ${path}: ${reasons.join(", ")}`,
    );
  }
  return envelope.result;
}

const tunnelsPath = (env: Env) => `/accounts/${env.ACCOUNT_ID}/cfd_tunnel`;
const recordsPath = (env: Env) => `/zones/${env.ZONE_ID}/dns_records`;

export async function createTunnel(
  env: Env,
  node: string,
  host: string,
): Promise<string> {
  // Tunnel names are unique, and a replaced node briefly has two.
  const { id } = await call<{ readonly id: string }>(env, "POST", tunnelsPath(env), {
    name: `${env.TUNNEL_PREFIX}-${node}-${crypto.randomUUID().slice(0, 8)}`,
    config_src: "cloudflare",
  });
  try {
    await call(env, "PUT", `${tunnelsPath(env)}/${id}/configurations`, {
      config: {
        ingress: [
          { hostname: host, service: DAEMON_SERVICE },
          { service: "http_status:404" },
        ],
      },
    });
  } catch (error) {
    await deleteTunnel(env, id);
    throw error;
  }
  return id;
}

export const getTunnelToken = (env: Env, tunnelId: string): Promise<string> =>
  call<string>(env, "GET", `${tunnelsPath(env)}/${tunnelId}/token`);

/** Also disconnects a machine that is still using it. A tunnel already gone is fine. */
export async function deleteTunnel(env: Env, tunnelId: string): Promise<void> {
  try {
    await call(env, "DELETE", `${tunnelsPath(env)}/${tunnelId}?cascade=true`);
  } catch (error) {
    if (!(error instanceof CloudflareError && error.status === 404)) throw error;
  }
}

async function findDnsRecord(env: Env, host: string): Promise<string | undefined> {
  const records = await call<ReadonlyArray<{ readonly id: string }>>(
    env,
    "GET",
    `${recordsPath(env)}?type=CNAME&name=${encodeURIComponent(host)}`,
  );
  return records[0]?.id;
}

export async function pointDnsAtTunnel(
  env: Env,
  host: string,
  tunnelId: string,
): Promise<void> {
  const record = {
    type: "CNAME",
    name: host,
    content: `${tunnelId}.cfargotunnel.com`,
    proxied: true,
  };
  const existing = await findDnsRecord(env, host);
  if (existing === undefined) {
    await call(env, "POST", recordsPath(env), record);
  } else {
    await call(env, "PATCH", `${recordsPath(env)}/${existing}`, record);
  }
}

export async function deleteDnsRecord(env: Env, host: string): Promise<void> {
  const existing = await findDnsRecord(env, host);
  if (existing !== undefined) {
    await call(env, "DELETE", `${recordsPath(env)}/${existing}`);
  }
}
