import { escapeRegex } from 'src/core/utils/regex.util';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ConflictException,
  HttpStatus,
} from '@nestjs/common';

import { MongoService } from 'src/core/database/mongo/mongo.service';
import { MongoRepository } from 'src/core/database/mongo/mongo.repository';
import { FilterQuery } from 'src/core/database/mongo/mongo.interface';

import {
  RouteSession,
  RouteSessionSchema,
} from 'src/core/database/mongo/schema/route-session.schema';

import { ROUTE_SESSION } from './route-session.constants';
import { CreateRouteSessionDto } from './dto/create-route-session.dto';
import { UpdateRouteSessionDto } from './dto/update-route-session.dto';
import { RouteSessionQueryDto } from './dto/route-session-query.dto';
import { IdGenerator } from 'src/shared/utils/id-generator.utils';
import { RequestContextStore } from 'src/core/context/request-context';
import { ClientSession } from 'mongoose';
import { RouteSessionStatus } from 'src/shared/enums/route-session.enums';
import { startOfBusinessDay, endOfBusinessDay } from 'src/core/config/timezone';

@Injectable()
export class RouteSessionService extends MongoRepository<RouteSession> {
  constructor(mongo: MongoService) {
    super(mongo.getModel(RouteSession.name, RouteSessionSchema));
  }

  // async create(
  //   payload: CreateRouteSessionDto,
  //   options?: { session?: ClientSession },
  // ) {
  //   try {
  //     return await this.withTransaction(async (session) => {
  //       const ctx = RequestContextStore.getStore();

  //       /* ======================================================
  //        * FILTER (FIXED)
  //        * ====================================================== */

  //       const startOfDay = new Date();
  //       startOfDay.setHours(0, 0, 0, 0);

  //       const endOfDay = new Date();
  //       endOfDay.setHours(23, 59, 59, 999);

  //       const filter: FilterQuery<RouteSession> = {
  //         userId: ctx?.userId,
  //         vanId: ctx?.vanId,
  //         routeId: payload.routeId,
  //         sessionDate: {
  //           $gte: startOfDay,
  //           $lte: endOfDay,
  //         } as any,
  //       };

  //       const existing = await this.findOne(filter, {
  //         session,
  //         includeDeleted: true,
  //       });

  //       /* ======================================================
  //        * DUPLICATE CHECK - Active session exists
  //        * ====================================================== */

  //       console.log(existing, '================ex');
  //       // if (existing && !existing.isDeleted) {
  //       //   throw new ConflictException(ROUTE_SESSION.DUPLICATE);
  //       // }

  //       /* ======================================================
  //        * RESTORE SOFT DELETED - Update status to ACTIVE
  //        * ====================================================== */

  //       if (existing?.isDeleted) {
  //         // Update the existing soft-deleted record
  //         const updatedDoc = await this.updateById(
  //           existing._id.toString(),
  //           {
  //             ...payload,
  //             userId: ctx?.userId,
  //             userName: ctx?.name,
  //             vanId: ctx?.vanId,
  //             vanName: ctx?.vanName,
  //             status: 'ACTIVE',
  //             isDeleted: false,
  //             startTime: new Date(),
  //             // Reset end time if it exists
  //             endTime: null,
  //             // Update session date to today
  //             sessionDate: new Date(),
  //             // Generate new session ID or keep existing? Keeping existing for consistency
  //             // routeSessionId: existing.routeSessionId, // Keep existing
  //           },
  //           { session },
  //         );

  //         return {
  //           statusCode: HttpStatus.OK,
  //           message: ROUTE_SESSION.REOPEN, // Make sure to add this message constant
  //           data: updatedDoc,
  //         };
  //       }

  //       /* ======================================================
  //        * CREATE NEW
  //        * ====================================================== */

  //       const doc = await this.save(
  //         {
  //           routeSessionId: IdGenerator.generate('ROUT', 8),
  //           userId: ctx?.userId,
  //           userName: ctx?.name,
  //           vanId: ctx?.vanId,
  //           vanName: ctx?.vanName,
  //           startTime: new Date(),
  //           status: RouteSessionStatus.ACTIVE,
  //           sessionDate: new Date(),
  //           ...payload,
  //         },
  //         { session },
  //       );

  //       return {
  //         statusCode: HttpStatus.CREATED,
  //         message: ROUTE_SESSION.CREATED,
  //         data: doc,
  //       };
  //     }, options?.session);
  //   } catch (error) {
  //     this.handleDuplicateError(error);
  //   }
  // }

