import { Schema } from 'mongoose';

/**
 * Index-backed "search as you type" without Atlas Search.
 *
 * A `/term/i` regex can't use an index, so on tens of millions of documents it
 * scans the whole collection. Instead every document stores the lowercase
 * prefixes of each word in its searchable fields:
 *
 *   name "Ali Shop" → ["al", "ali", "sh", "sho", "shop"]
 *
 * and a search for "ali sho" becomes `searchTokens: { $all: ["ali", "sho"] }`,
 * answered from a multikey index. Matching is "every typed word is the start of
 * some word" (Google-style), not "substring anywhere".
 */

export const SEARCH_TOKENS_FIELD = 'searchTokens';
const MIN_PREFIX = 2;
const MAX_PREFIX = 15;

const words = (value: unknown): string[] =>
  String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** Stored tokens for a document's searchable values. */
export function buildSearchTokens(values: unknown[]): string[] {
  const tokens = new Set<string>();
  for (const value of values) {
    for (const word of words(value)) {
      const max = Math.min(word.length, MAX_PREFIX);
      for (let n = Math.min(MIN_PREFIX, word.length); n <= max; n++) {
        tokens.add(word.slice(0, n));
      }
    }
  }
  return [...tokens];
}

/** Query terms for user input (empty → no token filter). */
export function searchTerms(input: unknown): string[] {
  return [...new Set(words(input).map((w) => w.slice(0, MAX_PREFIX)))].slice(
    0,
    8,
  );
}

export function searchTokensPlugin(
  schema: Schema,
  options: { fields: string[] },
): void {
  const { fields } = options;
  const valuesOf = (doc: any) => fields.map((f) => doc?.[f]);

  schema.add({ [SEARCH_TOKENS_FIELD]: { type: [String], select: false } });
  schema.index({ [SEARCH_TOKENS_FIELD]: 1 });

  schema.pre('save', function () {
    if (this.isNew || fields.some((f) => this.isModified(f))) {
      this.set(SEARCH_TOKENS_FIELD, buildSearchTokens(valuesOf(this)));
    }
  });

  // Mongoose 9: insertMany pre hooks get (docs, options), no `next`.
  (schema as any).pre('insertMany', function (docs: any) {
    for (const doc of Array.isArray(docs) ? docs : [docs]) {
      if (doc) doc[SEARCH_TOKENS_FIELD] = buildSearchTokens(valuesOf(doc));
    }
  });

  // Updates may change one field (e.g. only `name`), but tokens depend on all
  // of them, so recompute from the stored documents after the write.
  const touches = (update: any) =>
    !!update &&
    fields.some(
      (f) =>
        f in update ||
        (update.$set && f in update.$set) ||
        (update.$unset && f in update.$unset),
    );

  for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate'] as const) {
    schema.pre(op, { document: false, query: true }, function () {
      (this as any)._searchTokensDirty = touches(this.getUpdate());
    });
    schema.post(op, { document: false, query: true }, async function () {
      if (!(this as any)._searchTokensDirty) return;
      const model = this.model;
      const session = this.getOptions().session ?? undefined;
      const docs = await model.collection
        .find(this.getFilter(), {
          projection: Object.fromEntries(fields.map((f) => [f, 1])),
          ...(session ? { session } : {}),
          ...(op === 'updateMany' ? {} : { limit: 1 }),
        })
        .toArray();
      if (!docs.length) return;
      await model.collection.bulkWrite(
        docs.map((doc) => ({
          updateOne: {
            filter: { _id: doc._id },
            update: {
              $set: { [SEARCH_TOKENS_FIELD]: buildSearchTokens(valuesOf(doc)) },
            },
          },
        })),
        { ordered: false, ...(session ? { session } : {}) },
      );
    });
  }
}
