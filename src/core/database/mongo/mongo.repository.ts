import { BadRequestException } from '@nestjs/common';
import {
  Model,
  ClientSession,
  UpdateQuery,
  ProjectionType,
  HydratedDocument,
  PipelineStage,
} from 'mongoose';
import {
  PaginatedResult,
  PaginationOptions,
  RepoOptions,
} from 'src/shared/interfaces/mongo-repository.interface';
import { FilterQuery, SoftDelete } from './mongo.interface';
import {
  cursorQuery,
  cursorSortKey,
  decodeCursor,
  nextCursor,
} from './cursor.util';

/**
 * Safe replacement for removed mongoose FilterQuery
 */

type Doc<T> = HydratedDocument<T & SoftDelete>;

/** Upper bound for list totals (see countCapped). */
export const MAX_COUNT = Number(process.env.MONGO_MAX_COUNT) || 100_000;

/* ======================================================
 * ADVANCED BASE MONGO REPOSITORY
 * ====================================================== */

export abstract class MongoRepository<T> {
  protected constructor(protected readonly model: Model<Doc<T>>) {}

  /* ======================================================
   * CREATE
   * ====================================================== */

  async save(data: Partial<T>, options?: RepoOptions): Promise<Doc<T>> {
    const doc = new this.model(data);
    await doc.save({ session: options?.session });
    return doc;
  }

  async bulkCreate(
    data: Partial<T>[],
    options?: RepoOptions,
  ): Promise<Doc<T>[]> {
    return this.model.insertMany(data, {
      session: options?.session,
    }) as unknown as Promise<Doc<T>[]>;
  }

  /* ======================================================
   * READ
   * ====================================================== */

  async findOne(
    filter: FilterQuery<T>,
    options?: RepoOptions,
  ): Promise<Doc<T> | null> {
    return this.model
      .findOne(this.applySoftDelete(filter, options))
      .setOptions(options ?? {})
      .exec();
  }

  async findOneWithSelect(
    filter: FilterQuery<T>,
    select: ProjectionType<T>,
    options?: RepoOptions,
  ): Promise<Doc<T> | null> {
    return this.model
      .findOne(this.applySoftDelete(filter, options))
      .select(select)
      .setOptions(options ?? {})
      .exec();
  }

  async findById(id: string, options?: RepoOptions): Promise<Doc<T> | null> {
    return this.model
      .findById(id)
      .setOptions(options ?? {})
      .exec();
  }

  async find(
    filter: FilterQuery<T> = {},
    options?: RepoOptions,
  ): Promise<Doc<T>[]> {
    const query = this.model
      .find(this.applySoftDelete(filter, options))
      .setOptions(options ?? {});

    if (options?.sort) query.sort(options.sort);

    return query.exec();
  }

  async findLean(
    filter: FilterQuery<T> = {},
    options?: RepoOptions,
  ): Promise<Partial<T>[]> {
    const query = this.model
      .find(this.applySoftDelete(filter, options))
      .setOptions(options ?? {});

    if (options?.sort) query.sort(options.sort);

    return query.lean().exec() as Promise<Partial<T>[]>;
  }

  async exists(
    filter: FilterQuery<T>,
    options?: RepoOptions,
  ): Promise<boolean> {
    return Boolean(
      await this.model.exists(this.applySoftDelete(filter, options)),
    );
  }

  /* ======================================================
   * PAGINATION
   * ====================================================== */

  async paginate(
    filter: FilterQuery<T>,
    options: PaginationOptions & RepoOptions,
  ): Promise<PaginatedResult<Doc<T>>> {
    const page = Math.max(1, options.page ?? 1);
    const limit = Math.max(1, options.limit ?? 10);
    const keyset = this.keyset(options.sort, options.cursor);

    const query = this.applySoftDelete(filter, options);
    const pageQuery = keyset.resume
      ? ({ $and: [query, keyset.resume.filter] } as FilterQuery<T>)
      : query;

    const findQuery = this.model
      .find(pageQuery)
      .sort(options.sort)
      .skip(keyset.resume ? keyset.resume.skip : (page - 1) * limit)
      .limit(limit);
    if (options.session) findQuery.session(options.session);

    const [items, count] = await Promise.all([
      (options.lean ? findQuery.lean() : findQuery).exec() as Promise<Doc<T>[]>,
      this.countCapped(query, options.session),
    ]);

    const values = items.map((item: any) =>
      keyset.key ? (item?.get?.(keyset.key) ?? item?.[keyset.key]) : undefined,
    );

    return {
      items,
      meta: {
        ...this.pageMeta(count, page, limit),
        ...keyset.next(values, limit),
      },
    };
  }

