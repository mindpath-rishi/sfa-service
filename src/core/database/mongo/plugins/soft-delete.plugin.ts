import { Schema } from 'mongoose';

/**
 * Schemas embedded in another schema. Global plugins run on the parent first
 * and then on each child, so the parent records its children here and the
 * child invocation can skip collection-level indexes (which Mongoose would
 * otherwise create as `parent.isDeleted` / `parent.createdAt` indexes).
 */
const childSchemas = new WeakSet<Schema>();

export function softDeletePlugin(schema: Schema) {
  for (const child of schema.childSchemas) childSchemas.add(child.schema);

  /**
   * ✅ Skip embedded/sub schemas
   * Most sub documents have `_id: false`
   * Example: urls/meta/address inside main schema
   */
  if (schema.options?._id === false) {
    return;
  }

  // ✅ Do not override if already defined
  if (!schema.path('isDeleted')) {
    schema.add({
      isDeleted: {
        type: Boolean,
        default: false,
      },
    });
  }

  /**
   * Default list query everywhere is `{ isDeleted: false }` sorted by
   * `createdAt: -1`. This compound index serves that filter + sort directly
   * (and any isDeleted-only filter via its prefix). A single-field boolean
   * index on isDeleted is nearly useless at scale and can mislead the planner
   * into scanning + in-memory sorting the whole collection.
   */
  if (!childSchemas.has(schema)) {
    schema.index({ isDeleted: 1, createdAt: -1 });
  }
}
