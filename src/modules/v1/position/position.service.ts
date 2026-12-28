import {
  DRIVER_ROLE,
  isDriverRole,
  SALESMAN_ROLE,
} from 'src/shared/constants/driver.constants';
import {
  assertNotOnActiveDay,
  changedFields,
} from 'src/core/database/mongo/active-day.guard';
import { escapeRegex } from 'src/core/utils/regex.util';
import { PositionStatus } from 'src/shared/enums/position.enums';
import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MongoRepository } from 'src/core/database/mongo/mongo.repository';
import { MongoService } from 'src/core/database/mongo/mongo.service';
import { FilterQuery } from 'src/core/database/mongo/mongo.interface';
import {
  Position,
  PositionSchema,
} from 'src/core/database/mongo/schema/position.schema';
import { TextNormalizer } from 'src/shared/utils/text-normalizer.utils';
import { NormalizeType } from 'src/shared/enums/normalize.enums';
import { POSITION } from './position.constants';
import { generatePositionId } from './position-id.util';
import { CreatePositionDto } from './dto/create-position.dto';
import { PositionQueryDto } from './dto/position-query.dto';
import { UpdatePositionDto } from './dto/update-position.dto';
import { Van, VanSchema } from 'src/core/database/mongo/schema/van.schema';
import { Role, RoleSchema } from 'src/core/database/mongo/schema/role.schema';
import { ClientSession } from 'mongoose';
import {
  Employee,
  EmployeeSchema,
} from 'src/core/database/mongo/schema/employee.schema';
import { EmployeeType } from 'src/shared/enums/employee.enums';
import {
  Activity,
  ActivitySchema,
} from 'src/core/database/mongo/schema/activity.schema';
import { ActivityStatus } from 'src/shared/enums/activity.enums';

@Injectable()
export class PositionService extends MongoRepository<Position> {
  private readonly vanModel;
  private readonly roleModel;
  private readonly employeeModel;
  private readonly activityModel;

  constructor(mongo: MongoService) {
    super(mongo.getModel(Position.name, PositionSchema));
    this.vanModel = mongo.getModel(Van.name, VanSchema);
    this.roleModel = mongo.getModel(Role.name, RoleSchema);
    this.employeeModel = mongo.getModel(Employee.name, EmployeeSchema);
    this.activityModel = mongo.getModel(Activity.name, ActivitySchema);
  }

  private async attachMappedEmployees<T extends { employeeId?: string }>(
    positions: T[],
    session?: ClientSession,
  ) {
    const plainPositions = positions.map(
      (position) =>
        (position as T & { toObject?: () => T }).toObject?.() ?? position,
    );
    const employeeIds = [
      ...new Set(
        plainPositions
          .map((position) => position.employeeId)
          .filter((employeeId): employeeId is string => Boolean(employeeId)),
      ),
    ];
    const employeesQuery = this.employeeModel
      .find({
        employeeId: { $in: employeeIds },
        isDeleted: { $ne: true },
      })
      .select('employeeId manNumber name mobile email status')
      .lean();
    if (session) employeesQuery.session(session);
    const employees = employeeIds.length ? await employeesQuery : [];
    const employeeById = new Map(
      employees.map((employee) => [employee.employeeId, employee]),
    );

    return plainPositions.map((position) => ({
      ...position,
      employee: position.employeeId
        ? employeeById.get(position.employeeId) || null
        : null,
    }));
  }

  private async getReportingHierarchy(
    reportTo?: string,
    session?: ClientSession,
    currentPositionId?: string,
  ) {
    if (!reportTo) {
      return {
        employeeHierarchyPath: [] as string[],
        positionHierarchyPath: [] as string[],
        hierarchyDepth: 1,
      };
    }

    const parentChain: Array<{
      positionId: string;
      employeeId?: string;
      reportTo?: string;
    }> = [];
    const visited = new Set<string>(
      currentPositionId ? [currentPositionId] : [],
    );
    let parentPositionId: string | undefined = reportTo;

    while (parentPositionId) {
      if (visited.has(parentPositionId)) {
        throw new BadRequestException(
          'A cycle exists in the position reporting hierarchy.',
        );
      }
      visited.add(parentPositionId);

      const parentQuery = this.model
        .findOne({
          positionId: parentPositionId,
          status: PositionStatus.ACTIVE,
          isDeleted: { $ne: true },
        })
        .select('positionId employeeId reportTo')
        .lean();
      if (session) parentQuery.session(session);
      const parent = await parentQuery;

      if (!parent) {
        throw new NotFoundException(
          `Active reporting position not found: ${parentPositionId}`,
        );
      }
      parentChain.push(parent);
      if (parentChain.length >= 5) {
        throw new BadRequestException(
          'Position hierarchy cannot contain more than five levels.',
        );
      }
      parentPositionId = parent.reportTo;
    }

    const orderedParents = parentChain.reverse();
    return {
      employeeHierarchyPath: orderedParents
        .map((position) => position.employeeId)
        .filter((employeeId): employeeId is string => Boolean(employeeId)),
      positionHierarchyPath: orderedParents.map(
        (position) => position.positionId,
      ),
      hierarchyDepth: orderedParents.length + 1,
    };
  }

