import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import type { Env } from "../src/config.ts";
import { AccessAudience } from "../src/owner-routes.ts";
import { makeRouter } from "../src/router.ts";

const ORIGIN = "https://remotebox.example.com";
const MIGRATION = new URL(
  "../../../migrations/0001_enrollment.sql",
  import.meta.url,
);

/** The part of D1 the router uses, on SQLite. */
function makeD1(sqlite: Database) {
  const prepare = (sql: string, args: ReadonlyArray<string | number> = []) => ({
    bind: (...next: ReadonlyArray<string | number>) => prepare(sql, next),
    all: async () => ({ results: sqlite.query(sql).all(...args) }),
  });
  return {
    prepare: (sql: string) => prepare(sql),
    batch: async (statements: ReadonlyArray<ReturnType<typeof prepare>>) => {
      return Promise.all(statements.map((statement) => statement.all()));
    },
  };
}

/** The part of Cloudflare's API the router uses. */
class FakeCloudflare {
  readonly tunnels = new Set<string>();
  readonly dns = new Map<string, string>();
  readonly nodeRequests: Array<Request> = [];
  failDns = false;
  failDelete = false;
  apiCalls = 0;
  nodeStatus = 200;
  #count = 0;

  readonly fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== "api.cloudflare.com") {
      this.nodeRequests.push(request);
      return new Response("{}", { status: this.nodeStatus });
    }
    const ok = (result: unknown) =>
      Response.json({ success: true, errors: [], result });
    this.apiCalls++;
    const id = url.pathname.split("/cfd_tunnel/")[1]?.split("/")[0];
    if (url.pathname.endsWith("/cfd_tunnel")) {
      const created = `tunnel-${++this.#count}`;
      this.tunnels.add(created);
      return ok({ id: created });
    }
    if (url.pathname.endsWith("/token")) return ok(`token-of-${id}`);
    if (id !== undefined && request.method === "DELETE") {
      if (this.failDelete) {
        return Response.json({
          success: false,
          errors: [{ code: 1, message: "busy" }],
        });
      }
      this.tunnels.delete(id);
      return ok({});
    }
    if (url.pathname.includes("/dns_records")) {
      if (this.failDns) {
        return Response.json(
          { success: false, errors: [{ code: 1, message: "dns down" }] },
          { status: 500 },
        );
      }
      if (request.method === "GET") {
        const name = url.searchParams.get("name.exact") ?? "";
        return ok(this.dns.has(name) ? [{ id: name }] : []);
      }
      if (request.method === "DELETE") {
        this.dns.delete(url.pathname.split("/").at(-1) ?? "");
        return ok({});
      }
      const body = (await request.json()) as { name: string; content: string };
      if (request.method === "POST" && this.dns.has(body.name)) {
        return Response.json(
          { success: false, errors: [{ code: 81053, message: "taken" }] },
          { status: 400 },
        );
      }
      this.dns.set(body.name, body.content);
    }
    return ok({});
  };
}

const realFetch = globalThis.fetch;
let sqlite: Database;
let cloudflare: FakeCloudflare;
let env: Env;
let allowed: boolean;
let router: ReturnType<typeof makeRouter>;

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(readFileSync(MIGRATION, "utf8"));
  cloudflare = new FakeCloudflare();
  allowed = true;
  globalThis.fetch = Object.assign(cloudflare.fetch, {
    preconnect: realFetch.preconnect,
  });
  env = {
    DB: makeD1(sqlite),
    START_LIMIT: { limit: async () => ({ success: allowed }) },
    ENROLL_LIMIT: { limit: async () => ({ success: allowed }) },
    DEFAULT_NODE: "desktop",
    NODE_HOST_SUFFIX: "-remotebox.example.com",
    TUNNEL_PREFIX: "remotebox-test",
    ACCOUNT_ID: "account",
    ZONE_ID: "zone",
    CLOUDFLARE_API_TOKEN: "api-token",
    ACCESS_ISSUER: "https://team.cloudflareaccess.com",
    ACCESS_AUD: "router-aud",
    ACCESS_EMAIL: "you@example.com",
    NODE_CLIENT_ID: "client-id",
    NODE_CLIENT_SECRET: "client-secret",
    NODE_NAMES: [],
  } as unknown as Env;
  router = makeRouter(env);
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const send = (path: string, init?: RequestInit, aud = "router-aud") =>
  router.handler(
    new Request(`${ORIGIN}${path}`, init),
    Context.make(AccessAudience, Option.some(aud)),
  );

