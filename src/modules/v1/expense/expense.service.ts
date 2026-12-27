import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';

import { HydratedDocument, Model, Types } from 'mongoose';

import { MongoService } from 'src/core/database/mongo/mongo.service';
import { MongoRepository } from 'src/core/database/mongo/mongo.repository';
import { FilterQuery } from 'src/core/database/mongo/mongo.interface';
import { RequestContextStore } from 'src/core/context/request-context';
import { isBackOfficeUser } from 'src/core/guards/back-office-only.guard';
import { NotificationPlatform } from 'src/shared/enums/notification.enums';
import { NotificationService } from '../notification/notification.service';

import {
  Expense,
  ExpenseSchema,
} from 'src/core/database/mongo/schema/expense.schema';
import {
  ExpenseRate,
  ExpenseRateSchema,
  WithdrawalCharge,
  WithdrawalChargeSchema,
} from 'src/core/database/mongo/schema/expense-config.schema';
import {
  Employee,
  EmployeeSchema,
} from 'src/core/database/mongo/schema/employee.schema';
import {
  WorkSession,
  WorkSessionSchema,
} from 'src/core/database/mongo/schema/work-session.schema';
import {
  RouteSession,
  RouteSessionSchema,
} from 'src/core/database/mongo/schema/route-session.schema';
import {
  Activity,
  ActivitySchema,
} from 'src/core/database/mongo/schema/activity.schema';

import {
  EXPENSE_OPTION_BY_TAG,
  ExpenseStatus,
  ExpenseTag,
  WithdrawalChargeType,
} from 'src/shared/enums/expense.enums';
import { IdGenerator } from 'src/shared/utils/id-generator.utils';

import {
  AppActivityDay,
  AppActivityDaySchema,
} from 'src/core/database/mongo/schema/app-activity-day.schema';
import { EXPENSE } from './expense.constants';
import {
  AssignEmployeeRateDto,
  CreateExpenseRateDto,
  EmployeeRateQueryDto,
  ExpenseCycleDto,
  ExpenseDecisionDto,
  ExpenseQueryDto,
  ReplaceWithdrawalChargesDto,
  UpdateExpenseRateDto,
  UpdateExpenseStatusDto,
} from './dto/expense.dto';
import { startOfBusinessDay, endOfBusinessDay } from 'src/core/config/timezone';

const DAY_MS = 24 * 60 * 60 * 1000;

const ALLOWED_TRANSITIONS: Record<ExpenseStatus, ExpenseStatus[]> = {
  [ExpenseStatus.PENDING]: [ExpenseStatus.APPROVED, ExpenseStatus.REJECTED],
  [ExpenseStatus.APPROVED]: [ExpenseStatus.SYNCED_TO_ERP],
  [ExpenseStatus.REJECTED]: [],
  [ExpenseStatus.SYNCED_TO_ERP]: [],
};

/* ======================================================
 * DATE HELPERS (server local time)
 * ====================================================== */

const startOfDay = (d: Date) => {
  const x = new Date(d);
  x.setTime(startOfBusinessDay(x).getTime());
  return x;
};

const endOfDay = (d: Date) => {
  const x = new Date(d);
  x.setTime(endOfBusinessDay(x).getTime());
  return x;
};

const addDays = (d: Date, days: number) => {
  const x = new Date(d);
  x.setDate(x.getDate() + days);
  return x;
};

/** Activity name that marks retailing (field work) */
const RETAILING_ACTIVITY = 'Retailing';