  private async validateEmployeeAssignment(
    employeeId?: string,
    currentPositionId?: string,
    session?: ClientSession,
    roleName?: unknown,
  ) {
    if (!employeeId) return;

    const employee = await this.employeeModel.collection.findOne(
      {
        employeeId,
        isDeleted: { $ne: true },
      },
      { projection: { employeeId: 1, employeeType: 1, status: 1 }, session },
    );
    if (!employee) {
      throw new NotFoundException(`Employee not found: ${employeeId}`);
    }
    if (employee.status !== 'ACTIVE') {
      throw new BadRequestException(
        `Only an active employee can be mapped to a position: ${employeeId}`,
      );
    }
    const isSupportingStaff =
      employee.employeeType === EmployeeType.SUPPORTING_STAFF;
    if (isSupportingStaff && !isDriverRole(roleName)) {
      throw new BadRequestException(
        'Supporting staff can only be mapped to a Driver position',
      );
    }
    if (!isSupportingStaff && isDriverRole(roleName)) {
      throw new BadRequestException(
        'Only supporting staff (drivers) can be mapped to a Driver position',
      );
    }

    const mappedPositionQuery = this.model
      .findOne({
        employeeId,
        ...(currentPositionId
          ? { positionId: { $ne: currentPositionId } }
          : {}),
        isDeleted: { $ne: true },
      })
      .select('positionId')
      .lean();
    if (session) mappedPositionQuery.session(session);
    const mappedPosition = await mappedPositionQuery;
    if (mappedPosition) {
      throw new ConflictException(
        `Employee ${employeeId} is already mapped to position ${mappedPosition.positionId}`,
      );
    }
  }

  private normalizePositionRoleName(roleName: unknown) {
    return String(roleName ?? '')
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
  }

  private async validatePositionHierarchyLevel(
    role: { name?: unknown; parentRoleId?: string },
    reportTo: string | undefined,
    session?: ClientSession,
  ) {
    const normalizedRoleName = this.normalizePositionRoleName(role.name);

    if (!role.parentRoleId) {
      if (reportTo) {
        throw new BadRequestException(
          `A ${normalizedRoleName} position (root-level role) cannot report to another position.`,
        );
      }
      return;
    }

    if (!reportTo) {
      throw new BadRequestException(
        `${normalizedRoleName} must have a reporting position.`,
      );
    }

    const parentPositionQuery = this.model
      .findOne({
        positionId: reportTo,
        status: PositionStatus.ACTIVE,
        isDeleted: { $ne: true },
      })
      .select('roleId')
      .lean();
    if (session) parentPositionQuery.session(session);
    const parentPosition = await parentPositionQuery;
    const parentRoleQuery = this.roleModel
      .findOne({
        roleId: parentPosition?.roleId,
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      })
      .select('roleId name')
      .lean();
    if (session) parentRoleQuery.session(session);
    const parentRole = await parentRoleQuery;

    if (parentRole?.roleId !== role.parentRoleId) {
      throw new BadRequestException(
        `${normalizedRoleName} must report to a position using its parent role.`,
      );
    }
  }

  private async validateDescendantPositionLevels(
    positionId: string,
    roleId: string,
    session?: ClientSession,
    depth = 1,
  ) {
    if (depth > 5) {
      throw new BadRequestException(
        'Position hierarchy cannot contain more than five levels.',
      );
    }

    const childrenQuery = this.model
      .find({
        reportTo: positionId,
        status: PositionStatus.ACTIVE,
        isDeleted: { $ne: true },
      })
      .select('positionId roleId')
      .lean();
    if (session) childrenQuery.session(session);
    const children = await childrenQuery;
    if (!children.length) return;

    const childRoleIds = [...new Set(children.map((child) => child.roleId))];
    const childRolesQuery = this.roleModel
      .find({
        roleId: { $in: childRoleIds },
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      })
      .select('roleId parentRoleId')
      .lean();
    if (session) childRolesQuery.session(session);
    const childRoles = (await childRolesQuery) as unknown as Array<{
      roleId: string;
      parentRoleId?: string;
    }>;
    const childRoleById = new Map(
      childRoles.map((role) => [role.roleId, role]),
    );

    for (const child of children) {
      const childRole = childRoleById.get(child.roleId);
      if (childRole?.parentRoleId !== roleId) {
        throw new BadRequestException(
          `Position ${child.positionId} must use a role whose parent role matches its reporting position's role.`,
        );
      }
      await this.validateDescendantPositionLevels(
        child.positionId,
        child.roleId,
        session,
        depth + 1,
      );
    }
  }

