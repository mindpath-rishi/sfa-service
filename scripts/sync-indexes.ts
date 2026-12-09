import { config } from 'dotenv';
import { readdirSync } from 'fs';
import mongoose, { Schema } from 'mongoose';
import { join, resolve } from 'path';
import { timestampsPlugin } from 'src/core/database/mongo/plugins/timestamps.plugin';
import { softDeletePlugin } from 'src/core/database/mongo/plugins/soft-delete.plugin';
import { syncAuditPlugin } from 'src/core/database/mongo/plugins/sync-audit.plugin';

/**
 * Production runs with autoIndex off, so indexes declared in the schemas are
 * never built there automatically. This script compares every schema's indexes
 * with the database.
 *
 *   npm run migrate:sync-indexes                         # report only
 *   npm run migrate:sync-indexes -- --apply              # create missing indexes
 *   npm run migrate:sync-indexes -- --apply --drop-old   # + drop replaced *isDeleted_1
 *
 * Run `npm run migrate:unique-visit-indexes` first: it fixes the non_sale
 * visitId index this script reports as a conflict.
 *
 * It never drops any other index: anything else listed under "extra in DB"
 * may be a manual index, so review those by hand.
 * Run off-peak: index builds on very large collections take a while.
 */

const environment = process.env.NODE_ENV?.trim() || 'development';
config({
  path: [
    resolve(__dirname, `../.env.${environment}`),
    resolve(__dirname, '../.env'),
  ],
  quiet: true,
});

const apply = process.argv.includes('--apply');
const dropOld = process.argv.includes('--drop-old');

/**
 * Replaced by { isDeleted: 1, createdAt: -1 }: the old single-field index, and
 * the nested ones (address.isDeleted_1, sales.isDeleted_1, ...) the soft-delete
 * plugin used to add for sub-documents.
 */
const isReplaced = (name: string) => /(^|\.)isDeleted_1$/.test(name);

const SCHEMA_DIR = resolve(__dirname, '../src/core/database/mongo/schema');

const loadSchemas = (): { name: string; schema: Schema }[] => {
  const found: { name: string; schema: Schema }[] = [];
  for (const file of readdirSync(SCHEMA_DIR)) {
    if (!/\.schema\.ts$/.test(file)) continue;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(join(SCHEMA_DIR, file));
    for (const [key, value] of Object.entries(mod)) {
      if (value instanceof Schema && key.endsWith('Schema')) {
        found.push({ name: key.slice(0, -'Schema'.length), schema: value });
      }
    }
  }
  return found;
};

const syncIndexes = async () => {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI is required');

  const connection = await mongoose
    .createConnection(uri, { autoIndex: false, autoCreate: false })
    .asPromise();

  // Same index-adding plugins as the app (see mongo.config.ts).
  connection.plugin(timestampsPlugin);
  connection.plugin(softDeletePlugin);
  connection.plugin(syncAuditPlugin);

  let missing = 0;
  let failed = 0;

  try {
    for (const { name, schema } of loadSchemas()) {
      const model = connection.model(name, schema);
      const collection = model.collection.collectionName;

      let diff: { toCreate: unknown[]; toDrop: string[] };
      try {
        diff = (await model.diffIndexes()) as typeof diff;
      } catch (error) {
        console.error(`✖ ${collection}: ${(error as Error).message}`);
        failed++;
        continue;
      }

      const replaced = diff.toDrop.filter(isReplaced);
      const extra = diff.toDrop.filter((n) => !isReplaced(n));
      if (!diff.toCreate.length && !replaced.length && !extra.length) continue;

      console.log(`\n${collection}`);
      for (const spec of diff.toCreate) {
        console.log(`  + missing   ${JSON.stringify(spec)}`);
      }
      for (const n of replaced) console.log(`  - replaced  ${n}`);
      for (const n of extra) console.log(`  ? extra in DB (not dropped)  ${n}`);
      missing += diff.toCreate.length;

      if (!apply) continue;

      try {
        if (diff.toCreate.length) {
          await model.createIndexes();
          console.log(`  ✔ created ${diff.toCreate.length}`);
        }
        if (dropOld) {
          for (const n of replaced) {
            await model.collection.dropIndex(n);
            console.log(`  ✔ dropped ${n}`);
          }
        }
      } catch (error) {
        // e.g. IndexOptionsConflict: same keys exist under another name/options.
        console.error(`  ✖ ${(error as Error).message}`);
        failed++;
      }
    }

    console.log(
      `\n${apply ? 'Applied' : 'Dry run'}: ${missing} missing index(es), ${failed} failure(s).` +
        (apply ? '' : ' Re-run with --apply to create them.'),
    );
    if (failed) process.exitCode = 1;
  } finally {
    await connection.close();
  }
};

syncIndexes().catch((error) => {
  console.error(error);
  process.exit(1);
});
