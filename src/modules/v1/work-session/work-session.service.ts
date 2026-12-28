import { retryOnWriteConflict } from 'src/core/database/mongo/transaction-retry.util';
import {
  isDriverRole,
  roleKey,
  SALESMAN_ROLE,
} from 'src/shared/constants/driver.constants';
import { escapeRegex } from 'src/core/utils/regex.util';
import {
  Injectable,
  NotFoundException,
  ConflictException,
  HttpStatus,
  BadRequestException,
} from '@nestjs/common';

import { MongoService } from 'src/core/database/mongo/mongo.service';
import { MongoRepository } from 'src/core/database/mongo/mongo.repository';
import { FilterQuery } from 'src/core/database/mongo/mongo.interface';

import {
  WorkSession,
  WorkSessionSchema,
} from 'src/core/database/mongo/schema/work-session.schema';

import { WORK_SESSION } from './work-session.constants';
import { CreateWorkSessionDto } from './dto/create-work-session.dto';
import { WorkSessionQueryDto } from './dto/work-session-query.dto';
import { IdGenerator } from 'src/shared/utils/id-generator.utils';
import { RequestContextStore } from 'src/core/context/request-context';
import { WorkSessionStatus } from 'src/shared/enums/work-session.enums';
import { ActivityService } from '../activity/activity.service';
import { RouteSessionService } from '../route-session/route-session.service';
import { CreateActivityDto } from '../activity/dto/create-activity.dto';
import { ActivityStatus } from 'src/shared/enums/activity.enums';
import { RouteSessionStatus } from 'src/shared/enums/route-session.enums';
import { ShopVisitStatus } from 'src/shared/enums/shop-visit.enums';
import {
  InteractionAbandonReason,
  InteractionStatus,
} from 'src/core/database/mongo/schema/interaction-log.schema';
import { VanDailyStockService } from '../van-daily-stock/van-daily-stock.service';
import { StockCountService } from '../stock-count/stock-count.service';
import { StockCountStatus } from 'src/shared/enums/stock-count.enums';
import { StockCountItemService } from '../stock-count-item/stock-count-item.service';
import { Van, VanSchema } from 'src/core/database/mongo/schema/van.schema';
import { Model } from 'mongoose';
import { LeaveService } from '../leave/leave.service';
import { StockUnloadRequestService } from '../stock-unload-request/stock-unload-request.service';
import { startOfBusinessDay, endOfBusinessDay } from 'src/core/config/timezone';

@Injectable()
export class WorkSessionService extends MongoRepository<WorkSession> {
  private readonly vanModel: Model<Van>;

  constructor(
    mongo: MongoService,
    private readonly activityService: ActivityService,
    private readonly routeSessionService: RouteSessionService,
    private readonly vanDailyStockService: VanDailyStockService,
    private readonly stockCountService: StockCountService,
    private readonly stockCountItemService: StockCountItemService,
    private readonly leaveService: LeaveService,
    private readonly stockUnloadRequestService: StockUnloadRequestService,
  ) {
    super(mongo.getModel(WorkSession.name, WorkSessionSchema));
    this.vanModel = mongo.getModel(Van.name, VanSchema);
  }

  private normalizeLocation(location?: any) {
    const latitude = Number(location?.latitude);
    const longitude = Number(location?.longitude);

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return undefined;
    }