  private async refreshDescendantHierarchies(
    positionId: string,
    employeeHierarchyPath: string[],
    positionHierarchyPath: string[],
    hierarchyDepth: number,
    employeeId?: string,
    session?: ClientSession,
  ) {
    const queue = [
      {
        positionId,
        employeeHierarchyPath,
        positionHierarchyPath,
        hierarchyDepth,
        employeeId,
      },
    ];
    const visited = new Set<string>();

    while (queue.length) {
      const parent = queue.shift()!;
      if (visited.has(parent.positionId)) {
        throw new BadRequestException(
          'A cycle exists in the position reporting hierarchy.',
        );
      }
      visited.add(parent.positionId);

      const childEmployeeHierarchyPath = [
        ...parent.employeeHierarchyPath,
        ...(parent.employeeId ? [parent.employeeId] : []),
      ];
      const childPositionHierarchyPath = [
        ...parent.positionHierarchyPath,
        parent.positionId,
      ];
      const childHierarchyDepth = parent.hierarchyDepth + 1;
      const childrenQuery = this.model
        .find({
          reportTo: parent.positionId,
          status: PositionStatus.ACTIVE,
          isDeleted: { $ne: true },
        })
        .select('positionId employeeId')
        .lean();
      if (session) childrenQuery.session(session);
      const children = await childrenQuery;

      // All siblings get the same paths: one write per level, not per child.
      if (children.length) {
        await this.model.updateMany(
          { positionId: { $in: children.map((c) => c.positionId) } },
          {
            $set: {
              hierarchyPath: childPositionHierarchyPath,
              hierarchyDepth: childHierarchyDepth,
            },
          },
          { session },
        );
        const childEmployeeIds = children
          .map((c) => c.employeeId)
          .filter(Boolean);
        if (childEmployeeIds.length) {
          await this.employeeModel.updateMany(
            { employeeId: { $in: childEmployeeIds }, isDeleted: { $ne: true } },
            { $set: { hierarchyPath: childEmployeeHierarchyPath } },
            { session },
          );
        }
      }

      for (const child of children) {
        queue.push({
          positionId: child.positionId,
          employeeHierarchyPath: childEmployeeHierarchyPath,
          positionHierarchyPath: childPositionHierarchyPath,
          hierarchyDepth: childHierarchyDepth,
          employeeId: child.employeeId,
        });
      }
    }
  }

  private async validatePositionAssignments(
    roleId: string,
    vanIds: string[],
    offlineAccessAllowed = false,
    session?: ClientSession,
  ) {
    const roleQuery = this.roleModel
      .findOne({ roleId, status: 'ACTIVE', isDeleted: { $ne: true } })
      .select('roleId name hierarchyLevel parentRoleId')
      .lean();
    if (session) roleQuery.session(session);
    const role = await roleQuery;
    if (!role) throw new NotFoundException(`Active role not found: ${roleId}`);

    const roleName = String(role.name ?? '')
      .trim()
      .toUpperCase();
    if (
      offlineAccessAllowed &&
      !['SALESMAN', 'SALES', 'SALES_EXECUTIVE', DRIVER_ROLE].includes(roleName)
    ) {
      throw new BadRequestException(
        'Offline access can only be enabled for a sales position.',
      );
    }

    if (
      [SALESMAN_ROLE, DRIVER_ROLE].includes(roleName) &&
      new Set(vanIds.filter(Boolean)).size > 1
    ) {
      throw new BadRequestException(
        `A ${roleName} position can be assigned to only one van.`,
      );
    }
    return role;
  }

  private async nextPositionId(session: ClientSession) {
    return generatePositionId(this.model, session);
  }

  private async validateVanIds(vanIds?: string[]) {
    if (!vanIds?.length) return;
    const uniqueVanIds = [...new Set(vanIds)];
    const existingVanIds = await this.vanModel.distinct('vanId', {
      vanId: { $in: uniqueVanIds },
      status: 'ACTIVE',
      isDeleted: { $ne: true },
    });
    const missingVanIds = uniqueVanIds.filter(
      (vanId) => !existingVanIds.includes(vanId),
    );
    if (missingVanIds.length) {
      throw new NotFoundException(
        `Active van not found: ${missingVanIds.join(', ')}`,
      );
    }
  }

