import { handleDevice, handleOwner } from "./enroll.ts";
import { type Env, jsonResponse, nodeHost } from "./env.ts";
import { findNode, listNodes } from "./nodes.ts";

interface NodeHealthResult {
  readonly name: string;
  readonly online: boolean;
  readonly uptimeMs?: number;
  readonly activeJobs?: number;
  readonly error?: string;
}

const DAEMON_ORIGIN = "http://127.0.0.1:4891";
const HEALTH_TIMEOUT_MS = 3_000;

/** Carries the caller's Access login to the daemon. Access on the node hostnames puts the router's own in the usual header. */
const ASSERTION_HEADER = "x-remotebox-assertion";

async function getNodeNames(env: Env): Promise<ReadonlyArray<string>> {
  const enrolled = await listNodes(env);
  return [
    ...new Set([...enrolled.map((node) => node.name), ...env.NODE_NAMES]),
  ].toSorted();
}

function getNodeBinding(env: Env, node: string): Fetcher | undefined {
  if (!env.NODE_NAMES.includes(node)) return undefined;
  const candidate = env[`NODE_${node}`];
  if (
    candidate !== undefined &&
    typeof candidate === "object" &&
    !Array.isArray(candidate) &&
    "fetch" in candidate &&
    typeof candidate.fetch === "function"
  ) {
    return candidate;
  }
  return undefined;
}

type NodeFetch = (path: string, init: RequestInit) => Promise<Response>;

class NodeUnreachable extends Error {
  override readonly name = "NodeUnreachable";
}

async function connectNode(
  env: Env,
  node: string,
): Promise<NodeFetch | undefined> {
  if ((await findNode(env, node)) !== null) {
    return async (path, init) => {
      const headers = new Headers(init.headers);
      headers.set("cf-access-client-id", env.NODE_CLIENT_ID);
      headers.set("cf-access-client-secret", env.NODE_CLIENT_SECRET);
      const response = await fetch(`https://${nodeHost(env, node)}${path}`, {
        ...init,
        headers,
        redirect: "manual",
      });
      // The daemon sends neither, so these come from Cloudflare: 530 for a
      // tunnel with nothing connected, a redirect for an Access login.
      if (response.status === 530) {
        await response.body?.cancel();
        throw new NodeUnreachable("the machine is not connected");
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new NodeUnreachable("Access refused the router");
      }
      return response;
    };
  }
  const binding = getNodeBinding(env, node);
  return binding === undefined
    ? undefined
    : (path, init) => binding.fetch(`${DAEMON_ORIGIN}${path}`, init);
}

function forwardHeaders(request: Request, includeAuth: boolean): Headers {
  const headers = new Headers();
  const contentType = request.headers.get("content-type");
  if (contentType !== null) {
    headers.set("content-type", contentType);
  }
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    headers.set("content-length", contentLength);
  }
  const accept = request.headers.get("accept");
  if (accept !== null) {
    headers.set("accept", accept);
  }
  if (includeAuth) {
    const cfJwt = request.headers.get("cf-access-jwt-assertion");
    if (cfJwt !== null) {
      headers.set(ASSERTION_HEADER, cfJwt);
      // For daemons from before enrollment.
      headers.set("cf-access-jwt-assertion", cfJwt);
    }
  }
  return headers;
}

async function handleListNodes(request: Request, env: Env): Promise<Response> {
  const names = await getNodeNames(env);
  const headers = forwardHeaders(request, true);

  const checks = await Promise.all(
    names.map(async (name): Promise<NodeHealthResult> => {
      try {
        const fetchNode = await connectNode(env, name);
        if (fetchNode === undefined) {
          return { name, online: false, error: "Not enrolled" };
        }
        const res = await fetchNode("/health", {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
        });
        if (!res.ok) {
          await res.body?.cancel();
          return { name, online: false, error: `HTTP ${res.status}` };
        }
        const data = (await res.json()) as {
          readonly ok?: boolean;
          readonly uptimeMs?: number;
          readonly activeJobs?: number;
        };
        return {
          name,
          online: data.ok === true,
          ...(data.uptimeMs !== undefined ? { uptimeMs: data.uptimeMs } : {}),
          ...(data.activeJobs !== undefined ? { activeJobs: data.activeJobs } : {}),
        };
      } catch (err) {
        return {
          name,
          online: false,
          error: err instanceof Error ? err.message : "Unreachable",
        };
      }
    }),
  );

  return jsonResponse({
    defaultNode: env.DEFAULT_NODE,
    nodes: checks,
  });
}

async function proxyToNode(
  request: Request,
  env: Env,
  node: string,
  targetPath: string,
  includeAuth: boolean,
): Promise<Response> {
  const fetchNode = await connectNode(env, node);
  if (fetchNode === undefined) {
    const names = await getNodeNames(env);
    return jsonResponse(
      {
        error: `Unknown node "${node}". Available nodes: ${names.join(", ")}`,
      },
      404,
    );
  }

  const incomingUrl = new URL(request.url);
    const method = request.method;
  const hasBody = method !== "GET" && method !== "HEAD";

  try {
    return await fetchNode(`${targetPath}${incomingUrl.search}`, {
      method,
      headers: forwardHeaders(request, includeAuth),
      ...(hasBody ? { body: request.body } : {}),
    });
  } catch (err) {
    return jsonResponse(
      {
        error: `Node "${node}" is unreachable: ${err instanceof Error ? err.message : String(err)}`,
      },
      502,
    );
  }
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname.startsWith("/enroll/device/")) {
      const action = pathname.slice("/enroll/device/".length);
      return handleDevice(request, env, action);
    }
    if (pathname === "/enroll" || pathname.startsWith("/enroll/")) {
      return handleOwner(request, env, ctx);
    }

    if (pathname === "/nodes" && request.method === "GET") {
      return handleListNodes(request, env);
    }

    if (pathname.startsWith("/dl/") && request.method === "GET") {
      const rest = pathname.slice("/dl/".length);
      const slash = rest.indexOf("/");
      if (slash > 0) {
        const node = decodeURIComponent(rest.slice(0, slash));
        const token = rest.slice(slash + 1);
        return proxyToNode(request, env, node, `/dl/${token}`, false);
      }
      return proxyToNode(request, env, env.DEFAULT_NODE, pathname, false);
    }

    if (pathname.startsWith("/ul/") && request.method === "PUT") {
      const rest = pathname.slice("/ul/".length);
      const slash = rest.indexOf("/");
      if (slash > 0) {
        const node = decodeURIComponent(rest.slice(0, slash));
        const token = rest.slice(slash + 1);
        return proxyToNode(request, env, node, `/ul/${token}`, false);
      }
      return proxyToNode(request, env, env.DEFAULT_NODE, pathname, false);
    }

    if (pathname.startsWith("/nodes/")) {
      const rest = pathname.slice("/nodes/".length);
      const slash = rest.indexOf("/");
      const node = decodeURIComponent(slash === -1 ? rest : rest.slice(0, slash));
      const subPath = slash === -1 ? "/health" : rest.slice(slash);
      return proxyToNode(request, env, node, subPath, true);
    }

    return proxyToNode(request, env, env.DEFAULT_NODE, pathname, true);
  },
};
