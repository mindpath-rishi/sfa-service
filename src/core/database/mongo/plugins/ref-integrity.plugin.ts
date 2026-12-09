import { BadRequestException, ConflictException } from '@nestjs/common';
import { ClientSession, Connection, Schema } from 'mongoose';

/**
 * Referential integrity for string business-ID references.
 *
 * Any schema path declared with `ref: '<Model>'` (where <Model> is listed in
 * REF_KEYS) is checked on write: the referenced record must exist, matched on
 * the target model's business key (e.g. Customer.customerId).
 *
 * Covered:  save / create / insertMany (document validation, incl. arrays of
 *           subdocuments one level deep) and updateOne / updateMany /
 *           findOneAndUpdate / replaceOne ($set, $setOnInsert, top-level,
 *           $push / $addToSet).
 * Not covered: Model.bulkWrite and raw `connection.collection()` writes.
 *
 * Only paths that are new or modified are checked, so existing documents with
 * stale references can still be updated on unrelated fields. Lookups use the
 * raw collection (no middleware), so soft-deleted targets still count as
 * existing, and run inside the caller's session when there is one.
 */

/** Model name -> business key field on that model. */
export const REF_KEYS: Record<string, string> = {
  Channel: 'channelId',
  Country: 'countryId',
  Customer: 'customerId',
  CustomerCategory: 'customerCategoryId',
  Employee: 'employeeId',
  Expense: 'expenseId',
  ExpenseRate: 'rateId',
  InteractionLog: 'interactionId',
  Market: 'marketId',
  Media: 'mediaId',
  OutletType: 'outletTypeId',
  Position: 'positionId',
  Product: 'productId',
  ProductCategory: 'categoryId',
  Province: 'provinceId',
  Role: 'roleId',
  Route: 'routeId',
  RouteSession: 'routeSessionId',
  Sale: 'saleId',
  Scheme: 'schemeId',
  ShopVisit: 'visitId',
  StockCount: 'stockCountId',
  StockSales: 'stockSalesId',
  Van: 'vanId',
  VanInventoryTopup: 'vanInventoryTopupId',
  WorkSession: 'workSessionId',
};

/** Log / telemetry collections: refs are documentation only, never enforced. */
const UNENFORCED_COLLECTIONS = new Set([
  'audit_logs',
  'offline_sync_audit_logs',
  'user_devices',
  'user_device_status',
  'notifications',
  'productivity_reports',
]);

type RefPath = { path: string; model: string; isArray: boolean };
type SubdocRefPath = { arrayPath: string; field: string; model: string };

/* ---------- short-lived cache of confirmed refs (non-transactional only) ---------- */
const CACHE_TTL_MS = 30_000;
const CACHE_MAX = 5_000;
const confirmed = new Map<string, number>();

const cacheHas = (key: string) => {
  const exp = confirmed.get(key);
  if (exp === undefined) return false;
  if (exp < Date.now()) {
    confirmed.delete(key);
    return false;
  }
  return true;
};
const cacheAdd = (key: string) => {
  if (confirmed.size >= CACHE_MAX) confirmed.clear();
  confirmed.set(key, Date.now() + CACHE_TTL_MS);
};

const refOf = (options: any): string | undefined => {
  const ref = Array.isArray(options?.type) ? options.type[0]?.ref : undefined;
  const r = options?.ref ?? ref;
  return typeof r === 'string' && REF_KEYS[r] ? r : undefined;
};

const collectRefPaths = (schema: Schema): RefPath[] => {
  const out: RefPath[] = [];
  schema.eachPath((path, type: any) => {
    const model = refOf(type.options) ?? refOf(type.caster?.options);
    if (model) out.push({ path, model, isArray: type.instance === 'Array' });
  });
  return out;
};

const collectSubdocRefPaths = (schema: Schema): SubdocRefPath[] => {
  const out: SubdocRefPath[] = [];
  schema.eachPath((arrayPath, type: any) => {
    const child: Schema | undefined = type.schema;
    if (!child || type.instance !== 'Array') return;
    for (const { path, model, isArray } of collectRefPaths(child)) {
      if (!isArray) out.push({ arrayPath, field: path, model });
    }
  });
  return out;
};

const addValues = (
  bucket: Map<string, Set<string>>,
  model: string,
  value: unknown,
) => {
  const values = Array.isArray(value) ? value : [value];
  for (const v of values) {
    if (v === null || v === undefined || v === '') continue;
    if (typeof v === 'object') {
      // $push/$addToSet with { $each: [...] }
      const each = (v as any).$each;
      if (Array.isArray(each)) addValues(bucket, model, each);
      continue;
    }
    if (!bucket.has(model)) bucket.set(model, new Set());
    bucket.get(model)!.add(String(v));
  }
};