  /**
   * A SALESMAN position is bound to its van; once a van is mapped it
   * cannot be changed from the position (use van change instead).
   */
  private async validateSalesmanVanLocked(
    roleId: string,
    currentVanIds: string[],
    nextVanIds: string[],
    session: ClientSession,
  ) {
    const currentVanIdSet = new Set(currentVanIds.filter(Boolean));
    if (!currentVanIdSet.size) return;

    const nextVanIdSet = new Set(nextVanIds.filter(Boolean));
    const vanAssignmentChanged =
      currentVanIdSet.size !== nextVanIdSet.size ||
      [...currentVanIdSet].some((vanId) => !nextVanIdSet.has(vanId));
    if (!vanAssignmentChanged) return;

    const role = await this.roleModel
      .findOne({ roleId, isDeleted: { $ne: true } })
      .select('name')
      .session(session)
      .lean();
    if (
      String(role?.name ?? '')
        .trim()
        .toUpperCase() === 'SALESMAN'
    ) {
      throw new BadRequestException(
        'Van of a SALESMAN position cannot be changed.',
      );
    }
  }

  private async validateSalesmanVanChangeDuringRetailing(
    roleId: string,
    employeeId: string | undefined,
    currentVanIds: string[],
    nextVanIds: string[],
    session: ClientSession,
  ) {
    if (!employeeId) return;

    const currentVanIdSet = new Set(currentVanIds.filter(Boolean));
    const nextVanIdSet = new Set(nextVanIds.filter(Boolean));
    const vanAssignmentChanged =
      currentVanIdSet.size !== nextVanIdSet.size ||
      [...currentVanIdSet].some((vanId) => !nextVanIdSet.has(vanId));
    if (!vanAssignmentChanged) return;

    const role = await this.roleModel
      .findOne({ roleId, isDeleted: { $ne: true } })
      .select('name')
      .session(session)
      .lean();
    if (
      String(role?.name ?? '')
        .trim()
        .toUpperCase() !== 'SALESMAN'
    )
      return;

    const activeRetailingActivity = await this.activityModel
      .findOne({
        userId: employeeId,
        name: 'Retailing',
        status: ActivityStatus.ACTIVE,
        isDeleted: { $ne: true },
      })
      .select('activityId')
      .session(session)
      .lean();
    if (activeRetailingActivity) {
      throw new ConflictException(
        'Vehicle cannot be changed while the salesman is actively retailing.',
      );
    }
  }

  private async getAssignedVanCategoryIds(
    vanIds: string[],
    session?: ClientSession,
  ): Promise<string[]> {
    const vanId = vanIds.find(Boolean);
    if (!vanId) return [];

    const vanQuery = this.vanModel
      .findOne({
        vanId,
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      })
      .select('categoryIds')
      .lean();
    if (session) vanQuery.session(session);
    const van = await vanQuery;
    const categoryIds: unknown[] = Array.isArray(van?.categoryIds)
      ? Array.from(van.categoryIds)
      : [];

    return [
      ...new Set(
        categoryIds.filter(
          (categoryId): categoryId is string =>
            typeof categoryId === 'string' && Boolean(categoryId),
        ),
      ),
    ];
  }

  private async validatePositionVanAssignments(
    reportTo: string | undefined,
    roleId: string,
    roleName: string,
    vanIds: string[],
    currentPositionId?: string,
    session?: ClientSession,
  ) {
    if (!vanIds.length) return;

    // Vans roll up from sales positions to their reporting chain, so only
    // sales positions are checked for van conflicts.
    if (![SALESMAN_ROLE, DRIVER_ROLE].includes(roleName)) return;

    const excludedPositionIds = [reportTo, currentPositionId].filter(
      (positionId): positionId is string => Boolean(positionId),
    );
    const conflictingPositionsQuery = this.model
      .find({
        positionId: { $nin: excludedPositionIds },
        roleId,
        vanIds: { $in: vanIds },
        status: PositionStatus.ACTIVE,
        isDeleted: { $ne: true },
      })
      .select('positionId vanIds')
      .lean();
    if (session) conflictingPositionsQuery.session(session);
    const conflictingPositions = await conflictingPositionsQuery;
    const assignedElsewhere = [
      ...new Set(
        conflictingPositions.flatMap((position) =>
          (position.vanIds || []).filter((vanId) => vanIds.includes(vanId)),
        ),
      ),
    ];
    if (assignedElsewhere.length) {
      throw new ConflictException(
        `Van(s) already assigned to another ${
          roleName === DRIVER_ROLE ? 'driver' : 'salesperson'
        } position: ${assignedElsewhere.join(', ')}`,
      );
    }
  }