    return {
      latitude,
      longitude,
      accuracy: location?.accuracy,
      altitude: location?.altitude,
      speed: location?.speed,
      capturedAt: location?.capturedAt || new Date(),
    };
  }

  async create(payload: CreateWorkSessionDto) {
    try {
      return await retryOnWriteConflict(() =>
        this.withTransaction(async (session) => {
          const ctx = RequestContextStore.getStore();

          /* ======================================================
           * CHECK EXISTING ACTIVE SESSION
           * ====================================================== */

          const filter: FilterQuery<WorkSession> = {
            userId: ctx?.userId,
            vanId: ctx?.vanId,
            status: WorkSessionStatus.ACTIVE,
          };

          const existing = await this.findOne(filter, {
            session,
            includeDeleted: true,
          });

          if (existing && !existing.isDeleted) {
            throw new ConflictException(WORK_SESSION.DUPLICATE);
          }

          /* ======================================================
           * CREATE WORK SESSION
           * ====================================================== */

          const dayStartLocation = this.normalizeLocation(
            payload.dayStartLocation || (payload as any).startLocation,
          );
          const vanId = payload.vanId || ctx?.vanId;
          const van = vanId
            ? await this.vanModel
                .findOne({ vanId, isDeleted: { $ne: true } })
                .select('name driverEmployeeId driverName status')
                .session(session)
                .lean()
            : undefined;
          // A broken-down van stays unavailable until a manager marks it working.
          if ((van as any)?.status === 'BREAKDOWN') {
            throw new BadRequestException(
              `Vehicle ${vanId} is under breakdown and cannot be used until a manager marks it as working`,
            );
          }

          const driverDay = isDriverRole(ctx?.baseRole);
          if (driverDay && !van) {
            throw new BadRequestException(
              'No van is mapped to you. Ask your manager to map you to a van.',
            );
          }

          const newWork: Partial<WorkSession> = {
            userId: ctx?.userId,
            userName: ctx?.name,
            vanId,
            vanName: van?.name || ctx?.vanName,
            driverEmployeeId: van?.driverEmployeeId,
            driverName: van?.driverName,
            dayStartTime: new Date(),
            dayStartImageMediaId: payload.dayStartImageMediaId,
            dayStartImageUrl: payload.dayStartImageUrl,
            dayStartLocation,
            status: WorkSessionStatus.ACTIVE,
            ...(driverDay
              ? {
                  driverDay: true,
                  actingRole: roleKey(ctx?.role),
                  actedAsSalesman: !isDriverRole(ctx?.role),
                }
              : {}),
          };

          // if (payl.routeId) {
          //   payload['routeId'] = reqBody.routeId;
          // }

          const workSessionDoc = await this.save(
            {
              workSessionId: IdGenerator.generate('WORK', 8),
              ...newWork,
              // Locks the day to this device (see UserService login)
              ...(ctx?.deviceId ? { deviceId: ctx.deviceId } : {}),
            },
            { session },
          );

          /* ======================================================
           * CREATE ACTIVITY (SAME TRANSACTION)
           * ====================================================== */

          const activityPayload: CreateActivityDto & {
            vanId: any;
          } = {
            name: payload.activityName || 'Work Session',
            description: payload.description || '',
            workSessionId: workSessionDoc.workSessionId,
            routeId: payload.routeId,
            totalShops: payload.totalShops,
            routeName: payload.routeName,
            customerCategoryId: payload.customerCategoryId,
            vanId: payload?.vanId,
          };

          await this.activityService.create(activityPayload, { session });

          // if (payload.routeId) {
          //   const newRouteSession: CreateRouteSessionDto = {
          //     workSessionId: workSessionDoc.workSessionId,
          //     routeId: payload.routeId,
          //     totalShops: payload.totalShops || 0,
          //   };

          //   await this.routeSessionService.create(newRouteSession, { session });
          // }

          /* ======================================================
           * RESPONSE
           * ====================================================== */

          return {
            statusCode: HttpStatus.CREATED,
            message: WORK_SESSION.CREATED,
            data: workSessionDoc,
          };
        }),
      );
    } catch (error) {
      this.handleDuplicateError(error);
    }
  }

  async findAll(query: WorkSessionQueryDto) {
    const { searchText, status, page = 1, limit = 20 } = query;

    const filter: FilterQuery<WorkSession> = {};

    if (status) filter.status = status;

    if (searchText) {
      const regex = new RegExp(escapeRegex(searchText), 'i');
      filter.$or = [{ workSessionId: regex }];
    }

    const result = await this.paginate(filter, {
      page,
      limit,
      sort: { createdAt: -1 },
      cursor: query.cursor,
      lean: true,
    });

    return {
      statusCode: HttpStatus.OK,
      message: WORK_SESSION.FETCHED,
      data: result.items,
      meta: result.meta,
    };
  }

  // async findByWorkSessionId(workSessionId: string) {
  //   const ctx = RequestContextStore.getStore();

  //   const filter = {
  //     $or: [
  //       { workSessionId },
  //       {
  //         userId: ctx?.userId,
  //         status: WorkSessionStatus.ACTIVE,
  //       },
  //     ],
  //   };
  //   const doc = await this.findOne(filter, { lean: true });

  //   if (!doc) throw new NotFoundException(WORK_SESSION.NOT_FOUND);

  //   return {
  //     statusCode: HttpStatus.OK,
  //     message: WORK_SESSION.FETCHED,
  //     data: doc,
  //   };
  // }

  async findByWorkSessionId(workSessionId: string) {
    const ctx = RequestContextStore.getStore();

    const pipeline: any[] = [
      {
        $match: {
          $or: [
            { workSessionId },
            {
              userId: ctx?.userId,
              status: WorkSessionStatus.ACTIVE,
            },
          ],
        },
      },

      /**
       * ✅ Get ACTIVE activity from activities collection
       */
      {
        $lookup: {
          from: 'activities', // collection name
          let: { wsId: '$workSessionId' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$workSessionId', '$$wsId'] },
                    { $eq: ['$status', WorkSessionStatus.ACTIVE] },
                  ],
                },
              },
            },
            { $limit: 1 },
          ],
          as: 'activeActivity',
        },
      },
      {
        $unwind: {
          path: '$activeActivity',
          preserveNullAndEmptyArrays: true,
        },
      },

      /**
       * ✅ Get selected route
       */
      {
        $lookup: {
          from: 'route_sessions',
          localField: 'workSessionId',
          foreignField: 'workSessionId',
          as: 'selectedRoute',
        },
      },
      {
        $unwind: {
          path: '$selectedRoute',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $addFields: {
          isActiveActivity: {
            $cond: [{ $ifNull: ['$activeActivity', false] }, true, false],
          },
        },
      },

      /** Latest request is the source of truth for van-change dashboard state. */
      {
        $lookup: {
          from: 'van_change_requests',
          let: { wsId: '$workSessionId' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$workSessionId', '$$wsId'] },
                isDeleted: { $ne: true },
              },
            },
            { $sort: { createdAt: -1 } },
            { $limit: 1 },
          ],
          as: 'vanChangeRequest',
        },
      },
      {
        $unwind: {
          path: '$vanChangeRequest',
          preserveNullAndEmptyArrays: true,
        },
      },

      /**
       * ✅ Final response
       */
      {
        $project: {
          _id: 0,
          workSessionId: 1,
          userId: 1,
          activityName: 1,
          status: 1,
          dayStartTime: 1,
          dayEndTime: 1,
          routeId: 1,
          totalShops: 1,
          isActiveActivity: 1,
          activeActivity: 1,
          vanChangeRequestId: '$vanChangeRequest.vanChangeRequestId',
          vanChangeStatus: '$vanChangeRequest.status',
          requestedVanId: '$vanChangeRequest.requestedVanId',
          requestedVanName: '$vanChangeRequest.requestedVanName',
          vanChangeRouteSelectedAt: '$vanChangeRequest.routeSelectedAt',

          // // ✅ activity details
          // activeActivity: {
          //   activityId: '$activeActivity.activityId',
          //   name: '$activeActivity.name',
          //   status: '$activeActivity.status',
          // },

          // ✅ route details
          selectedRoute: {
            routeId: 1,
            name: 1,
            distance: 1,
          },
        },
      },

      { $limit: 1 },
    ];

    const result = await this.model.aggregate(pipeline);
    const doc = result?.[0];

    if (!doc) {
      throw new NotFoundException(WORK_SESSION.NOT_FOUND);
    }

    return {
      statusCode: HttpStatus.OK,
      message: WORK_SESSION.FETCHED,
      data: doc,
    };
  }

  async update() {
    try {
      return await this.withTransaction(async (session) => {
        const ctx = RequestContextStore.getStore();

        const filter: FilterQuery<WorkSession> = {
          userId: ctx?.userId,
          createdAt: new Date(),
          status: WorkSessionStatus.ACTIVE,
        };

        const toBeUpdate = {
          dayEndTime: new Date(),
          status: WorkSessionStatus.COMPLETED,
        };

        const doc = await this.updateOne(filter, toBeUpdate, {
          session,
          new: true,
        });

        if (!doc) throw new NotFoundException(WORK_SESSION.NOT_FOUND);

        return {
          statusCode: HttpStatus.OK,
          message: WORK_SESSION.UPDATED,
          data: doc,
        };
      });
    } catch (error) {
      this.handleDuplicateError(error);
    }
  }

  // async complete() {
  //   try {
  //     return await this.withTransaction(async (session) => {
  //       const ctx = RequestContextStore.getStore();

  //       /* ===== TODAY START ===== */
  //       const startOfDay = new Date();
  //       startOfDay.setHours(0, 0, 0, 0);

  //       console.log(
  //         startOfDay,
  //         '==================start of day===============',
  //       );

  //       /* ===== 1. FIND ACTIVE WORK SESSION ===== */
  //       const workSession = await this.findOne({
  //         userId: ctx?.userId,
  //         createdAt: { $gte: startOfDay },
  //         status: WorkSessionStatus.ACTIVE,
  //       });

  //       if (!workSession) {
  //         throw new NotFoundException(WORK_SESSION.NOT_FOUND);
  //       }

  //       const { workSessionId } = workSession;

  //       /* ===== 2. COMPLETE WORK SESSION ===== */
  //       workSession.dayEndTime = new Date();
  //       workSession.status = WorkSessionStatus.COMPLETED;

  //       await workSession.save({ session });

  //       /* ===== 3. FIND ACTIVE ACTIVITY ===== */
  //       await this.activityService.updateOne(
  //         {
  //           workSessionId,
  //           status: ActivityStatus.ACTIVE,
  //         },
  //         {
  //           endTime: new Date(),
  //           status: ActivityStatus.COMPLETED,
  //         },
  //         {
  //           session,
  //         },
  //       );

  //       await /* ===== 3. FIND ACTIVE ACTIVITY ===== */
  //       await this.routeSessionService.updateOne(
  //         {
  //           workSessionId,
  //           status: RouteSessionStatus.ACTIVE,
  //         },
  //         {
  //           endTime: new Date(),
  //           status: RouteSessionStatus.COMPLETED,
  //         },
  //         {
  //           session,
  //         },
  //       );

  //       return {
  //         statusCode: HttpStatus.OK,
  //         message: WORK_SESSION.UPDATED,
  //         data: workSession,
  //       };
  //     });
  //   } catch (error) {
  //     this.handleDuplicateError(error);
  //   }
  // }

  // async getWorkSessionSummary(workSessionId: string) {
  //   try {
  //     /* ======================================================
  //      * 1. ROUTE SESSION SUMMARY
  //      * ====================================================== */

  //     const routeSummary = await this.routeSessionService.model.aggregate([
  //       {
  //         $match: {
  //           workSessionId,
  //         },
  //       },
  //       {
  //         $group: {
  //           _id: null,
  //           totalShops: { $sum: '$totalShops' },
  //           visitedShops: { $sum: '$visitedShops' },
  //         },
  //       },
  //     ]);

  //     /* ======================================================
  //      * 2. SALES SUMMARY
  //      * ====================================================== */

  //     const salesSummary = await this.salesService.model.aggregate([
  //       {
  //         $match: {
  //           workSessionId,
  //         },
  //       },
  //       {
  //         $group: {
  //           _id: null,
  //           totalQty: { $sum: '$totalQty' },
  //           totalValue: { $sum: '$grandTotal' },
  //         },
  //       },
  //     ]);

  //     /* ======================================================
  //      * 3. CUSTOMER PAYMENT SUMMARY
  //      * ====================================================== */

  //     const paymentSummary = await this.customerPaymentService.model.aggregate([
  //       {
  //         $match: {
  //           workSessionId,
  //         },
  //       },
  //       {
  //         $group: {
  //           _id: null,
  //           totalCollected: { $sum: '$amount' },
  //         },
  //       },
  //     ]);

  //     /* ======================================================
  //      * 4. FORMAT RESPONSE
  //      * ====================================================== */

  //     return {
  //       statusCode: HttpStatus.OK,
  //       message: 'Work session summary fetched successfully',
  //       data: {
  //         route: {
  //           totalShops: routeSummary[0]?.totalShops || 0,
  //           visitedShops: routeSummary[0]?.visitedShops || 0,
  //         },
  //         sales: {
  //           totalQty: salesSummary[0]?.totalQty || 0,
  //           totalValue: salesSummary[0]?.totalValue || 0,
  //         },
  //         payments: {
  //           totalCollected: paymentSummary[0]?.totalCollected || 0,
  //         },
  //       },
  //     };
  //   } catch (error) {
  //     throw error;
  //   }
  // }

  async complete(payload: any) {
    try {
      return await this.withTransaction(async (session) => {
        const ctx = RequestContextStore.getStore();

        /* ======================================================
         * 1. FIND ACTIVE WORK SESSION
         * ====================================================== */
        const workSession = await this.findOne(
          {
            userId: ctx?.userId,
            status: WorkSessionStatus.ACTIVE,
          },
          { sort: { createdAt: -1 } },
        );

        if (!workSession) {
          throw new NotFoundException(WORK_SESSION.NOT_FOUND);
        }

        const unloadRequest = await this.endDay(
          workSession,
          payload,
          session,
          ctx?.userId as string,
        );

        /* ======================================================
         * RESPONSE
         * ====================================================== */
        return {
          statusCode: HttpStatus.OK,
          message: WORK_SESSION.UPDATED,
          data: {
            workSession,
            unloadRequest: unloadRequest
              ? {
                  unloadRequestId: unloadRequest.unloadRequestId,
                  status: unloadRequest.status,
                }
              : undefined,
          },
        };
      });
    } catch (error) {
      this.handleDuplicateError(error);
    }
  }

  /**
   * Nightly auto-close: ends every day the user forgot to end. Each day is
   * closed like a normal day end with the stock carried forward (no unload
   * request), and marked autoClosed. One failure does not stop the rest.
   */
  async autoCloseOpenDays(at: Date = new Date()) {
    const open = await this.find(
      {
        status: { $in: [WorkSessionStatus.ACTIVE, WorkSessionStatus.PAUSED] },
        dayStartTime: { $lte: at },
      },
      { lean: true },
    );

    const closed: string[] = [];
    const failed: { workSessionId: string; error: string }[] = [];
    for (const item of open as WorkSession[]) {
      try {
        await this.withTransaction(async (session) => {
          const workSession = await this.findOne(
            {
              workSessionId: item.workSessionId,
              status: {
                $in: [WorkSessionStatus.ACTIVE, WorkSessionStatus.PAUSED],
              },
            },
            { session },
          );
          if (!workSession) return; // ended meanwhile
          await this.endDay(
            workSession,
            { carryForwardStock: true },
            session,
            workSession.userId,
            { at, reason: 'Day not ended by user; auto-closed at day end' },
          );
        });
        closed.push(item.workSessionId);
      } catch (error) {
        failed.push({
          workSessionId: item.workSessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      statusCode: HttpStatus.OK,
      message: WORK_SESSION.AUTO_CLOSED,
      data: { total: open.length, closed, failed },
    };
  }

  /**
   * A day started before today and ended now (the salesman was asked to end
   * it on opening the app) ends at the last thing done that day, not this
   * morning: last visit, order, activity or GPS fix, capped at that day's end.
   * Null for a day started today.
   */
  private async previousDayEndTime(workSession: any): Promise<Date | null> {
    const startedAt = new Date(
      workSession.dayStartTime ?? workSession.createdAt,
    );
    const todayStart = new Date();
    todayStart.setTime(startOfBusinessDay(todayStart).getTime());
    if (!(startedAt < todayStart)) return null;

    const { workSessionId } = workSession;
    const db = this.vanModel.db;
    const latest = (
      collection: string,
      filter: Record<string, unknown>,
      field: string,
    ) =>
      db
        .collection(collection)
        .find(filter, { projection: { _id: 0, [field]: 1 } })
        .sort({ [field]: -1 })
        .limit(1)
        .next()
        .then((doc) => (doc?.[field] ? new Date(doc[field]) : null))
        .catch(() => null);

    const visits = await db
      .collection('shop_visits')
      .find({ workSessionId }, { projection: { _id: 0, visitId: 1 } })
      .toArray();
    const candidates = await Promise.all([
      latest('shop_visits', { workSessionId }, 'checkOutTime'),
      latest('shop_visits', { workSessionId }, 'checkInTime'),
      latest('activities', { workSessionId }, 'startTime'),
      latest('live_location_points', { 'm.workSessionId': workSessionId }, 't'),
      visits.length
        ? latest(
            'sales',
            { visitId: { $in: visits.map((visit) => visit.visitId) } },
            'createdAt',
          )
        : Promise.resolve(null),
    ]);

    const endOfThatDay = new Date(startedAt);
    endOfThatDay.setTime(endOfBusinessDay(endOfThatDay).getTime());
    const last = candidates
      .filter((date): date is Date => !!date && !Number.isNaN(date.getTime()))
      .filter((date) => date >= startedAt && date <= endOfThatDay)
      .reduce((max, date) => (date > max ? date : max), startedAt);
    return last;
  }

  /** True when any visit of the day was uploaded by offline sync. */
  /**
   * Is someone else still out with the van's stock? For a salesman's day that
   * can only be a driver working as SALESMAN; for a driver's day also the
   * salesman.
   */
  private async vanInUseByAnother(workSession: any, session: any) {
    if (!workSession.vanId) return false;
    const sellingDriver = { driverDay: true, actingRole: SALESMAN_ROLE };
    return Boolean(
      await this.model
        .exists({
          vanId: workSession.vanId,
          workSessionId: { $ne: workSession.workSessionId },
          status: { $in: [WorkSessionStatus.ACTIVE, WorkSessionStatus.PAUSED] },
          isDeleted: { $ne: true },
          ...(workSession.driverDay
            ? { $or: [{ driverDay: { $ne: true } }, sellingDriver] }
            : sellingDriver),
        })
        .session(session),
    );
  }

  private async hasOfflineVisits(workSessionId: string, session: any) {
    const visit = await this.vanModel.db.collection('shop_visits').findOne(
      {
        workSessionId,
        $or: [{ createdOffline: true }, { lastSyncSource: 'OFFLINE' }],
      },
      { session, projection: { _id: 1 } },
    );
    return Boolean(visit);
  }

  /**
   * A visit or shop arrival left open must not outlive the day: visits are
   * checked out at the day end time (flagged autoClosed) and arrivals are
   * abandoned, so the timeline and the day's visit counts agree.
   */
  private async closeOpenVisits(
    workSessionId: string,
    employeeId: string,
    endedAt: Date,
    session: any,
  ) {
    const db = this.vanModel.db;
    await db.collection('shop_visits').updateMany(
      { workSessionId, status: ShopVisitStatus.ACTIVE },
      {
        $set: {
          status: ShopVisitStatus.COMPLETED,
          checkOutTime: endedAt,
          autoClosed: true,
          autoCloseReason: 'Visit not ended by user; closed at day end',
          updatedAt: endedAt,
        },
      },
      { session },
    );
    if (!employeeId) return;
    await db.collection('interaction_logs').updateMany(
      { employeeId, status: InteractionStatus.ARRIVED },
      {
        $set: {
          status: InteractionStatus.ABANDONED,
          abandonedAt: endedAt,
          abandonReason: InteractionAbandonReason.DAY_ENDED,
          updatedAt: endedAt,
        },
      },
      { session },
    );
  }

  /**
   * Ends a day: closes the session, its activity and route, prepares the
   * stock count, and either raises an unload request or carries the stock
   * forward. Returns the unload request when one was created.
   */
  private async endDay(
    workSession: any,
    payload: any,
    session: any,
    employeeId: string,
    auto?: { at: Date; reason: string },
  ) {
    const { workSessionId } = workSession;
    const vanId: any = workSession?.vanId;

    /* ======================================================
     * 2. COMPLETE WORK SESSION
     * ====================================================== */
    const endedAt =
      auto?.at ?? (await this.previousDayEndTime(workSession)) ?? new Date();
    workSession.dayEndTime = endedAt;
    const dayEndLocation = this.normalizeLocation(payload.dayEndLocation);
    workSession.dayEndLocation = dayEndLocation;
    workSession.status = WorkSessionStatus.COMPLETED;
    if (payload.dayEndImageMediaId)
      workSession.dayEndImageMediaId = payload.dayEndImageMediaId;
    if (payload.dayEndImageUrl)
      workSession.dayEndImageUrl = payload.dayEndImageUrl;
    if (auto) {
      workSession.autoClosed = true;
      workSession.autoCloseReason = auto.reason;
    }

    await workSession.save({ session });

    /* ======================================================
     * 3. COMPLETE ACTIVITY + ROUTE
     * ====================================================== */
    await this.activityService.updateMany(
      { workSessionId, status: ActivityStatus.ACTIVE },
      { endTime: endedAt, status: ActivityStatus.COMPLETED },
      { session },
    );

    await this.routeSessionService.updateMany(
      { workSessionId, status: RouteSessionStatus.ACTIVE },
      { endTime: endedAt, status: RouteSessionStatus.COMPLETED },
      { session },
    );

    // The salesman's own day end always closes open visits. The nightly
    // auto-close does not when the day used offline mode: the phone may still
    // hold unsynced visits/sales, and closing here would record a wrong
    // check-out. Those visits are closed by the phone's own day end and sync.
    // Raw values: these sync fields are not in the Mongoose schema.
    const raw = workSession.toObject?.() ?? workSession;
    const usedOfflineMode =
      raw.createdOffline === true ||
      raw.syncSource === 'OFFLINE' ||
      raw.lastSyncSource === 'OFFLINE' ||
      (await this.hasOfflineVisits(workSessionId, session));
    if (!auto || !usedOfflineMode) {
      await this.closeOpenVisits(workSessionId, employeeId, endedAt, session);
    }

    // Settle the van stock only when it is this user's to settle: a driver who
    // never sold has none, and a van still being sold from is settled by the
    // last seller out.
    if (
      (workSession.driverDay && !workSession.actedAsSalesman) ||
      (await this.vanInUseByAnother(workSession, session))
    ) {
      return undefined;
    }

    /* ======================================================
     * 4. GET DAY END SUMMARY
     * ====================================================== */
    const today = new Date(endedAt);
    today.setTime(startOfBusinessDay(today).getTime());

    const summaryRes = await this.vanDailyStockService.getDayEndSummary(
      vanId,
      workSessionId,
    );

    const summary: any = summaryRes?.data?.summary;
    const products = summaryRes?.data?.products || [];

    if (summary && products.length) {
      /* ======================================================
       * 5. CHECK EXISTING STOCK COUNT
       * ====================================================== */
      const existing = await this.stockCountService.findOne(
        {
          $or: [{ workSessionId }, { vanId, date: today }],
        },
        {
          session,
          // Unique indexes still include soft-deleted records. Excluding
          // them here causes the subsequent insert to fail with E11000.
          includeDeleted: true,
        },
      );

      if (!existing) {
        /* ======================================================
         * 6. CREATE STOCK COUNT (HEADER)
         * ====================================================== */
        const stockCount = await this.stockCountService.save(
          {
            carryForwardStock: payload?.carryForwardStock || false,
            stockCountId: IdGenerator.generate('STOC', 8),
            workSessionId,
            vanId,
            employeeId,
            date: today,

            /* ===== SYSTEM (FROM NEW SUMMARY STRUCTURE) ===== */
            systemQty: summary?.closing?.qty || 0,
            systemCase: summary?.closing?.cases || 0,
            systemPiece: summary?.closing?.pieces || 0,
            systemWeight: summary?.closing?.weight || 0,
            systemValue: summary?.closing?.value || 0,

            /* INIT */
            countedQty: 0,
            varianceQty: 0,

            status: StockCountStatus.DRAFT,
          },
          { session },
        );

        /* ======================================================
         * 7. CREATE STOCK COUNT ITEMS
         * ====================================================== */
        const productsById = new Map<string, any>();
        for (const product of products) {
          const productId = String(product?.productId ?? '');
          if (!productId) continue;

          const current = productsById.get(productId);
          if (!current) {
            productsById.set(productId, { ...product });
            continue;
          }

          current.closingQty =
            (current.closingQty || 0) + (product.closingQty || 0);
          current.closingCases =
            (current.closingCases || 0) + (product.closingCases || 0);
          current.closingPieces =
            (current.closingPieces || 0) + (product.closingPieces || 0);
          current.closingValue =
            (current.closingValue || 0) + (product.closingValue || 0);
        }

        const items = Array.from(productsById.values()).map((p) => {
          const closingQty = p.closingQty || 0;
          const closingValue = p.closingValue || 0;

          return {
            stockCountId: stockCount.stockCountId,
            productId: p.productId,
            productName: p.productName,
            vanId,

            /* ===== SYSTEM ===== */
            systemQty: closingQty,
            systemCases: p.closingCases || 0,
            systemPieces: p.closingPieces || 0,

            /* INIT COUNTED */
            countedQty: 0,
            countedCases: 0,
            countedPieces: 0,

            /* INIT VARIANCE */
            varianceQty: 0,

            /* PRICE */
            piecePrice: closingQty > 0 ? closingValue / closingQty : 0,

            systemValue: closingValue,
            countedValue: 0,
            varianceValue: 0,

            unitQtyInCase: p.unitQtyInCase,
          };
        });

        await this.stockCountItemService.bulkCreate(items, { session });
      }
    }

    const carryForward = payload?.carryForwardStock === true;

    if (!carryForward) {
      return await this.stockUnloadRequestService.createFromDayEnd(
        {
          workSessionId,
          vanId,
          employeeId,
          warehouseId: payload?.warehouseId,
          totalQuantity: summary?.closing?.qty || 0,
          totalCases: summary?.closing?.cases || 0,
          totalPieces: summary?.closing?.pieces || 0,
          totalValue: summary?.closing?.value || 0,
          items: products.map((product: any) => ({
            productId: String(product?.productId || ''),
            productName: product?.productName,
            quantity: product?.closingQty || 0,
            cases: product?.closingCases || 0,
            pieces: product?.closingPieces || 0,
            value: product?.closingValue || 0,
            unitQtyInCase: product?.unitQtyInCase || 0,
          })),
        },
        session,
      );
    }

    return undefined;
  }

  // async todayActivity() {
  //   const ctx = RequestContextStore.getStore();

  //   const todayStart = new Date();
  //   todayStart.setHours(0, 0, 0, 0);

  //   const todayEnd = new Date();
  //   todayEnd.setHours(23, 59, 59, 999);

  //   const pipeline: any[] = [
  //     /* ===== 1. MATCH ALL TODAY SESSIONS ===== */
  //     {
  //       $match: {
  //         userId: ctx?.userId,
  //         createdAt: {
  //           $gte: todayStart,
  //           $lte: todayEnd,
  //         },
  //       },
  //     },

  //     /* ===== 2. PRIORITIZE ACTIVE SESSION ===== */
  //     {
  //       $addFields: {
  //         isActive: {
  //           $cond: [{ $eq: ['$status', WorkSessionStatus.ACTIVE] }, 1, 0],
  //         },
  //       },
  //     },

  //     { $sort: { isActive: -1, createdAt: -1 } },

  //     /* ===== 3. PICK ONE SESSION ===== */
  //     { $limit: 1 },

  //     /* ===== 4. GET ACTIVITIES OF THIS SESSION ===== */
  //     {
  //       $lookup: {
  //         from: 'activities',
  //         let: { wsId: '$workSessionId' },
  //         pipeline: [
  //           {
  //             $match: {
  //               $expr: { $eq: ['$workSessionId', '$$wsId'] },
  //             },
  //           },
  //           { $sort: { createdAt: -1 } },
  //         ],
  //         as: 'activities',
  //       },
  //     },

  //     /* ===== 5. GET ALL TODAY ACTIVITIES ===== */
  //     {
  //       $lookup: {
  //         from: 'activities',
  //         let: { userId: '$userId' },
  //         pipeline: [
  //           {
  //             $match: {
  //               $expr: { $eq: ['$userId', '$$userId'] },
  //               createdAt: {
  //                 $gte: todayStart,
  //                 $lte: todayEnd,
  //               },
  //             },
  //           },
  //           { $sort: { createdAt: -1 } },
  //         ],
  //         as: 'todayAllActivities',
  //       },
  //     },

  //     /* ===== 6. SELECT ACTIVE ACTIVITY ===== */
  //     {
  //       $addFields: {
  //         activeActivity: {
  //           $first: {
  //             $filter: {
  //               input: '$activities',
  //               as: 'act',
  //               cond: {
  //                 $eq: ['$$act.status', WorkSessionStatus.ACTIVE],
  //               },
  //             },
  //           },
  //         },
  //       },
  //     },

  //     /* ===== 7. ROUTE (UNCHANGED) ===== */
  //     {
  //       $lookup: {
  //         from: 'route_sessions',
  //         let: { wsId: '$workSessionId' },
  //         pipeline: [
  //           {
  //             $match: {
  //               $expr: {
  //                 $and: [
  //                   { $eq: ['$workSessionId', '$$wsId'] },
  //                   { $eq: ['$status', WorkSessionStatus.ACTIVE] },
  //                 ],
  //               },
  //             },
  //           },
  //         ],
  //         as: 'selectedRoute',
  //       },
  //     },
  //     {
  //       $unwind: {
  //         path: '$selectedRoute',
  //         preserveNullAndEmptyArrays: true,
  //       },
  //     },

  //     /* ===== 8. FINAL RESPONSE ===== */
  //     {
  //       $project: {
  //         _id: 0,
  //         workSessionId: 1,
  //         userId: 1,
  //         status: 1,
  //         activeActivity: 1,
  //         activities: 1, // session activities
  //         todayActivities: '$todayAllActivities', // all today activities
  //         selectedRoute: 1,
  //       },
  //     },
  //   ];
  //   const result = await this.model.aggregate(pipeline);
  //   const doc = result?.[0];

  //   return {
  //     statusCode: HttpStatus.OK,
  //     message: WORK_SESSION.FETCHED,
  //     data: doc,
  //   };
  // }

  async todayActivity() {
    const ctx = RequestContextStore.getStore();

    const todayStart = new Date();
    todayStart.setTime(startOfBusinessDay(todayStart).getTime());

    const todayEnd = new Date();
    todayEnd.setTime(endOfBusinessDay(todayEnd).getTime());

    const pipeline: any[] = [
      /* ===== 1. MATCH ALL TODAY SESSIONS (+ a day still open from before) ===== */
      {
        $match: {
          userId: ctx?.userId,
          $or: [
            // Not ended on an earlier day: shown as the current day so the
            // salesman ends it (Van Settlement) before starting a new one.
            {
              status: {
                $in: [WorkSessionStatus.ACTIVE, WorkSessionStatus.PAUSED],
              },
            },
            {
              $expr: {
                $and: [
                  {
                    $gte: [
                      {
                        $convert: {
                          input: '$dayStartTime',
                          to: 'date',
                          onError: '$createdAt',
                          onNull: '$createdAt',
                        },
                      },
                      todayStart,
                    ],
                  },
                  {
                    $lte: [
                      {
                        $convert: {
                          input: '$dayStartTime',
                          to: 'date',
                          onError: '$createdAt',
                          onNull: '$createdAt',
                        },
                      },
                      todayEnd,
                    ],
                  },
                ],
              },
            },
          ],
        },
      },

      /* ===== 2. PRIORITIZE ACTIVE SESSION ===== */
      {
        $addFields: {
          isActive: {
            $cond: [{ $eq: ['$status', WorkSessionStatus.ACTIVE] }, 1, 0],
          },
        },
      },

      { $sort: { isActive: -1, createdAt: -1 } },

      /* ===== 3. PICK ONE SESSION ===== */
      { $limit: 1 },

      /* ===== 4. GET ACTIVITIES ===== */
      {
        $lookup: {
          from: 'activities',
          let: { wsId: '$workSessionId' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$workSessionId', '$$wsId'] },
              },
            },
            { $sort: { createdAt: -1 } },
          ],
          as: 'activities',
        },
      },

      /* ===== 5. GET ALL LOGGED-IN USER ACTIVITIES FOR TODAY ===== */
      {
        $lookup: {
          from: 'activities',
          let: { userId: '$userId' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$userId', '$$userId'] },
                    {
                      $gte: [
                        {
                          $convert: {
                            input: '$startTime',
                            to: 'date',
                            onError: '$createdAt',
                            onNull: '$createdAt',
                          },
                        },
                        todayStart,
                      ],
                    },
                    {
                      $lte: [
                        {
                          $convert: {
                            input: '$startTime',
                            to: 'date',
                            onError: '$createdAt',
                            onNull: '$createdAt',
                          },
                        },
                        todayEnd,
                      ],
                    },
                  ],
                },
              },
            },
            { $sort: { startTime: -1, createdAt: -1 } },
          ],
          as: 'todayAllActivities',
        },
      },

      /* ===== 6. ACTIVE ACTIVITY ===== */
      {
        $addFields: {
          activeActivity: {
            $first: {
              $filter: {
                input: '$activities',
                as: 'act',
                cond: {
                  $eq: ['$$act.status', WorkSessionStatus.ACTIVE],
                },
              },
            },
          },
        },
      },
      /* ===== 7. ROUTE ===== */
      {
        $lookup: {
          from: 'route_sessions',
          let: { wsId: '$workSessionId' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$workSessionId', '$$wsId'] },
                    { $eq: ['$status', WorkSessionStatus.ACTIVE] },
                  ],
                },
              },
            },
            // Several ACTIVE route sessions (e.g. one left from a van change):
            // use the most recent, not whichever Mongo returns first.
            { $sort: { createdAt: -1 } },
            { $limit: 1 },
          ],
          as: 'selectedRoute',
        },
      },

      {
        $unwind: {
          path: '$selectedRoute',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $lookup: {
          from: 'route_master',
          localField: 'selectedRoute.routeId',
          foreignField: 'routeId',
          as: 'selectedRouteMaster',
        },
      },
      {
        $unwind: {
          path: '$selectedRouteMaster',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $addFields: {
          selectedRoute: {
            $cond: [
              { $ifNull: ['$selectedRoute', false] },
              {
                $mergeObjects: [
                  { $ifNull: ['$selectedRouteMaster', {}] },
                  '$selectedRoute',
                ],
              },
              null,
            ],
          },
        },
      },

      /* ===== 8. LATEST VAN CHANGE REQUEST ===== */
      {
        $lookup: {
          from: 'van_change_requests',
          let: { wsId: '$workSessionId' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$workSessionId', '$$wsId'] },
                isDeleted: { $ne: true },
              },
            },
            { $sort: { createdAt: -1 } },
            { $limit: 1 },
          ],
          as: 'vanChangeRequest',
        },
      },
      {
        $unwind: {
          path: '$vanChangeRequest',
          preserveNullAndEmptyArrays: true,
        },
      },

      /* ===== 8b. PENDING ROUTE CHANGE REQUEST ===== */
      {
        $lookup: {
          from: 'route_change_requests',
          let: { wsId: '$workSessionId' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$workSessionId', '$$wsId'] },
                status: 'PENDING',
                isDeleted: { $ne: true },
              },
            },
            { $sort: { createdAt: -1 } },
            { $limit: 1 },
            {
              $project: {
                _id: 0,
                routeChangeRequestId: 1,
                status: 1,
                currentRouteId: 1,
                currentRouteName: 1,
                requestedRouteId: 1,
                requestedRouteName: 1,
                totalShops: 1,
                reason: 1,
                createdAt: 1,
              },
            },
          ],
          as: 'pendingRouteChangeRequest',
        },
      },

      /* ===== 9. FINAL RESPONSE ===== */
      {
        $project: {
          _id: 0,
          type: 'WORK_SESSION',
          pendingRouteChangeRequest: {
            $ifNull: [
              { $arrayElemAt: ['$pendingRouteChangeRequest', 0] },
              null,
            ],
          },
          workSessionId: 1,
          userId: 1,
          status: 1,
          activeActivity: 1,
          activities: 1,
          todayActivities: '$todayAllActivities',
          selectedRoute: 1,
          createdAt: 1,
          dayStartTime: 1,
          vanId: 1,
          vanName: 1,
          vanChangeRequestId: '$vanChangeRequest.vanChangeRequestId',
          vanChangeStatus: '$vanChangeRequest.status',
          requestedVanId: '$vanChangeRequest.requestedVanId',
          requestedVanName: '$vanChangeRequest.requestedVanName',
        },
      },
    ];

    const result = await this.model.aggregate(pipeline);

    const doc = result?.[0];

    if (doc) {
      const vanChangeApproved = doc.vanChangeStatus === 'APPROVED';
      const routeUsesApprovedVan =
        Boolean(doc.selectedRoute) &&
        String(doc.selectedRoute?.vanId || '') ===
          String(doc.requestedVanId || '');
      const routeSelectionHandled =
        Boolean(doc.vanChangeRouteSelectedAt) || routeUsesApprovedVan;

      doc.vanChangeActionTaken = vanChangeApproved
        ? routeSelectionHandled
        : false;
      doc.vanChangeRequiresAction = vanChangeApproved && !routeSelectionHandled;
      // A day started before today and never ended: the app must make the
      // salesman end it before anything else.
      doc.isPreviousDay =
        doc.status !== WorkSessionStatus.COMPLETED &&
        new Date(doc.dayStartTime ?? doc.createdAt) < todayStart;
    }

    /* ======================================================
     * IF WORK SESSION NOT FOUND
     * THEN FIND TODAY LEAVE
     * ====================================================== */

    if (!doc) {
      const leave = await this.leaveService.findOne({
        userId: ctx?.userId,
        createdAt: {
          $gte: todayStart,
          $lte: todayEnd,
        },
      });

      return {
        statusCode: HttpStatus.OK,
        message: leave
          ? 'Today leave fetched successfully'
          : WORK_SESSION.FETCHED,
        data: leave
          ? {
              type: 'LEAVE',
              leave,
            }
          : null,
      };
    }

    // A leave can be marked after a work session was created. Include it in
    // day status as well, otherwise the app assumes the user is available and
    // shows Quick Actions again.
    const leave = await this.leaveService.findOne({
      userId: ctx?.userId,
      createdAt: {
        $gte: todayStart,
        $lte: todayEnd,
      },
    });

    return {
      statusCode: HttpStatus.OK,
      message: WORK_SESSION.FETCHED,
      data: leave ? { ...doc, type: 'LEAVE', leave } : doc,
    };
  }

  async releaseDeviceLock(workSessionId: string) {
    const ctx = RequestContextStore.getStore();
    const day: any = await this.model
      .findOne({
        workSessionId,
        status: WorkSessionStatus.ACTIVE,
        isDeleted: false,
      } as any)
      .lean();
    if (!day) throw new NotFoundException('Active work day not found');
    await this.model.updateOne(
      { workSessionId },
      {
        $set: {
          deviceLockReleased: true,
          deviceLockReleasedBy: ctx?.userId,
          deviceLockReleasedAt: new Date(),
        },
      },
    );
    // Sign the old device out (its token refresh fails from now on)
    if (day.deviceId) {
      await this.model.db
        .collection('user_devices')
        .updateMany(
          { userId: day.userId, deviceId: day.deviceId },
          { $set: { isActive: false, updatedAt: new Date() } },
        );
    }
    return {
      statusCode: HttpStatus.OK,
      message:
        'Device lock released. The user can now sign in on another device.',
      data: { workSessionId },
    };
  }

  async delete(workSessionId: string) {
    const existing = await this.findOne({ workSessionId });

    if (!existing) throw new NotFoundException(WORK_SESSION.NOT_FOUND);

    await this.softDelete({ workSessionId });

    return {
      statusCode: HttpStatus.OK,
      message: WORK_SESSION.DELETED,
      data: existing,
    };
  }

  private handleDuplicateError(error: any): never {
    if (error?.code === 11000 || error?.code === 11001) {
      const collection = error?.message?.match(/collection: ([^ ]+)/)?.[1];
      const index = error?.message?.match(/index: ([^ ]+)/)?.[1];
      const key = error?.keyValue ? JSON.stringify(error.keyValue) : undefined;
      const source = [collection, index].filter(Boolean).join(' / ');

      throw new ConflictException(
        `Duplicate record${source ? ` in ${source}` : ''}${key ? `: ${key}` : ''}`,
      );
    }
    throw error;
  }
}
