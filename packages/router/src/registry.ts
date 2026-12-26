import * as D1Client from "@effect/sql-d1/D1Client";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as String from "effect/String";

const ENROLLMENT_TTL = Duration.minutes(10);

const Node = Schema.Struct({
  name: Schema.String,
  tunnelId: Schema.String,
  /** Lets the machine prove who it is when it leaves. */
  tokenHash: Schema.String,
});
export type Node = typeof Node.Type;

const Enrollment = Schema.Struct({
  userCode: Schema.String,
  node: Schema.String,
  port: Schema.Int,
  status: Schema.Literals(["pending", "approving", "approved"]),
  /** Set from approval until the machine picks up its config. */
  tunnelId: Schema.NullOr(Schema.String),
});

/** What a machine asks for when it enrolls. */
const Claimed = Schema.Struct({ node: Schema.String, port: Schema.Int });
export type Claimed = typeof Claimed.Type;

/**
 * The enrolled machines, and the enrollments in progress. The router's own
 * database failing is a defect: no caller can do anything about it.
 */
export class Registry extends Context.Service<Registry>()(
  "@remotebox/router/Registry",
  {
    make: Effect.gen(function* () {
      const sql = yield* D1Client.D1Client;

      const selectNode = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: Node,
        execute: (name) => sql`SELECT * FROM nodes WHERE name = ${name}`,
      });
      const findNode = Effect.fn("Registry.findNode")(function* (name: string) {
        return yield* selectNode(name);
      }, Effect.orDie);

      const selectNodes = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Node,
        execute: () => sql`SELECT * FROM nodes ORDER BY name`,
      });
      const listNodes = Effect.fn("Registry.listNodes")(function* () {
        return yield* selectNodes();
      }, Effect.orDie);

      const forgetNode = Effect.fn("Registry.forgetNode")(function* ({
        name,
        tunnelId,
      }: Node) {
        yield* sql.batch([
          sql`DELETE FROM enrollments WHERE tunnel_id = ${tunnelId}`,
          sql`DELETE FROM nodes WHERE name = ${name} AND tunnel_id = ${tunnelId}`,
        ]);
      }, Effect.orDie);

      const open = Effect.fn("Registry.open")(function* (enrollment: {
        readonly deviceHash: string;
        readonly userCode: string;
        readonly node: string;
        readonly port: number;
      }) {
        const now = yield* Clock.currentTimeMillis;
        const expiresAt = now + Duration.toMillis(ENROLLMENT_TTL);
        yield* sql.batch([
          sql`DELETE FROM enrollments WHERE expires_at <= ${now}`,
          sql`INSERT INTO enrollments ${sql.insert({ ...enrollment, status: "pending", expiresAt })}`,
        ]);
      }, Effect.orDie);

      const selectByDevice = SqlSchema.findOneOption({
        Request: Schema.Struct({ deviceHash: Schema.String, now: Schema.Int }),
        Result: Enrollment,
        execute: ({ deviceHash, now }) =>
          sql`SELECT * FROM enrollments WHERE device_hash = ${deviceHash} AND expires_at > ${now}`,
      });
      const findByDevice = Effect.fn("Registry.findByDevice")(function* (
        deviceHash: string,
      ) {
        const now = yield* Clock.currentTimeMillis;
        return yield* selectByDevice({ deviceHash, now });
      }, Effect.orDie);

      const selectByUserCode = SqlSchema.findOneOption({
        Request: Schema.Struct({ userCode: Schema.String, now: Schema.Int }),
        Result: Enrollment,
        execute: ({ userCode, now }) =>
          sql`SELECT * FROM enrollments WHERE user_code = ${userCode} AND expires_at > ${now}`,
      });
      const findByUserCode = Effect.fn("Registry.findByUserCode")(function* (
        userCode: string,
      ) {
        const now = yield* Clock.currentTimeMillis;
        return yield* selectByUserCode({ userCode, now });
      }, Effect.orDie);

      const updateToApproving = SqlSchema.findOneOption({
        Request: Schema.Struct({ userCode: Schema.String, now: Schema.Int }),
        Result: Claimed,
        execute: ({ userCode, now }) =>
          sql`UPDATE enrollments SET status = 'approving' WHERE user_code = ${userCode} AND status = 'pending' AND expires_at > ${now} RETURNING node, port`,
      });
      /** Only one caller gets it, so a double click can't create two tunnels. */
      const claimApproval = Effect.fn("Registry.claimApproval")(function* (
        userCode: string,
      ) {
        const now = yield* Clock.currentTimeMillis;
        return yield* updateToApproving({ userCode, now });
      }, Effect.orDie);

      const releaseApproval = Effect.fn("Registry.releaseApproval")(function* (
        userCode: string,
      ) {
        yield* sql`UPDATE enrollments SET status = 'pending' WHERE user_code = ${userCode} AND status = 'approving'`;
      }, Effect.orDie);

      const finishApproval = Effect.fn("Registry.finishApproval")(function* (
        userCode: string,
        node: Node,
      ) {
        const createdAt = yield* Clock.currentTimeMillis;
        yield* sql.batch([
          sql`INSERT INTO nodes ${sql.insert({ ...node, createdAt })} ON CONFLICT (name) DO UPDATE SET tunnel_id = excluded.tunnel_id, token_hash = excluded.token_hash, created_at = excluded.created_at`,
          sql`UPDATE enrollments SET status = 'approved', tunnel_id = ${node.tunnelId} WHERE user_code = ${userCode}`,
        ]);
      }, Effect.orDie);

      const deny = Effect.fn("Registry.deny")(function* (userCode: string) {
        yield* sql`DELETE FROM enrollments WHERE user_code = ${userCode} AND status = 'pending'`;
      }, Effect.orDie);

      /** True for only one caller, which makes the pickup happen once. */
      const claimPickup = Effect.fn("Registry.claimPickup")(function* (
        deviceHash: string,
      ) {
        const taken = yield* sql`UPDATE enrollments SET tunnel_id = NULL WHERE device_hash = ${deviceHash} AND tunnel_id IS NOT NULL RETURNING node`;
        return taken.length > 0;
      }, Effect.orDie);

      return {
        findNode,
        listNodes,
        forgetNode,
        open,
        findByDevice,
        findByUserCode,
        claimApproval,
        releaseApproval,
        finishApproval,
        deny,
        claimPickup,
      };
    }),
  },
) {
  static readonly layer = (db: D1Database) =>
    Layer.effect(this, this.make).pipe(
      Layer.provide(
        D1Client.layer({
          db,
          transformQueryNames: String.camelToSnake,
          transformResultNames: String.snakeToCamel,
        }),
      ),
    );
}