  /**
   * A DRIVER position and its van point at each other: keep the van's driver
   * in line with the position. (VanService does the reverse.)
   */
  private async syncVanDriver(
    roleName: unknown,
    positionId: string,
    before: { employeeId?: string; vanIds?: string[] } | undefined,
    after: { employeeId?: string | null; vanIds?: string[] },
    session?: ClientSession,
  ) {
    if (!isDriverRole(roleName)) return;
    const vanId = after.vanIds?.find(Boolean);
    const driverId = after.employeeId || undefined;

    // Mapped to a position without choosing a van: keep the van this driver
    // already has from the van page.
    if (!vanId && driverId && before?.employeeId !== driverId) {
      const van = await this.vanModel
        .findOne({ driverEmployeeId: driverId, isDeleted: { $ne: true } })
        .select('vanId categoryIds')
        .session(session ?? null)
        .lean();
      if (van) {
        await this.model.updateOne(
          { positionId },
          { $set: { vanIds: [van.vanId], parentCategoryId: van.categoryIds } },
          { session },
        );
      }
      return;
    }

    const released = [before?.employeeId, driverId].filter(Boolean);
    if (released.length) {
      await this.vanModel.updateMany(
        {
          driverEmployeeId: { $in: released },
          ...(vanId && driverId
            ? { $nor: [{ vanId, driverEmployeeId: driverId }] }
            : {}),
        },
        { $unset: { driverEmployeeId: 1, driverName: 1 } },
        { session },
      );
    }
    if (!vanId || !driverId) return;

    const taken = await this.vanModel
      .findOne({
        vanId,
        driverEmployeeId: { $exists: true, $nin: [null, '', driverId] },
      })
      .select('driverEmployeeId driverName')
      .session(session ?? null)
      .lean();
    if (taken) {
      throw new ConflictException(
        `Van ${vanId} already has driver ${taken.driverName ?? taken.driverEmployeeId}. Remove them from the van first.`,
      );
    }
    const driver = await this.employeeModel
      .findOne({ employeeId: driverId })
      .select('name')
      .session(session ?? null)
      .lean();
    await this.vanModel.updateOne(
      { vanId },
      { $set: { driverEmployeeId: driverId, driverName: driver?.name } },
      { session },
    );
  }

  /** Sales positions hold their own van; every other position rolls up. */
  private isVanHoldingRole(roleName?: string) {
    return ['SALESMAN', 'SALES', 'SALES_EXECUTIVE', DRIVER_ROLE].includes(
      String(roleName ?? '')
        .trim()
        .toUpperCase(),
    );
  }

  /**
   * Recompute vans from the given position up to the root: a non-sales
   * position (team leader, manager, ...) holds the union of the vans of
   * the active positions reporting directly to it.
   */
  private async rollUpVanIds(
    positionId: string | undefined,
    session?: ClientSession,
  ) {
    const visited = new Set<string>();
    let currentPositionId = positionId;

    while (currentPositionId && !visited.has(currentPositionId)) {
      visited.add(currentPositionId);

      const positionQuery = this.model
        .findOne({ positionId: currentPositionId, isDeleted: { $ne: true } })
        .select('positionId roleId reportTo')
        .lean();
      if (session) positionQuery.session(session);
      const position = await positionQuery;
      if (!position) return;

      const roleQuery = this.roleModel
        .findOne({ roleId: position.roleId })
        .select('name')
        .lean();
      if (session) roleQuery.session(session);
      const role = await roleQuery;

      if (!this.isVanHoldingRole(role?.name)) {
        // A driver's van is already there through its salesman position.
        const driverRoleIds = await this.roleModel
          .distinct('roleId', { name: DRIVER_ROLE })
          .session(session ?? null);
        const childVanIdsQuery = this.model.distinct('vanIds', {
          reportTo: currentPositionId,
          roleId: { $nin: driverRoleIds },
          status: PositionStatus.ACTIVE,
          isDeleted: { $ne: true },
        });
        if (session) childVanIdsQuery.session(session);
        const childVanIds = (await childVanIdsQuery).filter(Boolean).sort();
        await this.model.updateOne(
          { positionId: currentPositionId },
          { $set: { vanIds: childVanIds } },
          { session },
        );
      }

      currentPositionId = position.reportTo;
    }
  }