  async create(
    payload: CreateRouteSessionDto,
    options?: { session?: ClientSession },
  ) {
    try {
      return await this.withTransaction(
        async (session) => {
          const ctx = RequestContextStore.getStore();

          const currentActiveRoute = await this.findOne(
            {
              workSessionId: payload.workSessionId,
              userId: ctx?.userId,
              status: RouteSessionStatus.ACTIVE,
            },
            { session },
          );

          if (
            currentActiveRoute &&
            currentActiveRoute.routeId !== payload.routeId
          ) {
            throw new BadRequestException(
              'Route changes require manager approval',
            );
          }

          /* ======================================================
           * COMPLETE OTHER ACTIVE SESSIONS
           * ====================================================== */

          await this.updateMany(
            {
              userId: ctx?.userId,
              vanId: ctx?.vanId,
              status: RouteSessionStatus.ACTIVE,
            },

            {
              $set: {
                status: RouteSessionStatus.COMPLETED,
                endTime: new Date(),
              },
            },

            { session },
          );

          /* ======================================================
           * FILTER
           * ====================================================== */

          const startOfDay = new Date();

          startOfDay.setTime(startOfBusinessDay(startOfDay).getTime());

          const endOfDay = new Date();

          endOfDay.setTime(endOfBusinessDay(endOfDay).getTime());

          const filter: FilterQuery<RouteSession> = {
            userId: ctx?.userId,

            vanId: ctx?.vanId,

            routeId: payload.routeId,

            sessionDate: {
              $gte: startOfDay,
            },
          };

          const existing = await this.findOne(filter, {
            session,
            includeDeleted: true,
          });

          /* ======================================================
           * IF SESSION EXISTS -> REOPEN / ACTIVATE
           * ====================================================== */

          if (existing) {
            await this.updateById(
              existing._id.toString(),

              {
                ...payload,

                userId: ctx?.userId,
                userName: ctx?.name,

                vanId: ctx?.vanId,
                vanName: ctx?.vanName,

                status: RouteSessionStatus.ACTIVE,

                isDeleted: false,

                startTime: new Date(),

                endTime: null,

                sessionDate: new Date(),
              },

              { session },
            );

            return {
              statusCode: HttpStatus.OK,

              message: ROUTE_SESSION.REOPEN,

              data: existing,
            };
          }

          /* ======================================================
           * CREATE NEW SESSION
           * ====================================================== */

          const doc = await this.save(
            {
              routeSessionId: IdGenerator.generate('ROUT', 8),

              userId: ctx?.userId,
              userName: ctx?.name,

              startTime: new Date(),

              status: RouteSessionStatus.ACTIVE,

              sessionDate: new Date(),

              ...payload,
            },

            { session },
          );

          return {
            statusCode: HttpStatus.CREATED,

            message: ROUTE_SESSION.CREATED,

            data: doc,
          };
        },

        options?.session,
      );
    } catch (error) {
      this.handleDuplicateError(error);
    }
  }

  async activateApprovedRoute(
    payload: CreateRouteSessionDto,
    user: { userId: string; userName?: string },
    options?: { session?: ClientSession },
  ) {
    return this.withTransaction(async (session) => {
      await this.updateMany(
        {
          workSessionId: payload.workSessionId,
          userId: user.userId,
          status: RouteSessionStatus.ACTIVE,
        },
        {
          $set: {
            status: RouteSessionStatus.COMPLETED,
            isActive: false,
            endTime: new Date(),
          },
        },
        { session },
      );

      const existing = await this.findOne(
        {
          workSessionId: payload.workSessionId,
          userId: user.userId,
          routeId: payload.routeId,
        },
        { session, includeDeleted: true },
      );

      if (existing) {
        await this.updateById(
          existing._id.toString(),
          {
            ...payload,
            userId: user.userId,
            userName: user.userName,
            status: RouteSessionStatus.ACTIVE,
            isActive: true,
            isDeleted: false,
            startTime: new Date(),
            endTime: null,
            sessionDate: new Date(),
          },
          { session },
        );

        return {
          statusCode: HttpStatus.OK,
          message: ROUTE_SESSION.REOPEN,
          data: {
            ...existing.toObject(),
            ...payload,
            status: RouteSessionStatus.ACTIVE,
            isActive: true,
            startTime: new Date(),
            endTime: null,
          },
        };
      }

      const routeSession = await this.save(
        {
          routeSessionId: IdGenerator.generate('ROUT', 8),
          userId: user.userId,
          userName: user.userName,
          startTime: new Date(),
          status: RouteSessionStatus.ACTIVE,
          isActive: true,
          sessionDate: new Date(),
          ...payload,
        },
        { session },
      );

      return {
        statusCode: HttpStatus.CREATED,
        message: ROUTE_SESSION.CREATED,
        data: routeSession,
      };
    }, options?.session);
  }

  async findAll(query: RouteSessionQueryDto) {
    const { searchText, status, page = 1, limit = 20 } = query;

    const filter: FilterQuery<RouteSession> = {};

    if (status) filter.status = status;

    if (searchText) {
      const regex = new RegExp(escapeRegex(searchText), 'i');
      filter.$or = [{ routeSessionId: regex }];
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
      message: ROUTE_SESSION.FETCHED,
      data: result.items,
      meta: result.meta,
    };
  }

