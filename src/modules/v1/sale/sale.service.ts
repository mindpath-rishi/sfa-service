import { ProductCategoryType } from 'src/core/database/mongo/schema/product-category';
import { sanitizeGroupSchemes } from 'src/shared/utils/group-scheme.utils';
import { toLineSchemes } from 'src/shared/utils/sale-line-scheme.utils';
import {
  Injectable,
  NotFoundException,
  ConflictException,
  HttpStatus,
  BadRequestException,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { ClientSession, Model } from 'mongoose';

import { MongoService } from 'src/core/database/mongo/mongo.service';
import { MongoRepository } from 'src/core/database/mongo/mongo.repository';

import { Sale, SaleSchema } from 'src/core/database/mongo/schema/sale.schema';
import {
  Employee,
  EmployeeSchema,
} from 'src/core/database/mongo/schema/employee.schema';

import { IdGenerator } from 'src/shared/utils/id-generator.utils';
import { ProductService } from '../product/product.service';
import { SalePaymentStatus, SaleType } from 'src/shared/enums/sale.enums';
import { PaymentMode } from 'src/shared/enums/payment.enums';
import { CreateSaleDto } from './dto/create-sale.dto';
import { SaleItemService } from '../sale-item/sale-item.service';
import { PaymentService } from '../payment/payment.service';
import { PaymentStatus } from 'src/shared/enums/payment.enums';
import { SaleQueryDto } from './dto/sale.query.dto';
import { UpdateSaleDto } from './dto/update-sale.dto';
import { SALE } from './sale.constants';
import { VanInventoryStatus } from 'src/shared/enums/van-inventory.enums';
import { VanInventoryService } from '../van-inventory/van-inventory.service';
import {
  collectFreeGoods,
  freeGoodPieces,
} from 'src/shared/utils/free-goods.utils';
import {
  Direction,
  TransactionType,
} from 'src/shared/enums/inventory-transaction.enums';
import { InventoryTransactionService } from '../inventory-transaction/inventory-transaction.service';
import { CustomerService } from '../customer/customer.service';
import { VanDailyStockService } from '../van-daily-stock/van-daily-stock.service';
import { OracleRepository } from 'src/core/database/oracle/oracle.repository';
import { RequestContextStore } from 'src/core/context/request-context';
import { ShopVisitService } from '../shop-visit/shop-visit.service';
import { ShopVisitStatus } from 'src/shared/enums/shop-visit.enums';
import { ErpSyncStatus } from 'src/shared/enums/stock-sales.enums';
import {
  ProductCategory,
  ProductCategorySchema,
} from 'src/core/database/mongo/schema/product-category';
import {
  Position,
  PositionSchema,
} from 'src/core/database/mongo/schema/position.schema';
import { startOfBusinessDay, endOfBusinessDay } from 'src/core/config/timezone';

@Injectable()
export class SaleService extends MongoRepository<Sale> implements OnModuleInit {
  private readonly logger = new Logger(SaleService.name);
  private readonly employeeModel: Model<Employee>;
  private readonly productCategoryModel: Model<ProductCategory>;
  private readonly positionModel: Model<Position>;

  constructor(
    mongo: MongoService,
    private readonly productService: ProductService,
    private readonly saleItemService: SaleItemService,
    private readonly paymentService: PaymentService,
    private readonly inventoryService: VanInventoryService,
    private readonly inventoryTxnService: InventoryTransactionService,
    private readonly customerService: CustomerService,
    private readonly vanDailyStockService: VanDailyStockService,
    private readonly oracleRepository: OracleRepository,
    private readonly shopVisitService: ShopVisitService,
  ) {
    super(mongo.getModel(Sale.name, SaleSchema));
    this.employeeModel = mongo.getModel(Employee.name, EmployeeSchema);
    this.productCategoryModel = mongo.getModel(
      ProductCategory.name,
      ProductCategorySchema,
    );
    this.positionModel = mongo.getModel(Position.name, PositionSchema);
  }

  /**
   * Production runs with autoIndex off, so make sure the idempotency index
   * exists. Idempotent and cheap: it only covers sales that carry the key.
   */
  async onModuleInit() {
    try {
      await this.model.collection.createIndex(
        { clientSaleId: 1 },
        {
          unique: true,
          partialFilterExpression: { clientSaleId: { $type: 'string' } },
          name: 'unique_client_sale_id',
        },
      );
    } catch (error) {
      this.logger.error(
        `Could not ensure unique_client_sale_id index: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Sale already created for this checkout's idempotency key, if any. */
  private async findByClientSaleId(clientSaleId?: string) {
    const key = clientSaleId?.trim();
    if (!key) return null;
    return this.model.findOne({ clientSaleId: key }).select('saleId').lean();
  }

  async create(payload: CreateSaleDto) {
    // A retried checkout (same key) returns the existing sale: no second
    // sale, no second stock deduction.
    const alreadyCreated = await this.findByClientSaleId(payload.clientSaleId);
    if (alreadyCreated) {
      return {
        statusCode: HttpStatus.OK,
        message: SALE.CREATED,
        data: { saleId: alreadyCreated.saleId },
      };
    }

    try {
      const created = await this.withTransaction(async (session) => {
        // Visit-completion fields drive the visit update below; they are not sale fields.
        const {
          items = [],
          completeVisit,
          checkOutLocation,
          ...rest
        } = payload;
        const { type, paidAmount } = rest;

        if (!items.length) {
          throw new BadRequestException('At least one item is required');
        }

        const ctx = RequestContextStore.getStore();
        const loggedInEmployeeId = ctx?.userId;

        if (!loggedInEmployeeId) {
          throw new BadRequestException('Logged-in employee is required');
        }

        const employee = await this.employeeModel
          .findOne({
            employeeId: loggedInEmployeeId,
            isDeleted: false,
          } as any)
          .select({
            employeeId: 1,
            name: 1,
          })
          .session(session)
          .lean()
          .exec();

        if (!employee) {
          throw new BadRequestException(
            `Employee not found: ${loggedInEmployeeId}`,
          );
        }

        const currentPosition = await this.positionModel
          .findOne({
            employeeId: loggedInEmployeeId,
            isDeleted: { $ne: true },
          })
          .select('positionId name employeeId reportTo hierarchyDepth')
          .session(session)
          .lean();

        if (!currentPosition) {
          throw new BadRequestException(
            `Position not found for employee: ${loggedInEmployeeId}`,
          );
        }

        const hierarchyPositions: Array<{
          positionId: string;
          name: string;
          employeeId?: string;
          reportTo?: string;
          hierarchyDepth: number;
        }> = [];
        const visitedPositionIds = new Set<string>();
        let hierarchyPosition: {
          positionId: string;
          name: string;
          employeeId?: string;
          reportTo?: string;
          hierarchyDepth: number;
        } | null = currentPosition;

        while (hierarchyPosition) {
          if (visitedPositionIds.has(hierarchyPosition.positionId)) {
            throw new BadRequestException(
              `Circular position hierarchy detected at ${hierarchyPosition.positionId}`,
            );
          }

          visitedPositionIds.add(hierarchyPosition.positionId);
          hierarchyPositions.push(hierarchyPosition);

          if (!hierarchyPosition.reportTo) break;

          hierarchyPosition = await this.positionModel
            .findOne({
              positionId: hierarchyPosition.reportTo,
              isDeleted: { $ne: true },
            })
            .select('positionId name employeeId reportTo hierarchyDepth')
            .session(session)
            .lean();
        }

        const hierarchyEmployeeIds = hierarchyPositions
          .map((position) => position.employeeId)
          .filter((employeeId): employeeId is string => Boolean(employeeId));

        const hierarchyEmployees = await this.employeeModel
          .find({
            employeeId: { $in: hierarchyEmployeeIds },
            isDeleted: false,
          } as any)
          .select({
            employeeId: 1,
            name: 1,
          })
          .session(session)
          .lean()
          .exec();

        const hierarchyEmployeeById = new Map(
          hierarchyEmployees.map((employee) => [employee.employeeId, employee]),
        );
        const positionHierarchy = hierarchyPositions.map((position) => {
          const hierarchyEmployee = position.employeeId
            ? hierarchyEmployeeById.get(position.employeeId)
            : undefined;

          return {
            level: position.hierarchyDepth,
            positionId: position.positionId,
            positionName: position.name,
            employeeId: position.employeeId,
            employeeName:
              position.employeeId === loggedInEmployeeId
                ? ctx?.name || hierarchyEmployee?.name || employee.name
                : hierarchyEmployee?.name,
          };
        });

        const primaryEmployee = positionHierarchy.find(
          (position) => position.employeeId,
        );
        if (!primaryEmployee?.employeeId) {
          throw new BadRequestException(
            'No employee is assigned to the sales position hierarchy',
          );
        }

        if (
          type === SaleType.CASH &&
          (!paidAmount || paidAmount < rest?.totalValue)
        ) {
          throw new BadRequestException(
            'Full payment should be paid for cash payment',
          );
        }

        /* ======================================================
         * HELPERS
         * ====================================================== */

        const toFixed4 = (val: number) => Number((val || 0).toFixed(4));

        const isEqual = (a: number, b: number) => Math.abs(a - b) < 0.0001;

        /* ======================================================
         * CALCULATE TOTALS (BACKEND SOURCE OF TRUTH)
         * ====================================================== */

        let totalCases = 0;
        let totalPieces = 0;
        let totalQty = 0;
        let totalWeight = 0;
        let subtotal = 0;
        let schemeDiscountAmount = 0;
        let totalValue = 0;
        let netCases = 0;
        const schemeIds = new Set<string>();
        const schemeNames = new Set<string>();
        const schemes = new Map<
          string,
          {
            schemeId: string;
            schemeName: string;
            schemeType: string;
            minimumQuantity: number;
            minimumQuantityUnit?: 'CASE' | 'PIECE';
            discountPercent?: number;
            discountValue?: number;
            buyQty?: number;
            buyUnit?: 'CASE' | 'PIECE';
            freeUnit?: 'CASE' | 'PIECE';
            discountAmount: number;
            freeQty: number;
            freeProductId?: string;
            freeProductName?: string;
          }
        >();

        const processedItems: any[] = [];

        // Fetch product + price for all items up front, in parallel (these
        // reads are not part of the transaction). Results are consumed in item
        // order below, so validation errors surface exactly as before.
        const productLookups = new Map<string, Promise<any>>();
        const settledProductLookups = await Promise.allSettled(
          items.map((item) => {
            const customerCategoryId =
              (item as any).customerCategoryId ||
              (rest as any).customerCategoryId;
            const compCode = String((item as any).compCode || '').trim();
            if (!customerCategoryId || !compCode) {
              return Promise.resolve(undefined);
            }
            const key = `${item.productId}::${customerCategoryId}`;
            if (!productLookups.has(key)) {
              productLookups.set(
                key,
                this.productService.findByProductId(item.productId, {
                  customerCategoryId,
                }),
              );
            }
            return productLookups.get(key)!;
          }),
        );

        for (const [itemIndex, item] of items.entries()) {
          const caseQty = item.caseQty || 0;
          const pieceQty = item.pieceQty || 0;

          const itemCustomerCategoryId =
            (item as any).customerCategoryId ||
            (rest as any).customerCategoryId;
          const itemCompCode = String((item as any).compCode || '').trim();

          if (!itemCustomerCategoryId) {
            throw new BadRequestException(
              `Customer category is required for product: ${item.productId}`,
            );
          }

          if (!itemCompCode) {
            throw new BadRequestException(
              `Company code is required for product: ${item.productId}`,
            );
          }

          const productLookup = settledProductLookups[itemIndex];
          if (productLookup.status === 'rejected') throw productLookup.reason;
          const response = productLookup.value;

          const product = response?.data;

          if (!product) {
            throw new BadRequestException(
              `Product not found: ${item.productId}`,
            );
          }

          /* ================= PRICE (FROM BACKEND ONLY) ================= */

          const unitQtyInCase = product.unitQtyInCase || 1;
          const casePrice = Number(product.casePrice || 0);

          const piecePrice = Number(
            product.piecePrice ?? casePrice / unitQtyInCase,
          );

          /* ================= QUANTITY ================= */

          const quantity = caseQty * unitQtyInCase + pieceQty;

          /* ================= VALUE ================= */

          const itemGrossValueRaw = caseQty * casePrice + pieceQty * piecePrice;
          const itemGrossValue = toFixed4(itemGrossValueRaw);
          const itemSchemeDiscount = toFixed4(
            Math.min(
              Math.max(Number((item as any).schemeDiscountAmount) || 0, 0),
              itemGrossValue,
            ),
          );
          const itemValue = toFixed4(itemGrossValue - itemSchemeDiscount);

          /* ================= WEIGHT ================= */

          const pieceNetWeight = Number(product.pieceNetWeight || 0);
          const caseNetWeight = Number(product.caseNetWeight || 0);

          const itemWeightRaw = quantity * pieceNetWeight;
          const itemWeight = toFixed4(itemWeightRaw);

          /* ================= TOTALS ================= */

          const itemNetCases = quantity / unitQtyInCase;

          totalCases += caseQty;
          totalPieces += pieceQty;
          totalQty += quantity;
          totalWeight += itemWeight;
          subtotal += itemGrossValue;
          schemeDiscountAmount += itemSchemeDiscount;
          totalValue += itemValue;
          netCases += itemNetCases;

          const schemeId = String((item as any).schemeId || '').trim();
          const schemeName = String((item as any).schemeName || '').trim();
          const schemeType = String((item as any).schemeType || '').trim();
          const schemeMinimumQuantity = Math.max(
            Number((item as any).schemeMinimumQuantity) || 0,
            0,
          );
          const schemeFreeQty = Math.max(
            Number((item as any).schemeFreeQty) || 0,
            0,
          );

          // Every scheme on the line; older apps send only the single scheme* fields
          const lineSchemes = toLineSchemes(item, itemSchemeDiscount);
          for (const lineScheme of lineSchemes) {
            schemeIds.add(lineScheme.schemeId);
            schemeNames.add(lineScheme.schemeName);
            const existingScheme = schemes.get(lineScheme.schemeId);
            schemes.set(lineScheme.schemeId, {
              ...lineScheme,
              minimumQuantity: lineScheme.minimumQuantity ?? 0,
              discountAmount: toFixed4(
                (existingScheme?.discountAmount ?? 0) +
                  lineScheme.discountAmount,
              ),
              freeQty: (existingScheme?.freeQty ?? 0) + lineScheme.freeQty,
              freeProductId:
                lineScheme.freeProductId || existingScheme?.freeProductId,
              freeProductName:
                lineScheme.freeProductName || existingScheme?.freeProductName,
            });
          }

          processedItems.push({
            saleId: '',
            productId: item.productId,
            productName: item.productName,

            caseQty,
            pieceQty,
            quantity,

            casePrice: toFixed4(casePrice),
            piecePrice: toFixed4(piecePrice),

            unitQtyInCase,

            pieceNetWeight,
            caseNetWeight,

            totalNetWeight: itemWeight,
            grossValue: itemGrossValue,
            totalValue: itemValue,

            schemeId: schemeId || undefined,
            schemeName: schemeName || undefined,
            schemeType: schemeType || undefined,
            schemeMinimumQuantity,
            schemeMinimumQuantityUnit: (item as any).schemeMinimumQuantityUnit,
            schemeDiscountPercent: (item as any).schemeDiscountPercent,
            schemeDiscountValue: (item as any).schemeDiscountValue,
            schemeBuyQty: (item as any).schemeBuyQty,
            schemeBuyUnit: (item as any).schemeBuyUnit,
            schemeDiscountAmount: itemSchemeDiscount,
            schemeFreeQty,
            schemeFreeUnit: (item as any).schemeFreeUnit,
            schemeFreeProductId: (item as any).schemeFreeProductId,
            schemeFreeProductName: (item as any).schemeFreeProductName,
            appliedSchemes: lineSchemes,

            categoryId: (item as any).categoryId || (rest as any).categoryId,
            parentCategoryId:
              (item as any).parentCategoryId || (rest as any).parentCategoryId,
            customerCategoryId: itemCustomerCategoryId,
            compCode: itemCompCode,
            isFocusedPack: product.isFocusedPack === 'Y' ? 'Y' : 'N',

            netCases: toFixed4(itemNetCases),
          });
        }

        /* ================= FINAL ROUNDING ================= */

        totalWeight = toFixed4(totalWeight);
        subtotal = toFixed4(subtotal);
        schemeDiscountAmount = toFixed4(schemeDiscountAmount);
        totalValue = toFixed4(totalValue);
        netCases = toFixed4(netCases);

        /* ======================================================
         * VALIDATE FRONTEND DATA
         * ====================================================== */

        if (
          !isEqual(payload.totalCases ?? 0, totalCases) ||
          !isEqual(payload.totalPieces ?? 0, totalPieces) ||
          !isEqual(payload.totalQty ?? 0, totalQty) ||
          !isEqual(payload.totalValue ?? 0, totalValue)
        ) {
          throw new BadRequestException({
            message: 'Sales data mismatch. Please refresh and try again.',
            expected: {
              totalCases,
              totalPieces,
              totalQty,
              totalValue,
            },
            received: {
              totalCases: payload.totalCases,
              totalPieces: payload.totalPieces,
              totalQty: payload.totalQty,
              totalValue: payload.totalValue,
            },
          });
        }

        /* ======================================================
         * PAYMENT CALCULATION
         * ====================================================== */

        const pendingAmount = toFixed4(totalValue - (paidAmount || 0));

        let paymentStatus = SalePaymentStatus.UNPAID;

        if (pendingAmount <= 0) {
          paymentStatus = SalePaymentStatus.PAID;
        } else if (paidAmount > 0) {
          paymentStatus = SalePaymentStatus.PARTIAL;
        }

        /* ======================================================
         * CREATE SALES HEADER
         * ====================================================== */

        const saleId = IdGenerator.generate('Sale', 8);
        const groupSchemes = sanitizeGroupSchemes(payload.groupSchemes);
        for (const groupScheme of groupSchemes) {
          schemeIds.add(groupScheme.schemeId);
          schemeNames.add(groupScheme.schemeName);
        }

        const doc = await this.save(
          {
            saleId,
            ...rest,

            positionHierarchy,

            totalCases,
            totalPieces,
            totalQty,
            totalWeight,
            subtotal,
            schemeIds: Array.from(schemeIds),
            schemeNames: Array.from(schemeNames),
            schemeDiscountAmount,
            schemes: Array.from(schemes.values()),
            groupSchemes,
            totalValue,

            paidAmount,
            pendingAmount,
            paymentStatus,
            netCases,
          },
          { session },
        );

        /* ======================================================
         * INSERT ITEMS
         * ====================================================== */

        const itemsToInsert = processedItems.map((item) => ({
          ...item,
          saleId,
        }));

        await this.saleItemService.insertMany(itemsToInsert, session);

        /* ======================================================
         * INVENTORY DEDUCTION + TRANSACTION LOG
         * ====================================================== */

        /*
         * Batch-load this van's inventory rows and today's daily-stock rows for
         * every product touched (sold + free goods) in 2 queries, instead of 2
         * queries per line item. Quantities are decremented in memory as rows
         * are used, so a product appearing more than once is still checked
         * against its remaining stock.
         */
        const freeGoods = collectFreeGoods(items, groupSchemes);
        const stockProductIds = [
          ...new Set([
            ...processedItems.map((i) => i.productId),
            ...freeGoods.map((g) => g.productId),
          ]),
        ];
        const stockDayStart = new Date();
        stockDayStart.setTime(startOfBusinessDay(stockDayStart).getTime());
        const stockDayEnd = new Date(stockDayStart);
        stockDayEnd.setTime(endOfBusinessDay(stockDayEnd).getTime());

        const inventoryByProduct = new Map<string, any>();
        for (const row of await this.inventoryService.findLean(
          {
            productId: { $in: stockProductIds },
            vanId: doc.vanId,
            status: VanInventoryStatus.ACTIVE,
          },
          { session },
        )) {
          const key = String((row as any).productId);
          if (!inventoryByProduct.has(key)) inventoryByProduct.set(key, row);
        }

        // The day stock of the salesman's running work session; the calendar
        // day only when there is none (a session can run past midnight).
        const runningSession = await this.model.db
          .collection('work_sessions')
          .findOne(
            {
              userId: primaryEmployee.employeeId,
              status: 'ACTIVE',
              isDeleted: { $ne: true },
            },
            {
              session,
              sort: { dayStartTime: -1 },
              projection: { workSessionId: 1 },
            },
          );
        const dailyStockByProduct = new Map<string, any>();
        for (const row of await this.vanDailyStockService.findLean(
          {
            productId: { $in: stockProductIds },
            vanId: doc.vanId,
            ...(runningSession?.workSessionId
              ? { workSessionId: runningSession.workSessionId }
              : { date: { $gte: stockDayStart, $lte: stockDayEnd } }),
          },
          { session, sort: { createdAt: -1 } },
        )) {
          // newest first: keep the first row per product (as findOne did)
          const key = String((row as any).productId);
          if (!dailyStockByProduct.has(key)) dailyStockByProduct.set(key, row);
        }

        for (const item of processedItems) {
          const { productId, quantity, caseQty, pieceQty } = item;

          const inventory = inventoryByProduct.get(String(productId));

          if (!inventory) {
            throw new BadRequestException(
              `Inventory not found for product: ${productId}`,
            );
          }

          if (inventory.quantity < quantity) {
            throw new BadRequestException(
              `Insufficient stock for product ${productId}. Available: ${inventory.quantity}, Required: ${quantity}`,
            );
          }

          const currentDailyStock = dailyStockByProduct.get(String(productId));

          if (!currentDailyStock) {
            throw new BadRequestException(
              `Daily stock not initialized for product: ${productId}`,
            );
          }

          // Today's van stock is what day end settles: van inventory can still
          // show stock it does not have (it showed 1 left after today's stock
          // ran out), and the sale drove today's closing below zero.
          const dailyAvailable = Number(currentDailyStock.closingQty) || 0;
          if (dailyAvailable < quantity) {
            throw new BadRequestException(
              `Insufficient stock for product ${productId}. Available today: ${Math.max(0, dailyAvailable)}, Required: ${quantity}`,
            );
          }

          await this.inventoryService.updateOne(
            { inventoryId: inventory.inventoryId },
            {
              $inc: {
                quantity: -quantity,
              },
            },
            { session },
          );
          inventory.quantity -= quantity;

          await this.vanDailyStockService.updateById(
            currentDailyStock._id.toString(),
            {
              $inc: {
                outQty: quantity,
                closingQty: -quantity,
              },
            },
            { session },
          );
          currentDailyStock.closingQty = dailyAvailable - quantity;

          await this.inventoryTxnService.create(
            {
              productId,
              vanId: doc.vanId,
              employeeId: primaryEmployee.employeeId,

              transactionType: TransactionType.SALE,
              direction: Direction.OUT,

              quantity,
              cases: caseQty,
              pieces: pieceQty,

              referenceNo: saleId,
              remark: 'Stock deducted from sale',

              transactionDate: doc.date,
            },
            session,
          );
        }

        /* ======================================================
         * FREE GOODS DEDUCTION (scheme free SKUs, price 0)
         * ====================================================== */

        // A free item the van cannot cover is left out of the sale (stock
        // never goes negative) and noted in the remark; the sale goes ahead.
        const freeGoodsNotGiven: string[] = [];
        for (const good of freeGoods) {
          const inventory = inventoryByProduct.get(String(good.productId));
          const label = good.productName || good.productId;
          const freeDailyStock = dailyStockByProduct.get(
            String(good.productId),
          );
          if (!inventory || !freeDailyStock) {
            freeGoodsNotGiven.push(
              `${label}: ${good.qty} ${good.unit === 'PIECE' ? 'pcs' : 'case(s)'} (not in van stock)`,
            );
            continue;
          }

          const unitQtyInCase =
            Number((freeDailyStock as any).unitQtyInCase) ||
            Number((inventory as any).unitQtyInCase) ||
            1;
          const freePieces = freeGoodPieces(good, unitQtyInCase);
          const freeAvailable = Math.min(
            Number(inventory.quantity) || 0,
            Number(freeDailyStock.closingQty) || 0,
          );
          if (freeAvailable < freePieces) {
            freeGoodsNotGiven.push(
              `${label}: need ${freePieces} pcs, available ${Math.max(0, freeAvailable)} pcs`,
            );
            continue;
          }

          await this.inventoryService.updateOne(
            { inventoryId: inventory.inventoryId },
            { $inc: { quantity: -freePieces } },
            { session },
          );
          inventory.quantity -= freePieces;
          await this.vanDailyStockService.updateById(
            freeDailyStock._id.toString(),
            { $inc: { outQty: freePieces, closingQty: -freePieces } },
            { session },
          );
          freeDailyStock.closingQty =
            (Number(freeDailyStock.closingQty) || 0) - freePieces;
          await this.inventoryTxnService.create(
            {
              productId: good.productId,
              vanId: doc.vanId,
              employeeId: primaryEmployee.employeeId,
              transactionType: TransactionType.SALE,
              direction: Direction.OUT,
              quantity: freePieces,
              cases: good.unit === 'CASE' ? good.qty : 0,
              pieces: good.unit === 'PIECE' ? good.qty : 0,
              referenceNo: saleId,
              remark: 'Free goods (scheme) deducted from sale',
              transactionDate: doc.date,
            },
            session,
          );
        }

        if (freeGoodsNotGiven.length) {
          const note = `Free items not given (low stock): ${freeGoodsNotGiven.join('; ')}`;
          await this.updateOne(
            { saleId },
            { remark: doc.remark ? `${doc.remark}\n${note}` : note },
            { session },
          );
        }

        /* ======================================================
         * CREATE PAYMENT
         * ====================================================== */

        if (paidAmount > 0 && payload?.paymentMode !== PaymentMode.CREDIT) {
          await this.paymentService.create(
            {
              customerId: doc.customerId,
              vanId: doc.vanId,
              employeeId: primaryEmployee.employeeId,
              amount: paidAmount,
              paymentMode: payload.paymentMode,
              status: PaymentStatus.SUCCESS,
              date: doc.date,
              sales: [
                {
                  saleId,
                  amount: paidAmount,
                },
              ],
              remark: `Payment received by ${payload?.paymentMode}`,
            },
            session,
            true,
          );
        }

        /* ======================================================
         * CUSTOMER OUTSTANDING UPDATE
         * ====================================================== */

        if (type === SaleType.CREDIT && pendingAmount > 0) {
          await this.customerService.updateOne(
            { customerId: doc.customerId },
            {
              $inc: {
                outstanding: pendingAmount,
              },
            },
            { session },
          );
        }

        /* ======================================================
         * COMPLETE THE SHOP VISIT
         * ------------------------------------------------------
         * Closed in the same transaction as the sale, so there is no
         * separate request that can be lost if the app is closed right
         * after checkout. Skipped (never fails the sale) when the visit is
         * missing or already closed.
         * ====================================================== */

        if (completeVisit && payload.visitId) {
          await this.completeVisitWithSale(
            payload.visitId,
            checkOutLocation,
            session,
          );
        }

        return {
          result: {
            statusCode: HttpStatus.CREATED,
            message: SALE.CREATED,
            data: {
              saleId,
            },
          },
          erpExport: { sale: doc, items: processedItems, saleId },
        };
      });

      /* ======================================================
       * EXPORT SALE TO ERP SFA_ORDER
       * ------------------------------------------------------
       * Runs after the sale is committed and does not hold up the
       * response. The sale stays PENDING until this marks it SYNCED or
       * FAILED; PENDING/FAILED sales are retried by /sales/sync-erp (the
       * ORDER_SFA MERGE is idempotent, so a retry cannot duplicate rows).
       * ====================================================== */
      void this.syncSaleToERP(created.erpExport).catch((error) =>
        this.logger.error(
          `Background ERP export failed for sale ${created.erpExport.saleId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      );

      return created.result;
    } catch (error) {
      // Two copies of the same checkout arrived together: the second one
      // hit the unique key and was rolled back; return the first.
      if (error?.code === 11000 || error?.code === 11001) {
        const concurrent = await this.findByClientSaleId(payload.clientSaleId);
        if (concurrent) {
          return {
            statusCode: HttpStatus.OK,
            message: SALE.CREATED,
            data: { saleId: concurrent.saleId },
          };
        }
      }
      this.handleDuplicateError(error);
    }
  }

  /** Close the sale's visit inside the sale transaction; no-op if missing/closed. */
  private async completeVisitWithSale(
    visitId: string,
    checkOutLocation: CreateSaleDto['checkOutLocation'],
    session: ClientSession,
  ) {
    const visit = await this.shopVisitService.findOne({ visitId }, { session });
    if (!visit || visit.status === ShopVisitStatus.COMPLETED) return false;

    await this.shopVisitService.update(
      visitId,
      {
        status: ShopVisitStatus.COMPLETED,
        checkOutTime: new Date(),
        ...(checkOutLocation && { checkOutLocation }),
      },
      session,
    );
    return true;
  }

  async findAll(query: SaleQueryDto) {
    const {
      searchText,
      salesId,
      vanId,
      vanName,
      customerId,
      customerName,
      employeeId,
      employeeName,
      positionId,
      status,
      type,
      paymentStatus,
      page = 1,
      limit = 20,
    } = query;

    const match: Record<string, any> = {
      isDeleted: false,
    };

    const toSafeRegex = (value: string) =>
      new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

    if (status) match.status = status;
    if (salesId) match.saleId = salesId;
    if (vanId) match.vanId = vanId;
    if (customerId) match.customerId = customerId;
    if (type) match.type = type;
    if (paymentStatus) match.paymentStatus = paymentStatus;

    if (employeeId) {
      match['positionHierarchy.employeeId'] = employeeId;
    }

    if (employeeName) {
      match['positionHierarchy.employeeName'] = toSafeRegex(employeeName);
    }

    if (positionId) {
      match['positionHierarchy.positionId'] = positionId;
    }

    if (vanName) {
      match.vanName = toSafeRegex(vanName);
    }

    if (customerName) {
      match.customerName = toSafeRegex(customerName);
    }

    if (searchText) {
      const regex = toSafeRegex(searchText);

      match.$or = [
        { saleId: regex },
        { customerName: regex },
        { customerId: regex },
        { vanName: regex },
        { vanId: regex },
        { 'positionHierarchy.employeeId': regex },
        { 'positionHierarchy.employeeName': regex },
        { 'positionHierarchy.positionId': regex },
      ];
    }

    // Index-backed page + capped count (a $facet count walks every match).
    const result = await this.aggregatePage(match, {
      page: Number(page),
      limit: Number(limit),
      sort: { createdAt: -1 },
      cursor: query.cursor,
    });

    return {
      statusCode: HttpStatus.OK,
      message: SALE.FETCHED,
      data: result.items,
      meta: result.meta,
    };
  }

  // async getLastSixMonthCategoryWiseSale(query: {
  //   vanId?: string;
  //   outletId?: string;
  // }) {
  //   const { vanId, outletId } = query;

  //   const currentDate = new Date();

  //   const monthsData: any = [];

  //   for (let i = 0; i < 6; i++) {
  //     const date = new Date(
  //       currentDate.getFullYear(),
  //       currentDate.getMonth() - i,
  //       1,
  //     );

  //     monthsData.push({
  //       year: date.getFullYear(),
  //       monthNumber: date.getMonth() + 1,
  //       month: date.toLocaleString('default', {
  //         month: 'short',
  //       }),
  //     });
  //   }

  //   const startDate = new Date(
  //     monthsData[5].year,
  //     monthsData[5].monthNumber - 1,
  //     1,
  //   );

  //   const match: Record<string, any> = {
  //     isDeleted: false,
  //     date: {
  //       $gte: startDate,
  //     },
  //   };

  //   if (vanId) {
  //     match.vanId = vanId;
  //   }

  //   if (outletId) {
  //     match.customerId = outletId;
  //   }

  //   const pipeline: any[] = [
  //     {
  //       $match: match,
  //     },

  //     {
  //       $lookup: {
  //         from: 'sale_items',
  //         localField: 'saleId',
  //         foreignField: 'saleId',
  //         as: 'items',
  //       },
  //     },

  //     {
  //       $unwind: '$items',
  //     },

  //     {
  //       $match: {
  //         'items.isDeleted': false,
  //       },
  //     },

  //     // Product Master Lookup
  //     {
  //       $lookup: {
  //         from: 'product_master',
  //         localField: 'items.productId',
  //         foreignField: 'productId',
  //         as: 'product',
  //       },
  //     },

  //     {
  //       $unwind: {
  //         path: '$product',
  //         preserveNullAndEmptyArrays: true,
  //       },
  //     },

  //     // Product Category Lookup
  //     {
  //       $lookup: {
  //         from: 'productcategories',
  //         localField: 'product.parentCategoryId',
  //         foreignField: 'categoryId',
  //         as: 'category',
  //       },
  //     },

  //     {
  //       $unwind: {
  //         path: '$category',
  //         preserveNullAndEmptyArrays: true,
  //       },
  //     },

  //     {
  //       $group: {
  //         _id: {
  //           year: {
  //             $year: '$date',
  //           },

  //           monthNumber: {
  //             $month: '$date',
  //           },

  //           categoryName: {
  //             $ifNull: ['$category.name', 'UNKNOWN'],
  //           },
  //         },

  //         totalCases: {
  //           $sum: {
  //             $ifNull: ['$items.caseQty', 0],
  //           },
  //         },

  //         totalPieces: {
  //           $sum: {
  //             $ifNull: ['$items.pieceQty', 0],
  //           },
  //         },

  //         totalQtyInCases: {
  //           $sum: {
  //             $add: [
  //               {
  //                 $ifNull: ['$items.caseQty', 0],
  //               },

  //               {
  //                 $cond: [
  //                   {
  //                     $gt: ['$items.unitQtyInCase', 0],
  //                   },

  //                   {
  //                     $divide: [
  //                       {
  //                         $ifNull: ['$items.pieceQty', 0],
  //                       },
  //                       '$items.unitQtyInCase',
  //                     ],
  //                   },

  //                   0,
  //                 ],
  //               },
  //             ],
  //           },
  //         },

  //         totalValue: {
  //           $sum: {
  //             $ifNull: ['$items.totalValue', 0],
  //           },
  //         },

  //         totalWeight: {
  //           $sum: {
  //             $ifNull: ['$items.totalNetWeight', 0],
  //           },
  //         },
  //       },
  //     },
  //     {
  //       $project: {
  //         _id: 0,

  //         year: '$_id.year',

  //         monthNumber: '$_id.monthNumber',

  //         categoryName: '$_id.categoryName',

  //         totalCases: 1,

  //         totalPieces: 1,

  //         totalQtyInCases: {
  //           $round: ['$totalQtyInCases', 3],
  //         },

  //         totalValue: {
  //           $round: ['$totalValue', 3],
  //         },

  //         totalWeight: {
  //           $round: ['$totalWeight', 3],
  //         },
  //       },
  //     },
  //   ];

  //   try {
  //     const rawData = await this.model.aggregate(pipeline);

  //     const categories = [...new Set(rawData.map((item) => item.categoryName))];

  //     const finalData: any = [];

  //     for (const monthData of monthsData) {
  //       for (const categoryName of categories) {
  //         const existing = rawData.find(
  //           (item) =>
  //             item.year === monthData.year &&
  //             item.monthNumber === monthData.monthNumber &&
  //             item.categoryName === categoryName,
  //         );

  //         finalData.push({
  //           year: monthData.year,

  //           monthNumber: monthData.monthNumber,

  //           month: monthData.month,

  //           categoryName,

  //           totalCases: existing?.totalCases ?? 0,

  //           totalPieces: existing?.totalPieces ?? 0,

  //           totalQtyInCases: existing?.totalQtyInCases ?? 0,

  //           totalValue: existing?.totalValue ?? 0,

  //           totalWeight: existing?.totalWeight ?? 0,
  //         });
  //       }
  //     }

  //     return {
  //       statusCode: HttpStatus.OK,
  //       message: 'Last six month category wise sales fetched successfully',
  //       data: finalData,
  //     };
  //   } catch (error) {
  //     console.log(error);

  //     throw error;
  //   }
  // }

  // async getCategoryWiseSaleDetail(query: {
  //   vanId?: string;
  //   outletId?: string;
  //   categoryName?: string;
  //   year?: number;
  //   monthNumber?: number;
  // }) {
  //   const { vanId, outletId, categoryName, year, monthNumber } = query;

  //   const emptyData = {
  //     year,
  //     monthNumber,
  //     categoryName,
  //     totalCases: 0,
  //     totalPieces: 0,
  //     totalQtyInCases: 0,
  //     totalValue: 0,
  //     totalWeight: 0,
  //     products: [],
  //   };

  //   if (!categoryName || !year || !monthNumber) {
  //     return {
  //       statusCode: HttpStatus.OK,
  //       message: 'Category wise sales detail fetched successfully',
  //       data: emptyData,
  //     };
  //   }

  //   const match: Record<string, any> = {
  //     isDeleted: false,
  //     date: {
  //       $gte: new Date(year, monthNumber - 1, 1),
  //       $lt: new Date(year, monthNumber, 1),
  //     },
  //   };

  //   if (vanId) {
  //     match.vanId = vanId;
  //   }

  //   if (outletId) {
  //     match.customerId = outletId;
  //   }

  //   const [detail] = await this.model.aggregate([
  //     {
  //       $match: match,
  //     },
  //     {
  //       $lookup: {
  //         from: 'sale_items',
  //         localField: 'saleId',
  //         foreignField: 'saleId',
  //         as: 'items',
  //       },
  //     },
  //     {
  //       $unwind: '$items',
  //     },
  //     {
  //       $match: {
  //         'items.isDeleted': false,
  //       },
  //     },
  //     {
  //       $lookup: {
  //         from: 'product_master',
  //         localField: 'items.productId',
  //         foreignField: 'productId',
  //         as: 'product',
  //       },
  //     },
  //     {
  //       $unwind: {
  //         path: '$product',
  //         preserveNullAndEmptyArrays: true,
  //       },
  //     },
  //     {
  //       $lookup: {
  //         from: 'productcategories',
  //         localField: 'product.parentCategoryId',
  //         foreignField: 'categoryId',
  //         as: 'category',
  //       },
  //     },
  //     {
  //       $unwind: {
  //         path: '$category',
  //         preserveNullAndEmptyArrays: true,
  //       },
  //     },
  //     {
  //       $match: {
  //         $expr: {
  //           $eq: [{ $ifNull: ['$category.name', 'UNKNOWN'] }, categoryName],
  //         },
  //       },
  //     },
  //     {
  //       $group: {
  //         _id: {
  //           productId: '$items.productId',
  //           productName: {
  //             $ifNull: ['$items.productName', '$product.name'],
  //           },
  //         },
  //         cases: {
  //           $sum: {
  //             $ifNull: ['$items.caseQty', 0],
  //           },
  //         },
  //         pieces: {
  //           $sum: {
  //             $ifNull: ['$items.pieceQty', 0],
  //           },
  //         },
  //         qtyInCases: {
  //           $sum: {
  //             $add: [
  //               {
  //                 $ifNull: ['$items.caseQty', 0],
  //               },
  //               {
  //                 $cond: [
  //                   {
  //                     $gt: ['$items.unitQtyInCase', 0],
  //                   },
  //                   {
  //                     $divide: [
  //                       {
  //                         $ifNull: ['$items.pieceQty', 0],
  //                       },
  //                       '$items.unitQtyInCase',
  //                     ],
  //                   },
  //                   0,
  //                 ],
  //               },
  //             ],
  //           },
  //         },
  //         value: {
  //           $sum: {
  //             $ifNull: ['$items.totalValue', 0],
  //           },
  //         },
  //         weight: {
  //           $sum: {
  //             $ifNull: ['$items.totalNetWeight', 0],
  //           },
  //         },
  //       },
  //     },
  //     {
  //       $sort: {
  //         value: -1,
  //         '_id.productName': 1,
  //       },
  //     },
  //     {
  //       $group: {
  //         _id: null,
  //         totalCases: { $sum: '$cases' },
  //         totalPieces: { $sum: '$pieces' },
  //         totalQtyInCases: { $sum: '$qtyInCases' },
  //         totalValue: { $sum: '$value' },
  //         totalWeight: { $sum: '$weight' },
  //         products: {
  //           $push: {
  //             productId: '$_id.productId',
  //             productName: '$_id.productName',
  //             cases: '$cases',
  //             pieces: '$pieces',
  //             qtyInCases: '$qtyInCases',
  //             value: '$value',
  //             weight: '$weight',
  //           },
  //         },
  //       },
  //     },
  //     {
  //       $project: {
  //         _id: 0,
  //         totalCases: 1,
  //         totalPieces: 1,
  //         totalQtyInCases: {
  //           $round: ['$totalQtyInCases', 3],
  //         },
  //         totalValue: {
  //           $round: ['$totalValue', 3],
  //         },
  //         totalWeight: {
  //           $round: ['$totalWeight', 3],
  //         },
  //         products: {
  //           $map: {
  //             input: '$products',
  //             as: 'product',
  //             in: {
  //               productId: '$$product.productId',
  //               productName: '$$product.productName',
  //               cases: '$$product.cases',
  //               pieces: '$$product.pieces',
  //               qtyInCases: {
  //                 $round: ['$$product.qtyInCases', 3],
  //               },
  //               value: {
  //                 $round: ['$$product.value', 3],
  //               },
  //               weight: {
  //                 $round: ['$$product.weight', 3],
  //               },
  //             },
  //           },
  //         },
  //       },
  //     },
  //   ]);

  //   return {
  //     statusCode: HttpStatus.OK,
  //     message: 'Category wise sales detail fetched successfully',
  //     data: {
  //       ...emptyData,
  //       totalCases: detail?.totalCases ?? 0,
  //       totalPieces: detail?.totalPieces ?? 0,
  //       totalQtyInCases: detail?.totalQtyInCases ?? 0,
  //       totalValue: detail?.totalValue ?? 0,
  //       totalWeight: detail?.totalWeight ?? 0,
  //       products: detail?.products ?? [],
  //     },
  //   };
  // }

  async getLastSixMonthCategoryWiseSale(query: {
    vanId?: string;
    outletId?: string;
  }) {
    const { vanId, outletId } = query;

    const currentDate = new Date();

    /**
     * ================= MONTHS DATA =================
     */
    const monthsData: any[] = [];

    for (let i = 0; i < 6; i++) {
      const date = new Date(
        currentDate.getFullYear(),
        currentDate.getMonth() - i,
        1,
      );

      monthsData.push({
        year: date.getFullYear(),
        monthNumber: date.getMonth() + 1,
        month: date.toLocaleString('default', {
          month: 'short',
        }),
      });
    }

    /**
     * For response order old to new, reverse months.
     */
    const orderedMonthsData = [...monthsData].reverse();

    const startDate = new Date(
      orderedMonthsData[0].year,
      orderedMonthsData[0].monthNumber - 1,
      1,
    );

    const endDate = new Date(
      currentDate.getFullYear(),
      currentDate.getMonth() + 1,
      1,
    );

    /**
     * ================= CATEGORY MAP =================
     *
     * Load categories once instead of lookup for every sale item.
     */
    const categories = await this.productCategoryModel
      .find({
        type: ProductCategoryType.PARENT,
        isDeleted: false,
      })
      .select({
        categoryId: 1,
        name: 1,
        _id: 0,
      })
      .lean();

    const categoryNameMap = new Map<string, string>();

    for (const category of categories) {
      categoryNameMap.set(category.categoryId, category.name);
    }

    /**
     * ================= SALE MATCH =================
     */
    const match: Record<string, any> = {
      isDeleted: false,
      date: {
        $gte: startDate,
        $lt: endDate,
      },
    };

    if (vanId) {
      match.vanId = vanId;
    }

    if (outletId) {
      match.customerId = outletId;
    }

    const rawData = await this.model
      .aggregate([
        {
          $match: match,
        },

        /**
         * Lookup sale_items only.
         * No product_master lookup needed.
         */
        {
          $lookup: {
            from: 'sale_items',
            let: {
              saleId: '$saleId',
            },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $eq: ['$saleId', '$$saleId'],
                  },
                },
              },
              {
                $project: {
                  _id: 0,
                  parentCategoryId: 1,
                  caseQty: 1,
                  pieceQty: 1,
                  unitQtyInCase: 1,
                  totalValue: 1,
                  totalNetWeight: 1,
                },
              },
            ],
            as: 'items',
          },
        },

        {
          $unwind: '$items',
        },

        /**
         * Group by month and parentCategoryId.
         */
        {
          $group: {
            _id: {
              year: {
                $year: '$date',
              },
              monthNumber: {
                $month: '$date',
              },
              parentCategoryId: '$items.parentCategoryId',
            },

            totalCases: {
              $sum: {
                $ifNull: ['$items.caseQty', 0],
              },
            },

            totalPieces: {
              $sum: {
                $ifNull: ['$items.pieceQty', 0],
              },
            },

            totalQtyInCases: {
              $sum: {
                $add: [
                  {
                    $ifNull: ['$items.caseQty', 0],
                  },
                  {
                    $cond: [
                      {
                        $gt: ['$items.unitQtyInCase', 0],
                      },
                      {
                        $divide: [
                          {
                            $ifNull: ['$items.pieceQty', 0],
                          },
                          '$items.unitQtyInCase',
                        ],
                      },
                      0,
                    ],
                  },
                ],
              },
            },

            totalValue: {
              $sum: {
                $ifNull: ['$items.totalValue', 0],
              },
            },

            totalWeight: {
              $sum: {
                $ifNull: ['$items.totalNetWeight', 0],
              },
            },
          },
        },

        {
          $project: {
            _id: 0,

            year: '$_id.year',
            monthNumber: '$_id.monthNumber',
            parentCategoryId: '$_id.parentCategoryId',

            totalCases: 1,
            totalPieces: 1,

            totalQtyInCases: {
              $round: ['$totalQtyInCases', 3],
            },

            totalValue: {
              $round: ['$totalValue', 3],
            },

            totalWeight: {
              $round: ['$totalWeight', 3],
            },
          },
        },

        {
          $sort: {
            year: 1,
            monthNumber: 1,
            totalValue: -1,
          },
        },
      ])
      .allowDiskUse(true);

    /**
     * ================= ADD CATEGORY NAME =================
     */
    const formattedRawData = rawData.map((item) => ({
      ...item,
      categoryName: categoryNameMap.get(item.parentCategoryId) || 'UNKNOWN',
    }));

    /**
     * Get only categories that have sales in last 6 months.
     */
    const soldCategoryNames = [
      ...new Set(formattedRawData.map((item) => item.categoryName)),
    ];

    /**
     * Fast lookup map instead of rawData.find inside nested loop.
     */
    const salesMap = new Map<string, any>();

    for (const item of formattedRawData) {
      const key = `${item.year}-${item.monthNumber}-${item.categoryName}`;
      salesMap.set(key, item);
    }

    /**
     * ================= FINAL DATA =================
     */
    const finalData: any[] = [];

    for (const monthData of orderedMonthsData) {
      for (const categoryName of soldCategoryNames) {
        const key = `${monthData.year}-${monthData.monthNumber}-${categoryName}`;
        const existing = salesMap.get(key);

        finalData.push({
          year: monthData.year,
          monthNumber: monthData.monthNumber,
          month: monthData.month,
          categoryName,

          totalCases: existing?.totalCases ?? 0,
          totalPieces: existing?.totalPieces ?? 0,
          totalQtyInCases: existing?.totalQtyInCases ?? 0,
          totalValue: existing?.totalValue ?? 0,
          totalWeight: existing?.totalWeight ?? 0,
        });
      }
    }

    return {
      statusCode: HttpStatus.OK,
      message: 'Last six month category wise sales fetched successfully',
      data: finalData,
    };
  }

  async getCategoryWiseSaleDetail(query: {
    vanId?: string;
    outletId?: string;
    categoryName?: string;
    year?: number;
    monthNumber?: number;
  }) {
    const { vanId, outletId, categoryName, year, monthNumber } = query;

    const emptyData = {
      year,
      monthNumber,
      categoryName,
      totalCases: 0,
      totalPieces: 0,
      totalQtyInCases: 0,
      totalValue: 0,
      totalWeight: 0,
      products: [],
    };

    if (!categoryName || !year || !monthNumber) {
      return {
        statusCode: HttpStatus.OK,
        message: 'Category wise sales detail fetched successfully',
        data: emptyData,
      };
    }

    /**
     * ================= DATE RANGE =================
     */
    const startDate = new Date(year, monthNumber - 1, 1);
    const endDate = new Date(year, monthNumber, 1);

    /**
     * ================= RESOLVE CATEGORY ONCE =================
     *
     * Instead of doing productcategories lookup for every sale item,
     * get categoryId once.
     */
    const category = await this.productCategoryModel
      .findOne({
        name: categoryName,
        type: ProductCategoryType.PARENT,
        isDeleted: false,
      })
      .select({
        categoryId: 1,
        name: 1,
        _id: 0,
      })
      .lean();

    if (!category?.categoryId) {
      return {
        statusCode: HttpStatus.OK,
        message: 'Category wise sales detail fetched successfully',
        data: emptyData,
      };
    }

    /**
     * ================= SALE MATCH =================
     */
    const saleMatch: Record<string, any> = {
      isDeleted: false,
      date: {
        $gte: startDate,
        $lt: endDate,
      },
    };

    if (vanId) {
      saleMatch.vanId = vanId;
    }

    if (outletId) {
      saleMatch.customerId = outletId;
    }

    const [detail] = await this.model
      .aggregate([
        {
          $match: saleMatch,
        },

        /**
         * Lookup only matching sale items of selected parent category.
         */
        {
          $lookup: {
            from: 'sale_items',
            let: {
              saleId: '$saleId',
              parentCategoryId: category.categoryId,
            },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      {
                        $eq: ['$saleId', '$$saleId'],
                      },
                      {
                        $eq: ['$parentCategoryId', '$$parentCategoryId'],
                      },
                    ],
                  },
                },
              },
              {
                $project: {
                  _id: 0,
                  productId: 1,
                  productName: 1,
                  caseQty: 1,
                  pieceQty: 1,
                  unitQtyInCase: 1,
                  totalValue: 1,
                  totalNetWeight: 1,
                },
              },
            ],
            as: 'items',
          },
        },

        /**
         * Remove sales where no matching items found.
         */
        {
          $unwind: '$items',
        },

        /**
         * Product-wise grouping.
         */
        {
          $group: {
            _id: {
              productId: '$items.productId',
              productName: '$items.productName',
            },

            cases: {
              $sum: {
                $ifNull: ['$items.caseQty', 0],
              },
            },

            pieces: {
              $sum: {
                $ifNull: ['$items.pieceQty', 0],
              },
            },

            qtyInCases: {
              $sum: {
                $add: [
                  {
                    $ifNull: ['$items.caseQty', 0],
                  },
                  {
                    $cond: [
                      {
                        $gt: ['$items.unitQtyInCase', 0],
                      },
                      {
                        $divide: [
                          {
                            $ifNull: ['$items.pieceQty', 0],
                          },
                          '$items.unitQtyInCase',
                        ],
                      },
                      0,
                    ],
                  },
                ],
              },
            },

            value: {
              $sum: {
                $ifNull: ['$items.totalValue', 0],
              },
            },

            weight: {
              $sum: {
                $ifNull: ['$items.totalNetWeight', 0],
              },
            },
          },
        },

        {
          $sort: {
            value: -1,
            '_id.productName': 1,
          },
        },

        /**
         * Final total grouping.
         */
        {
          $group: {
            _id: null,

            totalCases: {
              $sum: '$cases',
            },

            totalPieces: {
              $sum: '$pieces',
            },

            totalQtyInCases: {
              $sum: '$qtyInCases',
            },

            totalValue: {
              $sum: '$value',
            },

            totalWeight: {
              $sum: '$weight',
            },

            products: {
              $push: {
                productId: '$_id.productId',
                productName: '$_id.productName',
                cases: '$cases',
                pieces: '$pieces',
                qtyInCases: '$qtyInCases',
                value: '$value',
                weight: '$weight',
              },
            },
          },
        },

        {
          $project: {
            _id: 0,

            totalCases: 1,
            totalPieces: 1,

            totalQtyInCases: {
              $round: ['$totalQtyInCases', 3],
            },

            totalValue: {
              $round: ['$totalValue', 3],
            },

            totalWeight: {
              $round: ['$totalWeight', 3],
            },

            products: {
              $map: {
                input: '$products',
                as: 'product',
                in: {
                  productId: '$$product.productId',
                  productName: '$$product.productName',
                  cases: '$$product.cases',
                  pieces: '$$product.pieces',

                  qtyInCases: {
                    $round: ['$$product.qtyInCases', 3],
                  },

                  value: {
                    $round: ['$$product.value', 3],
                  },

                  weight: {
                    $round: ['$$product.weight', 3],
                  },
                },
              },
            },
          },
        },
      ])
      .allowDiskUse(true);

    return {
      statusCode: HttpStatus.OK,
      message: 'Category wise sales detail fetched successfully',
      data: {
        ...emptyData,
        categoryName: category.name,
        totalCases: detail?.totalCases ?? 0,
        totalPieces: detail?.totalPieces ?? 0,
        totalQtyInCases: detail?.totalQtyInCases ?? 0,
        totalValue: detail?.totalValue ?? 0,
        totalWeight: detail?.totalWeight ?? 0,
        products: detail?.products ?? [],
      },
    };
  }

  async findBySaleId(saleId: string) {
    const [doc] = await this.model.aggregate([
      {
        $match: {
          saleId,
          isDeleted: false,
        },
      },
      {
        $lookup: {
          from: 'sale_items',
          localField: 'saleId',
          foreignField: 'saleId',
          as: 'items',
        },
      },
    ]);

    if (!doc) throw new NotFoundException(SALE.NOT_FOUND);

    return {
      statusCode: HttpStatus.OK,
      message: SALE.FETCHED,
      data: doc,
    };
  }

  async findBySalesId(salesId: string) {
    return this.findBySaleId(salesId);
  }

  async update(salesId: string, dto: UpdateSaleDto) {
    try {
      return await this.withTransaction(async (session) => {
        const doc = await this.updateOne({ salesId }, dto, {
          session,
          new: true,
        });

        if (!doc) throw new NotFoundException(SALE.NOT_FOUND);

        return {
          statusCode: HttpStatus.OK,
          message: SALE.UPDATED,
          data: doc,
        };
      });
    } catch (error) {
      this.handleDuplicateError(error);
    }
  }

  async delete(salesId: string) {
    const existing = await this.findOne({ salesId });

    if (!existing) throw new NotFoundException(SALE.NOT_FOUND);

    await this.softDelete({ salesId });

    return {
      statusCode: HttpStatus.OK,
      message: SALE.DELETED,
      data: existing,
    };
  }

  /**
   * Export Sale To ERP SFA_ORDER
   * ----------------------------
   * Source : Mongo Sale + Sale Items
   * Target : Oracle SFA_ORDER
   *
   * Oracle table columns:
   * VC_COMP_CODE
   * VC_ORDER_NO
   * DT_ORDER_DATE
   * NU_CUSTOMER_CODE
   * VC_ITEM_CODE
   * NU_QTY
   * VC_ORDER_NO_SFA
   * DT_ORDER_DATE_SFA
   * VC_STORE_CODE
   * DT_MOD_DATE
   */
  private async exportSaleToErpSfaOrder(params: {
    sale: any;
    items: any[];
    saleId: string;
  }): Promise<void> {
    if (!this.oracleRepository.isEnabled()) {
      throw new Error('OracleDB is disabled');
    }

    const { sale, items, saleId } = params;

    const toStringSafe = (value: any): string => {
      return String(value ?? '').trim();
    };

    const toNumberSafe = (value: any, defaultValue = 0): number => {
      const numberValue = Number(value);
      return Number.isFinite(numberValue) ? numberValue : defaultValue;
    };

    const toErpCustomerCode = (value: any): number => {
      const rawValue = toStringSafe(value);
      const directNumber = Number(rawValue);

      if (Number.isFinite(directNumber)) {
        return directNumber;
      }

      return toNumberSafe(rawValue.replace(/\D/g, ''));
    };

    const toFixed4 = (value: number): number => {
      return Number((value || 0).toFixed(4));
    };

    const orderNo = '';
    const orderNoSfa = saleId;
    const storeCode = toStringSafe(sale.vanId);
    const orderDate = sale.date ? new Date(sale.date) : new Date();
    const customerCode = toErpCustomerCode(sale.customerId);

    if (!customerCode) {
      throw new BadRequestException(
        `Invalid ERP customer code for sale ${saleId}. customerId must contain a numeric code for NU_CUSTOMER_CODE.`,
      );
    }

    if (!storeCode) {
      throw new BadRequestException(
        `Invalid ERP store code for sale ${saleId}. vanId is required for VC_STORE_CODE.`,
      );
    }

    const itemMap = new Map<
      string,
      {
        productId: string;
        qty: number;
        compCode: string;
      }
    >();

    for (const item of items) {
      const productId = toStringSafe(item.productId);
      const compCode = toStringSafe(item.compCode);

      if (!productId) continue;

      if (!compCode) {
        throw new BadRequestException(
          `Invalid ERP company code for sale ${saleId}. compCode is required in sale items.`,
        );
      }

      const itemNetCases = toNumberSafe(item.netCases, 0);

      const qty =
        itemNetCases > 0
          ? itemNetCases
          : toFixed4(
              toNumberSafe(item.caseQty, 0) +
                toNumberSafe(item.pieceQty, 0) /
                  Math.max(toNumberSafe(item.unitQtyInCase, 1), 1),
            );

      if (qty <= 0) continue;

      const itemKey = `${compCode}:${productId}`;
      const existing = itemMap.get(itemKey);

      if (existing) {
        existing.qty = toFixed4(existing.qty + qty);
      } else {
        itemMap.set(itemKey, {
          productId,
          qty: toFixed4(qty),
          compCode,
        });
      }
    }

    const exportItems = Array.from(itemMap.values());

    if (!exportItems.length) {
      throw new BadRequestException(
        `No valid sale items found to export sale ${saleId} to ERP.`,
      );
    }

    await this.oracleRepository.transaction(async (connection) => {
      for (const item of exportItems) {
        await connection.execute(
          `MERGE INTO ORDER_SFA target
          USING (
            SELECT :orderNoSfa AS VC_ORDER_NO_SFA,
                   :compCode AS VC_COMP_CODE,
                   :itemCode AS VC_ITEM_CODE
            FROM DUAL
          ) source
          ON (
            target.VC_ORDER_NO_SFA = source.VC_ORDER_NO_SFA
            AND target.VC_COMP_CODE = source.VC_COMP_CODE
            AND target.VC_ITEM_CODE = source.VC_ITEM_CODE
          )
          WHEN NOT MATCHED THEN INSERT (
          VC_COMP_CODE,
          VC_ORDER_NO,
          DT_ORDER_DATE,
          NU_CUSTOMER_CODE,
          VC_ITEM_CODE,
          NU_QTY,
          VC_ORDER_NO_SFA,
          DT_ORDER_DATE_SFA,
          VC_STORE_CODE,
          DT_MOD_DATE
          ) VALUES (
          :compCode,
          :orderNo,
          :orderDate,
          :customerCode,
          :itemCode,
          :qty,
          :orderNoSfa,
          :orderDateSfa,
          :storeCode,
          :modDate
        )
        `,
          {
            compCode: item.compCode,
            orderNo,
            orderDate: null,
            customerCode,
            itemCode: item.productId,
            qty: item.qty,
            orderNoSfa,
            orderDateSfa: orderDate,
            storeCode,
            modDate: new Date(),
          },
          {
            autoCommit: false,
          },
        );
      }

      return true;
    });
  }

  private async syncSaleToERP(params: {
    sale: any;
    items: any[];
    saleId: string;
    session?: any;
  }) {
    const { sale, items, saleId, session } = params;

    try {
      await this.exportSaleToErpSfaOrder({ sale, items, saleId });
      await this.updateOne(
        { saleId },
        {
          $set: {
            erpSyncStatus: ErpSyncStatus.SYNCED,
            erpSyncedAt: new Date(),
            erpLastSyncAttemptAt: new Date(),
            erpSyncError: null,
          },
          $inc: { erpSyncAttempts: 1 },
        },
        { session },
      );
      return true;
    } catch (error) {
      await this.updateOne(
        { saleId },
        {
          $set: {
            erpSyncStatus: ErpSyncStatus.FAILED,
            erpLastSyncAttemptAt: new Date(),
            erpSyncError:
              error instanceof Error ? error.message : String(error),
          },
          $inc: { erpSyncAttempts: 1 },
        },
        { session },
      );
      return false;
    }
  }

  /** Retry one sale to ERP (used by the Feature Debugger repair action). */
  async retrySaleToERP(saleId: string) {
    const sale = await this.findOne({ saleId });
    if (!sale) throw new NotFoundException(`Sale ${saleId} not found`);
    const items = await this.saleItemService.findLean({ saleId });
    const synced = await this.syncSaleToERP({ sale, items, saleId });
    return { saleId, synced };
  }

  async syncPendingSalesToERP() {
    const sales = await this.find({
      $or: [
        {
          erpSyncStatus: {
            $in: [ErpSyncStatus.PENDING, ErpSyncStatus.FAILED],
          },
        },
        { erpSyncStatus: { $exists: false } },
      ],
    });
    let synced = 0;
    let failed = 0;

    for (const sale of sales) {
      const items = await this.saleItemService.findLean({
        saleId: sale.saleId,
      });
      const success = await this.syncSaleToERP({
        sale,
        items,
        saleId: sale.saleId,
      });
      if (success) synced += 1;
      else failed += 1;
    }

    return {
      statusCode: HttpStatus.OK,
      message: 'Sale ERP synchronization completed',
      data: { checked: sales.length, synced, failed },
    };
  }

  private handleDuplicateError(error: any): never {
    if (error?.code === 11000 || error?.code === 11001) {
      throw new ConflictException(SALE.DUPLICATE);
    }
    throw error;
  }
}