  async create(payload: CreatePositionDto) {
    try {
      return await this.withTransaction(async (session) => {
        // Day-started lock: don't give someone mid-day a new position / role,
        // or attach vans that are out on their day.
        if (payload.employeeId || payload.vanIds?.length) {
          await assertNotOnActiveDay(
            this.model.db,
            {
              employeeIds: [payload.employeeId],
              vanIds: payload.vanIds ?? [],
            },
            `create a position for ${payload.employeeId ?? 'these vans'}`,
            session,
          );
        }

        await this.validateVanIds(payload.vanIds);
        const role = await this.validatePositionAssignments(
          payload.roleId,
          payload.vanIds || [],
          payload.offlineAccessAllowed === true,
          session,
        );
        await this.validateEmployeeAssignment(
          payload.employeeId || undefined,
          undefined,
          session,
          role.name,
        );
        const hierarchy = await this.getReportingHierarchy(
          payload.reportTo,
          session,
        );
        await this.validatePositionHierarchyLevel(
          role,
          payload.reportTo,
          session,
        );
        // Non-sales positions get their vans from the reporting hierarchy.
        const vanIds = this.isVanHoldingRole(role.name)
          ? payload.vanIds || []
          : [];
        await this.validatePositionVanAssignments(
          payload.reportTo,
          payload.roleId,
          String(role.name).trim().toUpperCase(),
          vanIds,
          undefined,
          session,
        );
        // Categories follow the van, for the salesman and for its driver.
        const isSalesmanRole = [SALESMAN_ROLE, DRIVER_ROLE].includes(
          String(role.name).trim().toUpperCase(),
        );
        const assignedVanCategoryIds = isSalesmanRole
          ? await this.getAssignedVanCategoryIds(vanIds, session)
          : undefined;
        const positionData: Record<string, unknown> = {
          ...payload,
          vanIds,
          ...(isSalesmanRole
            ? { parentCategoryId: assignedVanCategoryIds }
            : {}),
          name: TextNormalizer.normalize(payload.name, NormalizeType.TITLE),
          hierarchyPath: hierarchy.positionHierarchyPath,
          hierarchyDepth: hierarchy.hierarchyDepth,
        };
        for (const optionalField of [
          'reportTo',
          'marketId',
          'provinceId',
          'employeeId',
        ]) {
          if (!positionData[optionalField]) delete positionData[optionalField];
        }

        const existing = await this.findOne(
          { name: String(positionData.name) },
          { session, includeDeleted: true },
        );

        if (existing && !existing.isDeleted) {
          throw new ConflictException(POSITION.DUPLICATE);
        }

        if (existing?.isDeleted) {
          await this.updateById(
            existing._id.toString(),
            {
              ...positionData,
              status: 'ACTIVE',
              isDeleted: false,
            },
            { session },
          );
          if (payload.employeeId) {
            await this.employeeModel.updateOne(
              { employeeId: payload.employeeId, isDeleted: { $ne: true } },
              { $set: { hierarchyPath: hierarchy.employeeHierarchyPath } },
              { session },
            );
          }
          await this.refreshDescendantHierarchies(
            existing.positionId,
            hierarchy.employeeHierarchyPath,
            hierarchy.positionHierarchyPath,
            hierarchy.hierarchyDepth,
            payload.employeeId,
            session,
          );
          await this.syncVanDriver(
            role.name,
            existing.positionId,
            undefined,
            { employeeId: payload.employeeId, vanIds },
            session,
          );
          await this.rollUpVanIds(existing.positionId, session);
          const restored = await this.findOne(
            { positionId: existing.positionId },
            { session, lean: true },
          );

          return {
            statusCode: HttpStatus.OK,
            message: POSITION.CREATED,
            data: restored
              ? (await this.attachMappedEmployees([restored], session))[0]
              : { positionId: existing.positionId },
          };
        }

        const doc = await this.save(
          {
            positionId: await this.nextPositionId(session),
            ...positionData,
          },
          { session },
        );
        if (payload.employeeId) {
          await this.employeeModel.updateOne(
            { employeeId: payload.employeeId, isDeleted: { $ne: true } },
            { $set: { hierarchyPath: hierarchy.employeeHierarchyPath } },
            { session },
          );
        }
        await this.syncVanDriver(
          role.name,
          doc.positionId,
          undefined,
          { employeeId: payload.employeeId, vanIds },
          session,
        );
        await this.rollUpVanIds(doc.positionId, session);
        const created = await this.findOne(
          { positionId: doc.positionId },
          { session, lean: true },
        );

        return {
          statusCode: HttpStatus.CREATED,
          message: POSITION.CREATED,
          data: (
            await this.attachMappedEmployees([created ?? doc], session)
          )[0],
        };
      });
    } catch (error) {
      this.handleDuplicateError(error);
    }
  }