  async findByRouteSessionId(routeSessionId: string) {
    const data = await this.model.aggregate([
      // 1️⃣ Match route session
      {
        $match: { routeSessionId },
      },

      // 2️⃣ Get Route
      {
        $lookup: {
          from: 'route_master',
          localField: 'routeId',
          foreignField: 'routeId',
          as: 'route',
        },
      },
      { $unwind: '$route' },

      // 3️⃣ Get Route-Customer Mapping
      {
        $lookup: {
          from: 'route_customer_mappings',
          localField: 'routeId',
          foreignField: 'routeId',
          as: 'mappings',
        },
      },

      // 4️⃣ Get Shop Visits (NEW 🔥)
      {
        $lookup: {
          from: 'shop_visits',
          let: { routeSessionId: '$routeSessionId' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $eq: ['$routeSessionId', '$$routeSessionId'],
                },
              },
            },
          ],
          as: 'visits',
        },
      },

      // 5️⃣ Get Customers
      {
        $lookup: {
          from: 'customer_master',
          localField: 'mappings.customerId',
          foreignField: 'customerId',
          as: 'customers',
        },
      },

      // 6️⃣ Merge sequence + visit info
      {
        $addFields: {
          customers: {
            $map: {
              input: '$customers',
              as: 'cust',
              in: {
                $let: {
                  vars: {
                    mapping: {
                      $arrayElemAt: [
                        {
                          $filter: {
                            input: '$mappings',
                            as: 'm',
                            cond: {
                              $eq: ['$$m.customerId', '$$cust.customerId'],
                            },
                          },
                        },
                        0,
                      ],
                    },
                    visit: {
                      $arrayElemAt: [
                        {
                          $filter: {
                            input: '$visits',
                            as: 'v',
                            cond: {
                              $eq: ['$$v.customerId', '$$cust.customerId'],
                            },
                          },
                        },
                        0,
                      ],
                    },
                  },
                  in: {
                    $mergeObjects: [
                      '$$cust',
                      {
                        sequence: '$$mapping.sequence',
                        isVisited: {
                          $cond: [
                            {
                              $and: [
                                { $ifNull: ['$$visit', false] },
                                { $eq: ['$$visit.status', 'COMPLETED'] },
                              ],
                            },
                            true,
                            false,
                          ],
                        },
                        visitStatus: '$$visit.status',
                        visitedAt: '$$visit.visitedAt',
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },

      // 7️⃣ Sort customers by sequence
      {
        $addFields: {
          customers: {
            $sortArray: {
              input: '$customers',
              sortBy: { sequence: 1 },
            },
          },
        },
      },

      // 8️⃣ Optional cleanup (remove heavy arrays)
      {
        $project: {
          mappings: 0,
          visits: 0,
        },
      },
    ]);

    if (!data.length) {
      throw new NotFoundException(ROUTE_SESSION.NOT_FOUND);
    }

    return {
      statusCode: HttpStatus.OK,
      message: ROUTE_SESSION.FETCHED,
      data: data[0],
    };
  }

  async update(
    routeSessionId: string,
    dto: UpdateRouteSessionDto,
    session?: ClientSession,
  ) {
    try {
      return await this.withTransaction(async (session) => {
        const doc = await this.updateOne({ routeSessionId }, dto, {
          session,
          new: true,
        });

        if (!doc) throw new NotFoundException(ROUTE_SESSION.NOT_FOUND);

        return {
          statusCode: HttpStatus.OK,
          message: ROUTE_SESSION.UPDATED,
          data: doc,
        };
      }, session);
    } catch (error) {
      this.handleDuplicateError(error);
    }
  }

  async delete(routeSessionId: string) {
    const existing = await this.findOne({ routeSessionId });

    if (!existing) throw new NotFoundException(ROUTE_SESSION.NOT_FOUND);

    await this.softDelete({ routeSessionId });

    return {
      statusCode: HttpStatus.OK,
      message: ROUTE_SESSION.DELETED,
      data: existing,
    };
  }

  async markCompleted(
    workSessionId: string,
    dto: UpdateRouteSessionDto,
    session?: ClientSession,
  ) {
    try {
      return await this.withTransaction(async (session) => {
        const doc = await this.updateOne(
          { workSessionId, status: RouteSessionStatus.ACTIVE },
          dto,
          {
            session,
            new: true,
          },
        );

        if (!doc) throw new NotFoundException(ROUTE_SESSION.NOT_FOUND);

        return {
          statusCode: HttpStatus.OK,
          message: ROUTE_SESSION.UPDATED,
          data: doc,
        };
      }, session);
    } catch (error) {
      this.handleDuplicateError(error);
    }
  }

  private handleDuplicateError(error: any): never {
    if (error?.code === 11000 || error?.code === 11001) {
      throw new ConflictException(ROUTE_SESSION.DUPLICATE);
    }
    throw error;
  }
}