  /**
   * Paginated aggregation that stays fast on very large collections:
   * `$match → $sort → $skip → $limit` (index-backed), then `enrich` stages
   * (lookups / addFields / project) run ONLY on the page's rows. The total is
   * a separate capped count instead of a `$facet` that walks every match.
   *
   * `match` must be a plain query on the collection's own fields (no fields
   * produced by lookups), so the count and the page agree.
   */
  async aggregatePage<R = any>(
    match: Record<string, any>,
    options: {
      page?: number;
      limit?: number;
      sort: Record<string, 1 | -1>;
      enrich?: PipelineStage[];
      session?: ClientSession;
      cursor?: string;
    },
  ): Promise<PaginatedResult<R>> {
    const page = Math.max(1, options.page ?? 1);
    const limit = Math.max(1, options.limit ?? 10);

    const keyset = this.keyset(options.sort, options.cursor);
    const CK = '__cursorKey';

    const agg = this.model.aggregate<R>([
      {
        $match: keyset.resume ? { $and: [match, keyset.resume.filter] } : match,
      },
      { $sort: options.sort },
      { $skip: keyset.resume ? keyset.resume.skip : (page - 1) * limit },
      { $limit: limit },
      // keep the sort value even if `enrich` projects it away
      ...(keyset.key ? [{ $set: { [CK]: '$' + keyset.key } }] : []),
      ...(options.enrich ?? []),
    ] as PipelineStage[]);
    if (options.session) agg.session(options.session);

    const [rows, count] = await Promise.all([
      agg.exec(),
      this.countCapped(match as FilterQuery<T>, options.session),
    ]);

    const values = rows.map((row: any) => row?.[CK] ?? row?.[keyset.key!]);
    const items = keyset.key
      ? (rows.map(({ [CK]: _ck, ...rest }: any) => rest) as R[])
      : rows;

    return {
      items,
      meta: {
        ...this.pageMeta(count, page, limit),
        ...keyset.next(values, limit),
      },
    };
  }

  /**
   * Cursor support for a page request. Cursors work for single-key sorts;
   * `next` adds `nextCursor` to meta (only when the sort supports it).
   */
  private keyset(sort: Record<string, 1 | -1> | undefined, cursor?: string) {
    const sk = cursorSortKey(sort);
    if (cursor && !sk) {
      throw new BadRequestException('This list does not support cursor paging');
    }
    const state = cursor && sk ? decodeCursor(cursor, sk.key) : null;
    return {
      key: sk?.key ?? null,
      resume: state && sk ? cursorQuery(state, sk.dir) : null,
      next: (values: unknown[], limit: number) =>
        sk ? { nextCursor: nextCursor(sk.key, values, limit, state) } : {},
    };
  }

  /**
   * Count matches, but stop at MAX_COUNT: an exact count over tens of millions
   * of documents costs seconds on every page request. Above the cap the UI
   * gets `total = MAX_COUNT` and `totalIsCapped = true`.
   */
  protected async countCapped(
    filter: FilterQuery<T>,
    session?: ClientSession,
  ): Promise<{ total: number; capped: boolean }> {
    const n = await this.model.countDocuments(filter as any, {
      limit: MAX_COUNT + 1,
      ...(session ? { session } : {}),
    });
    return n > MAX_COUNT
      ? { total: MAX_COUNT, capped: true }
      : { total: n, capped: false };
  }

  private pageMeta(
    count: { total: number; capped: boolean },
    page: number,
    limit: number,
  ): PaginatedResult<unknown>['meta'] {
    return {
      total: count.total,
      page,
      limit,
      totalPages: Math.ceil(count.total / limit),
      ...(count.capped ? { totalIsCapped: true } : {}),
    };
  }

  /* ======================================================
   * UPDATE
   * ====================================================== */

