import { APP_ALIVE_COLLECTION } from 'src/core/database/mongo/schema/app-alive-day.schema';
import { markAppAlive } from '../live-location/app-alive';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { sanitizeGroupSchemes } from 'src/shared/utils/group-scheme.utils';
import { toLineSchemes } from 'src/shared/utils/sale-line-scheme.utils';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';

import { SyncOperationDto } from './dto/sync.dto';
import { IdGenerator } from 'src/shared/utils/id-generator.utils';
import { NotificationService } from '../notification/notification.service';
import { SaleService } from '../sale/sale.service';
import { syncOperationsTotal } from 'src/core/metrics/app-metrics';
import {
  filterBatch,
  POINTS_COLLECTION,
} from '../live-location/location-points.store';
import { startOfBusinessDay, endOfBusinessDay } from 'src/core/config/timezone';

export const COLLECTIONS = {
  customers: 'customer_master',
  outlets: 'customer_master',
  products: 'product_master',
  categories: 'productcategories',
  customerCategories: 'customer_category_master',
  channels: 'channel_master',
  outletTypes: 'outlet_type_master',
  segmentations: 'segmentation_master',
  priceLists: 'price_master',
  vans: 'vans',
  routes: 'route_master',
  routeSessions: 'route_sessions',
  salesmen: 'employees',
  stock: 'inventories',
  promotions: 'promotions',
  schemes: 'scheme_master',
  orders: 'sales',
  orderItems: 'sale_items',
  collections: 'payments',
  attendance: 'work_sessions',
  activities: 'activities',
  visits: 'shop_visits',
  interactions: 'interaction_logs',
  nonSales: 'non_sale',
  leaves: 'leaves',
  surveys: 'surveys',
  expenses: 'expenses',
  returns: 'returns',
  complaints: 'complaints',
  targets: 'targets',
  vanDailyStock: 'van_daily_stock',
  vanErpClosing: 'van_erp_closing',
  inventoryTransactions: 'inventory_transactions',
  // Read-only: the salesman's van top-up requests with their items embedded,
  // so the top-up list and detail work offline. Keep last (cursor = index).
  topups: 'van_inventory_topup',
} as const;

export const ENTITY_ID_FIELDS: Record<keyof typeof COLLECTIONS, string> = {
  customers: 'customerId',
  outlets: 'customerId',
  products: 'productId',
  categories: 'categoryId',
  customerCategories: 'customerCategoryId',
  channels: 'channelId',
  outletTypes: 'outletTypeId',
  segmentations: 'segmentationId',
  priceLists: 'priceId',
  vans: 'vanId',
  routes: 'routeId',
  routeSessions: 'routeSessionId',
  salesmen: 'employeeId',
  stock: 'inventoryId',
  promotions: 'promotionId',
  schemes: 'schemeId',
  orders: 'saleId',
  orderItems: 'saleItemId',
  collections: 'paymentId',
  attendance: 'workSessionId',
  activities: 'activityId',
  visits: 'visitId',
  interactions: 'interactionId',
  nonSales: 'nonSaleId',
  leaves: 'leaveId',
  surveys: 'surveyId',
  expenses: 'expenseId',
  returns: 'returnId',
  complaints: 'complaintId',
  targets: '_id',
  vanDailyStock: 'vanDailyStockId',
  vanErpClosing: 'stockId',
  inventoryTransactions: 'transactionId',
  topups: 'vanInventoryTopupId',
};

const MASTER_ENTITIES = new Set([
  'products',
  'categories',
  'customerCategories',
  'channels',
  'outletTypes',
  'segmentations',
  'priceLists',
  'vans',
  'routes',
  'salesmen',
  'stock',
  'promotions',
  'schemes',
  'targets',
  'vanErpClosing',
  'topups',
]);

const WRITABLE_ENTITIES = new Set([
  'customers',
  'outlets',
  'orders',
  'orderItems',
  'collections',
  'attendance',
  'activities',
  'visits',
  'interactions',
  'nonSales',
  'leaves',
  'surveys',
  'expenses',
  'returns',
  'complaints',
  'vanDailyStock',
  'inventoryTransactions',
  'routeSessions',
]);
const GLOBAL_MASTER_ENTITIES = new Set([
  'products',
  'categories',
  'customerCategories',
  'channels',
  'outletTypes',
  'segmentations',
  'priceLists',
  'promotions',
  'schemes',
]);

const ENTITY_DATE_FIELDS: Partial<Record<keyof typeof COLLECTIONS, string[]>> =
  {
    orders: ['date'],
    collections: ['date'],
    attendance: ['dayStartTime', 'dayEndTime'],
    activities: ['startTime', 'endTime'],
    visits: ['checkInTime', 'checkOutTime'],
    routeSessions: ['sessionDate', 'startTime', 'endTime'],
    targets: ['startDate', 'endDate'],
    schemes: ['startDate', 'endDate'],
    vanDailyStock: ['date'],
    vanErpClosing: ['date', 'closeDate', 'modifiedDate', 'createdDate'],
    inventoryTransactions: ['transactionDate'],
    topups: ['date'],
  };
type SyncScope = {
  vanId?: string;
  routeIds: string[];
  routeAssignments: Record<
    string,
    { day?: string; fromDate?: unknown; toDate?: unknown; isActive: boolean }
  >;
  customerIds: string[];
  customerRouteIds: Record<string, string[]>;
  saleIds: string[];
};

const cleanPayload = (payload: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(payload).filter(
      ([key]) =>
        ![
          '_id',
          'uuid',
          'version',
          'ownerId',
          'createdAt',
          'updatedAt',
          'deletedAt',
          'syncStatus',
          'serverId',
        ].includes(key) &&
        !key.startsWith('$') &&
        !key.includes('.'),
    ),
  );

export const toFiniteNumber = (value: unknown, fallback = 0) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

export const toFixed4 = (value: number) => Number((value || 0).toFixed(4));

// Mirrors InteractionStatus / InteractionAbandonReason in interaction-log.schema
// (not imported: loading that Mongoose schema here breaks unit tests).
const INTERACTION_ARRIVED = 'ARRIVED';
const INTERACTION_ABANDONED = 'ABANDONED';
const ABANDON_CUSTOMER_CHANGED = 'CUSTOMER_CHANGED';

export const calculateOfflineSaleItem = (value: unknown) => {
  const item = { ...((value ?? {}) as Record<string, unknown>) };
  const caseQty = toFiniteNumber(item.caseQty);
  const pieceQty = toFiniteNumber(item.pieceQty);
  const unitQtyInCase = Math.max(toFiniteNumber(item.unitQtyInCase, 1), 1);
  const casePrice = toFiniteNumber(item.casePrice);
  const piecePrice = toFiniteNumber(item.piecePrice, casePrice / unitQtyInCase);
  const pieceNetWeight = toFiniteNumber(item.pieceNetWeight);
  const quantity = caseQty * unitQtyInCase + pieceQty;
  const grossValue = toFixed4(caseQty * casePrice + pieceQty * piecePrice);
  const schemeDiscountAmount = toFixed4(
    Math.min(
      Math.max(toFiniteNumber(item.schemeDiscountAmount), 0),
      grossValue,
    ),
  );

  return {
    ...item,
    caseQty,
    pieceQty,
    unitQtyInCase,
    casePrice: toFixed4(casePrice),
    piecePrice: toFixed4(piecePrice),
    quantity,
    netCases: toFixed4(quantity / unitQtyInCase),
    totalNetWeight: toFixed4(quantity * pieceNetWeight),
    grossValue,
    schemeDiscountAmount,
    totalValue: toFixed4(grossValue - schemeDiscountAmount),
    appliedSchemes: toLineSchemes(item, schemeDiscountAmount),
  };
};

const normalizeOfflinePayload = (
  entity: keyof typeof COLLECTIONS,
  payload: Record<string, unknown>,
) => {
  for (const field of ENTITY_DATE_FIELDS[entity] ?? []) {
    const value = payload[field];
    if (value === undefined || value === null || value instanceof Date)
      continue;

    const parsed = new Date(String(value));
    if (!Number.isNaN(parsed.getTime())) payload[field] = parsed;
  }

  if (entity === 'orderItems') {
    Object.assign(payload, calculateOfflineSaleItem(payload));
  }

  if (entity === 'orders') {
    payload.status ??= 'COMPLETED';
    const items: Record<string, unknown>[] = Array.isArray(payload.items)
      ? payload.items.map(calculateOfflineSaleItem)
      : [];

    if (items.length) {
      payload.totalCases = items.reduce(
        (sum, item) => sum + toFiniteNumber(item.caseQty),
        0,
      );
      payload.totalPieces = items.reduce(
        (sum, item) => sum + toFiniteNumber(item.pieceQty),
        0,
      );
      payload.totalQty = items.reduce(
        (sum, item) => sum + toFiniteNumber(item.quantity),
        0,
      );
      payload.totalWeight = toFixed4(
        items.reduce(
          (sum, item) => sum + toFiniteNumber(item.totalNetWeight),
          0,
        ),
      );
      payload.totalValue = toFixed4(
        items.reduce((sum, item) => sum + toFiniteNumber(item.totalValue), 0),
      );
      payload.subtotal = toFixed4(
        items.reduce((sum, item) => sum + toFiniteNumber(item.grossValue), 0),
      );
      payload.schemeDiscountAmount = toFixed4(
        items.reduce(
          (sum, item) => sum + toFiniteNumber(item.schemeDiscountAmount),
          0,
        ),
      );
      const lineSchemes = items.flatMap((item) =>
        Array.isArray(item.appliedSchemes)
          ? (item.appliedSchemes as { schemeId: string; schemeName: string }[])
          : [],
      );
      payload.schemeIds = Array.from(
        new Set(lineSchemes.map((scheme) => scheme.schemeId).filter(Boolean)),
      );
      payload.schemeNames = Array.from(
        new Set(lineSchemes.map((scheme) => scheme.schemeName).filter(Boolean)),
      );
      const groupSchemes = sanitizeGroupSchemes(payload.groupSchemes);
      payload.groupSchemes = groupSchemes;
      payload.schemeIds = Array.from(
        new Set([
          ...(payload.schemeIds as string[]),
          ...groupSchemes.map((scheme) => scheme.schemeId),
        ]),
      );
      payload.schemeNames = Array.from(
        new Set([
          ...(payload.schemeNames as string[]),
          ...groupSchemes.map((scheme) => scheme.schemeName),
        ]),
      );
      payload.netCases = toFixed4(
        items.reduce((sum, item) => sum + toFiniteNumber(item.netCases), 0),
      );
      const paidAmount = toFixed4(toFiniteNumber(payload.paidAmount));
      const pendingAmount = toFixed4(
        toFiniteNumber(payload.totalValue) - paidAmount,
      );
      payload.paidAmount = paidAmount;
      payload.pendingAmount = pendingAmount;
      payload.paymentStatus =
        pendingAmount <= 0 ? 'PAID' : paidAmount > 0 ? 'PARTIAL' : 'UNPAID';
    }

    // Line items belong in sale_items and are uploaded as orderItems (often
    // in a later batch); the count tells when all of them have arrived.
    if (Array.isArray(payload.items)) payload.offlineItemCount = items.length;
    delete payload.items;
  }
  if (entity === 'collections') payload.status ??= 'SUCCESS';
  if (entity === 'visits') payload.status ??= 'COMPLETED';

  return payload;
};

/** Records that are only ever created, never edited, by the app. */
const CREATE_ONLY_ENTITIES_LIST = [
  'orders',
  'orderItems',
  'inventoryTransactions',
  'collections',
] as const;
const CREATE_ONLY_ENTITIES = new Set<string>(CREATE_ONLY_ENTITIES_LIST);

