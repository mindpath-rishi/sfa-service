import mongoose, { Schema } from 'mongoose';
import { MongoRepository, MAX_COUNT } from '../mongo.repository';
import { DEFAULT_MAX_TIME_MS, queryGuardPlugin } from './query-guard.plugin';
import { softDeletePlugin } from './soft-delete.plugin';

describe('scale guards', () => {
  const conn = mongoose.createConnection();
  conn.plugin(softDeletePlugin);
  conn.plugin(queryGuardPlugin);

  const child = new Schema({ name: String });
  const Thing = conn.model(
    'Thing',
    new Schema(
      { name: String, kids: [child] },
      { timestamps: true, bufferCommands: false },
    ),
  );

  afterAll(() => conn.close());

  describe('softDeletePlugin', () => {
    it('indexes { isDeleted, createdAt } on the collection only, not on children', () => {
      const keys = Thing.schema.indexes().map(([k]) => JSON.stringify(k));
      expect(keys).toContain(JSON.stringify({ isDeleted: 1, createdAt: -1 }));
      expect(keys.some((k) => k.includes('kids.'))).toBe(false);
      expect(keys).not.toContain(JSON.stringify({ isDeleted: 1 }));
    });
  });

  describe('queryGuardPlugin', () => {
    // No server is connected (bufferCommands off): exec runs the pre hooks,
    // then fails at the driver. The hooks' effect stays on the query object.
    const tryExec = (q: { exec: () => Promise<unknown> }) =>
      q.exec().catch(() => undefined);

    it('sets a default maxTimeMS on reads', async () => {
      for (const q of [
        Thing.find({}),
        Thing.findOne({}),
        Thing.countDocuments({}),
      ]) {
        await tryExec(q);
        expect(q.getOptions().maxTimeMS).toBe(DEFAULT_MAX_TIME_MS);
      }
    });

    it('keeps an explicit maxTimeMS (0 = unlimited)', async () => {
      const q = Thing.find({}).maxTimeMS(0);
      await tryExec(q);
      expect(q.getOptions().maxTimeMS).toBe(0);
    });

    it('sets maxTimeMS + allowDiskUse on aggregations', async () => {
      const agg: any = Thing.aggregate([{ $match: {} }]);
      await tryExec(agg);
      expect(agg.options.maxTimeMS).toBe(DEFAULT_MAX_TIME_MS);
      expect(agg.options.allowDiskUse).toBe(true);
    });
  });

  describe('MongoRepository pagination', () => {
    class Repo extends MongoRepository<any> {
      constructor() {
        super(Thing as any);
      }
    }
    const repo = new Repo();

    afterEach(() => jest.restoreAllMocks());

    it('caps the total and flags it', async () => {
      jest
        .spyOn(Thing, 'countDocuments')
        .mockResolvedValue((MAX_COUNT + 1) as never);
      jest.spyOn(Thing, 'aggregate').mockReturnValue({
        session: jest.fn(),
        exec: jest.fn().mockResolvedValue([{ a: 1 }]),
      } as any);

      const res = await repo.aggregatePage(
        {},
        { page: 1, limit: 20, sort: { createdAt: -1 } },
      );

      expect(Thing.countDocuments).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ limit: MAX_COUNT + 1 }),
      );
      expect(res.meta).toEqual({
        total: MAX_COUNT,
        page: 1,
        limit: 20,
        totalPages: Math.ceil(MAX_COUNT / 20),
        totalIsCapped: true,
        nextCursor: null,
      });
    });

    it('paginates first and runs enrich stages after $limit', async () => {
      jest.spyOn(Thing, 'countDocuments').mockResolvedValue(3 as never);
      const agg = jest.spyOn(Thing, 'aggregate').mockReturnValue({
        session: jest.fn(),
        exec: jest.fn().mockResolvedValue([]),
      } as any);
      const lookup = {
        $lookup: { from: 'x', localField: 'a', foreignField: 'b', as: 'c' },
      };

      const res = await repo.aggregatePage(
        { status: 'A' },
        { page: 3, limit: 10, sort: { createdAt: -1 }, enrich: [lookup] },
      );

      expect(agg.mock.calls[0][0]).toEqual([
        { $match: { status: 'A' } },
        { $sort: { createdAt: -1 } },
        { $skip: 20 },
        { $limit: 10 },
        { $set: { __cursorKey: '$createdAt' } }, // sort value kept for nextCursor
        lookup,
      ]);
      expect(res.meta).toEqual({
        total: 3,
        page: 3,
        limit: 10,
        totalPages: 1,
        nextCursor: null,
      });
    });

    it('resumes from a cursor instead of skipping pages', async () => {
      jest.spyOn(Thing, 'countDocuments').mockResolvedValue(50 as never);
      const t = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));
      const rows = [t(9), t(8)].map((createdAt) => ({
        createdAt,
        __cursorKey: createdAt,
      }));
      const agg = jest.spyOn(Thing, 'aggregate').mockReturnValue({
        session: jest.fn(),
        exec: jest.fn().mockResolvedValue(rows),
      } as any);

      const first = await repo.aggregatePage(
        { status: 'A' },
        { limit: 2, sort: { createdAt: -1 } },
      );
      expect(first.items).toEqual([{ createdAt: t(9) }, { createdAt: t(8) }]);
      expect(first.meta.nextCursor).toEqual(expect.any(String));

      await repo.aggregatePage(
        { status: 'A' },
        { limit: 2, sort: { createdAt: -1 }, cursor: first.meta.nextCursor! },
      );
      expect(agg.mock.calls[1][0].slice(0, 3)).toEqual([
        { $match: { $and: [{ status: 'A' }, { createdAt: { $lte: t(8) } }] } },
        { $sort: { createdAt: -1 } },
        { $skip: 1 },
      ]);
    });
  });
});
