interface Env {
  readonly DEFAULT_NODE: string;
  readonly NODE_NAMES: ReadonlyArray<string>;
  readonly [key: string]: Fetcher | string | ReadonlyArray<string> | undefined;
}

interface NodeHealthResult {
  readonly name: string;
  readonly online: boolean;
  readonly uptimeMs?: number;
  readonly activeJobs?: number;
  readonly error?: string;
}

const DAEMON_ORIGIN = "http://127.0.0.1:4891";
const HEALTH_TIMEOUT_MS = 3_000;

function getNodeNames(env: Env): ReadonlyArray<string> {
  return Array.isArray(env.NODE_NAMES) && env.NODE_NAMES.length > 0
    ? env.NODE_NAMES
    : [env.DEFAULT_NODE];
}

function getNodeBinding(env: Env, node: string): Fetcher | undefined {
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
      headers.set("cf-access-jwt-assertion", cfJwt);
    }
  }
  return headers;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function handleListNodes(request: Request, env: Env): Promise<Response> {
  const names = getNodeNames(env);
  const headers = forwardHeaders(request, true);

  const checks = await Promise.all(
    names.map(async (name): Promise<NodeHealthResult> => {
      const binding = getNodeBinding(env, name);
      if (binding === undefined) {
        return { name, online: false, error: "Binding not configured" };
      }
      try {
        const res = await binding.fetch(`${DAEMON_ORIGIN}/health`, {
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
  const binding = getNodeBinding(env, node);
  if (binding === undefined) {
    return jsonResponse(
      {
        error: `Unknown node "${node}". Available nodes: ${getNodeNames(env).join(", ")}`,
      },
      404,
    );
  }

  const incomingUrl = new URL(request.url);
  const targetUrl = `${DAEMON_ORIGIN}${targetPath}${incomingUrl.search}`;
  const method = request.method;
  const hasBody = method !== "GET" && method !== "HEAD";

  try {
    return await binding.fetch(targetUrl, {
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
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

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
