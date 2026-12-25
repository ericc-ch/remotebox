import { getTunnelToken } from "./cloudflare.ts";
import { sha256Hex, toHex } from "./crypto.ts";
import { type Env, jsonResponse, nodeHost } from "./env.ts";
import {
  addingPage,
  approvePage,
  approvedPage,
  managePage,
  messagePage,
  removePage,
} from "./enroll-pages.ts";
import { findNode, listNodes, provisionNode, removeNode } from "./nodes.ts";

const ENROLLMENT_TTL_MS = 10 * 60 * 1000;
const POLL_INTERVAL_SECONDS = 3;
const MAX_DNS_LABEL = 63;
/** No vowels, so codes don't spell words, and nothing that reads like something else. */
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const CODE_LENGTH = 8;

interface EnrollmentRow {
  readonly user_code: string;
  readonly node: string;
  readonly status: "pending" | "approving" | "approved";
  /** Set from approval until the machine picks up its config. */
  readonly tunnel_id: string | null;
}

function makeUserCode(): string {
  let code = "";
  while (code.length < CODE_LENGTH) {
    const [byte = 0] = crypto.getRandomValues(new Uint8Array(1));
    // Dropping the top of the range keeps every letter equally likely.
    if (byte < 240) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Accepts a code typed in lower case, or without its dash. */
function normalizeUserCode(input: string): string {
  const letters = input.toUpperCase().replace(/[^A-Z]/g, "");
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

export function isValidNodeName(env: Env, name: string): boolean {
  const [label = ""] = nodeHost(env, name).split(".", 1);
  return (
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(name) &&
    label.length <= MAX_DNS_LABEL
  );
}

async function readFields<K extends string>(
  request: Request,
  ...keys: ReadonlyArray<K>
): Promise<Record<K, string> | undefined> {
  const body: unknown = await request.json().catch(() => undefined);
  if (typeof body !== "object" || body === null) return undefined;
  const fields = body as Record<string, unknown>;
  return keys.every((key) => typeof fields[key] === "string")
    ? (fields as Record<K, string>)
    : undefined;
}

const badRequest = (error: string) => jsonResponse({ error }, 400);

async function start(request: Request, env: Env): Promise<Response> {
  const fields = await readFields(request, "node");
  if (fields === undefined) return badRequest("Expected a node name");
  if (!isValidNodeName(env, fields.node)) {
    return badRequest(
      `"${fields.node}" can't be a machine name. Use lowercase letters, digits and dashes, and keep it short.`,
    );
  }

  const deviceCode = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const userCode = makeUserCode();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM enrollments WHERE expires_at <= ?").bind(now),
    env.DB.prepare(
      "INSERT INTO enrollments (device_hash, user_code, node, status, expires_at) VALUES (?, ?, ?, 'pending', ?)",
    ).bind(
      await sha256Hex(deviceCode),
      userCode,
      fields.node,
      now + ENROLLMENT_TTL_MS,
    ),
  ]);
  return jsonResponse({
    deviceCode,
    userCode,
    verificationUrl: `${new URL(request.url).origin}/enroll?code=${userCode}`,
    intervalSeconds: POLL_INTERVAL_SECONDS,
  });
}

async function poll(request: Request, env: Env): Promise<Response> {
  const fields = await readFields(request, "deviceCode");
  if (fields === undefined) return badRequest("Expected a device code");

  const deviceHash = await sha256Hex(fields.deviceCode);
  const row = await env.DB.prepare(
    "SELECT * FROM enrollments WHERE device_hash = ? AND expires_at > ?",
  )
    .bind(deviceHash, Date.now())
    .first<EnrollmentRow>();
  if (row === null) return jsonResponse({ status: "closed" });
  if (row.status !== "approved") return jsonResponse({ status: "pending" });
  if (row.tunnel_id === null) return jsonResponse({ status: "closed" });

  // Fetched first, so a failed call to Cloudflare can be retried. Clearing
  // tunnel_id is what makes the pickup happen once.
  const tunnelToken = await getTunnelToken(env, row.tunnel_id);
  const taken = await env.DB.prepare(
    "UPDATE enrollments SET tunnel_id = NULL WHERE device_hash = ? AND tunnel_id IS NOT NULL RETURNING node",
  )
    .bind(deviceHash)
    .first();
  if (taken === null) return jsonResponse({ status: "closed" });

  return jsonResponse({
    status: "approved",
    config: {
      node: row.node,
      publicUrl: new URL(request.url).origin,
      tunnelToken,
      access: {
        issuer: env.ACCESS_ISSUER,
        audience: env.ACCESS_AUD,
        email: env.ACCESS_EMAIL,
      },
    },
  });
}

/** A machine removing itself. Holding the tunnel's token proves it is that machine. */
async function leave(request: Request, env: Env): Promise<Response> {
  const fields = await readFields(request, "node", "tunnelToken");
  if (fields === undefined) return badRequest("Expected a node and its token");

  const node = await findNode(env, fields.node);
  // Hashed, so how long a comparison takes says nothing about the token.
  const tokenHash = await sha256Hex(fields.tunnelToken);
  if (node === null || node.token_hash !== tokenHash) {
    return jsonResponse({ removed: false });
  }
  await removeNode(env, node);
  return jsonResponse({ removed: true });
}

/** Public endpoints: a machine that isn't enrolled can't sign in to Access. */
export async function handleDevice(
  request: Request,
  env: Env,
  action: string,
): Promise<Response> {
  if (request.method !== "POST") return jsonResponse({ error: "Use POST" }, 405);
  // Each start writes to D1, whose free daily writes the whole account shares.
  const limiter = action === "start" ? env.START_LIMIT : env.ENROLL_LIMIT;
  const { success } = await limiter.limit({
    key: request.headers.get("cf-connecting-ip") ?? "unknown",
  });
  if (!success) return jsonResponse({ error: "Too many requests" }, 429);

  switch (action) {
    case "start":
      return start(request, env);
    case "poll":
      return poll(request, env);
    case "leave":
      return leave(request, env);
    default:
      return jsonResponse({ error: "Not found" }, 404);
  }
}

/** Where an enrollment stands, for the owner. Also what a second click or a refresh shows. */
async function enrollmentPage(env: Env, userCode: string): Promise<Response> {
  const row = await env.DB.prepare(
    "SELECT * FROM enrollments WHERE user_code = ? AND expires_at > ?",
  )
    .bind(userCode, Date.now())
    .first<EnrollmentRow>();
  switch (row?.status) {
    case undefined:
      return messagePage(
        "Code not found",
        "It may have expired. Run remotebox again for a new one.",
        404,
      );
    case "pending": {
      const replaces = (await findNode(env, row.node)) !== null;
      return approvePage(row.node, row.user_code, replaces);
    }
    case "approving":
      return addingPage(row.node, row.user_code);
    case "approved":
      return approvedPage(row.node);
  }
}

async function approve(env: Env, userCode: string): Promise<Response> {
  // Claiming the row means a double click can't create two tunnels.
  const claimed = await env.DB.prepare(
    "UPDATE enrollments SET status = 'approving' WHERE user_code = ? AND status = 'pending' AND expires_at > ? RETURNING node",
  )
    .bind(userCode, Date.now())
    .first<{ readonly node: string }>();
  if (claimed === null) return enrollmentPage(env, userCode);

  try {
    await provisionNode(env, claimed.node, userCode);
  } catch (error) {
    console.error("Enrollment failed", error);
    await env.DB.prepare(
      "UPDATE enrollments SET status = 'pending' WHERE user_code = ? AND status = 'approving'",
    )
      .bind(userCode)
      .run();
    return messagePage(
      "That didn't finish",
      error instanceof Error ? error.message : String(error),
      502,
    );
  }
  return approvedPage(claimed.node);
}

/** Lets the work finish when the browser goes away, as it does on a double click. */
function finish<A>(ctx: ExecutionContext, work: Promise<A>): Promise<A> {
  ctx.waitUntil(work);
  return work;
}

/** The owner's side, behind Access. */
export async function handleOwner(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // The other routes leave this to the daemon. Here the router itself acts.
  if (ctx.access?.aud !== env.ACCESS_AUD) {
    return messagePage("Sign in first", "Access did not identify you.", 403);
  }

  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/enroll") {
    const code = url.searchParams.get("code");
    if (code === null) return managePage(await listNodes(env));
    return enrollmentPage(env, normalizeUserCode(code));
  }
  if (request.method === "GET" && url.pathname === "/enroll/remove") {
    const node = await findNode(env, url.searchParams.get("node") ?? "");
    return node === null
      ? messagePage("Machine not found", "It may already be removed.", 404)
      : removePage(node.name);
  }

  if (request.method !== "POST") return messagePage("Not found", "", 404);
  if (request.headers.get("origin") !== url.origin) {
    return messagePage("Refused", "This came from another site.", 403);
  }
  const form = await request.formData();
  const field = (name: string) => String(form.get(name) ?? "");

  switch (url.pathname) {
    case "/enroll/approve":
      return finish(ctx, approve(env, field("code")));
    case "/enroll/deny":
      await env.DB.prepare(
        "DELETE FROM enrollments WHERE user_code = ? AND status = 'pending'",
      )
        .bind(field("code"))
        .run();
      return messagePage("Denied", "The machine was not added.");
    case "/enroll/remove": {
      const node = await findNode(env, field("node"));
      if (node !== null) await finish(ctx, removeNode(env, node));
      return Response.redirect(`${url.origin}/enroll`, 303);
    }
    default:
      return messagePage("Not found", "", 404);
  }
}
