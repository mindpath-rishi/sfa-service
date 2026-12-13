import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { IdGenerator } from 'src/shared/utils/id-generator.utils';
import {
  COLLECTIONS,
  ENTITY_ID_FIELDS,
  SyncService,
  calculateOfflineSaleItem,
  toFiniteNumber,
  toFixed4,
} from './sync.service';

type Entity = keyof typeof COLLECTIONS;
type Doc = Record<string, any>;

/** Record types the phone creates offline; all are checked. */
export const CHECKED_ENTITIES: Entity[] = [
  'orders',
  'orderItems',
  'collections',
  'inventoryTransactions',
  'returns',
  'visits',
  'attendance',
  'routeSessions',
  'activities',
  'interactions',
  'nonSales',
  'customers',
  'leaves',
  'expenses',
  'complaints',
  'surveys',
  'vanDailyStock',
];

/**
 * Fields that point at another record. Every offline record holding one of
 * these must find that record on the server, whatever its type.
 */
const REFERENCES: Record<string, Entity> = {
  customerId: 'customers',
  vanId: 'vans',
  employeeId: 'salesmen',
  workSessionId: 'attendance',
  visitId: 'visits',
  productId: 'products',
  routeId: 'routes',
  routeSessionId: 'routeSessions',
  saleId: 'orders',
};

/** Parts of a record can still be uploading this soon after it was saved. */
const SETTLE_MS = 10 * 60 * 1000;
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PER_ENTITY = 2000;
const REVIEWS = 'offline_integrity_reviews';

const ENTITY_LABEL: Partial<Record<Entity, string>> = {
  orders: 'sale',
  orderItems: 'sale line',
  collections: 'payment',
  inventoryTransactions: 'stock movement',
  visits: 'shop visit',
  attendance: 'work session',
  routeSessions: 'route session',
  customers: 'outlet',
  salesmen: 'salesman',
  vans: 'van',
  products: 'product',
  routes: 'route',
};
const label = (entity: Entity) => ENTITY_LABEL[entity] ?? entity;

export type IntegrityIssue = {
  entity: Entity;
  id: string;
  createdAt: Date | null;
  employeeId?: string;
  summary: string;
  /** Some parts may still be on their way from the phone. */
  waiting: boolean;
  problems: string[];
  /** A fix exists that creates or corrects the missing data. */
  repairable: boolean;
};

/**
 * Data checks for offline records (Offline Sync Issues → Data checks). An
 * upload can succeed and still leave wrong or missing data behind; these find
 * it for every record type: references to records that do not exist,
 * duplicate ids, and per-type rules (sale parts, line maths, payments).
 */