const verify = async (
  connection: Connection,
  bucket: Map<string, Set<string>>,
  session: ClientSession | null | undefined,
) => {
  for (const [model, ids] of bucket) {
    const key = REF_KEYS[model];
    const pending = [...ids].filter(
      (id) => session || !cacheHas(`${model}:${id}`),
    );
    if (!pending.length) continue;

    const target = connection.models[model];
    if (!target) continue; // model not registered on this connection

    const found = await target.collection.distinct(
      key,
      { [key]: { $in: pending } },
      session ? { session } : {},
    );
    const foundSet = new Set(found.map(String));
    const missing = pending.filter((id) => !foundSet.has(id));
    if (missing.length) {
      throw new BadRequestException(
        `Invalid reference: ${model} not found for ${key} ${missing
          .slice(0, 5)
          .join(', ')}${missing.length > 5 ? ', ...' : ''}`,
      );
    }
    if (!session) pending.forEach((id) => cacheAdd(`${model}:${id}`));
  }
};

const UPDATE_OPS = ['$set', '$setOnInsert', '$push', '$addToSet'];

export function refIntegrityPlugin(schema: Schema) {
  const collection = (schema as any).options?.collection as string | undefined;
  if (collection && UNENFORCED_COLLECTIONS.has(collection)) return;

  const refPaths = collectRefPaths(schema);
  const subdocRefPaths = collectSubdocRefPaths(schema);
  if (!refPaths.length && !subdocRefPaths.length) return;

  /* ---------------- save / create / insertMany ---------------- */
  schema.pre('validate', async function () {
    const doc: any = this;
    if (doc.$isSubdocument) return; // checked from the parent document

    const bucket = new Map<string, Set<string>>();
    for (const { path, model } of refPaths) {
      if (doc.isNew || doc.isModified(path))
        addValues(bucket, model, doc.get(path));
    }
    for (const { arrayPath, field, model } of subdocRefPaths) {
      if (!doc.isNew && !doc.isModified(arrayPath)) continue;
      const items = doc.get(arrayPath) ?? [];
      addValues(
        bucket,
        model,
        items.map((item: any) => item?.[field]),
      );
    }
    if (bucket.size) await verify(doc.db, bucket, doc.$session());
  });

  /* ---------------- query updates ---------------- */
  schema.pre(
    ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne'],
    { document: false, query: true },
    async function () {
      const query: any = this;
      const update = query.getUpdate();
      if (!update || Array.isArray(update)) return; // aggregation-pipeline updates skipped

      const bucket = new Map<string, Set<string>>();
      const sources = [
        update,
        ...UPDATE_OPS.map((op) => update[op]).filter(Boolean),
      ];
      for (const { path, model } of refPaths) {
        for (const src of sources) {
          if (Object.prototype.hasOwnProperty.call(src, path)) {
            addValues(bucket, model, src[path]);
          }
        }
      }
      if (bucket.size) {
        await verify(query.model.db, bucket, query.getOptions().session);
      }
    },
  );
}

/* ======================================================================
 * DELETE PROTECTION (restrict)
 * ====================================================================== */

/**
 * Models whose live records block deleting what they reference: master /
 * setup data. Transactional history (sales, visits, sessions, payments,
 * stock movements, logs) never blocks, because deletes are soft and history
 * still resolves to the soft-deleted record.
 */
export const BLOCKING_MODELS = new Set([
  'Country',
  'Province',
  'Market',
  'Channel',
  'CustomerCategory',
  'OutletType',
  'Customer',
  'Route',
  'RouteCustomerMapping',
  'Product',
  'ProductCategory',
  'Price',
  'Scheme',
  'Role',
  'Position',
  'Employee',
  'Van',
]);

/** Referencing records in these states do not block a delete. */
const INACTIVE_STATUSES = ['INACTIVE'];

type ReverseRef = { model: string; path: string };
const reverseRefCache = new WeakMap<Connection, Map<string, ReverseRef[]>>();

/** target model -> [{ referencing model, path }] for blocking models. */
const reverseRefs = (connection: Connection): Map<string, ReverseRef[]> => {
  const cached = reverseRefCache.get(connection);
  // models register lazily; rebuild if new ones appeared since last build
  if (
    cached &&
    (cached as any).__count === Object.keys(connection.models).length
  ) {
    return cached;
  }
  const map = new Map<string, ReverseRef[]>();
  for (const [name, model] of Object.entries(connection.models)) {
    if (!BLOCKING_MODELS.has(name)) continue;
    const add = (target: string, path: string) => {
      if (!map.has(target)) map.set(target, []);
      map.get(target)!.push({ model: name, path });
    };
    for (const { path, model: target } of collectRefPaths(model.schema)) {
      add(target, path);
    }
    for (const { arrayPath, field, model: target } of collectSubdocRefPaths(
      model.schema,
    )) {
      add(target, `${arrayPath}.${field}`);
    }
  }
  (map as any).__count = Object.keys(connection.models).length;
  reverseRefCache.set(connection, map);
  return map;
};

