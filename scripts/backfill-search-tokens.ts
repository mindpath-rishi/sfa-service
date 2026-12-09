import { config } from 'dotenv';
import mongoose from 'mongoose';
import { resolve } from 'path';
import { buildSearchTokens } from 'src/core/database/mongo/plugins/search-tokens.plugin';
import { CUSTOMER_SEARCH_FIELDS } from 'src/core/database/mongo/schema/customer.schema';

/**
 * Fills `searchTokens` on outlets (customer_master) for index-backed search.
 * Until every outlet has tokens the API keeps using the old regex search.
 * Safe to re-run; processes in _id order, 1000 per batch.
 *
 *   npm run migrate:search-tokens              # count only
 *   npm run migrate:search-tokens -- --apply   # backfill
 *   npm run migrate:search-tokens -- --apply --all   # recompute every outlet
 *
 * Create the index first: npm run migrate:sync-indexes -- --apply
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
const all = process.argv.includes('--all');
const BATCH = 1000;

const backfill = async () => {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI is required');
  const connection = await mongoose.createConnection(uri).asPromise();

  try {
    const outlets = connection.collection('customer_master');
    const filter = all ? {} : { searchTokens: { $exists: false } };
    const pending = await outlets.countDocuments(filter);
    console.log(`customer_master: ${pending} outlet(s) to process`);
    if (!apply || !pending) {
      if (!apply) console.log('Dry run only; re-run with --apply.');
      return;
    }

    const projection = Object.fromEntries(
      CUSTOMER_SEARCH_FIELDS.map((f) => [f, 1]),
    );
    let lastId: mongoose.Types.ObjectId | null = null;
    let done = 0;
    for (;;) {
      const batch = await outlets
        .find(lastId ? { ...filter, _id: { $gt: lastId } } : filter, {
          projection,
        })
        .sort({ _id: 1 })
        .limit(BATCH)
        .toArray();
      if (!batch.length) break;

      await outlets.bulkWrite(
        batch.map((doc) => ({
          updateOne: {
            filter: { _id: doc._id },
            update: {
              $set: {
                searchTokens: buildSearchTokens(
                  CUSTOMER_SEARCH_FIELDS.map((f) => doc[f]),
                ),
              },
            },
          },
        })),
        { ordered: false },
      );
      lastId = batch[batch.length - 1]._id as mongoose.Types.ObjectId;
      done += batch.length;
      console.log(`  ${done}/${pending}`);
    }
    console.log('Done.');
  } finally {
    await connection.close();
  }
};

backfill().catch((error) => {
  console.error(error);
  process.exit(1);
});
