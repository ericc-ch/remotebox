import * as Schema from "effect/Schema";

/** What a machine's daemon answers on `/health`. */
export const HealthResponse = Schema.Struct({
  ok: Schema.Literal(true),
  /** The user's home folder, so a caller knows a folder to run commands in. */
  home: Schema.String,
  uptimeMs: Schema.Int,
  activeJobs: Schema.Int,
});
export type HealthResponse = typeof HealthResponse.Type;