async function device(action: string, body: unknown) {
  const response = await send(`/enroll/device/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, string>,
  };
}

const submit = (
  action: string,
  fields: Record<string, string>,
  origin = ORIGIN,
  aud?: string,
) =>
  send(
    `/enroll/${action}`,
    { method: "POST", headers: { origin }, body: new URLSearchParams(fields) },
    aud,
  );

async function enrollNode(node: string) {
  const { body } = await device("start", { node });
  await submit("approve", { code: body["userCode"] });
  const polled = await device("poll", { deviceCode: body["deviceCode"] });
  return polled.body["config"] as { tunnelToken: string };
}

test("a machine gets its config once, after approval", async () => {
  const { body } = await device("start", { node: "laptop" });
  const poll = () => device("poll", { deviceCode: body["deviceCode"] });
  expect((await poll()).body).toEqual({ status: "pending" });

  const page = await send(`/enroll?code=${body["userCode"].toLowerCase()}`);
  expect(await page.text()).toContain("Add laptop?");
  expect((await submit("approve", { code: body["userCode"] })).status).toBe(200);

  expect((await poll()).body).toEqual({
    status: "approved",
    config: {
      node: "laptop",
      publicUrl: ORIGIN,
      tunnelToken: "token-of-tunnel-1",
      access: {
        issuer: "https://team.cloudflareaccess.com",
        audience: "router-aud",
        email: "you@example.com",
      },
    },
  });
  expect((await poll()).body).toEqual({ status: "closed" });
  expect(cloudflare.dns.get("laptop-remotebox.example.com")).toBe(
    "tunnel-1.cfargotunnel.com",
  );
});

test("the device code is not stored", async () => {
  const { body } = await device("start", { node: "laptop" });
  const rows = JSON.stringify(sqlite.query("SELECT * FROM enrollments").all());
  expect(rows).not.toContain(body["deviceCode"]);
});

test("simultaneous polls hand the config to only one", async () => {
  const { body } = await device("start", { node: "laptop" });
  await submit("approve", { code: body["userCode"] });
  const polls = await Promise.all(
    [1, 2, 3].map(() => device("poll", { deviceCode: body["deviceCode"] })),
  );
  expect(
    polls.filter((poll) => poll.body["status"] === "approved"),
  ).toHaveLength(1);
});

test("a double click creates one tunnel", async () => {
  const { body } = await device("start", { node: "laptop" });
  const fields = { code: body["userCode"] };
  const answers = await Promise.all([
    submit("approve", fields),
    submit("approve", fields),
  ]);
  const pages = await Promise.all(answers.map((answer) => answer.text()));
  expect(pages[0]).toContain("laptop added");
  expect(pages[1]).toContain("Adding laptop...");
  expect(cloudflare.tunnels.size).toBe(1);
});

test("approval outlives the browser's request", async () => {
  const { body } = await device("start", { node: "laptop" });
  const browser = new AbortController();
  const approval = send("/enroll/approve", {
    method: "POST",
    headers: { origin: ORIGIN },
    body: new URLSearchParams({ code: body["userCode"] ?? "" }),
    signal: browser.signal,
  });
  browser.abort();
  await approval;
  expect(cloudflare.dns.size).toBe(1);
});

test("the link still says so after the machine was added", async () => {
  const { body } = await device("start", { node: "laptop" });
  await submit("approve", { code: body["userCode"] ?? "" });
  await device("poll", { deviceCode: body["deviceCode"] });
  const page = await send(`/enroll?code=${body["userCode"]}`);
  expect(await page.text()).toContain("laptop added");
});

test("expired and denied codes are closed", async () => {
  const expired = (await device("start", { node: "laptop" })).body;
  sqlite.exec("UPDATE enrollments SET expires_at = 0");
  expect((await submit("approve", { code: expired["userCode"] })).status).toBe(404);
  const denied = (await device("start", { node: "laptop" })).body;
  await submit("deny", { code: denied["userCode"] });
  for (const { deviceCode } of [expired, denied]) {
    expect((await device("poll", { deviceCode })).body).toEqual({
      status: "closed",
    });
  }
  expect(cloudflare.tunnels.size).toBe(0);
});

test("a failed approval cleans up and can be tried again", async () => {
  const { body } = await device("start", { node: "laptop" });
  cloudflare.failDns = true;
  expect((await submit("approve", { code: body["userCode"] })).status).toBe(502);
  expect(cloudflare.tunnels.size).toBe(0);
  cloudflare.failDns = false;
  expect((await submit("approve", { code: body["userCode"] })).status).toBe(200);
});

test("enrolling a taken name warns, then retires the old tunnel", async () => {
  await enrollNode("laptop");
  const { body } = await device("start", { node: "laptop" });
  const page = await send(`/enroll?code=${body["userCode"]}`);
  expect(await page.text()).toContain("already enrolled");
  await submit("approve", { code: body["userCode"] });
  expect([...cloudflare.tunnels]).toEqual(["tunnel-2"]);
  expect(cloudflare.dns.get("laptop-remotebox.example.com")).toBe(
    "tunnel-2.cfargotunnel.com",
  );
});

test("only the holder of the tunnel token can leave", async () => {
  const { tunnelToken } = await enrollNode("laptop");
  const callsBefore = cloudflare.apiCalls;
  const wrong = await device("leave", { node: "laptop", tunnelToken: "guess" });
  expect(cloudflare.apiCalls).toBe(callsBefore);
  expect(wrong.body).toEqual({ removed: false });
  expect(cloudflare.tunnels.size).toBe(1);
  const right = await device("leave", { node: "laptop", tunnelToken });
  expect(right.body).toEqual({ removed: true });
  expect(cloudflare.tunnels.size).toBe(0);
  expect(cloudflare.dns.size).toBe(0);
});

test("approving needs the owner's login and the router's own page", async () => {
  const { body } = await device("start", { node: "laptop" });
  const fields = { code: body["userCode"] };
  const otherSite = await submit("approve", fields, "https://evil.example");
  const otherApp = await submit("approve", fields, ORIGIN, "other-aud");
  expect([otherSite.status, otherApp.status]).toEqual([403, 403]);
  expect(cloudflare.tunnels.size).toBe(0);
});

test("names must fit in a hostname", async () => {
  for (const node of ["", "-a", "a-", "A", "a.b", "a/b", "a".repeat(54)]) {
    expect((await device("start", { node })).status).toBe(400);
  }
  expect((await device("start", { node: "a".repeat(53) })).status).toBe(200);
});

test("the public endpoints are rate limited", async () => {
  allowed = false;
  expect((await device("start", { node: "laptop" })).status).toBe(429);
});

test("requests reach an enrolled node with the caller's login", async () => {
  await enrollNode("laptop");
  await send("/nodes/laptop/exec?a=1", {
    method: "POST",
    headers: { "cf-access-jwt-assertion": "owner-jwt" },
    body: "{}",
  });
  const request = cloudflare.nodeRequests[0];
  expect(request?.url).toBe("https://laptop-remotebox.example.com/exec?a=1");
  expect(request?.headers.get("x-remotebox-assertion")).toBe("owner-jwt");
  expect(request?.headers.get("cf-access-client-secret")).toBe("client-secret");
});

test("a caller can't supply the login header", async () => {
  await enrollNode("laptop");
  await send("/nodes/laptop/exec", {
    method: "POST",
    headers: { "x-remotebox-assertion": "forged" },
    body: "{}",
  });
  expect(
    cloudflare.nodeRequests[0]?.headers.has("x-remotebox-assertion"),
  ).toBe(false);
});

test("a disconnected node and an unknown one say so", async () => {
  await enrollNode("laptop");
  cloudflare.nodeStatus = 530;
  const offline = await send("/nodes/laptop/health");
  expect(offline.status).toBe(502);
  expect(await offline.text()).toContain("not connected");
  const unknown = await send("/nodes/nope/health");
  expect(unknown.status).toBe(404);
  expect(await unknown.text()).toContain("Available nodes: laptop");
});

test("a machine that hasn't enrolled is still reached over VPC", async () => {
  const seen: Array<string> = [];
  Object.assign(env, {
    NODE_NAMES: ["desktop"],
    NODE_desktop: {
      fetch: async (url: URL) => {
        seen.push(url.href);
        return new Response("{}");
      },
    },
  });
  router = makeRouter(env);
  await send("/health");
  await enrollNode("desktop");
  await send("/health");
  expect(seen).toEqual(["http://127.0.0.1:4891/health"]);
  expect(cloudflare.nodeRequests).toHaveLength(1);
});

test("a replaced tunnel that won't delete doesn't fail the approval", async () => {
  await enrollNode("laptop");
  const { body } = await device("start", { node: "laptop" });
  cloudflare.failDelete = true;
  const page = await submit("approve", { code: body["userCode"] ?? "" });
  expect(await page.text()).toContain("laptop added");
});

test("file links tell strangers nothing and never fall through", async () => {
  await enrollNode("desktop");
  const unknown = await send("/dl/nope/token");
  expect([unknown.status, await unknown.text()]).toEqual([404, ""]);
  for (const [path, method] of [
    ["/dl", "POST"],
    ["/dl/desktop/token", "POST"],
    ["/ul", "GET"],
    ["/ul/desktop/token", "GET"],
  ] as const) {
    expect((await send(path, { method })).status).toBe(404);
  }
  expect(cloudflare.nodeRequests).toHaveLength(0);
  await send("/dl/desktop/token");
  expect(cloudflare.nodeRequests[0]?.url).toBe(
    "https://desktop-remotebox.example.com/dl/token",
  );
});

test("removing asks first", async () => {
  await enrollNode("laptop");
  const page = await send("/enroll/remove?node=laptop");
  expect(await page.text()).toContain("Remove laptop?");
  expect(cloudflare.tunnels.size).toBe(1);
  await submit("remove", { node: "laptop" });
  expect(cloudflare.tunnels.size).toBe(0);
});
