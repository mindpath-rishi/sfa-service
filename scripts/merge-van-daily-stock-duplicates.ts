import { config } from 'dotenv';
import mongoose from 'mongoose';
import { resolve } from 'path';

/**
 * Van day stock has one row per product per work session. Rows used to be
 * matched by calendar date too, so a top-up accepted on a later day (or a
 * sale after midnight) could open a second row for the same session and
 * product; the day summary read only one of them (closing showed -1 for stock
 * the van had).
 *
 * This merges such rows into the oldest one: quantities are added up, applied
 * offline transaction ids are combined, and the other rows are soft-deleted
 * (isDeleted, mergedInto) so nothing is lost. Dry run by default.
 *
 *   npm run migrate:merge-van-daily-stock                 # report only
 *   npm run migrate:merge-van-daily-stock -- --apply
 *   npm run migrate:merge-van-daily-stock -- --session=WID24816741 --apply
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
const onlySession = process.argv
  .find((arg) => arg.startsWith('--session='))
  ?.slice('--session='.length);

/** Quantity fields that are added up when rows are merged. */
const SUMMED = [
  'openingQty',
  'openingCases',
  'openingPieces',
  'inQty',
  'inCases',
  'inPieces',
  'outQty',
  'outCases',
  'outPieces',
  'adjustmentQty',
  'adjustmentCases',
  'adjustmentPieces',
  'closingQty',
  'closingCases',
  'closingPieces',
] as const;

type Row = Record<string, any>;

/** The values the kept row gets: sums of all rows, ids combined. */
export const mergedValues = (rows: Row[]) => {
  const values: Record<string, unknown> = {};
  for (const field of SUMMED) {
    if (rows.some((row) => row[field] != null))
      values[field] = rows.reduce(
        (sum, row) => sum + (Number(row[field]) || 0),
        0,
      );
  }
  const applied = [
    ...new Set(rows.flatMap((row) => row.appliedOfflineTransactionIds ?? [])),
  ];
  if (applied.length) values.appliedOfflineTransactionIds = applied;
  return values;
};

const run = async () => {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI is required');

  const connection = await mongoose.createConnection(uri).asPromise();
  try {
    const dailyStock = connection.collection('van_daily_stock');
    const groups = await dailyStock
      .aggregate<{
        _id: { workSessionId: string; vanId: string; productId: string };
        ids: mongoose.Types.ObjectId[];
      }>([
        {
          $match: {
            workSessionId: onlySession ?? { $nin: [null, ''] },
            isDeleted: { $ne: true },
          },
        },
        {
          $group: {
            _id: {
              workSessionId: '$workSessionId',
              vanId: '$vanId',
              productId: '$productId',
            },
            ids: { $push: '$_id' },
            count: { $sum: 1 },
          },
        },
        { $match: { count: { $gt: 1 } } },
      ])
      .toArray();

    console.log(
      `${groups.length} session/product pair(s) with more than one row${apply ? '' : ' (dry run: pass --apply to merge)'}`,
    );

    for (const group of groups) {
      const rows = await dailyStock
        .find({ _id: { $in: group.ids } })
        .sort({ createdAt: 1, _id: 1 })
        .toArray();
      const [keep, ...others] = rows;
      const values = mergedValues(rows);
      const { workSessionId, vanId, productId } = group._id;
      console.log(
        `${workSessionId} ${vanId} ${productId}: ${rows.length} rows -> closing ${String(values.closingQty)} (was ${rows.map((row) => row.closingQty).join(' + ')})`,
      );
      if (!apply) continue;

      const now = new Date();
      await dailyStock.updateOne(
        { _id: keep._id },
        { $set: { ...values, updatedAt: now } },
      );
      await dailyStock.updateMany(
        { _id: { $in: others.map((row) => row._id) } },
        {
          $set: {
            isDeleted: true,
            deletedAt: now,
            mergedInto: keep.vanDailyStockId ?? String(keep._id),
            updatedAt: now,
          },
        },
      );
    }
    if (apply) console.log('Merged.');
  } finally {
    await connection.close();
  }
};

if (require.main === module) {
  run().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
