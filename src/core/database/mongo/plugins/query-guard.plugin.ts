import { Schema } from 'mongoose';

/**
 * Global guard rails for reads at large data volumes.
 *
 * - Every read / aggregation gets a server-side time limit (maxTimeMS) unless
 *   the caller set one, so a missing index or an expensive search fails fast
 *   instead of tying up the database for every other request.
 *   Override per query with `.maxTimeMS(n)` (0 = no limit, e.g. for scripts).
 * - Aggregations may spill large sorts / groups to disk instead of failing at
 *   the 100MB in-memory stage limit.
 *
 * Writes are intentionally not time-limited: aborting an updateMany midway
 * would leave partially-applied changes.
 */
export const DEFAULT_MAX_TIME_MS =
  Number(process.env.MONGO_MAX_TIME_MS) || 30_000;

const READ_OPS = ['find', 'findOne', 'countDocuments', 'distinct'] as const;

export function queryGuardPlugin(schema: Schema) {
  schema.pre(READ_OPS as any, { document: false, query: true }, function () {
    const query: any = this;
    if (query.getOptions().maxTimeMS === undefined) {
      query.maxTimeMS(DEFAULT_MAX_TIME_MS);
    }
  });

  schema.pre('aggregate', function () {
    const agg: any = this;
    agg.options ??= {};
    if (agg.options.maxTimeMS === undefined) {
      agg.options.maxTimeMS = DEFAULT_MAX_TIME_MS;
    }
    if (agg.options.allowDiskUse === undefined) {
      agg.options.allowDiskUse = true;
    }
  });
}