/**
 * Throw 409 if any live setup record still references the given records of
 * `modelName` (matched on its business key). Uses raw collection reads (no
 * middleware) inside the caller's session, so references removed earlier in
 * the same transaction (e.g. a route's mappings) are already gone.
 */
export async function assertNotReferenced(
  connection: Connection,
  modelName: string,
  ids: string[],
  session?: ClientSession | null,
): Promise<void> {
  const key = REF_KEYS[modelName];
  const values = [...new Set(ids.filter(Boolean).map(String))];
  if (!key || !values.length) return;

  const blockers: string[] = [];
  for (const { model, path } of reverseRefs(connection).get(modelName) ?? []) {
    const target = connection.models[model];
    if (!target) continue;
    const hit = await target.collection.findOne(
      {
        [path]: { $in: values },
        isDeleted: { $ne: true },
        status: { $nin: INACTIVE_STATUSES },
      },
      {
        projection: { _id: 1 },
        maxTimeMS: 10_000,
        ...(session ? { session } : {}),
      },
    );
    if (hit && !blockers.includes(model)) blockers.push(model);
  }

  if (blockers.length) {
    throw new ConflictException(
      `Cannot delete ${modelName} ${values.slice(0, 3).join(', ')}: still used by ${blockers.join(', ')}. Remove or reassign those first.`,
    );
  }
}

/* ---------------- restrict on every delete path ---------------- */

const KEY_BATCH = 1000;

/** Business keys of the documents a query would delete, checked in batches. */
async function assertQueryTargetsNotReferenced(
  query: any,
  onlyLive: boolean,
): Promise<void> {
  const model = query.model;
  const modelName: string = model?.modelName;
  const key = REF_KEYS[modelName];
  if (!key) return;

  const session = query.getOptions().session ?? null;
  const filter = onlyLive
    ? { $and: [query.getFilter(), { isDeleted: { $ne: true } }] }
    : query.getFilter();
  const single = [
    'deleteOne',
    'findOneAndDelete',
    'findOneAndUpdate',
    'updateOne',
  ].includes(query.op);

  // Raw collection cursor: no middleware, no default query options.
  const cursor = model.collection.find(model.translateAliases(filter), {
    projection: { [key]: 1 },
    ...(single ? { limit: 1 } : {}),
    ...(session ? { session } : {}),
  });
  let batch: string[] = [];
  for await (const doc of cursor) {
    if (doc?.[key] !== undefined && doc?.[key] !== null)
      batch.push(String(doc[key]));
    if (batch.length >= KEY_BATCH) {
      await assertNotReferenced(model.db, modelName, batch, session);
      batch = [];
    }
  }
  if (batch.length)
    await assertNotReferenced(model.db, modelName, batch, session);
}

const setsIsDeletedTrue = (update: any): boolean =>
  !!update &&
  !Array.isArray(update) &&
  (update.isDeleted === true || update.$set?.isDeleted === true);

/**
 * Delete protection for every model listed in REF_KEYS, on every delete path:
 * soft deletes (any update that sets isDeleted: true, e.g. repository
 * softDelete) and hard deletes (deleteOne / deleteMany / findOneAndDelete,
 * and document.deleteOne()). Throws 409 while live setup data references the
 * record (see BLOCKING_MODELS). Model.bulkWrite and raw collection deletes
 * are not covered.
 */
export function deleteRestrictPlugin(schema: Schema) {
  schema.pre(
    ['deleteOne', 'deleteMany', 'findOneAndDelete'],
    { document: false, query: true },
    async function () {
      await assertQueryTargetsNotReferenced(this, false);
    },
  );

  schema.pre(
    ['updateOne', 'updateMany', 'findOneAndUpdate'],
    { document: false, query: true },
    async function () {
      const query: any = this;
      if (setsIsDeletedTrue(query.getUpdate())) {
        await assertQueryTargetsNotReferenced(query, true);
      }
    },
  );

  schema.pre('deleteOne', { document: true, query: false }, async function () {
    const doc: any = this;
    if (doc.$isSubdocument) return;
    const modelName: string = doc.constructor?.modelName;
    const key = REF_KEYS[modelName];
    if (!key || doc.get(key) == null) return;
    await assertNotReferenced(
      doc.db,
      modelName,
      [String(doc.get(key))],
      doc.$session(),
    );
  });
}