  async findAll(query: PositionQueryDto) {
    const {
      searchText,
      status,
      parentCategoryId,
      roleId,
      countryId,
      provinceId,
      marketId,
      employeeId,
      vanId,
      hierarchyDepth,
      page = 1,
      limit = 20,
    } = query;
    const filter: FilterQuery<Position> = {};

    if (status) filter.status = status;
    if (parentCategoryId) {
      filter.parentCategoryId = {
        $in: parentCategoryId
          .split(',')
          .map((categoryId) => categoryId.trim())
          .filter(Boolean),
      };
    }
    if (roleId) filter.roleId = roleId;
    if (countryId) filter.countryId = countryId;
    if (provinceId) filter.provinceId = provinceId;
    if (marketId) filter.marketId = marketId;
    if (employeeId) filter.employeeId = employeeId;
    if (vanId) filter.vanIds = vanId;
    if (hierarchyDepth) filter.hierarchyDepth = hierarchyDepth;

    if (searchText) {
      const regex = new RegExp(escapeRegex(searchText), 'i');
      filter.$or = [
        { positionId: regex },
        { name: regex },
        { parentCategoryId: regex },
        { countryId: regex },
        { provinceId: regex },
        { marketId: regex },
        { employeeId: regex },
        { hierarchyPath: regex },
      ];
    }

    const result = await this.paginate(filter, {
      page,
      limit,
      sort: { createdAt: -1 },
      lean: true,
    });

    return {
      statusCode: HttpStatus.OK,
      message: POSITION.FETCHED,
      data: await this.attachMappedEmployees(result.items),
      meta: result.meta,
    };
  }

  async findByPositionId(positionId: string) {
    const doc = await this.findOne({ positionId }, { lean: true });

    if (!doc) throw new NotFoundException(POSITION.NOT_FOUND);

    return {
      statusCode: HttpStatus.OK,
      message: POSITION.FETCHED,
      data: (await this.attachMappedEmployees([doc]))[0],
    };
  }

  async update(
    positionId: string,
    dto: UpdatePositionDto,
    existingSession?: ClientSession,
  ) {
    try {
      return await this.withTransaction(async (session) => {
        const existing = await this.findOne(
          { positionId },
          { session, lean: true },
        );
        if (!existing) throw new NotFoundException(POSITION.NOT_FOUND);

        // Day-started lock: the salesman's position / vans are frozen mid-day.
        const lockedChanges = changedFields(dto as any, existing as any, [
          'employeeId',
          'vanIds',
          'roleId',
          'reportTo',
          'parentCategoryId',
          'status',
        ]);
        if (lockedChanges.length) {
          await assertNotOnActiveDay(
            this.model.db,
            {
              employeeIds: [existing.employeeId, dto.employeeId],
              vanIds: [...(existing.vanIds ?? []), ...(dto.vanIds ?? [])],
            },
            `change ${lockedChanges.join(', ')} of position ${positionId}`,
            session,
          );
        }

        const nextRoleId = dto.roleId ?? existing.roleId;
        const nextVanIds = dto.vanIds ?? existing.vanIds ?? [];
        const nextOfflineAccessAllowed =
          dto.offlineAccessAllowed ?? existing.offlineAccessAllowed ?? false;
        const nextReportTo =
          dto.reportTo !== undefined ? dto.reportTo : existing.reportTo;
        const nextEmployeeId =
          dto.employeeId !== undefined
            ? dto.employeeId || undefined
            : existing.employeeId;
        if (dto.vanIds !== undefined) {
          await this.validateSalesmanVanLocked(
            existing.roleId,
            existing.vanIds ?? [],
            nextVanIds,
            session,
          );
          await this.validateSalesmanVanChangeDuringRetailing(
            existing.roleId,
            existing.employeeId,
            existing.vanIds ?? [],
            nextVanIds,
            session,
          );
        }
        await this.validateVanIds(nextVanIds);
        const role = await this.validatePositionAssignments(
          nextRoleId,
          nextVanIds,
          nextOfflineAccessAllowed,
          session,
        );
        const hierarchy = await this.getReportingHierarchy(
          nextReportTo,
          session,
          positionId,
        );
        await this.validatePositionHierarchyLevel(role, nextReportTo, session);
        if (dto.roleId !== undefined || dto.reportTo !== undefined) {
          await this.validateDescendantPositionLevels(
            positionId,
            role.roleId,
            session,
          );
        }
        await this.validateEmployeeAssignment(
          nextEmployeeId,
          positionId,
          session,
          role.name,
        );
        const holdsOwnVans = this.isVanHoldingRole(role.name);
        await this.validatePositionVanAssignments(
          nextReportTo,
          nextRoleId,
          String(role.name).trim().toUpperCase(),
          holdsOwnVans ? nextVanIds : [],
          positionId,
          session,
        );
        // Categories follow the van, for the salesman and for its driver.
        const isSalesmanRole = [SALESMAN_ROLE, DRIVER_ROLE].includes(
          String(role.name).trim().toUpperCase(),
        );
        const assignedVanCategoryIds = isSalesmanRole
          ? await this.getAssignedVanCategoryIds(nextVanIds, session)
          : undefined;
        // Non-sales vans are recomputed by rollUpVanIds after the update.
        const { vanIds: requestedVanIds, ...dtoWithoutVans } = dto;
        const normalizedDto = {
          ...dtoWithoutVans,
          ...(holdsOwnVans && requestedVanIds !== undefined
            ? { vanIds: requestedVanIds }
            : {}),
          ...(isSalesmanRole
            ? { parentCategoryId: assignedVanCategoryIds }
            : {}),
          ...(dto.name
            ? {
                name: TextNormalizer.normalize(dto.name, NormalizeType.TITLE),
              }
            : {}),
          hierarchyPath: hierarchy.positionHierarchyPath,
          hierarchyDepth: hierarchy.hierarchyDepth,
        };

        const fieldsToUnset = [
          ...(dto.reportTo !== undefined && !dto.reportTo ? ['reportTo'] : []),
          ...(dto.marketId !== undefined && !dto.marketId ? ['marketId'] : []),
          ...(dto.provinceId !== undefined && !dto.provinceId
            ? ['provinceId']
            : []),
          ...(dto.employeeId !== undefined && !dto.employeeId
            ? ['employeeId']
            : []),
        ];
        const update = fieldsToUnset.length
          ? {
              $set: Object.fromEntries(
                Object.entries(normalizedDto).filter(
                  ([key]) => !fieldsToUnset.includes(key),
                ),
              ),
              $unset: Object.fromEntries(
                fieldsToUnset.map((field) => [field, 1]),
              ),
            }
          : normalizedDto;
        await this.updateOne({ positionId }, update, {
          session,
          new: true,
        });
        if (existing.employeeId && existing.employeeId !== nextEmployeeId) {
          await this.employeeModel.updateMany(
            { employeeId: existing.employeeId, isDeleted: { $ne: true } },
            { $set: { hierarchyPath: [] } },
            { session },
          );
        }
        if (
          nextEmployeeId &&
          (dto.reportTo !== undefined || dto.employeeId !== undefined)
        ) {
          await this.employeeModel.updateOne(
            { employeeId: nextEmployeeId, isDeleted: { $ne: true } },
            { $set: { hierarchyPath: hierarchy.employeeHierarchyPath } },
            { session },
          );
        }
        if (dto.reportTo !== undefined || dto.employeeId !== undefined) {
          await this.refreshDescendantHierarchies(
            positionId,
            hierarchy.employeeHierarchyPath,
            hierarchy.positionHierarchyPath,
            hierarchy.hierarchyDepth,
            nextEmployeeId,
            session,
          );
        }
        if (existing.reportTo && existing.reportTo !== nextReportTo) {
          await this.rollUpVanIds(existing.reportTo, session);
        }
        await this.syncVanDriver(
          role.name,
          positionId,
          existing,
          { employeeId: nextEmployeeId, vanIds: nextVanIds },
          session,
        );
        await this.rollUpVanIds(positionId, session);
        const updated = await this.findOne(
          { positionId },
          { session, lean: true },
        );
        if (!updated) throw new NotFoundException(POSITION.NOT_FOUND);

        return {
          statusCode: HttpStatus.OK,
          message: POSITION.UPDATED,
          data: (await this.attachMappedEmployees([updated], session))[0],
        };
      }, existingSession);
    } catch (error) {
      this.handleDuplicateError(error);
    }
  }