/**
 * Business rules every offline record must meet before it is stored. A
 * violation is final (OfflineRejectedError): the phone stops retrying and the
 * record waits in Offline Sync Issues for a super admin, instead of wrong data
 * being saved silently.
 */
export function offlineRecordProblems(
  entity: string,
  operation: string,
  raw: Record<string, unknown>,
): string[] {
  const problems: string[] = [];
  if (CREATE_ONLY_ENTITIES.has(entity) && operation !== 'CREATE') {
    return [
      `${entity} cannot be ${operation === 'DELETE' ? 'deleted' : 'changed'} after it was created`,
    ];
  }
  if (operation !== 'CREATE') return problems;

  const isNumber = (value: unknown) =>
    value === undefined || value === null || value === ''
      ? true
      : Number.isFinite(Number(value));
  const amount = (value: unknown) => toFiniteNumber(value);
  const text = (value: unknown) => String(value ?? '').trim();
  const lineProblems = (line: Record<string, unknown>, label: string) => {
    const out: string[] = [];
    if (!text(line.productId)) out.push(`${label}: product missing`);
    for (const field of ['caseQty', 'pieceQty', 'casePrice', 'piecePrice'])
      if (!isNumber(line[field]) || amount(line[field]) < 0)
        out.push(`${label}: ${field} is not a valid amount`);
    if (!isNumber(line.unitQtyInCase) || amount(line.unitQtyInCase) < 0)
      out.push(`${label}: unitQtyInCase is not valid`);
    const units = Math.max(amount(line.unitQtyInCase) || 1, 1);
    if (amount(line.caseQty) * units + amount(line.pieceQty) <= 0)
      out.push(`${label}: quantity is zero`);
    return out;
  };

  if (entity === 'orders') {
    if (!text(raw.saleId)) problems.push('sale id missing');
    if (!text(raw.customerId)) problems.push('outlet missing');
    if (!text(raw.vanId)) problems.push('van missing');
    const items = Array.isArray(raw.items)
      ? (raw.items as Record<string, unknown>[])
      : null;
    if (items) {
      if (!items.length) problems.push('sale has no lines');
      items.forEach((item, index) =>
        problems.push(...lineProblems(item ?? {}, `line ${index + 1}`)),
      );
      const total = items
        .map(calculateOfflineSaleItem)
        .reduce((sum, item) => sum + toFiniteNumber(item.totalValue), 0);
      const paid = amount(raw.paidAmount);
      if (!isNumber(raw.paidAmount) || paid < 0)
        problems.push('paid amount is not valid');
      else if (paid > total + 0.01)
        problems.push(
          `paid ${paid} is more than the sale total ${toFixed4(total)}`,
        );
    }
  }
  if (entity === 'orderItems') {
    if (!text(raw.saleId)) problems.push('sale id missing');
    problems.push(...lineProblems(raw, 'line'));
  }
  if (entity === 'inventoryTransactions') {
    if (!text(raw.productId)) problems.push('product missing');
    if (!text(raw.vanId)) problems.push('van missing');
    if (!isNumber(raw.quantity) || amount(raw.quantity) <= 0)
      problems.push('quantity must be more than zero');
    if (
      raw.transactionType === 'SALE' &&
      !text(raw.saleId) &&
      !text(raw.referenceNo)
    )
      problems.push('sale stock movement without its sale');
  }
  if (entity === 'collections') {
    if (!isNumber(raw.amount) || amount(raw.amount) <= 0)
      problems.push('payment amount must be more than zero');
    if (!text(raw.customerId)) problems.push('outlet missing');
  }
  return problems;
}

export const SYNC_RESOLUTIONS_COLLECTION = 'offline_sync_resolutions';

export type SyncResolutionAction = 'APPLY_CLIENT' | 'DISCARD';

/** An offline record the server refuses by business rule (not a transient error). */
export class OfflineRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OfflineRejectedError';
  }
}

