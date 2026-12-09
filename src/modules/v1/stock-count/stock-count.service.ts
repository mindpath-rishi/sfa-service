import { assertNotOnActiveDay } from 'src/core/database/mongo/active-day.guard';
import { escapeRegex } from 'src/core/utils/regex.util';
import {
  Injectable,
  NotFoundException,
  ConflictException,
  HttpStatus,
} from '@nestjs/common';

import { MongoService } from 'src/core/database/mongo/mongo.service';
import { MongoRepository } from 'src/core/database/mongo/mongo.repository';
import { FilterQuery } from 'src/core/database/mongo/mongo.interface';

import {
  StockCount,
  StockCountSchema,
} from 'src/core/database/mongo/schema/stock-count.schema';

import { STOCK_COUNT } from './stock-count.constants';
import { CreateStockCountDto } from './dto/create-stock-count.dto';
import { UpdateStockCountDto } from './dto/update-stock-count.dto';
import { StockCountQueryDto } from './dto/stock-count-query.dto';
import { IdGenerator } from 'src/shared/utils/id-generator.utils';
import { StockCountStatus } from 'src/shared/enums/stock-count.enums';

@Injectable()
export class StockCountService extends MongoRepository<StockCount> {
  constructor(mongo: MongoService) {
    super(mongo.getModel(StockCount.name, StockCountSchema));
  }

  async create(payload: CreateStockCountDto) {
    try {
      return await this.withTransaction(async (session) => {
        const { vanId, date } = payload;

        // Day-started lock: counts for a van on its day come from day start/end.
        await assertNotOnActiveDay(
          this.model.db,
          { vanIds: [vanId] },
          `create a stock count for van ${vanId}`,
          session,
        );
        const filter: FilterQuery<StockCount> = {
          vanId,
          date,
        };

        const existing = await this.findOne(filter, {
          session,
          includeDeleted: true,
        });

        if (existing && !existing.isDeleted) {
          throw new ConflictException(STOCK_COUNT.DUPLICATE);
        }

        if (existing?.isDeleted) {
          await this.updateById(
            existing._id.toString(),
            {
              ...payload,
              status: StockCountStatus.DRAFT,
              isDeleted: false,
            },
            { session },
          );

          return {
            statusCode: HttpStatus.OK,
            message: STOCK_COUNT.CREATED,
            data: { stockCountId: existing.stockCountId },
          };
        }

        const doc = await this.save(
          {
            stockCountId: IdGenerator.generate('STOC', 8),
            ...payload,
          },
          { session },
        );

        return {
          statusCode: HttpStatus.CREATED,
          message: STOCK_COUNT.CREATED,
          data: doc,
        };
      });
    } catch (error) {
      this.handleDuplicateError(error);
    }
  }

  async findAll(query: StockCountQueryDto) {
    const { searchText, status, page = 1, limit = 20 } = query;

    const match: any = {};

    if (status) match.status = status;

    if (searchText) {
      const regex = new RegExp(escapeRegex(searchText), 'i');
      match.$or = [{ stockCountId: regex }];
    }

    // Page first (index-backed), then join vans/employees for the page only.
    const enrich: any[] = [
      // 🔹 Join Vans
      {
        $lookup: {
          from: 'vans',
          localField: 'vanId',
          foreignField: 'vanId',
          as: 'van',
        },
      },
      { $unwind: { path: '$van', preserveNullAndEmptyArrays: true } },

      // 🔹 Join Employees
      {
        $lookup: {
          from: 'employees', // or 'employees' based on your collection
          localField: 'employeeId',
          foreignField: 'employeeId',
          as: 'employee',
        },
      },
      { $unwind: { path: '$employee', preserveNullAndEmptyArrays: true } },

      // 🔹 Add Required Fields
      {
        $addFields: {
          vanName: '$van.name',
          vanNumber: '$van.vanNumber',
          employeeName: '$employee.name',
        },
      },
    ];

    const result = await this.aggregatePage(match, {
      page,
      limit,
      sort: { createdAt: -1 },
      cursor: query.cursor,
      enrich,
    });

    const items = result.items;
    const total = result.meta.total;

    return {
      statusCode: HttpStatus.OK,
      message: STOCK_COUNT.FETCHED,
      data: items,
      meta: { ...result.meta, total },
    };
  }

  async findByStockCountId(stockCountId: string) {
    const doc = await this.findOne({ stockCountId }, { lean: true });

    if (!doc) throw new NotFoundException(STOCK_COUNT.NOT_FOUND);

    return {
      statusCode: HttpStatus.OK,
      message: STOCK_COUNT.FETCHED,
      data: doc,
    };
  }

  async update(stockCountId: string, dto: UpdateStockCountDto) {
    try {
      return await this.withTransaction(async (session) => {
        const current = await this.findOne(
          { stockCountId },
          { session, lean: true },
        );
        if (current) {
          await assertNotOnActiveDay(
            this.model.db,
            { vanIds: [current.vanId] },
            `edit stock count ${stockCountId}`,
            session,
          );
        }

        const doc = await this.updateOne({ stockCountId }, dto, {
          session,
          new: true,
        });

        if (!doc) throw new NotFoundException(STOCK_COUNT.NOT_FOUND);

        return {
          statusCode: HttpStatus.OK,
          message: STOCK_COUNT.UPDATED,
          data: doc,
        };
      });
    } catch (error) {
      this.handleDuplicateError(error);
    }
  }

  async delete(stockCountId: string) {
    const existing = await this.findOne({ stockCountId });
    if (!existing) throw new NotFoundException(STOCK_COUNT.NOT_FOUND);

    await assertNotOnActiveDay(
      this.model.db,
      { vanIds: [existing.vanId] },
      `delete stock count ${stockCountId}`,
    );

    await this.softDelete({ stockCountId });

    return {
      statusCode: HttpStatus.OK,
      message: STOCK_COUNT.DELETED,
      data: existing,
    };
  }

  private handleDuplicateError(error: any): never {
    if (error?.code === 11000 || error?.code === 11001) {
      throw new ConflictException(STOCK_COUNT.DUPLICATE);
    }
    throw error;
  }
}