  async delete(positionId: string) {
    const existing = await this.findOne({ positionId });

    if (!existing) throw new NotFoundException(POSITION.NOT_FOUND);

    await assertNotOnActiveDay(
      this.model.db,
      { employeeIds: [existing.employeeId], vanIds: existing.vanIds ?? [] },
      `delete position ${positionId}`,
    );

    const childPosition = await this.model
      .findOne({
        reportTo: positionId,
        isDeleted: { $ne: true },
      })
      .select('positionId')
      .lean();
    if (childPosition) {
      throw new ConflictException(
        `Position ${positionId} cannot be deleted while ${childPosition.positionId} reports to it`,
      );
    }

    await this.softDelete({ positionId });
    const role = await this.roleModel
      .findOne({ roleId: existing.roleId })
      .select('name')
      .lean();
    await this.syncVanDriver(role?.name, positionId, existing, {});
    await this.rollUpVanIds(existing.reportTo);
    if (existing.employeeId) {
      await this.employeeModel.updateOne(
        { employeeId: existing.employeeId, isDeleted: { $ne: true } },
        { $set: { hierarchyPath: [] } },
      );
    }

    return {
      statusCode: HttpStatus.OK,
      message: POSITION.DELETED,
      data: existing,
    };
  }

  private handleDuplicateError(error: any): never {
    if (error?.code === 11000 || error?.code === 11001) {
      throw new ConflictException(POSITION.DUPLICATE);
    }
    throw error;
  }
}