const dayKey = (d: Date) =>
  `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/** Calendar days between two dates, inclusive */
const inclusiveDays = (from: Date, to: Date) =>
  Math.round((startOfDay(to).getTime() - startOfDay(from).getTime()) / DAY_MS) +
  1;

/** Monday of the week containing d (a Sunday belongs to the week before) */
const mondayOf = (d: Date) => {
  const x = startOfDay(d);
  return addDays(x, -((x.getDay() + 6) % 7));
};

/** YYYY-MM-DD → local midnight (Date parses it as UTC otherwise) */
const parseLocalDate = (value: string) => {
  const [y, m, d] = value.split('-').map(Number);
  const x = new Date(y, m - 1, d);
  return x.getFullYear() === y && x.getMonth() === m - 1 && x.getDate() === d
    ? x
    : null;
};

const pad2 = (n: number) => String(n).padStart(2, '0');
const monthKey = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
const dateKey = (d: Date) => `${monthKey(d)}-${pad2(d.getDate())}`;

/** Roles whose attendance needs a work session AND a Retailing activity */
const SALESMAN_ROLES = new Set(['SALESMAN', 'SALES', 'SALES_EXECUTIVE']);
const isSalesmanRole = (...roles: unknown[]) =>
  roles.some((r) =>
    SALESMAN_ROLES.has(
      String(r ?? '')
        .trim()
        .toUpperCase(),
    ),
  );

const NOTIFY_PLATFORMS = [
  NotificationPlatform.ANDROID,
  NotificationPlatform.IOS,
  NotificationPlatform.WEB,
];

/** Cycles open for a request: the current week and the 3 before it */
const OPEN_CYCLES = 4;

/** Days in one cycle: Monday → Saturday */
const CYCLE_LENGTH = 6;

/** Monday of the oldest cycle still open for a request */
const earliestOpenWeek = (today: Date) =>
  addDays(mondayOf(today), -7 * (OPEN_CYCLES - 1));

const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** "Week 1 · Dec 2026" — a cycle belongs to the month of its Monday */
const cycleLabel = (monday: Date) =>
  `Week ${Math.floor((monday.getDate() - 1) / 7) + 1} · ${MONTH_NAMES[monday.getMonth()]} ${monday.getFullYear()}`;

/**
 * First cycle an employee can claim: the week they were created in, unless
 * its Monday falls in the previous month (then the next Monday), so no
 * month before the creation month is ever offered.
 */
const firstCycleStart = (createdAt?: Date | string) => {
  if (!createdAt) return null;
  const created = new Date(createdAt);
  const monday = mondayOf(created);
  return monday.getMonth() === created.getMonth() ? monday : addDays(monday, 7);
};

/** Month + week number of the cycle starting on this Monday */
const cycleOf = (weekStart: Date) => ({
  cycleMonth: monthKey(weekStart),
  cycleWeek: Math.floor((weekStart.getDate() - 1) / 7) + 1,
});

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Legacy employees may still carry a UPC / LOCAL tag from the fixed-tag version */
type EmployeeWithTag = Employee & { expenseTag?: string };

const LEGACY_RATE_NAME: Record<ExpenseTag, string> = {
  [ExpenseTag.UPC]: 'UPC',
  [ExpenseTag.LOCAL]: 'Local',
};

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** "Unmapped" filter value for the employee mapping list */
const NO_RATE = 'NONE';

@Injectable()
export class ExpenseService
  extends MongoRepository<Expense>
  implements OnModuleInit
{
  private readonly logger = new Logger(ExpenseService.name);
  private readonly rateModel: Model<HydratedDocument<ExpenseRate>>;
  private readonly chargeModel: Model<HydratedDocument<WithdrawalCharge>>;
  private readonly employeeModel: Model<HydratedDocument<Employee>>;
  private readonly workSessionModel: Model<HydratedDocument<WorkSession>>;
  private readonly activityDayModel: Model<HydratedDocument<AppActivityDay>>;
  private readonly routeSessionModel: Model<HydratedDocument<RouteSession>>;
  private readonly activityModel: Model<HydratedDocument<Activity>>;

  constructor(
    mongo: MongoService,
    private readonly notificationService: NotificationService,
  ) {
    super(mongo.getModel<Expense>(Expense.name, ExpenseSchema));
    this.rateModel = mongo.getModel<ExpenseRate>(
      ExpenseRate.name,
      ExpenseRateSchema,
    );
    this.chargeModel = mongo.getModel<WithdrawalCharge>(
      WithdrawalCharge.name,
      WithdrawalChargeSchema,
    );
    this.employeeModel = mongo.getModel<Employee>(
      Employee.name,
      EmployeeSchema,
    );
    this.workSessionModel = mongo.getModel<WorkSession>(
      WorkSession.name,
      WorkSessionSchema,
    );
    this.activityDayModel = mongo.getModel<AppActivityDay>(
      AppActivityDay.name,
      AppActivityDaySchema,
    );
    this.routeSessionModel = mongo.getModel<RouteSession>(
      RouteSession.name,
      RouteSessionSchema,
    );
    this.activityModel = mongo.getModel<Activity>(
      Activity.name,
      ActivitySchema,
    );
  }

  /* ======================================================
   * REQUEST (APP)
   * ====================================================== */

  /** Prefill for the request form — computes everything without saving */
  async preview(dto: ExpenseCycleDto = {}) {
    this.assertFieldUser();
    const data = await this.buildRequest(this.currentUserId(), dto.weekStart);
    return { statusCode: HttpStatus.OK, message: EXPENSE.PREVIEW, data };
  }

  async create(dto: ExpenseCycleDto = {}) {
    this.assertFieldUser();
    const userId = this.currentUserId();
    const data = await this.buildRequest(userId, dto.weekStart);

    const existing = await this.findOne(
      {
        userId,
        weekStart: data.weekStart,
        status: { $ne: ExpenseStatus.REJECTED },
      },
      { lean: true },
    );
    if (existing) throw new ConflictException(EXPENSE.DUPLICATE);

    const doc = await this.save({
      expenseId: IdGenerator.generate('Expense', 8),
      ...data,
      status: ExpenseStatus.PENDING,
    });
    await this.notifyCreated(doc);

    return {
      statusCode: HttpStatus.CREATED,
      message: EXPENSE.CREATED,
      data: doc,
    };
  }

  /**
   * The last 4 cycles (current week + 3 before) the caller can still raise:
   * without a pending / approved / paid request (rejected ones reopen), not
   * before the employee was created, and after the latest raised cycle, so
   * absences always adjust forward. Newest first.
   */
  async getCycles() {
    this.assertFieldUser();
    const userId = this.currentUserId();
    const today = startOfDay(new Date());

    const [latestDoc, employee] = await Promise.all([
      this.latestRaised(userId),
      this.employeeModel
        .findOne({ employeeId: userId, isDeleted: { $ne: true } })
        .lean<Employee & { createdAt?: Date }>(),
    ]);
    const first = firstCycleStart(employee?.createdAt);
    const latest = latestDoc ? startOfDay(new Date(latestDoc.weekStart)) : null;

    const current = mondayOf(today);
    const open = Array.from({ length: OPEN_CYCLES }, (_, i) =>
      addDays(current, -7 * i),
    ).filter(
      (monday) => (!first || monday >= first) && (!latest || monday > latest),
    );

    const taken = open.length
      ? await this.findLean(
          {
            userId,
            weekStart: { $in: open },
            status: { $ne: ExpenseStatus.REJECTED },
          },
          { lean: true },
        )
      : [];
    const takenKeys = new Set(
      taken.map((e) => dateKey(new Date(e.weekStart!))),
    );

    const cycles = open
      .filter((monday) => !takenKeys.has(dateKey(monday)))
      .map((monday) => ({
        ...cycleOf(monday),
        label: cycleLabel(monday),
        weekStart: dateKey(monday),
        weekEnd: dateKey(addDays(monday, CYCLE_LENGTH - 1)),
        isCurrent: monday.getTime() === current.getTime(),
      }));

    return {
      statusCode: HttpStatus.OK,
      message: EXPENSE.CYCLES_FETCHED,
      data: {
        cycles,
        // Lets the app explain why earlier cycles are not offered
        latestRaised:
          latestDoc && latest
            ? {
                expenseId: latestDoc.expenseId,
                status: latestDoc.status,
                weekStart: dateKey(latest),
                label: cycleLabel(latest),
              }
            : null,
      },
    };
  }

  async findMine(query: ExpenseQueryDto) {
    return this.findAll({ ...query, userId: this.currentUserId() });
  }

  /** Detail of a request owned by the caller (404 for anyone else's) */
  async findMineById(expenseId: string) {
    const doc = await this.findOne(
      { expenseId, userId: this.currentUserId() },
      { lean: true },
    );
    if (!doc) throw new NotFoundException(EXPENSE.NOT_FOUND);
    const [data] = await this.withEmployeeMobile([doc]);
    return { statusCode: HttpStatus.OK, message: EXPENSE.FETCHED, data };
  }

  /* ======================================================
   * MANAGER (APP) — requests of employees reporting to the caller
   * ====================================================== */

  async findTeam(query: ExpenseQueryDto) {
    const memberIds = await this.teamMemberIds(this.currentUserId());
    if (query.userId && !memberIds.includes(query.userId)) {
      return {
        statusCode: HttpStatus.OK,
        message: EXPENSE.FETCHED,
        data: [],
        meta: { total: 0, page: query.page ?? 1, limit: query.limit ?? 20 },
      };
    }

    const { page = 1, limit = 20 } = query;
    const filter = this.buildFilter(query);
    if (!query.userId) filter.userId = { $in: memberIds };

    const result = await this.paginate(filter, {
      page,
      limit,
      sort: { requestedDate: -1 },
      lean: true,
    });
    return {
      statusCode: HttpStatus.OK,
      message: EXPENSE.FETCHED,
      data: await this.withEmployeeMobile(result.items as any[]),
      meta: result.meta,
    };
  }

  async findTeamById(expenseId: string) {
    const doc = await this.getTeamExpense(expenseId);
    const [data] = await this.withEmployeeMobile([doc as any]);
    return { statusCode: HttpStatus.OK, message: EXPENSE.FETCHED, data };
  }

  async approveTeam(expenseId: string, dto: ExpenseDecisionDto) {
    const existing = await this.getTeamExpense(expenseId);
    const data = await this.applyStatus(
      existing,
      ExpenseStatus.APPROVED,
      dto.remarks?.trim() || undefined,
    );
    return { statusCode: HttpStatus.OK, message: EXPENSE.APPROVED, data };
  }

  async rejectTeam(expenseId: string, dto: ExpenseDecisionDto) {
    const remarks = dto.remarks?.trim() || undefined;
    const existing = await this.getTeamExpense(expenseId);
    const data = await this.applyStatus(
      existing,
      ExpenseStatus.REJECTED,
      remarks,
    );
    return { statusCode: HttpStatus.OK, message: EXPENSE.REJECTED, data };
  }

  /** Employees with the manager anywhere above them in the hierarchy */
  private async teamMemberIds(managerId: string) {
    const members = await this.employeeModel
      .find(
        { hierarchyPath: managerId, isDeleted: { $ne: true } },
        { employeeId: 1 },
      )
      .lean<Pick<Employee, 'employeeId'>[]>();
    return members.map((m) => m.employeeId);
  }

  /** Expense of a team member (404 if missing, 403 if not the caller's team) */
  /**
   * Requests created before the mobile number was stored (or for an employee
   * whose number was added later) show the employee's current number instead.
   */
  private async withEmployeeMobile<
    T extends { userId?: string; mobile?: string },
  >(docs: T[]): Promise<T[]> {
    const missing = [
      ...new Set(
        docs
          .filter((doc) => !doc.mobile && doc.userId)
          .map((doc) => doc.userId!),
      ),
    ];
    if (!missing.length) return docs;

    const employees = await this.employeeModel
      .find({ employeeId: { $in: missing } })
      .select('employeeId mobile')
      .lean();
    const mobileById = new Map(
      employees.map((employee: any) => [employee.employeeId, employee.mobile]),
    );
    return docs.map((doc) =>
      doc.mobile || !doc.userId || !mobileById.get(doc.userId)
        ? doc
        : { ...doc, mobile: mobileById.get(doc.userId) },
    );
  }

  private async getTeamExpense(expenseId: string) {
    const doc = await this.findOne({ expenseId }, { lean: true });
    if (!doc) throw new NotFoundException(EXPENSE.NOT_FOUND);

    const managerId = this.currentUserId();
    const isTeam = await this.employeeModel.exists({
      employeeId: doc.userId,
      hierarchyPath: managerId,
      isDeleted: { $ne: true },
    });
    if (!isTeam || doc.userId === managerId) {
      throw new ForbiddenException(EXPENSE.NOT_YOUR_TEAM);
    }
    return doc;
  }

  /* ======================================================
   * ADMIN
   * ====================================================== */

  async findAll(query: ExpenseQueryDto) {
    const { page = 1, limit = 20 } = query;
    const result = await this.paginate(this.buildFilter(query), {
      page,
      limit,
      sort: { requestedDate: -1 },
      lean: true,
    });

    return {
      statusCode: HttpStatus.OK,
      message: EXPENSE.FETCHED,
      data: await this.withEmployeeMobile(result.items as any[]),
      meta: result.meta,
    };
  }

  async findByExpenseId(expenseId: string) {
    const doc = await this.findOne({ expenseId }, { lean: true });
    if (!doc) throw new NotFoundException(EXPENSE.NOT_FOUND);
    const [data] = await this.withEmployeeMobile([doc as any]);
    return { statusCode: HttpStatus.OK, message: EXPENSE.FETCHED, data };
  }

  async updateStatus(expenseId: string, dto: UpdateExpenseStatusDto) {
    const existing = await this.findOne({ expenseId }, { lean: true });
    if (!existing) throw new NotFoundException(EXPENSE.NOT_FOUND);
    const doc = await this.applyStatus(existing, dto.status, dto.remarks);
    return { statusCode: HttpStatus.OK, message: EXPENSE.UPDATED, data: doc };
  }

  /** Validates the transition and records it (with history) */
  private async applyStatus(
    existing: Expense,
    status: ExpenseStatus,
    remarks?: string,
  ) {
    if (!ALLOWED_TRANSITIONS[existing.status]?.includes(status)) {
      throw new BadRequestException(
        `${EXPENSE.INVALID_STATUS_CHANGE}: ${existing.status} → ${status}`,
      );
    }

    // A later request already deducted this cycle's absences: rejecting it
    // now would leave that deduction against days never paid.
    if (status === ExpenseStatus.REJECTED) {
      const dependent = await this.findOne(
        {
          previousExpenseId: existing.expenseId,
          status: { $ne: ExpenseStatus.REJECTED },
        },
        { lean: true },
      );
      if (dependent) {
        throw new BadRequestException(
          `${EXPENSE.REJECT_ADJUSTED}: ${dependent.expenseId}`,
        );
      }
    }

    const now = new Date();
    const actionBy = RequestContextStore.getStore()?.userId;
    const actionByName = await this.actorName(actionBy);
    const update: Partial<Expense> = {
      status,
      actionBy,
      actionByName,
      actionAt: now,
      actionRemarks: remarks,
    };
    if (status === ExpenseStatus.SYNCED_TO_ERP) update.erpSyncedAt = now;

    // Legacy requests have no history yet: keep their earlier action too
    const history = existing.statusHistory?.length
      ? []
      : existing.actionAt
        ? [
            {
              status: existing.status,
              by: existing.actionBy,
              byName: existing.actionByName,
              at: existing.actionAt,
              remarks: existing.actionRemarks,
            },
          ]
        : [];
    history.push({
      status,
      by: actionBy,
      byName: actionByName,
      at: now,
      remarks,
    });

    // Status in the filter: a concurrent decision makes this a no-op
    const updated = await this.updateOne(
      { expenseId: existing.expenseId, status: existing.status },
      { $set: update, $push: { statusHistory: { $each: history } } },
    );
    if (!updated) throw new ConflictException(EXPENSE.INVALID_STATUS_CHANGE);
    const doc = await this.findOne(
      { expenseId: existing.expenseId },
      { lean: true },
    );
    if (
      doc &&
      (status === ExpenseStatus.APPROVED || status === ExpenseStatus.REJECTED)
    ) {
      await this.notifyDecision(doc);
    }
    return doc;
  }

  /* ======================================================
   * NOTIFICATIONS (failures are logged, never block the action)
   * ====================================================== */

  /** New request → the employee's two closest superiors and every admin */
  private async notifyCreated(expense: Expense) {
    try {
      const [employee, adminIds] = await Promise.all([
        this.employeeModel
          .findOne({ employeeId: expense.userId }, { hierarchyPath: 1 })
          .lean<Pick<Employee, 'hierarchyPath'>>(),
        this.adminIds(),
      ]);
      const managerIds = (employee?.hierarchyPath ?? [])
        .filter(Boolean)
        .slice(-2);
      const recipients = [...new Set([...managerIds, ...adminIds])].filter(
        (id) => id !== expense.userId,
      );
      const amount = Number(expense.totalAmount).toFixed(2);
      const cycle = cycleLabel(new Date(expense.weekStart));
      await Promise.all(
        recipients.map((recipientId) =>
          this.notificationService.create({
            recipientId,
            title: 'Expense Approval Required',
            body: `${expense.employeeName} raised an expense of ${amount} for ${cycle}.`,
            category: 'expense',
            platforms: NOTIFY_PLATFORMS,
            data: {
              category: 'expense',
              action: 'APPROVAL_REQUIRED',
              status: expense.status,
              expenseId: expense.expenseId,
              employeeId: expense.userId,
              route: `/expense/${expense.expenseId}?team=1`,
            },
          }),
        ),
      );
    } catch (error) {
      this.logger.warn(
        `Expense ${expense.expenseId} created notification failed: ${String(error)}`,
      );
    }
  }

  /** Approved / rejected → the employee who raised it */
  private async notifyDecision(expense: Expense) {
    try {
      const approved = expense.status === ExpenseStatus.APPROVED;
      const cycle = cycleLabel(new Date(expense.weekStart));
      const by = expense.actionByName ? ` by ${expense.actionByName}` : '';
      const remark = expense.actionRemarks
        ? ` Remark: ${expense.actionRemarks}`
        : '';
      await this.notificationService.create({
        recipientId: expense.userId,
        title: approved ? 'Expense Approved' : 'Expense Rejected',
        body: `Your expense for ${cycle} was ${approved ? 'approved' : 'rejected'}${by}.${remark}`,
        category: 'expense',
        platforms: NOTIFY_PLATFORMS,
        data: {
          category: 'expense',
          action: expense.status,
          status: expense.status,
          expenseId: expense.expenseId,
          route: `/expense/${expense.expenseId}`,
        },
      });
    } catch (error) {
      this.logger.warn(
        `Expense ${expense.expenseId} decision notification failed: ${String(error)}`,
      );
    }
  }

  /** Employees holding an ADMIN / SUPER_ADMIN position */
  private async adminIds(): Promise<string[]> {
    const db = this.employeeModel.db;
    const [roles, positions] = await Promise.all([
      db
        .collection('roles')
        .find(
          { isDeleted: { $ne: true } },
          { projection: { roleId: 1, name: 1 } },
        )
        .toArray(),
      db
        .collection('position_master')
        .find(
          {
            employeeId: { $exists: true, $ne: null },
            status: 'ACTIVE',
            isDeleted: { $ne: true },
          },
          { projection: { employeeId: 1, roleId: 1 } },
        )
        .toArray(),
    ]);
    const roleName = new Map(roles.map((r) => [String(r.roleId), r.name]));
    return [
      ...new Set(
        positions
          .filter((p) =>
            isBackOfficeUser(roleName.get(String(p.roleId)), p.roleId),
          )
          .map((p) => String(p.employeeId)),
      ),
    ];
  }

  /** Name for the audit trail: token name, else the employee record */
  private async actorName(userId?: string) {
    const fromToken = RequestContextStore.getStore()?.name;
    if (fromToken) return fromToken;
    if (!userId) return undefined;
    const employee = await this.employeeModel
      .findOne({ employeeId: userId }, { name: 1 })
      .lean<Pick<Employee, 'name'>>();
    return employee?.name;
  }

  async delete(expenseId: string) {
    const existing = await this.findOne({ expenseId }, { lean: true });
    if (!existing) throw new NotFoundException(EXPENSE.NOT_FOUND);
    if (existing.status !== ExpenseStatus.PENDING) {
      throw new BadRequestException(EXPENSE.DELETE_NOT_ALLOWED);
    }

    await this.softDelete({ expenseId });
    return {
      statusCode: HttpStatus.OK,
      message: EXPENSE.DELETED,
      data: existing,
    };
  }

  /** ERP integration export — field names per ERP mapping schema */
  async erpExport(query: ExpenseQueryDto) {
    const filter = this.buildFilter({
      status: ExpenseStatus.APPROVED,
      ...query,
    });
    const items = await this.findLean(filter, { sort: { requestedDate: 1 } });

    const data = items.map((e) => ({
      expenseId: e.expenseId,
      'Man Number': e.manNumber ?? '',
      'Employee Name': e.employeeName,
      'Requested Date': e.requestedDate,
      'From Date': e.fromDate,
      'To Date': e.toDate,
      'No of days': e.noOfDays,
      'To be adjusted days': e.toBeAdjustedDays,
      'Payable days': e.payableDays,
      'Per Day Value': e.perDayValue,
      'Total Amount': e.totalAmount,
      'Withdrawal Charges': e.withdrawalCharges,
      Remarks: e.remarks,
    }));

    return { statusCode: HttpStatus.OK, message: EXPENSE.ERP_FETCHED, data };
  }

  /* ======================================================
   * REFERENCE TABLES
   * ====================================================== */

  async getRates() {
    const [rates, counts] = await Promise.all([
      this.rateModel.find({}).sort({ name: 1 }).lean<ExpenseRate[]>(),
      this.employeeModel.aggregate<{ _id: string; count: number }>([
        {
          $match: {
            isDeleted: { $ne: true },
            expenseRateId: { $exists: true, $ne: null },
          },
        },
        { $group: { _id: '$expenseRateId', count: { $sum: 1 } } },
      ]),
    ]);
    const byRate = new Map(counts.map((c) => [c._id, c.count]));
    const data = rates.map((r) => ({
      ...r,
      employeeCount: byRate.get(r.rateId) ?? 0,
    }));
    return { statusCode: HttpStatus.OK, message: EXPENSE.RATES_FETCHED, data };
  }

  async createRate(dto: CreateExpenseRateDto) {
    const name = dto.name.trim();
    await this.assertRateNameFree(name);
    if (dto.isDefault) await this.clearDefaultRate();

    const doc = await this.rateModel.create({
      rateId: IdGenerator.generate('Rate', 8),
      name,
      expenseOption: dto.expenseOption,
      perDayValue: dto.perDayValue,
      isDefault: Boolean(dto.isDefault),
    });
    return {
      statusCode: HttpStatus.CREATED,
      message: EXPENSE.RATE_CREATED,
      data: doc.toObject(),
    };
  }

  async updateRate(rateId: string, dto: UpdateExpenseRateDto) {
    const existing = await this.rateModel
      .findOne({ rateId })
      .lean<ExpenseRate>();
    if (!existing) throw new NotFoundException(EXPENSE.RATE_NOT_FOUND);

    const update: Partial<ExpenseRate> = {};
    if (dto.name !== undefined) {
      update.name = dto.name.trim();
      await this.assertRateNameFree(update.name, rateId);
    }
    if (dto.expenseOption !== undefined)
      update.expenseOption = dto.expenseOption;
    if (dto.perDayValue !== undefined) update.perDayValue = dto.perDayValue;
    if (dto.isDefault !== undefined) {
      if (dto.isDefault) await this.clearDefaultRate(rateId);
      update.isDefault = dto.isDefault;
    }

    const data = await this.rateModel
      .findOneAndUpdate({ rateId }, { $set: update }, { new: true })
      .lean<ExpenseRate>();
    return { statusCode: HttpStatus.OK, message: EXPENSE.RATES_UPDATED, data };
  }

  async deleteRate(rateId: string) {
    const existing = await this.rateModel
      .findOne({ rateId })
      .lean<ExpenseRate>();
    if (!existing) throw new NotFoundException(EXPENSE.RATE_NOT_FOUND);

    const inUse = await this.employeeModel.countDocuments({
      expenseRateId: rateId,
      isDeleted: { $ne: true },
    });
    if (inUse > 0) {
      throw new BadRequestException(`${EXPENSE.RATE_IN_USE} (${inUse})`);
    }

    await this.rateModel.deleteOne({ rateId });
    return {
      statusCode: HttpStatus.OK,
      message: EXPENSE.RATE_DELETED,
      data: existing,
    };
  }

  /** Employees with their mapped per day value (rateId + name) */
  async getEmployeeRates(query: EmployeeRateQueryDto) {
    const { page = 1, limit = 20, searchText, expenseRateId } = query;
    const filter: Record<string, unknown> = { isDeleted: { $ne: true } };

    if (expenseRateId === NO_RATE) {
      filter.expenseRateId = { $in: [null, ''] };
    } else if (expenseRateId) {
      filter.expenseRateId = expenseRateId;
    }

    if (searchText) {
      const regex = new RegExp(escapeRegex(searchText), 'i');
      filter.$or = [
        { employeeId: regex },
        { name: regex },
        { manNumber: regex },
        { expenseTag: regex },
        { remarks: regex },
      ];
    }

    const skip = (Math.max(1, page) - 1) * limit;
    const [employees, total, rates] = await Promise.all([
      this.employeeModel
        .find(filter, {
          employeeId: 1,
          name: 1,
          manNumber: 1,
          employeeType: 1,
          status: 1,
          expenseRateId: 1,
        })
        .sort({ name: 1 })
        .skip(skip)
        .limit(limit)
        .lean<EmployeeWithTag[]>(),
      this.employeeModel.countDocuments(filter),
      this.rateModel.find({}).lean<ExpenseRate[]>(),
    ]);

    const rateById = new Map(rates.map((r) => [r.rateId, r]));
    const defaultRate = rates.find((r) => r.isDefault);

    const data = employees.map((e) => {
      const mapped = e.expenseRateId
        ? rateById.get(e.expenseRateId)
        : undefined;
      return {
        employeeId: e.employeeId,
        name: e.name,
        manNumber: e.manNumber,
        employeeType: e.employeeType,
        status: e.status,
        expenseRateId: mapped?.rateId ?? null,
        expenseRateName: mapped?.name ?? null,
        // Value used when this employee raises a request
        effectiveRateName: (mapped ?? defaultRate)?.name ?? null,
        effectivePerDayValue: (mapped ?? defaultRate)?.perDayValue ?? null,
      };
    });

    return {
      statusCode: HttpStatus.OK,
      message: EXPENSE.EMPLOYEE_RATES_FETCHED,
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async assignEmployeeRate(dto: AssignEmployeeRateDto) {
    const rateId = dto.expenseRateId || null;
    if (rateId) {
      const rate = await this.rateModel.exists({ rateId });
      if (!rate) throw new NotFoundException(EXPENSE.RATE_NOT_FOUND);
    }

    const employeeIds = [...new Set(dto.employeeIds)];
    const result = await this.employeeModel.updateMany(
      { employeeId: { $in: employeeIds }, isDeleted: { $ne: true } },
      rateId
        ? { $set: { expenseRateId: rateId } }
        : { $unset: { expenseRateId: 1 } },
    );

    return {
      statusCode: HttpStatus.OK,
      message: EXPENSE.EMPLOYEE_RATES_UPDATED,
      data: { matched: result.matchedCount, modified: result.modifiedCount },
    };
  }

  private async assertRateNameFree(name: string, exceptRateId?: string) {
    const clash = await this.rateModel.exists({
      name: new RegExp(`^${escapeRegex(name)}$`, 'i'),
      ...(exceptRateId ? { rateId: { $ne: exceptRateId } } : {}),
    });
    if (clash) throw new ConflictException(EXPENSE.RATE_DUPLICATE);
  }

  private async clearDefaultRate(exceptRateId?: string) {
    await this.rateModel.updateMany(
      {
        isDefault: true,
        ...(exceptRateId ? { rateId: { $ne: exceptRateId } } : {}),
      },
      { $set: { isDefault: false } },
    );
  }

  /**
   * Employee → rate: explicit mapping, then legacy UPC / LOCAL tag, then default.
   */
  private async resolveRate(employee: EmployeeWithTag) {
    if (employee.expenseRateId) {
      const mapped = await this.rateModel
        .findOne({ rateId: employee.expenseRateId })
        .lean<ExpenseRate>();
      if (mapped) return mapped;
    }
    if (employee.expenseTag) {
      const legacy = await this.rateModel
        .findOne({ expenseTag: employee.expenseTag })
        .lean<ExpenseRate>();
      if (legacy) return legacy;
    }
    return this.rateModel.findOne({ isDefault: true }).lean<ExpenseRate>();
  }

  /* ======================================================
   * MIGRATION (fixed UPC / LOCAL tags → named rates)
   * ====================================================== */

  async onModuleInit() {
    try {
      await this.migrateLegacyRates();
    } catch (err) {
      this.logger.warn(`Expense rate migration skipped: ${String(err)}`);
    }
  }

  private async migrateLegacyRates() {
    // Old unique index on expenseTag blocks rates without a tag
    await this.rateModel.collection
      .dropIndex('expenseTag_1')
      .catch(() => undefined);

    const legacy = await this.rateModel
      .find({ rateId: { $exists: false } })
      .lean<(ExpenseRate & { _id: Types.ObjectId })[]>();
    if (!legacy.length) return;

    const hasDefault = await this.rateModel.exists({ isDefault: true });
    for (const r of legacy) {
      const tag = r.expenseTag as ExpenseTag;
      await this.rateModel.updateOne(
        { _id: r._id },
        {
          $set: {
            rateId: IdGenerator.generate('Rate', 8),
            name: LEGACY_RATE_NAME[tag] ?? String(r.expenseTag),
            expenseOption:
              r.expenseOption ?? EXPENSE_OPTION_BY_TAG[tag] ?? undefined,
            isDefault: !hasDefault && tag === ExpenseTag.LOCAL,
          },
        },
      );
    }
    await this.rateModel.syncIndexes();
    this.logger.log(`Migrated ${legacy.length} legacy expense rate(s)`);
  }

  async getWithdrawalCharges() {
    const data = await this.chargeModel
      .find({})
      .sort({ minAmount: 1 })
      .lean<WithdrawalCharge[]>();
    return {
      statusCode: HttpStatus.OK,
      message: EXPENSE.CHARGES_FETCHED,
      data,
    };
  }

  /** Replaces the whole slab table */
  async replaceWithdrawalCharges(dto: ReplaceWithdrawalChargesDto) {
    if (dto.slabs.some((s) => s.minAmount > s.maxAmount)) {
      throw new BadRequestException(EXPENSE.INVALID_SLAB);
    }
    // Both ends are inclusive, so an amount must belong to one range only
    const sorted = [...dto.slabs].sort((a, b) => a.minAmount - b.minAmount);
    const clash = sorted.findIndex(
      (slab, i) => i > 0 && slab.minAmount <= sorted[i - 1].maxAmount,
    );
    if (clash > 0) {
      const [a, b] = [sorted[clash - 1], sorted[clash]];
      throw new BadRequestException(
        `${EXPENSE.OVERLAPPING_SLAB}: ${a.minAmount}-${a.maxAmount} and ${b.minAmount}-${b.maxAmount}`,
      );
    }
    // Keep only the value the slab's type uses
    const slabs = dto.slabs.map(
      ({ minAmount, maxAmount, chargeType, chargePercent, chargeAmount }) =>
        chargeType === WithdrawalChargeType.FIXED
          ? { minAmount, maxAmount, chargeType, chargeAmount }
          : {
              minAmount,
              maxAmount,
              chargeType: WithdrawalChargeType.PERCENT,
              chargePercent,
            },
    );

    await this.withTransaction(async (session) => {
      await this.chargeModel.deleteMany({}, { session });
      await this.chargeModel.insertMany(slabs, { session });
    });

    const { data } = await this.getWithdrawalCharges();
    return {
      statusCode: HttpStatus.OK,
      message: EXPENSE.CHARGES_UPDATED,
      data,
    };
  }

  /* ======================================================
   * CALCULATION ENGINE
   * ====================================================== */

  /** Selected cycle's Monday (default: current week); never a future one */
  private resolveWeekStart(weekStart: string | undefined, today: Date) {
    if (!weekStart) return mondayOf(today);
    const monday = parseLocalDate(weekStart);
    if (!monday || monday.getDay() !== 1) {
      throw new BadRequestException(EXPENSE.INVALID_CYCLE);
    }
    if (monday > today) throw new BadRequestException(EXPENSE.FUTURE_CYCLE);
    if (monday < earliestOpenWeek(today)) {
      throw new BadRequestException(EXPENSE.CYCLE_CLOSED);
    }
    return monday;
  }

  private async buildRequest(userId: string, selectedWeekStart?: string) {
    const requestedDate = new Date();
    const today = startOfDay(requestedDate);

    // Always the full cycle (Monday → Saturday), whatever day it is raised
    const weekStart = this.resolveWeekStart(selectedWeekStart, today);
    const fromDate = weekStart;
    const toDate = addDays(weekStart, CYCLE_LENGTH - 1); // Saturday

    const employee = await this.employeeModel
      .findOne({ employeeId: userId, isDeleted: { $ne: true } })
      .lean<EmployeeWithTag>();
    if (!employee) throw new NotFoundException(EXPENSE.EMPLOYEE_NOT_FOUND);

    const first = firstCycleStart(
      (employee as EmployeeWithTag & { createdAt?: Date }).createdAt,
    );
    if (first && weekStart < first) {
      throw new BadRequestException(EXPENSE.BEFORE_JOINING);
    }

    const noOfDays = inclusiveDays(fromDate, toDate);

    // Previous-cycle adjustment
    const { previousExpenseId, adjustedDates, carriedInDays } =
      await this.previousCycleAbsence(userId, weekStart);
    // Absences of the previous cycle + days it could not absorb itself
    const pendingAdjustDays = adjustedDates.length + carriedInDays;
    const toBeAdjustedDays = Math.min(pendingAdjustDays, noOfDays);
    const carryForwardDays = pendingAdjustDays - toBeAdjustedDays;
    const payableDays = noOfDays - toBeAdjustedDays;

    // Per Day Value mapped to the employee (falls back to the default rate)
    const rate = await this.resolveRate(employee);
    if (!rate) throw new BadRequestException(EXPENSE.RATE_NOT_CONFIGURED);

    const perDayValue = Number(rate.perDayValue);
    const baseAmount = round2(payableDays * perDayValue);
    const { withdrawalChargeType, withdrawalChargePercent, withdrawalCharges } =
      await this.resolveWithdrawalCharge(baseAmount);
    const totalAmount = round2(baseAmount + withdrawalCharges);

    const { routeIds, remarks } = await this.resolveRouteRemarks(
      userId,
      fromDate,
      toDate < today ? toDate : requestedDate,
    );

    return {
      userId,
      manNumber: employee.manNumber,
      employeeName: employee.name,
      mobile: employee.mobile,
      expenseTag: rate.name,
      expenseRateId: rate.rateId,
      expenseOption: rate.expenseOption,
      requestedDate,
      weekStart,
      ...cycleOf(weekStart),
      fromDate,
      toDate,
      noOfDays,
      toBeAdjustedDays,
      carryForwardDays,
      adjustedDates,
      previousExpenseId,
      payableDays,
      perDayValue,
      withdrawalChargeType,
      withdrawalChargePercent,
      withdrawalCharges,
      totalAmount,
      routeIds,
      remarks,
    };
  }

  /** The caller's most recent pending / approved / paid request */
  private async latestRaised(userId: string) {
    return this.findOne(
      { userId, status: { $ne: ExpenseStatus.REJECTED } },
      { lean: true, sort: { weekStart: -1 } },
    );
  }

  /**
   * Absent (unworked) days of the last raised cycle, deducted in this one.
   * Cycles must be raised in order: a cycle before an already-raised one
   * could never pass its own absences on, so it is refused.
   */
  private async previousCycleAbsence(userId: string, weekStart: Date) {
    const later = await this.findOne(
      {
        userId,
        weekStart: { $gt: weekStart },
        status: { $ne: ExpenseStatus.REJECTED },
      },
      { lean: true },
    );
    if (later) throw new BadRequestException(EXPENSE.LATER_CYCLE_RAISED);

    const previous = await this.findOne(
      {
        userId,
        weekStart: { $lt: weekStart },
        status: { $ne: ExpenseStatus.REJECTED },
      },
      { lean: true, sort: { weekStart: -1 } },
    );

    if (!previous) {
      return {
        previousExpenseId: undefined,
        adjustedDates: [] as Date[],
        carriedInDays: 0,
      };
    }

    // A pending previous request counts too; it can no longer be rejected
    // once this one adjusts against it (see applyStatus).
    const from = startOfDay(new Date(previous.fromDate));
    const to = endOfDay(new Date(previous.toDate));

    const store = RequestContextStore.getStore();
    const worked = await this.workedDays(
      userId,
      from,
      to,
      isSalesmanRole(store?.role, store?.roleId),
    );

    const adjustedDates: Date[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      if (!worked.has(dayKey(d))) adjustedDates.push(d);
    }

    return {
      previousExpenseId: previous.expenseId,
      adjustedDates,
      carriedInDays: Number(previous.carryForwardDays ?? 0),
    };
  }

  /**
   * Days (dayKey) the user was present between from and to, each counted
   * once however many sessions it has. A session / activity covers every day
   * from its start to its end (or now, if never ended).
   *  - salesman: present only on a day with a work session AND a Retailing
   *    activity, otherwise absent;
   *  - other roles (manager, team leader, …): a work session, a Retailing
   *    activity, or any day they used the app (app activity).
   */
  private async workedDays(
    userId: string,
    from: Date,
    to: Date,
    requireRetailing = false,
  ) {
    const overlaps = (startField: string, endField: string) => ({
      userId,
      isDeleted: { $ne: true },
      [startField]: { $lte: to },
      $or: [
        { [endField]: { $gte: from } },
        { [endField]: null },
        { [endField]: { $exists: false } },
      ],
    });

    const [sessions, retailing, appDays] = await Promise.all([
      this.workSessionModel
        .find(overlaps('dayStartTime', 'dayEndTime'), {
          dayStartTime: 1,
          dayEndTime: 1,
        })
        .lean<Pick<WorkSession, 'dayStartTime' | 'dayEndTime'>[]>(),
      this.activityModel
        .find(
          { ...overlaps('startTime', 'endTime'), name: RETAILING_ACTIVITY },
          { startTime: 1, endTime: 1 },
        )
        .lean<Pick<Activity, 'startTime' | 'endTime'>[]>(),
      requireRetailing
        ? Promise.resolve([])
        : this.activityDayModel
            .find(
              {
                userId,
                firstActiveAt: { $lte: to },
                lastActiveAt: { $gte: from },
              },
              { firstActiveAt: 1, lastActiveAt: 1 },
            )
            .lean<Pick<AppActivityDay, 'firstActiveAt' | 'lastActiveAt'>[]>(),
    ]);

    const now = new Date();
    const coveredDays = (ranges: (readonly [Date?, Date?])[]) => {
      const days = new Set<string>();
      for (const [startAt, endAt] of ranges) {
        if (!startAt) continue;
        const start = startOfDay(
          new Date(Math.max(new Date(startAt).getTime(), from.getTime())),
        );
        const end = new Date(
          Math.min((endAt ? new Date(endAt) : now).getTime(), to.getTime()),
        );
        for (let d = start; d <= end; d = addDays(d, 1)) days.add(dayKey(d));
      }
      return days;
    };

    const sessionDays = coveredDays(
      sessions.map((s) => [s.dayStartTime, s.dayEndTime] as const),
    );
    const retailingDays = coveredDays(
      retailing.map((a) => [a.startTime, a.endTime] as const),
    );

    if (requireRetailing) {
      return new Set([...sessionDays].filter((d) => retailingDays.has(d)));
    }
    const appActivityDays = coveredDays(
      appDays.map((a) => [a.firstActiveAt, a.lastActiveAt] as const),
    );
    return new Set([...sessionDays, ...retailingDays, ...appActivityDays]);
  }

  /** Charge of the slab whose range contains the base amount (0 if none). */
  private async resolveWithdrawalCharge(baseAmount: number) {
    const none = {
      withdrawalChargeType: undefined,
      withdrawalChargePercent: 0,
      withdrawalCharges: 0,
    };
    if (baseAmount <= 0) return none;
    const slab = await this.chargeModel
      .findOne({
        minAmount: { $lte: baseAmount },
        maxAmount: { $gte: baseAmount },
      })
      .sort({ minAmount: -1 })
      .lean<WithdrawalCharge>();
    if (!slab) return none;
    if (slab.chargeType === WithdrawalChargeType.FIXED) {
      return {
        withdrawalChargeType: WithdrawalChargeType.FIXED,
        withdrawalChargePercent: 0,
        withdrawalCharges: round2(Number(slab.chargeAmount ?? 0)),
      };
    }
    const percent = Number(slab.chargePercent ?? 0);
    return {
      withdrawalChargeType: WithdrawalChargeType.PERCENT,
      withdrawalChargePercent: percent,
      withdrawalCharges: round2((baseAmount * percent) / 100),
    };
  }

  /** Remarks = routes worked (day-start route sessions) in the range, in order worked */
  private async resolveRouteRemarks(userId: string, from: Date, to: Date) {
    const sessions = await this.routeSessionModel
      .find(
        {
          userId,
          sessionDate: { $gte: startOfDay(from), $lte: endOfDay(to) },
        },
        { routeId: 1, routeName: 1 },
      )
      .sort({ startTime: 1 })
      .lean<Pick<RouteSession, 'routeId' | 'routeName'>[]>();

    const names = new Map<string, string>();
    for (const s of sessions) {
      if (s.routeId && !names.has(s.routeId)) {
        names.set(s.routeId, s.routeName || s.routeId);
      }
    }
    return {
      routeIds: [...names.keys()],
      remarks: [...names.values()].join(', '),
    };
  }

  /* ======================================================
   * UTIL
   * ====================================================== */

  private buildFilter(query: ExpenseQueryDto): FilterQuery<Expense> {
    const {
      searchText,
      status,
      userId,
      fromDate,
      toDate,
      expenseOption,
      expenseTag,
      minAmount,
      maxAmount,
      weekStart,
    } = query;
    const filter: FilterQuery<Expense> = {};

    if (weekStart) {
      const monday = parseLocalDate(weekStart);
      if (monday) filter.weekStart = monday;
    }

    if (status) filter.status = status;
    if (userId) filter.userId = userId;
    if (expenseOption) filter.expenseOption = expenseOption;
    if (expenseTag) filter.expenseTag = expenseTag;
    if (minAmount != null || maxAmount != null) {
      filter.totalAmount = {};
      if (minAmount != null) filter.totalAmount.$gte = minAmount;
      if (maxAmount != null) filter.totalAmount.$lte = maxAmount;
    }

    if (fromDate || toDate) {
      filter.requestedDate = {};
      if (fromDate) filter.requestedDate.$gte = startOfDay(new Date(fromDate));
      if (toDate) filter.requestedDate.$lte = endOfDay(new Date(toDate));
    }

    if (searchText) {
      const regex = new RegExp(escapeRegex(searchText), 'i');
      filter.$or = [
        { expenseId: regex },
        { employeeName: regex },
        { manNumber: regex },
        { mobile: regex },
        { userId: regex },
        { expenseTag: regex },
        { remarks: regex },
      ];
    }

    return filter;
  }

  /**
   * Field users (salesman, team leader, manager …) raise their own expenses;
   * back-office admins only review them in the MIS.
   */
  private assertFieldUser() {
    const store = RequestContextStore.getStore();
    if (isBackOfficeUser(store?.role, store?.roleId)) {
      throw new ForbiddenException(EXPENSE.FIELD_USERS_ONLY);
    }
  }

  private currentUserId(): string {
    const userId = RequestContextStore.getStore()?.userId;
    if (!userId) throw new BadRequestException(EXPENSE.EMPLOYEE_NOT_FOUND);
    return userId;
  }
}
