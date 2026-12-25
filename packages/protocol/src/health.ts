import * as Schema from "effect/Schema";

/** What a machine's daemon answers on `/health`. */
export const HealthResponse = Schema.Struct({
  ok: Schema.Literal(true),
  uptimeMs: Schema.Int,
  activeJobs: Schema.Int,
});
export type HealthResponse = typeof HealthResponse.Type;