@Injectable()
export class SyncService implements OnModuleInit {
  private readonly logger = new Logger(SyncService.name);

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly notificationService: NotificationService,
    private readonly saleService: SaleService,
  ) {}

  /**
   * Database-level guarantees against duplicate offline records (production
   * runs with autoIndex off, so they are ensured here):
   * - each record the device creates keeps its device uuid: unique per
   *   collection (only records that have one, i.e. offline-created);
   * - one payment per offline sale (offlineSaleId).
   * A failure (e.g. duplicates already stored) is logged, never fatal.
   */
  async onModuleInit() {
    const indexes: [string, Record<string, 1>, Record<string, unknown>][] = [
      ...CREATE_ONLY_ENTITIES_LIST.map(
        (entity) =>
          [
            COLLECTIONS[entity],
            { uuid: 1 },
            {
              unique: true,
              partialFilterExpression: { uuid: { $type: 'string' } },
              name: 'unique_offline_uuid',
            },
          ] as [string, Record<string, 1>, Record<string, unknown>],
      ),
      // Business ids (unique in the schemas; created here because production
      // does not build indexes automatically). Same names as Mongoose uses.
      ['sales', { saleId: 1 }, { unique: true, name: 'saleId_1' }],
      [
        'sale_items',
        { saleId: 1, productId: 1 },
        { unique: true, name: 'unique_customer_sales_product' },
      ],
      [
        'inventory_transactions',
        { transactionId: 1 },
        { unique: true, name: 'transactionId_1' },
      ],
      ['payments', { paymentId: 1 }, { unique: true, name: 'paymentId_1' }],
      ['shop_visits', { visitId: 1 }, { unique: true, name: 'visitId_1' }],
      [
        'payments',
        { offlineSaleId: 1 },
        {
          unique: true,
          partialFilterExpression: { offlineSaleId: { $type: 'string' } },
          name: 'unique_offline_sale_payment',
        },
      ],
    ];
    for (const [collection, keys, options] of indexes) {
      try {
        await this.connection.collection(collection).createIndex(keys, options);
      } catch (error) {
        this.logger.error(
          `Could not ensure ${String(options.name)} on ${collection}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  /**
   * Apply an offline SALE ledger entry to the server stock snapshots.
   *
   * The transaction id is stored on each affected stock document in the same
   * atomic update as the quantity change. This makes reconnect retries safe:
   * the same queued transaction can never reduce stock twice.
   */
  private async applyOfflineInventoryTransaction(
    payload: Record<string, unknown>,
  ) {
    if (payload.transactionType !== 'SALE' || payload.direction !== 'OUT')
      return;

    const transactionId = String(payload.transactionId ?? '');
    const productId = String(payload.productId ?? '');
    const vanId = String(payload.vanId ?? '');
    const workSessionId = String(payload.workSessionId ?? '');
    const quantity = toFiniteNumber(payload.quantity);

    if (!transactionId || !productId || !vanId || quantity <= 0) {
      throw new OfflineRejectedError(
        'Offline sale transaction has invalid stock details',
      );
    }

    const inventories = this.connection.collection('inventories');
    const inventoryResult = await inventories.updateOne(
      {
        productId,
        vanId,
        status: 'ACTIVE',
        quantity: { $gte: quantity },
        appliedOfflineTransactionIds: { $ne: transactionId },
      },
      {
        $inc: { quantity: -quantity },
        $addToSet: { appliedOfflineTransactionIds: transactionId },
        $set: { updatedAt: new Date() },
      },
    );

    if (!inventoryResult.matchedCount) {
      const inventory = await inventories.findOne({
        productId,
        vanId,
        status: 'ACTIVE',
      });
      const alreadyApplied =
        Array.isArray(inventory?.appliedOfflineTransactionIds) &&
        inventory.appliedOfflineTransactionIds.includes(transactionId);
      if (!alreadyApplied) {
        if (!inventory)
          throw new OfflineRejectedError(
            `Inventory not found for product: ${productId}`,
          );
        // Stock never goes below zero: the sale is refused for good and
        // waits in Sync Issues for an admin to resolve.
        throw new OfflineRejectedError(
          `Insufficient stock for product ${productId}. Available: ${toFiniteNumber(inventory.quantity)}, Required: ${quantity}`,
        );
      }
    }

    const transactionDate = payload.transactionDate
      ? new Date(String(payload.transactionDate))
      : new Date();
    if (Number.isNaN(transactionDate.getTime()))
      throw new Error('Offline sale transaction has an invalid date');
    const dayStart = new Date(transactionDate);
    dayStart.setTime(startOfBusinessDay(dayStart).getTime());
    const dayEnd = new Date(transactionDate);
    dayEnd.setTime(endOfBusinessDay(dayEnd).getTime());

    const dailyStock = this.connection.collection('van_daily_stock');

    /**
     * Prefer workSessionId because VanDailyStock is unique by:
     * date + vanId + productId + workSessionId.
     *
     * Legacy offline transactions may not have workSessionId, so the fallback
     * still uses product + van + date.
     */
    // Session alone when known: a sale after midnight still belongs to the
    // session's rows (their date is the day the session started).
    const dailyStockFilter: Record<string, unknown> = workSessionId
      ? {
          productId,
          vanId,
          workSessionId,
          appliedOfflineTransactionIds: { $ne: transactionId },
        }
      : {
          productId,
          vanId,
          date: { $gte: dayStart, $lte: dayEnd },
          appliedOfflineTransactionIds: { $ne: transactionId },
        };

    const dailyResult = await dailyStock.updateOne(dailyStockFilter, {
      $inc: { outQty: quantity, closingQty: -quantity },
      $addToSet: { appliedOfflineTransactionIds: transactionId },
      $set: { updatedAt: new Date() },
    });

    if (!dailyResult.matchedCount) {
      const existingDailyStock = await dailyStock.findOne(
        workSessionId
          ? { productId, vanId, workSessionId }
          : { productId, vanId, date: { $gte: dayStart, $lte: dayEnd } },
      );

      const alreadyApplied =
        Array.isArray(existingDailyStock?.appliedOfflineTransactionIds) &&
        existingDailyStock.appliedOfflineTransactionIds.includes(transactionId);

      if (!alreadyApplied) {
        throw new Error(
          workSessionId
            ? `Daily stock not initialized for product: ${productId}, workSession: ${workSessionId}`
            : `Daily stock not initialized for product: ${productId}`,
        );
      }
    }
  }

  async hasOfflineAccess(employeeId: string) {
    const employee = await this.connection
      .collection('employees')
      .findOne(
        { employeeId, isDeleted: { $ne: true } },
        { projection: { employeeId: 1, status: 1 } },
      );
    if (employee?.status !== 'ACTIVE') return false;
    const position = await this.connection
      .collection('position_master')
      .findOne(
        {
          employeeId,
          status: 'ACTIVE',
          isDeleted: { $ne: true },
        },
        { projection: { offlineAccessAllowed: 1 } },
      );
    return position?.offlineAccessAllowed === true;
  }

  /**
   * Offline orders from phones that never received a positionId carry an empty
   * position in their hierarchy snapshot: fill it from the active position.
   */
  /** Same chain as SaleService.create: the owner's position up via reportTo. */
  async buildPositionHierarchy(ownerId: string) {
    const positions = this.connection.collection('position_master');
    const chain: Record<string, any>[] = [];
    const seen = new Set<string>();
    let position = await positions.findOne({
      employeeId: ownerId,
      status: 'ACTIVE',
      isDeleted: { $ne: true },
    });
    while (position && !seen.has(String(position.positionId))) {
      seen.add(String(position.positionId));
      chain.push(position);
      if (!position.reportTo) break;
      position = await positions.findOne({
        positionId: position.reportTo,
        isDeleted: { $ne: true },
      });
    }
    if (!chain.length) return [];
    const employeeIds = chain.map((p) => p.employeeId).filter(Boolean);
    const employees = await this.connection
      .collection('employees')
      .find(
        { employeeId: { $in: employeeIds }, isDeleted: { $ne: true } },
        { projection: { employeeId: 1, name: 1 } },
      )
      .toArray();
    const nameById = new Map(employees.map((e) => [e.employeeId, e.name]));
    return chain.map((p) => ({
      level: p.hierarchyDepth,
      positionId: p.positionId,
      positionName: p.name,
      employeeId: p.employeeId,
      employeeName: p.employeeId ? nameById.get(p.employeeId) : undefined,
    }));
  }

  /**
   * An online sale records its payment (SaleService.create); an offline sale
   * only carried paidAmount, so outlet payments and the sale check showed no
   * payment. Created once per sale.
   */
  private async createOfflineSalePayment(sale: Record<string, unknown>) {
    const saleId = String(sale.saleId ?? '');
    const amount = toFixed4(toFiniteNumber(sale.paidAmount));
    if (!saleId || amount <= 0) return;
    if (String(sale.paymentMode ?? '').toUpperCase() === 'CREDIT') return;
    const payments = this.connection.collection('payments');
    if (
      await payments.findOne({
        $or: [{ offlineSaleId: saleId }, { 'sales.saleId': saleId }],
      })
    )
      return;
    const now = new Date();
    await payments
      .insertOne({
        paymentId: IdGenerator.generate('PAYM', 8),
        offlineSaleId: saleId,
        customerId: sale.customerId,
        vanId: sale.vanId,
        employeeId: sale.employeeId,
        amount,
        paymentMode: sale.paymentMode ?? sale.type,
        status: 'SUCCESS',
        date: sale.date ?? now,
        sales: [{ saleId, amount }],
        remark: `Payment received by ${String(sale.paymentMode ?? sale.type ?? '')}`,
        isDeleted: false,
        createdOffline: true,
        syncSource: 'OFFLINE',
        createdAt: now,
        updatedAt: now,
      })
      .catch((error: { code?: number }) => {
        // Another upload of this sale recorded it first.
        if (error?.code !== 11000) throw error;
      });
  }

  /**
   * Sends offline sales to the ERP, as SaleService.create does online, once
   * all their items have been uploaded. The ERP export has no duplicate
   * check, so each sale is claimed (PENDING -> PROCESSING) before it is sent.
   */
  private async pushOfflineSalesToErp(saleIds: Set<string>) {
    const sales = this.connection.collection(COLLECTIONS.orders);
    for (const saleId of saleIds) {
      try {
        const sale = await sales.findOne({
          saleId,
          createdOffline: true,
          erpSyncStatus: 'PENDING',
        });
        const expected = toFiniteNumber(sale?.offlineItemCount);
        if (!sale || expected <= 0) continue;
        const check = await this.checkOfflineSale(sale, expected);
        if (check.waiting) continue; // lines or stock movements still to come
        if (check.problems.length) {
          await sales.updateOne(
            { saleId, erpSyncStatus: 'PENDING' },
            {
              $set: {
                erpSyncStatus: 'FAILED',
                erpLastSyncAttemptAt: new Date(),
                erpSyncError: `Offline sale check failed: ${check.problems.join('; ')}`,
              },
            },
          );
          this.logger.warn(
            `Offline sale ${saleId} not sent to ERP: ${check.problems.join('; ')}`,
          );
          continue;
        }
        const claim = await sales.updateOne(
          { saleId, erpSyncStatus: 'PENDING' },
          { $set: { erpSyncStatus: 'PROCESSING' } },
        );
        if (claim.modifiedCount !== 1) continue;
        await this.saleService.retrySaleToERP(saleId);
      } catch (error) {
        this.logger.warn(
          `Offline sale ${saleId} ERP push failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /**
   * Super admin repair (Feature Debugger) for an offline sale saved before
   * the sync fixes: doubled lines, missing payment / hierarchy, no ERP sync.
   */
  async repairOfflineSale(
    saleId: string,
    by?: { employeeId?: string; name?: string },
  ) {
    const sales = this.connection.collection(COLLECTIONS.orders);
    const itemsCollection = this.connection.collection(COLLECTIONS.orderItems);
    const sale = await sales.findOne({ saleId });
    if (!sale) throw new NotFoundException(`Sale ${saleId} not found`);
    if (!sale.createdOffline)
      throw new BadRequestException(`Sale ${saleId} was not created offline`);
    const changes: string[] = [];

    // 1. Lines saved more than once: an exact multiple of the sale.
    const lines = await itemsCollection
      .find({ saleId, isDeleted: { $ne: true } })
      .toArray();
    const lineValue = lines.reduce(
      (t, l) => t + toFiniteNumber(l.totalValue),
      0,
    );
    const saleValue = toFiniteNumber(sale.totalValue);
    if (saleValue > 0 && lines.length) {
      const factor = lineValue / saleValue;
      const times = Math.round(factor);
      if (times >= 2 && Math.abs(factor - times) < 0.001) {
        const divides = lines.every(
          (l) =>
            toFiniteNumber(l.caseQty) % times === 0 &&
            toFiniteNumber(l.pieceQty) % times === 0,
        );
        if (divides) {
          const fields = [
            'caseQty',
            'pieceQty',
            'quantity',
            'netCases',
            'totalNetWeight',
            'grossValue',
            'totalValue',
            'schemeDiscountAmount',
          ];
          for (const line of lines) {
            const set: Record<string, unknown> = { updatedAt: new Date() };
            for (const field of fields)
              if (line[field] != null)
                set[field] = toFixed4(toFiniteNumber(line[field]) / times);
            await itemsCollection.updateOne({ _id: line._id }, { $set: set });
          }
          changes.push(
            `Sale lines were saved ${times} times; divided by ${times}`,
          );
        } else {
          changes.push(
            `Sale lines are ${times}× the sale but the quantities do not divide evenly; lines not changed`,
          );
        }
      }
    }

    // 2. Payment.
    const payments = this.connection.collection('payments');
    const paymentQuery = {
      $or: [{ offlineSaleId: saleId }, { 'sales.saleId': saleId }],
    };
    const hadPayment = Boolean(await payments.findOne(paymentQuery));
    await this.createOfflineSalePayment({ ...sale });
    if (!hadPayment && (await payments.findOne(paymentQuery)))
      changes.push('Payment record created');

    // 3. Reporting hierarchy.
    const hierarchy = Array.isArray(sale.positionHierarchy)
      ? sale.positionHierarchy
      : [];
    if (hierarchy.length <= 1) {
      const chain = await this.buildPositionHierarchy(String(sale.employeeId));
      if (chain.length > hierarchy.length) {
        await sales.updateOne(
          { saleId },
          { $set: { positionHierarchy: chain } },
        );
        changes.push(`Hierarchy filled (${chain.length} levels)`);
      }
    }

    // 4. Missing stock deductions (after any doubled lines were undone, so
    // stock is never taken twice). Applied to van stock like a synced one.
    const currentLines = await itemsCollection
      .find({ saleId, isDeleted: { $ne: true } })
      .toArray();
    const movements = await this.connection
      .collection(COLLECTIONS.inventoryTransactions)
      .find({
        referenceNo: saleId,
        transactionType: 'SALE',
        isDeleted: { $ne: true },
      })
      .toArray();
    const deducted = new Map<string, number>();
    for (const movement of movements) {
      const productId = String(movement.productId);
      deducted.set(
        productId,
        (deducted.get(productId) ?? 0) + toFiniteNumber(movement.quantity),
      );
    }
    for (const line of currentLines) {
      const shortfall =
        toFiniteNumber(line.quantity) -
        (deducted.get(String(line.productId)) ?? 0);
      if (shortfall <= 0) continue;
      const transactionId = IdGenerator.generate('ITX', 10);
      const now = new Date();
      const movement = {
        transactionId,
        productId: line.productId,
        vanId: sale.vanId,
        employeeId: sale.employeeId,
        workSessionId: sale.workSessionId,
        saleId,
        referenceNo: saleId,
        transactionType: 'SALE',
        direction: 'OUT',
        quantity: shortfall,
        cases: 0,
        pieces: shortfall,
        remark: 'Missing offline sale deduction created by Super Admin repair',
        transactionDate: sale.date ?? now,
        status: 'POSTED',
        isDeleted: false,
        syncSource: 'REPAIR',
        createdAt: now,
        updatedAt: now,
      };
      await this.connection
        .collection(COLLECTIONS.inventoryTransactions)
        .insertOne(movement);
      await this.applyOfflineInventoryTransaction(movement);
      changes.push(
        `Stock deduction created for ${String(line.productName ?? line.productId)}: ${shortfall} pcs`,
      );
    }
    if (!changes.length) changes.push('Nothing was missing');

    const recheck = await this.checkOfflineSale(
      { ...sale, ...(await sales.findOne({ saleId })) },
      0,
      true,
    );
    const result = { saleId, changes, remainingProblems: recheck.problems };
    // Same log as the Feature Debugger repairs (who, what, result).
    await this.connection
      .collection('debug_repair_logs')
      .insertOne({
        repairId: IdGenerator.generate('REPR', 10),
        action: 'REPAIR_OFFLINE_SALE',
        targetId: saleId,
        reason: 'Offline Sync Issues: fix and create missing records',
        by: by ?? {},
        startedAt: new Date(),
        result,
        status: 'DONE',
      })
      .catch(() => null);
    return result;
  }

  /**
   * An offline sale arrives in parts (sale, lines, stock movements) and is
   * only sent on when the parts agree:
   * - waiting: not every line / stock movement has been uploaded yet;
   * - problems: they are all here but do not match the sale.
   */
  async checkOfflineSale(
    sale: Record<string, any>,
    expectedItems: number,
    /** Report missing parts as problems instead of waiting for them. */
    final = false,
  ): Promise<{ waiting: boolean; problems: string[] }> {
    const problems: string[] = [];
    const saleId = String(sale.saleId);
    const lines = await this.connection
      .collection(COLLECTIONS.orderItems)
      .find({ saleId, isDeleted: { $ne: true } })
      .toArray();
    if (lines.length < expectedItems) {
      if (!final) return { waiting: true, problems: [] };
      problems.push(`${lines.length} of ${expectedItems} lines uploaded`);
    }

    const movements = await this.connection
      .collection(COLLECTIONS.inventoryTransactions)
      .find({
        referenceNo: saleId,
        transactionType: 'SALE',
        isDeleted: { $ne: true },
      })
      .toArray();
    const deducted = new Map<string, number>();
    for (const movement of movements) {
      const productId = String(movement.productId);
      deducted.set(
        productId,
        (deducted.get(productId) ?? 0) + toFiniteNumber(movement.quantity),
      );
    }
    // Every sold product must have been deducted (free goods may add more).
    for (const line of lines) {
      const sold = toFiniteNumber(line.quantity);
      const taken = deducted.get(String(line.productId)) ?? 0;
      if (sold > 0 && taken < sold) {
        if (!final) return { waiting: true, problems: [] };
        problems.push(
          `${String(line.productName ?? line.productId)}: line has ${sold} pcs, stock deducted ${taken}`,
        );
      }
    }

    const sum = (field: string) =>
      toFixed4(
        lines.reduce((total, line) => total + toFiniteNumber(line[field]), 0),
      );
    const near = (a: number, b: number) => Math.abs(a - b) <= 0.01;
    const lineValue = sum('totalValue');
    if (!near(lineValue, toFiniteNumber(sale.totalValue)))
      problems.push(
        `lines total ${lineValue}, sale total ${toFiniteNumber(sale.totalValue)}`,
      );
    const lineQty = sum('quantity');
    if (!near(lineQty, toFiniteNumber(sale.totalQty)))
      problems.push(
        `lines have ${lineQty} pcs, sale ${toFiniteNumber(sale.totalQty)}`,
      );
    const paid = toFiniteNumber(sale.paidAmount);
    if (paid > 0 && String(sale.paymentMode ?? '').toUpperCase() !== 'CREDIT') {
      const payment = await this.connection.collection('payments').findOne({
        $or: [{ offlineSaleId: saleId }, { 'sales.saleId': saleId }],
      });
      if (!payment) problems.push(`paid ${paid} but no payment record`);
    }
    return { waiting: false, problems };
  }

  private async fillOfflineOrderPosition(
    payload: Record<string, unknown>,
    ownerId: string,
  ) {
    const hierarchy = Array.isArray(payload.positionHierarchy)
      ? (payload.positionHierarchy as Record<string, unknown>[])
      : [];
    // Online sales store the whole reporting chain (salesman up to admin);
    // the app only knows its own level, so build the chain here, or
    // managers' reports miss offline sales.
    if (hierarchy.length <= 1) {
      const chain = await this.buildPositionHierarchy(ownerId);
      if (chain.length) {
        payload.positionHierarchy = chain;
        return;
      }
    }
    const missing =
      !hierarchy.length ||
      hierarchy.some(
        (level) => level?.employeeId === ownerId && !level?.positionId,
      );
    if (!missing) return;

    const position = await this.connection
      .collection('position_master')
      .findOne(
        { employeeId: ownerId, status: 'ACTIVE', isDeleted: { $ne: true } },
        { projection: { positionId: 1, name: 1 } },
      );
    if (!position?.positionId) return;

    payload.positionHierarchy = hierarchy.length
      ? hierarchy.map((level) =>
          level?.employeeId === ownerId && !level?.positionId
            ? {
                ...level,
                positionId: position.positionId,
                positionName:
                  level.positionName || position.name || position.positionId,
              }
            : level,
        )
      : [
          {
            level: 1,
            positionId: position.positionId,
            positionName: position.name || position.positionId,
            employeeId: ownerId,
          },
        ];
  }

  private async notifyManagerOfOfflineOutlet(
    payload: Record<string, unknown>,
    ownerId: string,
  ) {
    const creator = await this.connection
      .collection('employees')
      .findOne({ employeeId: ownerId, isDeleted: { $ne: true } });
    const position = await this.connection
      .collection('position_master')
      .findOne({
        employeeId: ownerId,
        isDeleted: { $ne: true },
      });
    const reportingPosition = position?.reportTo
      ? await this.connection.collection('position_master').findOne({
          positionId: position.reportTo,
          isDeleted: { $ne: true },
        })
      : null;
    const recipientId = String(reportingPosition?.employeeId ?? '');
    const customerId = String(payload.customerId ?? '');
    if (!recipientId || !customerId) return;
    await this.notificationService.create({
      recipientId,
      title: 'New outlet awaiting approval',
      body: `${String(creator?.name ?? 'An executive')} created ${String(payload.name ?? 'a new outlet')}`,
      category: 'outlet_approval',
      data: {
        category: 'outlet_approval',
        action: 'APPROVAL_REQUIRED',
        status: 'PENDING',
        customerId,
        outletName: payload.name,
        ownerName: payload.ownerName,
        phoneNumber: payload.phoneNumber,
        address: payload.address,
        geoTag: payload.geoTag,
        createdByEmployeeId: ownerId,
        createdByName: creator?.name,
        route: '/notifications',
      },
    });
  }

  private async syncCustomerRouteMapping(
    customerIdValue: unknown,
    routeIdValue: unknown,
    remove = false,
  ) {
    const customerId = String(customerIdValue ?? '');
    const routeId = String(routeIdValue ?? '');
    if (!customerId || (!routeId && !remove)) return;

    const mappings = this.connection.collection('route_customer_mappings');
    const current = await mappings.findOne(
      {
        customerId,
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      },
      { sort: { effectiveFrom: -1 } },
    );

    if (!remove && current?.routeId === routeId) return;

    const now = new Date();
    if (current) {
      await mappings.updateMany(
        {
          customerId,
          status: 'ACTIVE',
          isDeleted: { $ne: true },
        },
        {
          $set: {
            status: 'INACTIVE',
            effectiveTo: now,
            updatedAt: now,
          },
        },
      );
    }

    if (!remove) {
      const lastMapping = await mappings.findOne(
        { routeId, status: 'ACTIVE', isDeleted: { $ne: true } },
        { sort: { sequence: -1 }, projection: { sequence: 1 } },
      );

      await mappings.insertOne({
        mappingId: IdGenerator.generate('ROUT', 8),
        routeId,
        customerId,
        sequence: Number(lastMapping?.sequence ?? 0) + 1,
        status: 'ACTIVE',
        effectiveFrom: now,
        effectiveTo: null,
        isDeleted: false,
        createdAt: now,
        updatedAt: now,
      });
    }

    // Important for strict incremental offline sync:
    // route/customer membership can change without the route or customer body
    // changing, so touch updatedAt on the affected documents. Otherwise the
    // next offline download using updatedAt > lastSync will not receive them.
    await this.connection
      .collection('customer_master')
      .updateOne({ customerId }, { $set: { updatedAt: now } });

    const affectedRouteIds = new Set(
      [String(current?.routeId ?? ''), routeId].filter(Boolean),
    );
    for (const affectedRouteId of affectedRouteIds) {
      const outletCount = await mappings.countDocuments({
        routeId: affectedRouteId,
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      });
      await this.connection
        .collection('route_master')
        .updateOne(
          { routeId: affectedRouteId },
          { $set: { outletCount, updatedAt: now } },
        );
    }
  }

  private async getScope(
    ownerId: string,
    requestedVanId?: string,
  ): Promise<SyncScope> {
    const vans = this.connection.collection('vans');
    const position = await this.connection
      .collection('position_master')
      .findOne(
        {
          employeeId: ownerId,
          isDeleted: { $ne: true },
        },
        { projection: { vanIds: 1 } },
      );
    const assignedVanIds = Array.isArray(position?.vanIds)
      ? position.vanIds.map(String)
      : [];
    let van =
      requestedVanId && assignedVanIds.includes(requestedVanId)
        ? await vans.findOne({
            vanId: requestedVanId,
            isDeleted: { $ne: true },
          })
        : null;

    // The token may contain the van that was assigned when the user logged in.
    // Fall back to the latest current assignment when that token value is stale.
    van ??= await vans.findOne(
      { vanId: { $in: assignedVanIds }, isDeleted: { $ne: true } },
      { sort: { updatedAt: -1 } },
    );

    const vanId = String(van?.vanId ?? '') || undefined;
    const associatedRoutes: Array<{
      routeId?: unknown;
      day?: string;
      fromDate?: unknown;
      toDate?: unknown;
    }> = Array.isArray(van?.associatedRoutes) ? van.associatedRoutes : [];
    const routeIds = Array.from(
      new Set(
        associatedRoutes
          .map((route) => String(route?.routeId ?? ''))
          .filter(Boolean),
      ),
    );
    const now = Date.now();
    const routeAssignments = Object.fromEntries(
      associatedRoutes
        .filter((route) => route.routeId)
        .map((route) => {
          const fromTime = route.fromDate
            ? new Date(String(route.fromDate)).getTime()
            : 0;
          const toTime = route.toDate
            ? new Date(String(route.toDate)).getTime()
            : Number.POSITIVE_INFINITY;
          return [
            String(route.routeId),
            {
              day: route.day,
              fromDate: route.fromDate,
              toDate: route.toDate,
              isActive: fromTime <= now && toTime >= now,
            },
          ];
        }),
    );
    const mappings = routeIds.length
      ? await this.connection
          .collection('route_customer_mappings')
          .find({ routeId: { $in: routeIds }, status: { $ne: 'INACTIVE' } })
          .project({ customerId: 1, routeId: 1 })
          .toArray()
      : [];
    const customerIds = Array.from(
      new Set(
        mappings
          .map((mapping) => String(mapping.customerId ?? ''))
          .filter(Boolean),
      ),
    );
    const customerRouteIds = mappings.reduce<Record<string, string[]>>(
      (result, mapping) => {
        const customerId = String(mapping.customerId ?? '');
        const routeId = String(mapping.routeId ?? '');
        if (!customerId || !routeId) return result;
        result[customerId] ??= [];
        if (!result[customerId].includes(routeId))
          result[customerId].push(routeId);
        return result;
      },
      {},
    );
    const threeMonthsAgo = new Date();
    threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
    threeMonthsAgo.setTime(startOfBusinessDay(threeMonthsAgo).getTime());
    const sales = await this.connection
      .collection('sales')
      .find({
        $or: [
          { employeeId: ownerId },
          { 'positionHierarchy.employeeId': ownerId },
        ],
        date: { $gte: threeMonthsAgo },
      })
      .project({ saleId: 1 })
      .toArray();
    const saleIds = sales
      .map((sale) => String(sale.saleId ?? ''))
      .filter(Boolean);

    return {
      vanId,
      routeIds,
      routeAssignments,
      customerIds,
      customerRouteIds,
      saleIds,
    };
  }

  private ownershipFilter(entity: string, ownerId: string, scope: SyncScope) {
    if (GLOBAL_MASTER_ENTITIES.has(entity)) return {};

    switch (entity) {
      case 'customers':
      case 'outlets':
        return { customerId: { $in: scope.customerIds } };
      case 'routes':
        return { routeId: { $in: scope.routeIds } };
      case 'vans':
        return scope.vanId ? { vanId: scope.vanId } : { _id: { $in: [] } };
      case 'routeSessions':
      case 'leaves':
        return {
          userId: ownerId,
          ...this.lastThreeMonthsFilter(
            entity === 'routeSessions' ? 'sessionDate' : 'createdAt',
          ),
        };
      case 'activities':
        return {
          userId: ownerId,
          ...this.lastThreeMonthsFilter('startTime'),
        };
      case 'nonSales':
        return {
          employeeId: ownerId,
          ...this.lastThreeMonthsFilter('createdAt'),
        };
      case 'salesmen':
        return { employeeId: ownerId };
      case 'topups':
        // Same as the online list (GET /van-inventory-topup?vanId=…): every
        // top-up of the salesman's van, whoever raised it, plus their own.
        return {
          $or: [
            ...(scope.vanId ? [{ vanId: scope.vanId }] : []),
            { employeeId: ownerId },
          ],
          ...this.lastThreeMonthsFilter('createdAt'),
        };
      case 'stock':
        return scope.vanId ? { vanId: scope.vanId } : { _id: { $in: [] } };
      case 'orders':
        return {
          $or: [
            { employeeId: ownerId },
            { 'positionHierarchy.employeeId': ownerId },
          ],
          ...this.lastThreeMonthsFilter('date'),
        };
      case 'orderItems':
        return { saleId: { $in: scope.saleIds } };
      case 'collections':
        return {
          employeeId: ownerId,
          ...this.lastThreeMonthsFilter('date'),
        };
      case 'inventoryTransactions':
        return {
          employeeId: ownerId,
          ...this.lastThreeMonthsFilter('transactionDate'),
        };
      case 'attendance':
        return {
          userId: ownerId,
          ...this.lastThreeMonthsFilter('dayStartTime'),
        };
      case 'visits':
        return {
          employeeId: ownerId,
          ...this.lastThreeMonthsFilter('checkInTime'),
        };
      case 'targets': {
        const { start, end } = this.lastThreeMonthsRange();
        return {
          userId: ownerId,
          startDate: { $lte: end },
          endDate: { $gte: start },
        };
      }
      case 'vanDailyStock':
        return {
          employeeId: ownerId,
          ...this.lastThreeMonthsFilter('date'),
        };
      case 'vanErpClosing':
        return scope.vanId
          ? {
              vanId: scope.vanId,
              ...this.lastThreeMonthsFilter('date'),
            }
          : { _id: { $in: [] } };
      default:
        return {
          $or: [
            { employeeId: ownerId },
            { userId: ownerId },
            { createdBy: ownerId },
            { salesmanId: ownerId },
          ],
        };
    }
  }

  private lastThreeMonthsRange() {
    const end = new Date();
    end.setTime(endOfBusinessDay(end).getTime());
    const start = new Date(end);
    start.setMonth(start.getMonth() - 3);
    start.setTime(startOfBusinessDay(start).getTime());
    return { start, end };
  }

  private lastThreeMonthsFilter(field: string) {
    const { start, end } = this.lastThreeMonthsRange();
    return {
      $expr: {
        $and: [
          {
            $gte: [
              {
                $convert: {
                  input: `$${field}`,
                  to: 'date',
                  onError: '$createdAt',
                  onNull: '$createdAt',
                },
              },
              start,
            ],
          },
          {
            $lte: [
              {
                $convert: {
                  input: `$${field}`,
                  to: 'date',
                  onError: '$createdAt',
                  onNull: '$createdAt',
                },
              },
              end,
            ],
          },
        ],
      },
    };
  }

  private uploadOwnershipFilter(entity: string, ownerId: string) {
    if (
      ['attendance', 'activities', 'routeSessions', 'leaves'].includes(entity)
    ) {
      return { userId: ownerId };
    }
    if (
      ['visits', 'nonSales', 'collections', 'inventoryTransactions'].includes(
        entity,
      )
    ) {
      return { employeeId: ownerId };
    }
    if (entity === 'orders') {
      return {
        $or: [
          { employeeId: ownerId },
          { 'positionHierarchy.employeeId': ownerId },
        ],
      };
    }
    return {
      $or: [
        { userId: ownerId },
        { employeeId: ownerId },
        { createdBy: ownerId },
        { salesmanId: ownerId },
      ],
    };
  }

  private async createOfflineSyncAudit(params: {
    operation: SyncOperationDto;
    ownerId: string;
    businessId?: string;
    rawPayload: Record<string, unknown>;
    cleanedPayload?: Record<string, unknown> | null;
    before?: Record<string, unknown> | null;
  }) {
    const now = new Date();

    const inserted = await this.connection
      .collection('offline_sync_audit_logs')
      .insertOne({
        auditId: IdGenerator.generate('AUDT', 10),
        queueId: String(params.operation.queueId ?? ''),
        ownerId: params.ownerId,
        entity: params.operation.entity,
        operation: params.operation.operation,
        localId: params.operation.localId,
        businessId: params.businessId,
        rawPayload: params.rawPayload,
        cleanedPayload: params.cleanedPayload ?? null,
        before: params.before ?? null,
        status: 'PENDING',
        performedBy: {
          employeeId: params.ownerId,
        },
        metadata: {
          source: 'OFFLINE_SYNC',
          syncedAt: now,
        },
        createdAt: now,
        updatedAt: now,
      });

    return inserted.insertedId;
  }

  private async markOfflineSyncAuditSuccess(
    auditObjectId: unknown,
    params: {
      serverId?: string;
      version?: number;
      after?: Record<string, unknown> | null;
      result?: Record<string, unknown>;
    },
  ) {
    if (!auditObjectId) return;

    await this.connection.collection('offline_sync_audit_logs').updateOne(
      { _id: auditObjectId },
      {
        $set: {
          status: 'SUCCESS',
          serverId: params.serverId,
          version: params.version ?? 1,
          after: params.after ?? null,
          result: params.result,
          updatedAt: new Date(),
        },
      },
    );
  }

  private async markOfflineSyncAuditFailed(
    auditObjectId: unknown,
    error: string,
  ) {
    if (!auditObjectId) return;

    await this.connection.collection('offline_sync_audit_logs').updateOne(
      { _id: auditObjectId },
      {
        $set: {
          status: 'FAILED',
          error,
          updatedAt: new Date(),
        },
      },
    );
  }

  private resolveConflict(
    existing: Record<string, unknown>,
    payload: Record<string, unknown>,
    operation: SyncOperationDto,
    force = false,
  ) {
    const serverVersion = Number(existing.version ?? 1);
    const clientVersion = Number(operation.payload.version ?? 0);
    const isConflict =
      !force && clientVersion > 0 && serverVersion > clientVersion;

    if (!isConflict) {
      return {
        hasConflict: false,
        resolvedPayload: payload,
        version: serverVersion + 1,
        conflictResolved: false,
      };
    }

    if (operation.operation === 'DELETE') {
      return {
        hasConflict: true,
        resolvedPayload: null,
        version: serverVersion,
        conflictResolved: false,
        error: 'VERSION_CONFLICT',
      };
    }

    return {
      hasConflict: false,
      resolvedPayload: {
        ...payload,
        uuid: existing.uuid ?? operation.localId,
        version: serverVersion + 1,
        isDeleted: false,
        deletedAt: null,
        lastSyncSource: 'OFFLINE',
        lastSyncedAt: new Date(),
        updatedAt: new Date(),
      },
      version: serverVersion + 1,
      conflictResolved: true,
    };
  }

  private async findExistingSyncRecord(params: {
    collection: ReturnType<Connection['collection']>;
    operation: SyncOperationDto;
    payload: Record<string, unknown>;
    businessId: unknown;
    ownerId: string;
    serverObjectId: Types.ObjectId | null;
  }) {
    const {
      collection,
      operation,
      payload,
      businessId,
      ownerId,
      serverObjectId,
    } = params;

    const entity = operation.entity;

    const orFilters: Record<string, unknown>[] = [
      ...(serverObjectId
        ? [
            {
              _id: serverObjectId,
              ...this.uploadOwnershipFilter(entity, ownerId),
            },
          ]
        : []),

      {
        $and: [
          { uuid: operation.localId },
          this.uploadOwnershipFilter(entity, ownerId),
        ],
      },

      ...(entity === 'attendance'
        ? [{ workSessionId: businessId, userId: ownerId }]
        : []),

      ...(entity === 'activities'
        ? [{ activityId: businessId, userId: ownerId }]
        : []),

      ...(entity === 'routeSessions'
        ? [{ routeSessionId: businessId, userId: ownerId }]
        : []),

      // A retried arrival keeps its device-generated interactionId.
      ...(entity === 'interactions'
        ? [{ interactionId: businessId, employeeId: ownerId }]
        : []),
    ];

    /**
     * sale_items has unique index by saleId + productId.
     * If an old/offline duplicate exists, sync must merge into the
     * existing row instead of trying another insert.
     */
    if (entity === 'orderItems') {
      const saleId = String(payload.saleId ?? '');
      const productId = String(payload.productId ?? '');

      if (saleId && productId) {
        orFilters.push({ saleId, productId });
      }
    }

    /**
     * Inventory transactions must also be idempotent.
     */
    if (entity === 'inventoryTransactions') {
      const transactionId = String(payload.transactionId ?? '');

      if (transactionId) {
        orFilters.push({ transactionId });
      }
    }

    return collection.findOne({ $or: orFilters });
  }

  /**
   * Side effects ShopVisitService.create performs online, applied when an
   * offline visit is uploaded: the customer's last visit date and, for the
   * first visit to this shop in the route session, the route counters.
   */
  private async applyOfflineVisitCreated(
    payload: Record<string, unknown>,
    insertedId: Types.ObjectId,
  ) {
    const outletId = String(payload.outletId ?? '');
    if (!outletId) return;

    await this.connection
      .collection('customer_master')
      .updateOne(
        { customerId: outletId },
        { $set: { lastVisitedAt: new Date(), updatedAt: new Date() } },
      );

    const routeSessionId = String(payload.routeSessionId ?? '');
    if (!routeSessionId) return;
    const earlierVisit = await this.connection
      .collection(COLLECTIONS.visits)
      .findOne(
        {
          _id: { $ne: insertedId },
          outletId,
          routeSessionId,
          vanId: payload.vanId,
          workSessionId: payload.workSessionId,
        },
        { projection: { _id: 1 } },
      );
    if (earlierVisit) return;
    await this.connection.collection('route_sessions').updateOne(
      { routeSessionId },
      {
        $inc: { visitedShops: 1, remainingShops: -1 },
        $set: { updatedAt: new Date() },
      },
    );
  }

  /**
   * Offline mirror of the online arrive rule (ShopVisitService): a salesman
   * has at most one ARRIVED interaction.
   * - Open arrival for the same customer: it is the same visit, so return it
   *   and let the caller merge instead of inserting.
   * - Open arrival for another customer: the later arrival wins; the earlier
   *   one is closed as ABANDONED / CUSTOMER_CHANGED.
   */
  private async reconcileOfflineArrival(
    collection: ReturnType<Connection['collection']>,
    payload: Record<string, unknown>,
    ownerId: string,
  ) {
    if (payload.status !== INTERACTION_ARRIVED) return null;

    const open = await collection.findOne({
      employeeId: ownerId,
      status: INTERACTION_ARRIVED,
    });
    if (!open) return null;
    if (String(open.customerId) === String(payload.customerId)) return open;

    const now = new Date();
    const openAt = new Date(open.arrivalTime ?? open.createdAt).getTime();
    const incomingAt = new Date(
      String(payload.arrivalTime ?? now.toISOString()),
    ).getTime();

    if (Number.isFinite(incomingAt) && incomingAt < openAt) {
      // The offline arrival happened before the open one: store it closed.
      payload.status = INTERACTION_ABANDONED;
      payload.abandonedAt ??= now;
      payload.abandonReason ??= ABANDON_CUSTOMER_CHANGED;
      return null;
    }

    await collection.updateOne(
      { _id: open._id, status: INTERACTION_ARRIVED },
      {
        $set: {
          status: INTERACTION_ABANDONED,
          abandonedAt: now,
          abandonReason: ABANDON_CUSTOMER_CHANGED,
          updatedAt: now,
        },
      },
    );
    return null;
  }

  /** Uploads of one salesman, applied one at a time (see upload). */
  private readonly uploadsInProgress = new Map<string, Promise<unknown>>();

  /**
   * A device can send the same queued records twice at once (overlapping
   * syncs, or a retry after a timeout while the first request is still being
   * applied). Applied concurrently, both requests miss each other's insert and
   * save duplicates, so one salesman's uploads run one after another.
   */
  async upload(operations: SyncOperationDto[], ownerId: string) {
    const previous = this.uploadsInProgress.get(ownerId) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(() => this.applyUpload(operations, ownerId));
    this.uploadsInProgress.set(ownerId, run);
    try {
      return await run;
    } finally {
      if (this.uploadsInProgress.get(ownerId) === run)
        this.uploadsInProgress.delete(ownerId);
    }
  }

  private async applyUpload(operations: SyncOperationDto[], ownerId: string) {
    const results = [] as Record<string, unknown>[];
    const touchedSaleIds = new Set<string>();
    const resolutions = await this.loadWaitingResolutions(operations, ownerId);

    for (const operation of operations) {
      let auditObjectId: unknown = null;
      const resolution = resolutions.get(
        resolutionKey(operation.queueId, operation.localId),
      );

      try {
        if (resolution?.action === 'DISCARD') {
          results.push(
            await this.applyDiscardResolution(operation, ownerId, resolution),
          );
          continue;
        }

        const collectionName =
          COLLECTIONS[operation.entity as keyof typeof COLLECTIONS];
        if (!collectionName)
          throw new Error(`Unsupported sync entity: ${operation.entity}`);
        if (MASTER_ENTITIES.has(operation.entity))
          throw new Error('Master data is read-only');
        if (!WRITABLE_ENTITIES.has(operation.entity))
          throw new Error(
            `Entity is not writable from offline sync: ${operation.entity}`,
          );
        const collection = this.connection.collection(collectionName);
        const problems = offlineRecordProblems(
          operation.entity,
          operation.operation,
          cleanPayload(operation.payload),
        );
        if (problems.length)
          throw new OfflineRejectedError(
            `Invalid ${operation.entity}: ${problems.join('; ')}`,
          );
        // A line or stock movement needs its sale on the server first; a sale
        // delayed by a retry arrives later, so this one is retried (not final).
        if (
          operation.operation === 'CREATE' &&
          (operation.entity === 'orderItems' ||
            (operation.entity === 'inventoryTransactions' &&
              operation.payload?.transactionType === 'SALE'))
        ) {
          const raw = operation.payload;
          const saleId = String(raw.saleId ?? raw.referenceNo ?? '');
          if (
            saleId &&
            !(await this.connection
              .collection(COLLECTIONS.orders)
              .findOne({ saleId }, { projection: { _id: 1 } }))
          )
            throw new Error(`Sale ${saleId} is not on the server yet`);
        }
        const payload = normalizeOfflinePayload(
          operation.entity as keyof typeof COLLECTIONS,
          cleanPayload(operation.payload),
        );
        const legacyLocationField = ['background', 'Locations'].join('');
        const offlineLocations =
          operation.entity === 'attendance' &&
          Array.isArray(payload[legacyLocationField])
            ? (payload[legacyLocationField] as Record<string, unknown>[])
            : [];
        // High-frequency points belong exclusively to the time-series point store.
        delete payload[legacyLocationField];
        const idField =
          ENTITY_ID_FIELDS[operation.entity as keyof typeof COLLECTIONS];
        if (idField && !payload[idField]) payload[idField] = operation.localId;
        const isCustomerOperation = ['customers', 'outlets'].includes(
          operation.entity,
        );
        if (isCustomerOperation) {
          payload.customerId = String(payload.customerId ?? operation.localId);
          payload.createdByEmployeeId ??= ownerId;
        }
        if (
          ['attendance', 'activities', 'routeSessions', 'leaves'].includes(
            operation.entity,
          )
        ) {
          payload.userId = ownerId;
        }
        if (
          [
            'visits',
            'nonSales',
            'collections',
            'inventoryTransactions',
          ].includes(operation.entity) &&
          !payload.employeeId
        ) {
          payload.employeeId = ownerId;
        }
        if (operation.entity === 'interactions') {
          // The one-ARRIVED-per-salesman index is keyed on employeeId, so it
          // must always be the authenticated owner, never a client value.
          payload.employeeId = ownerId;
        }
        if (operation.entity === 'orders') {
          // Keep the canonical owner for offline-created orders. The hierarchy
          // snapshot is supplied by the order payload and remains the single
          // source for position and reporting-chain details.
          payload.employeeId = ownerId;
          delete payload.employees;
          await this.fillOfflineOrderPosition(payload, ownerId);
          payload.erpSyncStatus ??= 'PENDING';
        }
        if (
          operation.entity === 'orders' ||
          operation.entity === 'orderItems'
        ) {
          const saleId = String(payload.saleId ?? '');
          if (saleId) touchedSaleIds.add(saleId);
        }
        const businessId = idField
          ? (payload[idField] ?? operation.localId)
          : operation.localId;
        const persistOfflineLocations = async () => {
          if (!offlineLocations.length) return;
          const now = new Date();
          void markAppAlive(
            this.connection.collection(APP_ALIVE_COLLECTION),
            ownerId,
            offlineLocations.map((location) =>
              location.capturedAt
                ? new Date(String(location.capturedAt)).getTime()
                : now.getTime(),
            ),
          );
          // Same write-time filter / rounding as live points
          const points = filterBatch(
            offlineLocations.map((location) => ({
              userId: ownerId,
              workSessionId: String(businessId),
              vanId: payload.vanId as string | undefined,
              latitude: Number(location.latitude),
              longitude: Number(location.longitude),
              accuracy: location.accuracy as number | null | undefined,
              speed: location.speed as number | null | undefined,
              heading: location.heading as number | null | undefined,
              capturedAt: location.capturedAt
                ? new Date(String(location.capturedAt))
                : now,
            })),
          );
          if (!points.length) return;
          await this.connection
            .collection(POINTS_COLLECTION)
            .insertMany(points, { ordered: false });
        };
        const serverId = String(operation.payload.serverId ?? '');
        const serverObjectId = Types.ObjectId.isValid(serverId)
          ? new Types.ObjectId(serverId)
          : null;
        let existing = await this.findExistingSyncRecord({
          collection,
          operation,
          payload,
          businessId,
          ownerId,
          serverObjectId,
        });
        if (
          !existing &&
          operation.operation !== 'DELETE' &&
          operation.entity === 'interactions'
        ) {
          // Also for an orphaned UPDATE (its CREATE never reached the server):
          // it is recovered as an insert below, so it must obey the same
          // one-open-arrival rule as a normal arrival.
          existing = await this.reconcileOfflineArrival(
            collection,
            payload,
            ownerId,
          );
        }
        auditObjectId = await this.createOfflineSyncAudit({
          operation,
          ownerId,
          businessId: String(businessId),
          rawPayload: operation.payload,
          cleanedPayload: payload,
          before: existing ?? null,
        });

        if (operation.operation === 'CREATE') {
          if (existing && CREATE_ONLY_ENTITIES.has(operation.entity)) {
            // Sales, their lines, stock movements and payments are never
            // edited after creation: a second CREATE is the same record sent
            // again (retry, overlapping syncs). Acknowledge it unchanged;
            // merging it in doubled sale lines.
            if (operation.entity === 'inventoryTransactions')
              await this.applyOfflineInventoryTransaction(payload); // idempotent
            if (operation.entity === 'orders')
              await this.createOfflineSalePayment({ ...existing }); // once
            const version = Number(existing.version ?? 1);
            const result = {
              queueId: operation.queueId,
              localId: operation.localId,
              success: true,
              serverId: String(existing._id),
              version,
              duplicate: true,
            };
            await this.markOfflineSyncAuditSuccess(auditObjectId, {
              serverId: String(existing._id),
              version,
              after: existing,
              result,
            });
            results.push(result);
            continue;
          }
          if (existing) {
            const wasCreatedByOfflineSync =
              existing.createdOffline === true ||
              existing.uuid === operation.localId;
            const shouldMergeOfflineChanges =
              operation.entity === 'attendance' || wasCreatedByOfflineSync;
            const existingRecordChanges = shouldMergeOfflineChanges
              ? payload
              : {};
            const existingVersion = Number(existing.version ?? 1);
            const nextVersion = shouldMergeOfflineChanges
              ? existingVersion + 1
              : existingVersion;

            await collection.updateOne(
              { _id: existing._id },
              {
                $set: {
                  ...existingRecordChanges,
                  ...(operation.entity === 'attendance'
                    ? { userId: ownerId }
                    : {}),
                  uuid: existing.uuid ?? operation.localId,
                  isDeleted: false,
                  deletedAt: null,
                  ...(wasCreatedByOfflineSync
                    ? {
                        createdOffline: true,
                        syncSource: 'OFFLINE',
                      }
                    : {}),
                  lastSyncSource: 'OFFLINE',
                  lastSyncedAt: new Date(),
                  updatedAt: new Date(),
                  version: nextVersion,
                },
                $unset: { ownerId: '' },
              },
            );
            if (operation.entity === 'inventoryTransactions')
              await this.applyOfflineInventoryTransaction(payload);
            await persistOfflineLocations();
            if (isCustomerOperation) {
              await this.syncCustomerRouteMapping(
                existing.customerId ?? businessId,
                payload.routeId,
              );
            }
            const result = {
              queueId: operation.queueId,
              localId: operation.localId,
              success: true,
              serverId: String(existing._id),
              version: nextVersion,
            };

            await this.markOfflineSyncAuditSuccess(auditObjectId, {
              serverId: String(existing._id),
              version: nextVersion,
              after: { ...payload, version: nextVersion },
              result,
            });

            results.push(result);
            continue;
          }
          const now = new Date();
          if (operation.entity === 'routeSessions') {
            await collection.updateMany(
              { userId: ownerId, status: 'ACTIVE' },
              {
                $set: {
                  status: 'COMPLETED',
                  isActive: false,
                  endTime: now,
                  updatedAt: now,
                },
              },
            );
          }
          const inserted = await collection.insertOne({
            ...payload,
            uuid: operation.localId,
            version: 1,
            isDeleted: false,
            createdOffline: true,
            syncSource: 'OFFLINE',
            syncedAt: now,
            lastSyncSource: 'OFFLINE',
            lastSyncedAt: now,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          });
          if (operation.entity === 'inventoryTransactions')
            await this.applyOfflineInventoryTransaction(payload);
          if (operation.entity === 'visits')
            await this.applyOfflineVisitCreated(payload, inserted.insertedId);
          if (operation.entity === 'orders')
            await this.createOfflineSalePayment(payload);
          await persistOfflineLocations();

          if (isCustomerOperation) {
            await this.syncCustomerRouteMapping(
              payload.customerId,
              payload.routeId,
            );
            await this.notifyManagerOfOfflineOutlet(payload, ownerId);
          }

          // Older app versions queued only the work-session record for an
          // offline Day Start. Recreate the activity/route side effects that
          // the normal WorkSession endpoint performs, unless this upload batch
          // already contains their dedicated local operations.
          if (operation.entity === 'attendance') {
            const workSessionId = String(
              payload.workSessionId ?? operation.localId,
            );
            const hasActivityOperation = operations.some(
              (item) =>
                item.entity === 'activities' &&
                String(item.payload?.workSessionId ?? '') === workSessionId,
            );
            const hasRouteOperation = operations.some(
              (item) =>
                item.entity === 'routeSessions' &&
                String(item.payload?.workSessionId ?? '') === workSessionId,
            );

            if (payload.activityName && !hasActivityOperation) {
              await this.connection.collection('activities').insertOne({
                activityId: IdGenerator.generate('ACTI', 8),
                userId: ownerId,
                userName: payload.userName,
                vanId: payload.vanId,
                vanName: payload.vanName,
                name: payload.activityName,
                description: payload.description ?? '',
                workSessionId,
                startTime: payload.startTime ?? payload.dayStartTime ?? now,
                status: 'ACTIVE',
                createdOffline: true,
                syncSource: 'OFFLINE',
                syncedAt: now,
                lastSyncSource: 'OFFLINE',
                lastSyncedAt: now,
                createdAt: now,
                updatedAt: now,
                isDeleted: false,
              });
            }

            if (payload.routeId && !hasRouteOperation) {
              await this.connection.collection('route_sessions').insertOne({
                routeSessionId: IdGenerator.generate('ROUT', 8),
                workSessionId,
                userId: ownerId,
                userName: payload.userName,
                vanId: payload.vanId,
                vanName: payload.vanName,
                routeId: payload.routeId,
                routeName: payload.routeName,
                customerCategoryId: payload.customerCategoryId,
                totalShops: Number(payload.totalShops ?? 0),
                visitedShops: 0,
                status: 'ACTIVE',
                isActive: true,
                createdOffline: true,
                syncSource: 'OFFLINE',
                syncedAt: now,
                lastSyncSource: 'OFFLINE',
                lastSyncedAt: now,
                startTime: payload.startTime ?? payload.dayStartTime ?? now,
                sessionDate: now,
                createdAt: now,
                updatedAt: now,
                isDeleted: false,
              });
            }
          }
          const result = {
            queueId: operation.queueId,
            localId: operation.localId,
            success: true,
            serverId: String(inserted.insertedId),
            version: 1,
          };

          await this.markOfflineSyncAuditSuccess(auditObjectId, {
            serverId: String(inserted.insertedId),
            version: 1,
            after: { ...payload, version: 1 },
            result,
          });

          results.push(result);
          continue;
        }

        if (
          !existing &&
          (['attendance', 'activities'].includes(operation.entity) ||
            (operation.entity === 'interactions' &&
              operation.operation === 'UPDATE'))
        ) {
          // A locally cached session/activity/interaction can be changed before
          // it has a stable server mapping (e.g. a visit's arrival never synced
          // but its TIMEOUT abandon did). The UPDATE carries the full record, so
          // recover it as an insert instead of leaving the queue stuck forever.
          const now = new Date();
          const inserted = await collection.insertOne({
            ...payload,
            ...(idField ? { [idField]: businessId } : {}),
            userId: ownerId,
            uuid: operation.localId,
            version: 1,
            isDeleted: false,
            createdOffline: true,
            syncSource: 'OFFLINE',
            syncedAt: now,
            lastSyncSource: 'OFFLINE',
            lastSyncedAt: now,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          });
          await persistOfflineLocations();
          const result = {
            queueId: operation.queueId,
            localId: operation.localId,
            success: true,
            serverId: String(inserted.insertedId),
            version: 1,
          };

          await this.markOfflineSyncAuditSuccess(auditObjectId, {
            serverId: String(inserted.insertedId),
            version: 1,
            after: { ...payload, version: 1 },
            result,
          });

          results.push(result);
          continue;
        }

        if (!existing) throw new Error('Server record not found');

        const conflictResult = this.resolveConflict(
          existing,
          payload,
          operation,
          // A Super Admin chose the salesman's version in MIS.
          resolution?.action === 'APPLY_CLIENT',
        );

        if (conflictResult.hasConflict) {
          const result = {
            queueId: operation.queueId,
            localId: operation.localId,
            success: false,
            conflict: true,
            error: conflictResult.error || 'VERSION_CONFLICT',
            serverId: String(existing._id),
            version: Number(existing.version ?? 1),
          };

          await this.markOfflineSyncAuditFailed(auditObjectId, result.error);

          results.push(result);
          continue;
        }

        const version = conflictResult.version;
        const changes =
          operation.operation === 'DELETE'
            ? {
                isDeleted: true,
                deletedAt: new Date(),
                lastSyncSource: 'OFFLINE',
                lastSyncedAt: new Date(),
                updatedAt: new Date(),
                version,
              }
            : {
                ...(conflictResult.resolvedPayload || payload),
                isDeleted: false,
                deletedAt: null,
                lastSyncSource: 'OFFLINE',
                lastSyncedAt: new Date(),
                updatedAt: new Date(),
                version,
              };
        await collection.updateOne(
          { _id: existing._id },
          { $set: changes, $unset: { ownerId: '' } },
        );
        if (operation.operation !== 'DELETE') await persistOfflineLocations();
        if (isCustomerOperation) {
          await this.syncCustomerRouteMapping(
            existing.customerId ?? businessId,
            payload.routeId,
            operation.operation === 'DELETE',
          );
        }
        const result = {
          queueId: operation.queueId,
          localId: operation.localId,
          success: true,
          serverId: String(existing._id),
          version,
          conflictResolved: conflictResult.conflictResolved,
        };

        await this.markOfflineSyncAuditSuccess(auditObjectId, {
          serverId: String(existing._id),
          version,
          after: changes,
          result,
        });

        results.push(result);
      } catch (error) {
        const mongoError = error as { code?: number };

        /**
         * Final safety for already-existing duplicate local queue rows.
         * If MongoDB still throws duplicate key for sale_items, merge into the
         * existing sale item and mark the queue item as successfully synced.
         */
        /**
         * A concurrent upload (overlapping sync runs) won the
         * one-ARRIVED-per-salesman index. If the winner is this same arrival,
         * acknowledge it so the device stops retrying.
         */
        if (
          operation.entity === 'interactions' &&
          operation.operation === 'CREATE' &&
          mongoError?.code === 11000
        ) {
          try {
            const collection = this.connection.collection(
              COLLECTIONS.interactions,
            );
            const payload = cleanPayload(operation.payload);
            const winner = await collection.findOne({
              employeeId: ownerId,
              $or: [
                { interactionId: payload.interactionId ?? operation.localId },
                { uuid: operation.localId },
                {
                  status: INTERACTION_ARRIVED,
                  customerId: payload.customerId,
                },
              ],
            });

            if (winner) {
              const version = Number(winner.version ?? 1);
              const result = {
                queueId: operation.queueId,
                localId: operation.localId,
                success: true,
                serverId: String(winner._id),
                version,
                duplicateResolved: true,
              };

              await this.markOfflineSyncAuditSuccess(auditObjectId, {
                serverId: String(winner._id),
                version,
                after: winner,
                result,
              });

              results.push(result);
              continue;
            }
          } catch {
            // Fall through to normal failure handling; the device retries.
          }
        }

        // A concurrent upload saved this record first (unique_offline_uuid):
        // it is the same record, so acknowledge it.
        if (
          operation.operation === 'CREATE' &&
          CREATE_ONLY_ENTITIES.has(operation.entity) &&
          mongoError?.code === 11000
        ) {
          const winner = await this.connection
            .collection(
              COLLECTIONS[operation.entity as keyof typeof COLLECTIONS],
            )
            .findOne({ uuid: operation.localId })
            .catch(() => null);
          if (winner) {
            const result = {
              queueId: operation.queueId,
              localId: operation.localId,
              success: true,
              serverId: String(winner._id),
              version: Number(winner.version ?? 1),
              duplicate: true,
            };
            await this.markOfflineSyncAuditSuccess(auditObjectId, {
              serverId: String(winner._id),
              version: result.version,
              after: winner,
              result,
            }).catch(() => null);
            results.push(result);
            continue;
          }
        }

        if (operation.entity === 'orderItems' && mongoError?.code === 11000) {
          try {
            const collectionName =
              COLLECTIONS[operation.entity as keyof typeof COLLECTIONS];
            const collection = this.connection.collection(collectionName);

            const payload = normalizeOfflinePayload(
              operation.entity,
              cleanPayload(operation.payload),
            );

            const saleId = String(payload.saleId ?? '');
            const productId = String(payload.productId ?? '');

            if (saleId && productId) {
              const existingOrderItem = await collection.findOne({
                saleId,
                productId,
              });

              if (existingOrderItem) {
                // Same line sent again: keep the saved line unchanged.
                const nextVersion = Number(existingOrderItem.version ?? 1);
                const result = {
                  queueId: operation.queueId,
                  localId: operation.localId,
                  success: true,
                  serverId: String(existingOrderItem._id),
                  version: nextVersion,
                  duplicateResolved: true,
                };

                await this.markOfflineSyncAuditSuccess(auditObjectId, {
                  serverId: String(existingOrderItem._id),
                  version: nextVersion,
                  after: existingOrderItem,
                  result,
                });

                results.push(result);
                continue;
              }
            }
          } catch {
            // Fall through to normal failure handling.
          }
        }

        const message =
          error instanceof Error ? error.message : 'Sync operation failed';

        if (!auditObjectId) {
          auditObjectId = await this.createOfflineSyncAudit({
            operation,
            ownerId,
            businessId: operation.localId,
            rawPayload: operation.payload,
            cleanedPayload: null,
            before: null,
          }).catch(() => null);
        }

        await this.markOfflineSyncAuditFailed(auditObjectId, message).catch(
          () => null,
        );

        results.push({
          queueId: operation.queueId,
          localId: operation.localId,
          success: false,
          error: message,
          // Final business rule refusal: retrying cannot succeed until an
          // admin resolves it in Sync Issues.
          ...(error instanceof OfflineRejectedError ? { rejected: true } : {}),
        });
      }
    }

    await this.finishApplyResolutions(resolutions, results);
    await this.pushOfflineSalesToErp(touchedSaleIds);
    this.logUploadOutcome(operations, results);
    return { results };
  }

  /* ==================== MIS CONFLICT RESOLUTION ==================== */

  /**
   * Decisions a Super Admin made in MIS for operations that kept failing.
   * They are applied when the device retries the same queue item, so the
   * phone's queue clears without an app update.
   */
  private async loadWaitingResolutions(
    operations: SyncOperationDto[],
    ownerId: string,
  ) {
    const map = new Map<string, Record<string, any>>();
    if (!operations.length) return map;

    let rows: Record<string, any>[] = [];
    try {
      rows = await this.connection
        .collection(SYNC_RESOLUTIONS_COLLECTION)
        .find({
          ownerId,
          status: 'WAITING',
          queueId: {
            $in: operations.map((operation) => String(operation.queueId)),
          },
        })
        .toArray();
    } catch (error) {
      // Never block a salesman's sync because the decision lookup failed.
      this.logger.warn(
        `Could not load sync resolutions: ${(error as Error)?.message}`,
      );
    }

    for (const row of rows) {
      map.set(resolutionKey(row.queueId, row.localId), row);
    }
    return map;
  }

  /** "Discard on device": acknowledge without writing, keep the server copy. */
  private async applyDiscardResolution(
    operation: SyncOperationDto,
    ownerId: string,
    resolution: Record<string, any>,
  ) {
    const existing = await this.findServerRecord({
      entity: operation.entity,
      ownerId,
      localId: operation.localId,
      businessId: undefined,
      serverId: String(operation.payload.serverId ?? ''),
      payload: operation.payload,
    }).catch(() => null);

    if (existing?.record) {
      // The device dropped its change; bump updatedAt so the next download
      // sends the server copy back and the phone matches the server again.
      await existing.collection.updateOne(
        { _id: existing.record._id },
        { $set: { updatedAt: new Date() } },
      );
    }

    const result = {
      queueId: operation.queueId,
      localId: operation.localId,
      success: true,
      ...(existing?.record
        ? {
            serverId: String(existing.record._id),
            version: Number(existing.record.version ?? 1),
          }
        : {}),
      discarded: true,
    };

    const auditObjectId = await this.createOfflineSyncAudit({
      operation,
      ownerId,
      businessId: operation.localId,
      rawPayload: operation.payload,
      cleanedPayload: null,
      before: existing?.record ?? null,
    });
    await this.markOfflineSyncAuditSuccess(auditObjectId, {
      serverId: result.serverId,
      version: result.version,
      after: existing?.record ?? null,
      result: { ...result, resolutionId: resolution.resolutionId },
    });
    await this.markResolution(resolution, 'APPLIED', result);

    this.logger.log(
      `Discarded offline ${operation.entity} ${operation.operation} on device (resolution ${resolution.resolutionId})`,
    );
    return result;
  }

  private async finishApplyResolutions(
    resolutions: Map<string, Record<string, any>>,
    results: Record<string, unknown>[],
  ) {
    for (const resolution of resolutions.values()) {
      if (resolution.action !== 'APPLY_CLIENT') continue;
      const result = results.find(
        (entry) =>
          String(entry.queueId) === resolution.queueId &&
          String(entry.localId) === resolution.localId,
      );
      if (!result) continue;
      await this.markResolution(
        resolution,
        result.success ? 'APPLIED' : 'FAILED',
        result,
      );
    }
  }

  private async markResolution(
    resolution: Record<string, any>,
    status: 'APPLIED' | 'FAILED',
    result: Record<string, unknown>,
  ) {
    try {
      await this.connection.collection(SYNC_RESOLUTIONS_COLLECTION).updateOne(
        { _id: resolution._id },
        {
          $set: {
            status,
            result,
            error: result.success ? null : (result.error ?? 'Failed'),
            appliedAt: new Date(),
            updatedAt: new Date(),
          },
        },
      );
    } catch (error) {
      // The sync itself succeeded; only the MIS status is stale.
      this.logger.warn(
        `Could not update sync resolution ${resolution.resolutionId}: ${(error as Error)?.message}`,
      );
    }
  }

  /**
   * Best-effort lookup of the server document an offline operation targets,
   * used by MIS to show "server version" next to the salesman's change.
   */
  async findServerRecord(params: {
    entity: string;
    ownerId: string;
    localId: string;
    businessId?: string;
    serverId?: string;
    payload?: Record<string, unknown> | null;
  }) {
    const collectionName =
      COLLECTIONS[params.entity as keyof typeof COLLECTIONS];
    if (!collectionName) return null;

    const collection = this.connection.collection(collectionName);
    const idField = ENTITY_ID_FIELDS[params.entity as keyof typeof COLLECTIONS];
    const businessId =
      params.businessId ??
      (idField ? params.payload?.[idField] : undefined) ??
      params.localId;

    const or: Record<string, unknown>[] = [{ uuid: params.localId }];
    if (params.serverId && Types.ObjectId.isValid(params.serverId)) {
      or.push({ _id: new Types.ObjectId(params.serverId) });
    }
    if (idField && idField !== '_id' && businessId) {
      or.push({ [idField]: businessId });
    }

    const record = await collection.findOne({ $or: or });
    return record ? { collection, record } : null;
  }

  /** One summary line per upload, one warning per failed operation. */
  private logUploadOutcome(
    operations: SyncOperationDto[],
    results: Record<string, unknown>[],
  ) {
    const failed = results.filter((result) => !result.success);
    for (const result of results) {
      const entity =
        operations.find((entry) => entry.queueId === result.queueId)?.entity ??
        'unknown';
      syncOperationsTotal
        .labels(
          entity,
          result.success ? 'success' : result.conflict ? 'conflict' : 'failed',
        )
        .inc();
    }
    const message = `Offline sync upload: ${operations.length} operations, ${failed.length} failed`;
    if (failed.length) this.logger.warn(message);
    else this.logger.log(message);

    for (const result of failed.slice(0, 50)) {
      const operation = operations.find(
        (entry) => entry.queueId === result.queueId,
      );
      this.logger.warn(
        `Offline ${operation?.entity ?? '?'} ${operation?.operation ?? ''} failed: ${String(result.error ?? 'unknown')} (queue ${String(result.queueId)}, local ${String(result.localId)})`,
      );
    }
  }

  private async repairDownloadMetadata(
    entity: string,
    collection: ReturnType<Connection['collection']>,
    ownership: Record<string, unknown>,
  ) {
    /**
     * Important:
     * Do not bump updatedAt during download repairs.
     * If updatedAt is touched here, the same records look new and keep
     * downloading even when no business document changed.
     */
    if (!GLOBAL_MASTER_ENTITIES.has(entity)) {
      await collection.updateMany(
        { ...ownership, ownerId: { $exists: true } },
        { $unset: { ownerId: '' } },
      );
    }

    await collection.updateMany(
      { ...ownership, isDeleted: { $exists: false } },
      [
        {
          $set: {
            isDeleted: false,
            updatedAt: {
              $ifNull: ['$updatedAt', { $ifNull: ['$createdAt', new Date(0)] }],
            },
          },
        },
      ],
    );

    await collection.updateMany(
      { ...ownership, updatedAt: { $exists: false } },
      [
        {
          $set: {
            updatedAt: { $ifNull: ['$createdAt', new Date(0)] },
          },
        },
      ],
    );
  }

  /**
   * Top-ups with their (non-deleted) items embedded, matching
   * GET /van-inventory-topup/:id. Items are edited and approved separately
   * from the top-up, so a top-up counts as changed when it or any of its
   * items (deleted ones included) changed since the last sync.
   */
  private downloadTopups(
    collection: ReturnType<Connection['collection']>,
    ownership: Record<string, unknown>,
    options: { since: Date | null; offset: number; limit: number },
  ) {
    return collection
      .aggregate([
        { $match: ownership },
        {
          $lookup: {
            from: 'van_inventory_topup_items',
            localField: 'vanInventoryTopupId',
            foreignField: 'vanInventoryTopupId',
            as: 'items',
          },
        },
        { $set: { itemsUpdatedAt: { $max: '$items.updatedAt' } } },
        ...(options.since
          ? [
              {
                $match: {
                  $or: [
                    { updatedAt: { $gt: options.since } },
                    { itemsUpdatedAt: { $gt: options.since } },
                  ],
                },
              },
            ]
          : []),
        {
          $set: {
            items: {
              $filter: {
                input: '$items',
                cond: { $ne: ['$$this.isDeleted', true] },
              },
            },
            // Report the newest change so the record is stored as updated.
            updatedAt: {
              $max: ['$updatedAt', { $ifNull: ['$itemsUpdatedAt', null] }],
            },
          },
        },
        { $unset: 'itemsUpdatedAt' },
        { $sort: { updatedAt: 1, _id: 1 } },
        { $skip: options.offset },
        { $limit: options.limit },
      ])
      .toArray();
  }

  async download(
    ownerId: string,
    lastSync?: string,
    cursor?: string,
    vanId?: string,
  ) {
    const since = lastSync ? new Date(lastSync) : new Date(0);
    const entries = Object.entries(COLLECTIONS);
    const scope = await this.getScope(ownerId, vanId);
    const [rawIndex, rawOffset] = (cursor ?? '0:0').split(':');
    let entityIndex = Math.max(0, Number(rawIndex));
    let offset = Math.max(0, Number(rawOffset));
    const pageSize = 500;

    while (entityIndex < entries.length) {
      const [entity, collectionName] = entries[entityIndex];
      const ownership = this.ownershipFilter(entity, ownerId, scope);
      const collection = this.connection.collection(collectionName);

      await this.repairDownloadMetadata(entity, collection, ownership);

      // Strict incremental sync:
      // After the first full download, every entity must be returned only when
      // its updatedAt is newer than the client's last successful sync time.
      // If route/customer/assignment membership changes, the write operation
      // that changes the mapping must also touch updatedAt on the affected
      // route/customer documents.
      const changed = lastSync ? { updatedAt: { $gt: since } } : {};

      const documents =
        entity === 'priceLists'
          ? await collection
              .aggregate([
                { $match: ownership },
                {
                  $addFields: {
                    _effectiveDateForSort: {
                      $convert: {
                        input: '$effectiveDate',
                        to: 'date',
                        onError: new Date(0),
                        onNull: new Date(0),
                      },
                    },
                    _updatedAtForSort: {
                      $convert: {
                        input: '$updatedAt',
                        to: 'date',
                        onError: new Date(0),
                        onNull: new Date(0),
                      },
                    },
                  },
                },
                {
                  $sort: {
                    productId: 1,
                    categoryId: 1,
                    customerCategoryId: 1,
                    categoryCode: 1,
                    _effectiveDateForSort: -1,
                    _updatedAtForSort: -1,
                    _id: -1,
                  },
                },
                {
                  $group: {
                    _id: {
                      productId: '$productId',
                      categoryId: '$categoryId',
                      customerCategoryId: '$customerCategoryId',
                      categoryCode: '$categoryCode',
                    },
                    document: { $first: '$$ROOT' },
                  },
                },
                { $replaceRoot: { newRoot: '$document' } },
                ...(lastSync
                  ? [{ $match: { updatedAt: { $gt: since } } }]
                  : []),
                { $sort: { updatedAt: 1, _id: 1 } },
                { $skip: offset },
                { $limit: pageSize + 1 },
                {
                  $project: { _effectiveDateForSort: 0, _updatedAtForSort: 0 },
                },
              ])
              .toArray()
          : entity === 'topups'
            ? await this.downloadTopups(collection, ownership, {
                since: lastSync ? since : null,
                offset,
                limit: pageSize + 1,
              })
            : await collection
                .find({ ...ownership, ...changed })
                .sort({ updatedAt: 1, _id: 1 })
                .skip(offset)
                .limit(pageSize + 1)
                .toArray();
      const hasMoreInEntity = documents.length > pageSize;
      // Size of a section that spans several pages, sent with its first page so
      // the app can show real progress inside it (an upper bound for price
      // lists, which are reduced to the latest row per product afterwards).
      const entityTotal =
        offset === 0 && hasMoreInEntity
          ? await collection.countDocuments({ ...ownership, ...changed })
          : undefined;
      const records = documents.slice(0, pageSize).map((document) => {
        const {
          _id,
          uuid,
          ownerId: _ownerId,
          version,
          updatedAt,
          deletedAt,
          isDeleted,
          ...payload
        } = document;
        const idField = ENTITY_ID_FIELDS[entity as keyof typeof COLLECTIONS];
        const businessId = document[idField];
        const assignment =
          entity === 'routes'
            ? scope.routeAssignments[String(businessId ?? '')]
            : undefined;
        const routeIds =
          entity === 'customers' || entity === 'outlets'
            ? scope.customerRouteIds[String(businessId ?? '')]
            : undefined;
        const effectiveDeletedAt =
          deletedAt ?? (isDeleted ? (updatedAt ?? new Date()) : null);
        return {
          entity,
          uuid: String(uuid ?? businessId ?? _id),
          id: String(_id),
          version: version ?? 1,
          updatedAt: updatedAt?.toISOString?.() ?? new Date().toISOString(),
          deletedAt:
            effectiveDeletedAt?.toISOString?.() ?? effectiveDeletedAt ?? null,
          payload: {
            ...payload,
            [idField]: businessId,
            isDeleted: Boolean(isDeleted),
            ...(assignment ? { assignment } : {}),
            ...(routeIds ? { routeIds } : {}),
          },
        };
      });

      if (records.length || hasMoreInEntity) {
        const nextCursor = hasMoreInEntity
          ? `${entityIndex}:${offset + pageSize}`
          : entityIndex + 1 < entries.length
            ? `${entityIndex + 1}:0`
            : undefined;
        return {
          records,
          hasMore: Boolean(nextCursor),
          cursor: nextCursor,
          serverTime: new Date().toISOString(),
          // Lets the app show real progress: cursor "<index>:<offset>" of this many.
          entityCount: entries.length,
          ...(entityTotal !== undefined ? { entityTotal } : {}),
        };
      }
      entityIndex += 1;
      offset = 0;
    }
    return {
      records: [],
      hasMore: false,
      cursor: undefined,
      serverTime: new Date().toISOString(),
      entityCount: entries.length,
    };
  }
}

const resolutionKey = (queueId: unknown, localId: unknown) =>
  `${String(queueId)}|${String(localId)}`;