@Injectable()
export class OfflineIntegrityService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly syncService: SyncService,
  ) {}

  private col(entity: Entity) {
    return this.connection.collection(COLLECTIONS[entity]);
  }

  async list(params: {
    entity?: string;
    ownerId?: string;
    page: number;
    limit: number;
  }) {
    if (params.entity && !CHECKED_ENTITIES.includes(params.entity as Entity))
      throw new BadRequestException(`Unknown record type ${params.entity}`);
    const entities = params.entity
      ? [params.entity as Entity]
      : CHECKED_ENTITIES;
    const accepted = await this.acceptedKeys();
    const issues: IntegrityIssue[] = [];
    const counts: Record<string, number> = {};
    for (const entity of entities) {
      const found = (await this.checkEntity(entity, params.ownerId)).filter(
        (issue) => !accepted.has(`${issue.entity}:${issue.id}`),
      );
      if (found.length) counts[entity] = found.length;
      issues.push(...found);
    }
    issues.sort(
      (a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0),
    );
    const total = issues.length;
    return {
      statusCode: 200,
      message: 'Offline data checks',
      data: issues.slice(
        (params.page - 1) * params.limit,
        params.page * params.limit,
      ),
      meta: {
        total,
        page: params.page,
        limit: params.limit,
        totalPages: Math.ceil(total / params.limit),
        byEntity: Object.entries(counts).map(([entity, count]) => ({
          entity,
          count,
        })),
      },
    };
  }

  /** Checks one record type; also used for a single record (`onlyId`). */
  async checkEntity(
    entity: Entity,
    ownerId?: string,
    onlyId?: string,
  ): Promise<IntegrityIssue[]> {
    const idField = ENTITY_ID_FIELDS[entity];
    const filter: Doc = onlyId
      ? { [idField]: onlyId }
      : {
          createdOffline: true,
          isDeleted: { $ne: true },
          createdAt: { $gte: new Date(Date.now() - WINDOW_MS) },
          ...(ownerId ? { employeeId: ownerId } : {}),
        };
    const records = await this.col(entity)
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(onlyId ? 1 : MAX_PER_ENTITY)
      .toArray();
    if (!records.length) return [];

    const missing = await this.missingReferences(entity, records);
    const duplicates = await this.duplicateIds(entity, records);
    const issues: IntegrityIssue[] = [];
    for (const record of records) {
      const id = String(record[idField] ?? record._id);
      const createdAt = record.createdAt ? new Date(record.createdAt) : null;
      const settled =
        !createdAt || Date.now() - createdAt.getTime() > SETTLE_MS;
      const problems: string[] = [];
      let waiting = false;

      const refProblems = missing.get(record._id.toString()) ?? [];
      if (refProblems.length) {
        if (settled) problems.push(...refProblems);
        else waiting = true;
      }
      const copies = duplicates.get(id);
      if (copies && copies > 1)
        problems.push(`${label(entity)} ${id} is saved ${copies} times`);

      const own = await this.recordRules(entity, record, settled);
      problems.push(...own.problems);
      waiting ||= own.waiting;

      if (problems.length || waiting)
        issues.push({
          entity,
          id,
          createdAt,
          employeeId: record.employeeId,
          summary: this.summary(entity, record),
          waiting: waiting && !problems.length,
          problems,
          repairable: entity === 'orders' && problems.length > 0,
        });
    }
    return issues;
  }

  /** Reference fields whose record is not on the server, per record. */
  private async missingReferences(entity: Entity, records: Doc[]) {
    const wanted = new Map<Entity, Set<string>>();
    const selfField = ENTITY_ID_FIELDS[entity];
    for (const record of records)
      for (const [field, target] of Object.entries(REFERENCES)) {
        if (field === selfField) continue;
        const value = record[field];
        if (typeof value !== 'string' || !value.trim()) continue;
        if (!wanted.has(target)) wanted.set(target, new Set());
        wanted.get(target)!.add(value);
      }
    const existing = new Map<Entity, Set<string>>();
    for (const [target, ids] of wanted) {
      const idField = ENTITY_ID_FIELDS[target];
      const found = await this.col(target)
        .find(
          { [idField]: { $in: [...ids] } },
          { projection: { [idField]: 1 } },
        )
        .toArray();
      existing.set(target, new Set(found.map((doc) => String(doc[idField]))));
    }
    const result = new Map<string, string[]>();
    for (const record of records) {
      const problems: string[] = [];
      for (const [field, target] of Object.entries(REFERENCES)) {
        if (field === selfField) continue;
        const value = record[field];
        if (typeof value !== 'string' || !value.trim()) continue;
        if (!existing.get(target)?.has(value))
          problems.push(`${label(target)} ${value} (${field}) not found`);
      }
      if (problems.length) result.set(record._id.toString(), problems);
    }
    return result;
  }

  /** Business ids saved more than once (a unique index may be missing). */
  private async duplicateIds(entity: Entity, records: Doc[]) {
    const idField = ENTITY_ID_FIELDS[entity];
    if (idField === '_id') return new Map<string, number>();
    const ids = records
      .map((record) => record[idField])
      .filter((value): value is string => typeof value === 'string');
    const groups = await this.col(entity)
      .aggregate<{ _id: string; count: number }>([
        { $match: { [idField]: { $in: ids }, isDeleted: { $ne: true } } },
        { $group: { _id: `$${idField}`, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
      ])
      .toArray();
    return new Map(groups.map((group) => [group._id, group.count]));
  }

  /** Rules that only make sense for one record type. */
  private async recordRules(
    entity: Entity,
    record: Doc,
    settled: boolean,
  ): Promise<{ waiting: boolean; problems: string[] }> {
    const problems: string[] = [];
    switch (entity) {
      case 'orders': {
        const check = await this.syncService.checkOfflineSale(
          record,
          toFiniteNumber(record.offlineItemCount),
          settled,
        );
        problems.push(...check.problems);
        const hierarchy = Array.isArray(record.positionHierarchy)
          ? record.positionHierarchy
          : [];
        if (hierarchy.length <= 1)
          problems.push('reporting hierarchy has only the salesman');
        const paid = toFiniteNumber(record.paidAmount);
        const total = toFiniteNumber(record.totalValue);
        if (paid > total + 0.01)
          problems.push(`paid ${paid} is more than the sale total ${total}`);
        if (settled) {
          const payments = await this.col('collections')
            .find({
              $or: [
                { offlineSaleId: record.saleId },
                { 'sales.saleId': record.saleId },
              ],
              isDeleted: { $ne: true },
            })
            .toArray();
          const allocated = toFixed4(
            payments.reduce(
              (sum, payment) =>
                sum +
                (Array.isArray(payment.sales)
                  ? payment.sales
                      .filter((part: Doc) => part?.saleId === record.saleId)
                      .reduce(
                        (t: number, part: Doc) =>
                          t + toFiniteNumber(part.amount),
                        0,
                      )
                  : toFiniteNumber(payment.amount)),
              0,
            ),
          );
          if (payments.length && Math.abs(allocated - paid) > 0.01)
            problems.push(
              `payments cover ${allocated}, sale says paid ${paid}`,
            );
        }
        return { waiting: check.waiting, problems };
      }
      case 'orderItems': {
        const expected = calculateOfflineSaleItem(record);
        if (
          Math.abs(
            toFiniteNumber(expected.totalValue) -
              toFiniteNumber(record.totalValue),
          ) > 0.01
        )
          problems.push(
            `line value ${toFiniteNumber(record.totalValue)} but quantity × price − discount is ${expected.totalValue}`,
          );
        if (toFiniteNumber(record.quantity) <= 0)
          problems.push('line quantity is zero');
        return { waiting: false, problems };
      }
      case 'inventoryTransactions': {
        if (toFiniteNumber(record.quantity) <= 0)
          problems.push('stock movement quantity is zero');
        const saleId = String(record.referenceNo ?? record.saleId ?? '');
        if (record.transactionType === 'SALE' && saleId) {
          const line = await this.col('orderItems').findOne(
            { saleId, productId: record.productId, isDeleted: { $ne: true } },
            { projection: { _id: 1 } },
          );
          if (!line) {
            if (!settled) return { waiting: true, problems };
            problems.push(
              `stock taken for product ${record.productId}, but sale ${saleId} has no line for it`,
            );
          }
        }
        return { waiting: false, problems };
      }
      case 'collections': {
        if (toFiniteNumber(record.amount) <= 0)
          problems.push('payment amount is zero');
        const parts: Doc[] = Array.isArray(record.sales) ? record.sales : [];
        const allocated = parts.reduce(
          (sum, part) => sum + toFiniteNumber(part?.amount),
          0,
        );
        if (allocated > toFiniteNumber(record.amount) + 0.01)
          problems.push(
            `allocated ${toFixed4(allocated)} to sales, payment is ${toFiniteNumber(record.amount)}`,
          );
        const saleIds = parts
          .map((part) => part?.saleId)
          .filter((value): value is string => typeof value === 'string');
        if (saleIds.length) {
          const found = await this.col('orders')
            .find({ saleId: { $in: saleIds } }, { projection: { saleId: 1 } })
            .toArray();
          const known = new Set(found.map((sale) => sale.saleId));
          for (const saleId of saleIds)
            if (!known.has(saleId))
              problems.push(`paid sale ${saleId} not found`);
        }
        return { waiting: false, problems };
      }
      default:
        return { waiting: false, problems };
    }
  }

  private summary(entity: Entity, record: Doc) {
    const parts = [
      record.customerName ?? record.customerId,
      record.productName ?? record.productId,
      record.totalValue ?? record.amount ?? record.quantity,
    ].filter((value) => value !== undefined && value !== null && value !== '');
    return `${label(entity)}${parts.length ? ' · ' + parts.join(' · ') : ''}`;
  }

  private async acceptedKeys() {
    const reviews = await this.connection
      .collection(REVIEWS)
      .find({ status: 'ACCEPTED' }, { projection: { entity: 1, recordId: 1 } })
      .toArray();
    return new Set(
      reviews.map((review) => `${review.entity}:${review.recordId}`),
    );
  }

  private assertEntity(entity: string): Entity {
    if (!CHECKED_ENTITIES.includes(entity as Entity))
      throw new BadRequestException(`Unknown record type ${entity}`);
    return entity as Entity;
  }

  /** Creates / corrects what is missing. Only where a safe fix exists. */
  async repair(
    entityName: string,
    id: string,
    by: { employeeId?: string; name?: string },
  ) {
    const entity = this.assertEntity(entityName);
    if (entity !== 'orders')
      throw new BadRequestException(
        `No automatic fix for ${label(entity)} records; accept it or correct it at the source`,
      );
    const result = await this.syncService.repairOfflineSale(id, by);
    const [after] = await this.checkEntity(entity, undefined, id);
    return { ...result, remainingProblems: after?.problems ?? [] };
  }

  /** The super admin accepts the record as it is; nothing is changed. */
  async accept(
    entityName: string,
    id: string,
    by: { employeeId?: string; name?: string },
    note?: string,
  ) {
    const entity = this.assertEntity(entityName);
    const record = await this.col(entity).findOne({
      [ENTITY_ID_FIELDS[entity]]: id,
    });
    if (!record)
      throw new NotFoundException(`${label(entity)} ${id} not found`);
    const [issue] = await this.checkEntity(entity, undefined, id);
    const review = {
      reviewId: IdGenerator.generate('OIR', 10),
      entity,
      recordId: id,
      status: 'ACCEPTED',
      problems: issue?.problems ?? [],
      note: note ?? null,
      by,
      createdAt: new Date(),
    };
    await this.connection
      .collection(REVIEWS)
      .updateOne({ entity, recordId: id }, { $set: review }, { upsert: true });
    return { entity, id, accepted: true, problems: review.problems };
  }
}
