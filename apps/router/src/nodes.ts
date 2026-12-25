import {
  createTunnel,
  deleteDnsRecord,
  deleteTunnel,
  pointDnsAtTunnel,
} from "./cloudflare.ts";
import { type Env, nodeHost } from "./env.ts";

export interface NodeRow {
  readonly name: string;
  readonly tunnel_id: string;
  readonly created_at: number;
}

export const findNode = (env: Env, name: string): Promise<NodeRow | null> =>
  env.DB.prepare("SELECT * FROM nodes WHERE name = ?")
    .bind(name)
    .first<NodeRow>();

export async function listNodes(env: Env): Promise<ReadonlyArray<NodeRow>> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM nodes ORDER BY name",
  ).all<NodeRow>();
  return results;
}

/**
 * Gives the node a fresh tunnel and sends its hostname there. A machine that
 * held the name before keeps the old tunnel's token, so that tunnel is deleted.
 */
export async function provisionNode(
  env: Env,
  name: string,
  userCode: string,
): Promise<void> {
  const previous = await findNode(env, name);
  const host = nodeHost(env, name);
  const tunnelId = await createTunnel(env, name, host);
  try {
    await pointDnsAtTunnel(env, host, tunnelId);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO nodes (name, tunnel_id, created_at) VALUES (?1, ?2, ?3) ON CONFLICT (name) DO UPDATE SET tunnel_id = ?2, created_at = ?3",
      ).bind(name, tunnelId, Date.now()),
      env.DB.prepare(
        "UPDATE enrollments SET status = 'approved', tunnel_id = ? WHERE user_code = ?",
      ).bind(tunnelId, userCode),
    ]);
  } catch (error) {
    await deleteTunnel(env, tunnelId);
    throw error;
  }
  if (previous !== null) await deleteTunnel(env, previous.tunnel_id);
}

export async function removeNode(env: Env, node: NodeRow): Promise<void> {
  await deleteDnsRecord(env, nodeHost(env, node.name));
  await deleteTunnel(env, node.tunnel_id);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM enrollments WHERE tunnel_id = ?").bind(
      node.tunnel_id,
    ),
    env.DB.prepare("DELETE FROM nodes WHERE name = ? AND tunnel_id = ?").bind(
      node.name,
      node.tunnel_id,
    ),
  ]);
}