  async updateOne(
    filter: FilterQuery<T>,
    update: UpdateQuery<T>,
    options?: RepoOptions,
  ): Promise<boolean> {
    const res = await this.model.updateOne(
      this.applySoftDelete(filter, options),
      update as any,
      options as any,
    );

    return res.modifiedCount > 0;
  }

  async updateById(
    id: string,
    update: UpdateQuery<T>,
    options?: RepoOptions,
  ): Promise<boolean> {
    const res = await this.model.updateOne({ _id: id } as any, update as any, {
      session: options?.session,
    });

    return res.modifiedCount > 0;
  }

  async upsert(
    filter: FilterQuery<T>,
    update: UpdateQuery<T>,
    options?: RepoOptions,
  ): Promise<Doc<T> | null> {
    return this.model.findOneAndUpdate(filter as any, update as any, {
      upsert: true,
      new: true,
      ...options,
    });
  }

  /* ======================================================
   * DELETE (SOFT + HARD)
   * ====================================================== */

  async softDelete(
    filter: FilterQuery<T>,
    options?: RepoOptions,
  ): Promise<boolean> {
    // Delete protection runs in deleteRestrictPlugin (isDeleted: true update).
    const res = await this.model.updateOne(
      filter,
      { isDeleted: true },
      { session: options?.session },
    );

    return res.modifiedCount > 0;
  }

  async restore(
    filter: FilterQuery<T>,
    options?: RepoOptions,
  ): Promise<boolean> {
    const res = await this.model.updateOne(
      { ...filter, isDeleted: true } as any,
      { isDeleted: false, deletedAt: null },
      { session: options?.session },
    );

    return res.modifiedCount > 0;
  }

  async deleteById(id: string, options?: RepoOptions): Promise<boolean> {
    const res = await this.model.deleteOne({ _id: id } as any, {
      session: options?.session,
    });

    return res.deletedCount === 1;
  }

  /* ======================================================
   * TRANSACTIONS
   * ====================================================== */

  async withTransaction<R>(
    fn: (session: ClientSession) => Promise<R>,
    existingSession?: ClientSession,
  ): Promise<R> {
    const session = existingSession || (await this.model.db.startSession());

    const isNewSession = !existingSession;

    if (isNewSession) {
      session.startTransaction();
    }

    try {
      const result = await fn(session);

      if (isNewSession && session.inTransaction()) {
        await session.commitTransaction();
      }

      return result;
    } catch (e) {
      if (isNewSession && session.inTransaction()) {
        await session.abortTransaction();
      }
      throw e;
    } finally {
      if (isNewSession) {
        session.endSession();
      }
    }
  }

  /* ======================================================
   * INTERNAL
   * ====================================================== */

  private applySoftDelete(
    filter: FilterQuery<T>,
    options?: RepoOptions,
  ): FilterQuery<T> {
    if (options?.includeDeleted) return filter;
    return { ...filter, isDeleted: false };
  }

  /* ======================================================
   * UPDATE MANY
   * ====================================================== */

  async updateMany(
    filter: FilterQuery<T>,
    update: UpdateQuery<T>,
    options?: RepoOptions,
  ): Promise<number> {
    const res = await this.model.updateMany(
      this.applySoftDelete(filter, options),
      update as any,
      { session: options?.session },
    );

    return res.modifiedCount ?? 0;
  }

  /* ======================================================
   * BULK UPDATE
   * ====================================================== */

  async bulkUpdate(
    operations: {
      filter: FilterQuery<T>;
      update: UpdateQuery<T>;
    }[],
    options?: RepoOptions,
  ): Promise<number> {
    if (!operations.length) return 0;

    const bulkOps = operations.map((op) => ({
      updateOne: {
        filter: this.applySoftDelete(op.filter, options) as any,
        update: op.update as any,
        upsert: options?.upsert ?? false, // ✅ IMPORTANT
      },
    }));

    const res = await this.model.bulkWrite(bulkOps, {
      session: options?.session,
    });

    return (res.modifiedCount ?? 0) + (res.upsertedCount ?? 0); // ✅ include inserts
  }

  async countDocuments(filter: FilterQuery<T> = {}): Promise<number> {
    return this.model.countDocuments(this.applySoftDelete(filter));
  }

  async deleteDocument(filter: FilterQuery<T> = {}): Promise<Doc<T> | null> {
    return this.model.findOneAndDelete(filter);
  }
}
