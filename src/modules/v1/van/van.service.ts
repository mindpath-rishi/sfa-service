import {
  DRIVER_ROLE,
  SALESMAN_ROLE,
} from 'src/shared/constants/driver.constants';
import {
  assertNotOnActiveDay,
  changedFields,
  assertRoutesNotSelectedOnVan,
} from 'src/core/database/mongo/active-day.guard';
import { escapeRegex } from 'src/core/utils/regex.util';
/**
 * Van Service
 * -----------
 * Purpose : Handles business logic for van lifecycle management
 * Used by : VanController
 *
 * Responsibilities:
 * - Create van master records
 * - Restore soft-deleted vans
 * - Fetch vans with filters and pagination
 * - Retrieve single van details
 * - Update van information
 * - Soft-delete vans
 *
 * Notes:
 * - All write operations are transaction-safe
 * - Van master acts as source of truth
 * - Soft deletes preserve audit history
 */

import { BUSINESS_TIMEZONE } from '../../../core/config/timezone';
import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  HttpStatus,
} from '@nestjs/common';

import { MongoService } from 'src/core/database/mongo/mongo.service';
import { MongoRepository } from 'src/core/database/mongo/mongo.repository';

import { Van, VanSchema } from 'src/core/database/mongo/schema/van.schema';
import {
  Employee,
  EmployeeSchema,
} from 'src/core/database/mongo/schema/employee.schema';
import {
  Province,
  ProvinceSchema,
} from 'src/core/database/mongo/schema/province.schema';
import {
  Position,
  PositionSchema,
} from 'src/core/database/mongo/schema/position.schema';
import { Role, RoleSchema } from 'src/core/database/mongo/schema/role.schema';
import {
  Route,
  RouteSchema,
} from 'src/core/database/mongo/schema/route.schema';
import {
  ProductCategory,
  ProductCategorySchema,
} from 'src/core/database/mongo/schema/product-category';
import { CreateVanDto } from './dto/create-van.dto';
import { UpdateVanDto } from './dto/update-van.dto';
import {
  ResolveVanBreakdownDto,
  UpdateVanBreakdownDto,
} from './dto/update-van-breakdown.dto';
import { VanQueryDto } from './dto/van-query.dto';
import { VAN } from './van.constants';
import { RequestContextStore } from 'src/core/context/request-context';
import { VanStatus } from 'src/shared/enums/van.enums';
import { ChangeVanDto } from './van.controller';
import { OracleRepository } from 'src/core/database/oracle/oracle.repository';
import * as XLSX from 'xlsx';
import { ClientSession } from 'mongoose';
import { EmployeeType } from 'src/shared/enums/employee.enums';
import { generatePositionId } from '../position/position-id.util';
import { TextNormalizer } from 'src/shared/utils/text-normalizer.utils';
import { NormalizeType } from 'src/shared/enums/normalize.enums';

const REPORT_TIMEZONE = BUSINESS_TIMEZONE;

@Injectable()
export class VanService extends MongoRepository<Van> {
  private readonly employeeModel;
  private readonly provinceModel;
  private readonly positionModel;
  private readonly roleModel;
  private readonly routeModel;
  private readonly productCategoryModel;

  constructor(
    mongo: MongoService,
    private readonly oracleRepository: OracleRepository,
  ) {
    super(mongo.getModel(Van.name, VanSchema));
    this.employeeModel = mongo.getModel(Employee.name, EmployeeSchema);
    this.provinceModel = mongo.getModel(Province.name, ProvinceSchema);
    this.positionModel = mongo.getModel(Position.name, PositionSchema);
    this.roleModel = mongo.getModel(Role.name, RoleSchema);
    this.routeModel = mongo.getModel(Route.name, RouteSchema);
    this.productCategoryModel = mongo.getModel(
      ProductCategory.name,
      ProductCategorySchema,
    );
  }

  private async validateProvince(provinceId?: string, session?: ClientSession) {
    if (!provinceId) return;

    const provinceQuery = this.provinceModel
      .findOne({ provinceId, status: 'ACTIVE', isDeleted: { $ne: true } })
      .select('provinceId countryId')
      .lean();
    if (session) provinceQuery.session(session);

    const province = await provinceQuery;
    if (!province) {
      throw new BadRequestException(`Active province not found: ${provinceId}`);
    }

    return province as { provinceId: string; countryId: string };
  }

  private async getSalesmanRoleId(session?: ClientSession) {
    const salesmanRoleQuery = this.roleModel
      .findOne({ name: 'SALESMAN', status: 'ACTIVE', isDeleted: { $ne: true } })
      .select('roleId')
      .lean();
    if (session) salesmanRoleQuery.session(session);
    const salesmanRole = await salesmanRoleQuery;
    if (!salesmanRole) {
      throw new BadRequestException('Active SALESMAN role not found');
    }
    return salesmanRole.roleId as string;
  }

  /**
   * Create a vacant SALESMAN position for a newly created van,
   * carrying the van's name, province, country and categories,
   * with the van assigned to it.
   */
  private async createVanPosition(
    van: Pick<Van, 'vanId' | 'name' | 'categoryIds'>,
    province: { provinceId: string; countryId: string },
    session: ClientSession,
  ) {
    const salesmanRoleId = await this.getSalesmanRoleId(session);

    // Van already mapped to an active salesman position (e.g. van restore)
    const mappedPositionQuery = this.positionModel
      .findOne({
        roleId: salesmanRoleId,
        vanIds: van.vanId,
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      })
      .select('positionId')
      .lean();
    mappedPositionQuery.session(session);
    if (await mappedPositionQuery) return;

    const name = TextNormalizer.normalize(van.name, NormalizeType.TITLE);
    const positionData = {
      name,
      roleId: salesmanRoleId,
      countryId: province.countryId,
      provinceId: province.provinceId,
      parentCategoryId: [
        ...new Set(van.categoryIds.map((categoryId) => categoryId.trim())),
      ],
      vanIds: [van.vanId],
      hierarchyPath: [],
      hierarchyDepth: 1,
      offlineAccessAllowed: false,
      status: 'ACTIVE',
      isDeleted: false,
    };

    const existingQuery = this.positionModel
      .findOne({ name })
      .select('positionId isDeleted')
      .lean();
    existingQuery.session(session);
    const existing: any = await existingQuery;

    if (existing && !existing.isDeleted) {
      throw new ConflictException(`Position already exists with name: ${name}`);
    }

    if (existing?.isDeleted) {
      await this.positionModel.updateOne(
        { _id: existing._id },
        {
          $set: positionData,
          $unset: { employeeId: 1, reportTo: 1, marketId: 1 },
        },
        { session },
      );
      return;
    }

    await this.positionModel.create(
      [
        {
          ...positionData,
          positionId: await generatePositionId(this.positionModel, session),
        },
      ],
      { session },
    );
  }

  /**
   * Keep the drivers' positions in line with the van's driver, and give a
   * driver who has an app login a position when they have none: it reports to
   * the same team leader as the van's salesman. Drivers without a login are
   * left alone.
   */
  async syncDriverPosition(
    vanId: string,
    driverEmployeeId: string | undefined,
    session: ClientSession,
  ) {
    const driverRole = await this.roleModel
      .findOne({
        name: DRIVER_ROLE,
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      })
      .select('roleId')
      .session(session)
      .lean();
    if (!driverRole) return;
    const roleId = String(driverRole.roleId);

    await this.positionModel.updateMany(
      {
        roleId,
        vanIds: vanId,
        employeeId: { $ne: driverEmployeeId ?? null },
      },
      { $pull: { vanIds: vanId } },
      { session },
    );
    if (!driverEmployeeId) return;

    const van = await this.model
      .findOne({ vanId })
      .select('name provinceId categoryIds')
      .session(session)
      .lean();
    const parentCategoryId = [...new Set(van?.categoryIds ?? [])];
    const current = await this.positionModel
      .findOne({ employeeId: driverEmployeeId, isDeleted: { $ne: true } })
      .select('positionId roleId')
      .session(session)
      .lean();
    if (current) {
      if (current.roleId === roleId) {
        await this.positionModel.updateOne(
          { positionId: current.positionId },
          { $set: { vanIds: [vanId], parentCategoryId } },
          { session },
        );
      }
      return;
    }

    const hasLogin = await this.model.db.collection('users').findOne(
      {
        profileId: driverEmployeeId,
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      },
      { session, projection: { _id: 1 } },
    );
    if (!hasLogin || !van) return;

    const salesman = await this.positionModel
      .findOne({
        roleId: await this.getSalesmanRoleId(session),
        vanIds: vanId,
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      })
      .select('reportTo hierarchyPath hierarchyDepth')
      .session(session)
      .lean();
    const province = await this.validateProvince(van.provinceId, session);
    const base = TextNormalizer.normalize(
      `${van.name} Driver`,
      NormalizeType.TITLE,
    );
    const name = (await this.positionModel
      .exists({ name: base })
      .session(session))
      ? `${base} ${driverEmployeeId}`
      : base;
    await this.positionModel.create(
      [
        {
          positionId: await generatePositionId(this.positionModel, session),
          name,
          roleId,
          countryId: province?.countryId,
          provinceId: van.provinceId,
          employeeId: driverEmployeeId,
          vanIds: [vanId],
          parentCategoryId,
          ...(salesman?.reportTo ? { reportTo: salesman.reportTo } : {}),
          hierarchyPath: salesman?.hierarchyPath ?? [],
          hierarchyDepth: salesman?.hierarchyDepth ?? 1,
          offlineAccessAllowed: false,
          status: 'ACTIVE',
          isDeleted: false,
        },
      ],
      { session },
    );

    const managers = await this.positionModel
      .find({ positionId: { $in: salesman?.hierarchyPath ?? [] } })
      .select('positionId employeeId')
      .session(session)
      .lean();
    const managerOf = new Map(
      managers.map((item: any) => [item.positionId, item.employeeId]),
    );
    await this.employeeModel.updateOne(
      { employeeId: driverEmployeeId },
      {
        $set: {
          hierarchyPath: (salesman?.hierarchyPath ?? [])
            .map((id: string) => managerOf.get(id))
            .filter(Boolean),
        },
      },
      { session },
    );
  }

  /**
   * Routes mapped to a van must belong to the van's province.
   */
  private async validateRouteProvinces(
    associatedRoutes: { routeId: string }[] | undefined,
    provinceId: string | undefined,
    session?: ClientSession,
  ) {
    const routeIds = [
      ...new Set((associatedRoutes ?? []).map((route) => route.routeId)),
    ].filter(Boolean);
    if (!routeIds.length) return;

    if (!provinceId) {
      throw new BadRequestException(
        'Select a province before mapping routes to the van',
      );
    }

    const routesQuery = this.routeModel
      .find({ routeId: { $in: routeIds }, isDeleted: { $ne: true } })
      .select('routeId provinceId')
      .lean();
    if (session) routesQuery.session(session);
    const routes = await routesQuery;
    const provinceByRouteId = new Map(
      routes.map((route: any) => [route.routeId, route.provinceId]),
    );
    const invalidRouteIds = routeIds.filter(
      (routeId) => provinceByRouteId.get(routeId) !== provinceId,
    );

    if (invalidRouteIds.length) {
      throw new BadRequestException(
        `Routes do not belong to the van province: ${invalidRouteIds.join(', ')}`,
      );
    }
  }

  private async validateProductCategories(
    categoryIds?: string[],
    session?: ClientSession,
  ) {
    if (categoryIds === undefined) return;

    const uniqueCategoryIds = [
      ...new Set(categoryIds.map((categoryId) => categoryId.trim())),
    ].filter(Boolean);
    if (!uniqueCategoryIds.length) {
      throw new BadRequestException(
        'At least one product category must be associated with the van',
      );
    }

    const categoriesQuery = this.productCategoryModel
      .find({
        categoryId: { $in: uniqueCategoryIds },
        type: 'PARENT',
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      })
      .select('categoryId')
      .lean();
    if (session) categoriesQuery.session(session);

    const categories = await categoriesQuery;
    const foundCategoryIds = new Set(
      categories.map((category: any) => category.categoryId),
    );
    const missingCategoryIds = uniqueCategoryIds.filter(
      (categoryId) => !foundCategoryIds.has(categoryId),
    );

    if (missingCategoryIds.length) {
      throw new BadRequestException(
        `Active parent product categories not found: ${missingCategoryIds.join(', ')}`,
      );
    }
  }

  private async validateDriver(
    driverEmployeeId: string,
    currentVanId?: string,
    session?: ClientSession,
  ) {
    const driverQuery = this.employeeModel
      .findOne({
        employeeId: driverEmployeeId,
        employeeType: EmployeeType.SUPPORTING_STAFF,
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      })
      .select('employeeId name')
      .lean();
    if (session) driverQuery.session(session);
    const driver = await driverQuery;
    if (!driver) {
      throw new BadRequestException(
        `Active supporting staff driver not found: ${driverEmployeeId}`,
      );
    }

    const mappedVan = await this.findOne(
      {
        driverEmployeeId,
        ...(currentVanId ? { vanId: { $ne: currentVanId } } : {}),
        isDeleted: { $ne: true },
      },
      { session, lean: true },
    );
    if (mappedVan) {
      throw new ConflictException(
        `Driver ${driverEmployeeId} is already assigned to van ${mappedVan.vanId}`,
      );
    }
    return driver;
  }

  private async getVanChangeEligibilityFilter(userId: string) {
    const employee = await this.employeeModel
      .findOne({
        employeeId: userId,
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      })
      .select('employeeId')
      .lean();

    if (!employee) {
      throw new BadRequestException(
        'An active employee position is required to change van',
      );
    }

    const position = await this.positionModel
      .findOne({
        employeeId: userId,
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      })
      .select('positionId provinceId reportTo vanIds')
      .lean();

    if (!position?.provinceId) {
      throw new BadRequestException(
        'The employee position must belong to an active province',
      );
    }
    await this.validateProvince(position.provinceId);

    const hierarchyVanIds = new Set<string>(position.vanIds || []);
    const visitedPositionIds = new Set<string>([position.positionId]);
    let reportTo = position.reportTo;

    while (reportTo && !visitedPositionIds.has(reportTo)) {
      visitedPositionIds.add(reportTo);

      const reportingPosition = await this.positionModel
        .findOne({
          positionId: reportTo,
          provinceId: position.provinceId,
          status: 'ACTIVE',
          isDeleted: { $ne: true },
        })
        .select('positionId reportTo vanIds')
        .lean();

      if (!reportingPosition) break;

      for (const vanId of reportingPosition.vanIds || []) {
        hierarchyVanIds.add(vanId);
      }
      reportTo = reportingPosition.reportTo;
    }

    // Each van is bound to its own SALESMAN position; a salesman can only
    // move to a van whose position is vacant, within the hierarchy or province.
    const vacantVanIds: string[] = await this.positionModel.distinct('vanIds', {
      roleId: await this.getSalesmanRoleId(),
      status: 'ACTIVE',
      isDeleted: { $ne: true },
      employeeId: { $in: [null, ''] },
      $or: [
        { vanIds: { $in: [...hierarchyVanIds] } },
        { provinceId: position.provinceId },
      ],
    });

    return {
      vanId: { $in: vacantVanIds },
      status: VanStatus.ACTIVE,
      isDeleted: { $ne: true },
    };
  }

  async getVanChangeOptions() {
    const userId = RequestContextStore.getStore()?.userId;
    if (!userId) {
      throw new BadRequestException('Authenticated employee is required');
    }

    const vans = await this.findLean(
      await this.getVanChangeEligibilityFilter(userId),
      { sort: { name: 1 } },
    );

    return {
      statusCode: HttpStatus.OK,
      message: VAN.FETCHED,
      data: vans,
      meta: {
        total: vans.length,
        page: 1,
        limit: vans.length,
        totalPages: vans.length ? 1 : 0,
      },
    };
  }

  async validateVanChangeOption(vanId: string, userId: string) {
    const van = await this.findOne({
      ...(await this.getVanChangeEligibilityFilter(userId)),
      vanId,
    });

    if (!van) {
      throw new BadRequestException(
        'Requested van is not available for this employee hierarchy',
      );
    }

    return van;
  }

  private normalizeVanPayload<T extends CreateVanDto | UpdateVanDto>(
    payload: T,
  ): Partial<Van> {
    return {
      ...payload,
      associatedRoutes: payload.associatedRoutes?.map((route) => ({
        routeId: route.routeId,
        day: route.day,
        fromDate: new Date(route.fromDate),
        toDate: new Date(route.toDate),
      })),
    } as Partial<Van>;
  }

  private async syncSalesmanPositionCategories(
    vanId: string,
    categoryIds: string[],
    session?: ClientSession,
  ) {
    const rolesQuery = this.roleModel
      .find({
        name: { $in: [SALESMAN_ROLE, DRIVER_ROLE] },
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      })
      .select('roleId')
      .lean();
    if (session) rolesQuery.session(session);
    const salesmanRoleIds = (await rolesQuery).map((role) => role.roleId);
    if (!salesmanRoleIds.length) return;

    await this.positionModel.updateMany(
      {
        roleId: { $in: salesmanRoleIds },
        vanIds: vanId,
        isDeleted: { $ne: true },
      },
      {
        $set: {
          parentCategoryId: [
            ...new Set(categoryIds.map((categoryId) => categoryId.trim())),
          ],
        },
      },
      { session },
    );
  }

  private async getProvinceNameMap(
    vans: { provinceId?: string }[],
  ): Promise<Map<string, string>> {
    const provinceIds = [
      ...new Set(vans.map((van) => van.provinceId).filter(Boolean)),
    ];
    const provinces = provinceIds.length
      ? await this.provinceModel
          .find({ provinceId: { $in: provinceIds } })
          .select('provinceId name')
          .lean()
      : [];

    return new Map(
      provinces.map((province: any) => [province.provinceId, province.name]),
    );
  }

  private async buildVanFilter(query: VanQueryDto) {
    const { searchText, status } = query;
    const filter: Record<string, any> = {};

    if (query.userId) {
      const position = await this.positionModel
        .findOne({
          employeeId: query.userId,
          isDeleted: { $ne: true },
        })
        .select('vanIds')
        .lean();
      filter.vanId = { $in: position?.vanIds || [] };
    }

    if (status) {
      filter.status = status;
    }

    if (query.provinceId) {
      filter.provinceId = query.provinceId;
    }

    if (searchText) {
      const regex = new RegExp(escapeRegex(searchText), 'i');
      filter.$or = [
        { vanId: regex },
        { name: regex },
        { driverName: regex },
        { vanNumber: regex },
      ];
    }

    return filter;
  }

  private getSort(query: VanQueryDto) {
    const sortFieldMap: Record<string, string> = {
      primary: 'name',
      secondary: 'vanNumber',
      owner: 'driverName',
      metric: 'capacity',
      routes: 'associatedRoutes',
      madeYear: 'madeYear',
      name: 'name',
      vanNumber: 'vanNumber',
      vanId: 'vanId',
      driverName: 'driverName',
      provinceId: 'provinceId',
      capacity: 'capacity',
      status: 'status',
      createdAt: 'createdAt',
    };
    const sortField = sortFieldMap[query.sortBy || 'createdAt'] || 'createdAt';
    const sortDirection: 1 | -1 = query.sortOrder === 'asc' ? 1 : -1;

    return { [sortField]: sortDirection };
  }

  private getExportColumns(columns?: string) {
    const definitions = [
      { key: 'primary', title: 'Van' },
      { key: 'vanId', title: 'Vehicle No.' },
      { key: 'secondary', title: 'ERP Warehouse Code' },
      { key: 'owner', title: 'Driver' },
      { key: 'provinceId', title: 'Province' },
      { key: 'metric', title: 'Capacity (Cases)' },
      { key: 'madeYear', title: 'Made Year' },
      { key: 'routes', title: 'Associated Routes' },
      { key: 'status', title: 'Status' },
    ];
    const requested = columns
      ?.split(',')
      .map((column) => column.trim())
      .filter(Boolean);

    if (!requested?.length) return definitions;

    const selected = definitions.filter((column) =>
      requested.includes(column.key),
    );

    return selected.length ? selected : definitions;
  }

  private escapePdfText(value: string) {
    return value
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
  }

  private buildPdfBuffer(title: string, rows: string[][]) {
    const [headers = [], ...dataRows] = rows;
    const pageWidth = 842;
    const pageHeight = 595;
    const margin = 28;
    const tableWidth = pageWidth - margin * 2;
    const columnWidth = tableWidth / Math.max(headers.length, 1);
    const headerY = pageHeight - 96;
    const rowHeight = 23;
    const headerHeight = 25;
    const rowsPerPage = Math.max(
      1,
      Math.floor((headerY - margin - headerHeight) / rowHeight),
    );
    const pageRows: string[][][] = [];

    for (let index = 0; index < dataRows.length; index += rowsPerPage) {
      pageRows.push(dataRows.slice(index, index + rowsPerPage));
    }

    if (!pageRows.length) pageRows.push([]);

    const formatDate = new Intl.DateTimeFormat('en-IN', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: REPORT_TIMEZONE,
    }).format(new Date());
    const fontSize = headers.length > 7 ? 6.5 : 7.5;
    const headerFontSize = headers.length > 7 ? 6.8 : 7.8;
    const textLimit = (width: number, size: number) =>
      Math.max(6, Math.floor(width / (size * 0.52)));
    const truncate = (value: string, limit: number) => {
      const cleanValue = String(value ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      return cleanValue.length > limit
        ? `${cleanValue.slice(0, Math.max(0, limit - 3))}...`
        : cleanValue;
    };
    const text = (x: number, y: number, value: string, size = fontSize) =>
      `BT /F1 ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${this.escapePdfText(value)}) Tj ET`;
    const rect = (
      x: number,
      y: number,
      width: number,
      height: number,
      mode: 'S' | 'f' = 'S',
    ) =>
      `${x.toFixed(2)} ${y.toFixed(2)} ${width.toFixed(2)} ${height.toFixed(2)} re ${mode}`;
    const objects: string[] = [];
    const pageObjectIds: number[] = [];
    const fontObjectId = 3;
    let nextObjectId = 4;

    objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
    objects[fontObjectId] =
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';

    for (const [pageIndex, rowsForPage] of pageRows.entries()) {
      const pageObjectId = nextObjectId;
      const contentObjectId = nextObjectId + 1;
      nextObjectId += 2;
      pageObjectIds.push(pageObjectId);

      const commands: string[] = [
        '0.08 0.13 0.2 rg',
        text(margin, pageHeight - 42, title, 16),
        '0.35 0.43 0.53 rg',
        text(
          margin,
          pageHeight - 62,
          `Generated ${formatDate} - ${dataRows.length} row(s)`,
          8,
        ),
        text(
          pageWidth - margin - 84,
          pageHeight - 62,
          `Page ${pageIndex + 1} of ${pageRows.length}`,
          8,
        ),
        '0.15 0.39 0.92 rg',
        rect(margin, headerY, tableWidth, headerHeight, 'f'),
        '1 1 1 rg',
        ...headers.map((header, columnIndex) =>
          text(
            margin + columnIndex * columnWidth + 5,
            headerY + 9,
            truncate(header, textLimit(columnWidth - 10, headerFontSize)),
            headerFontSize,
          ),
        ),
      ];

      rowsForPage.forEach((row, rowIndex) => {
        const y = headerY - (rowIndex + 1) * rowHeight;

        if (rowIndex % 2 === 0) {
          commands.push(
            '0.96 0.98 1 rg',
            rect(margin, y, tableWidth, rowHeight, 'f'),
          );
        }

        commands.push(
          '0.85 0.89 0.94 RG',
          rect(margin, y, tableWidth, rowHeight),
        );
        commands.push('0.08 0.13 0.2 rg');

        row.forEach((value, columnIndex) => {
          const x = margin + columnIndex * columnWidth;
          commands.push(
            '0.85 0.89 0.94 RG',
            rect(x, y, columnWidth, rowHeight),
            '0.08 0.13 0.2 rg',
            text(
              x + 5,
              y + 8,
              truncate(value, textLimit(columnWidth - 10, fontSize)),
              fontSize,
            ),
          );
        });
      });

      const content = commands.join('\n');

      objects[pageObjectId] =
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 ${fontObjectId} 0 R >> >> /Contents ${contentObjectId} 0 R >>`;
      objects[contentObjectId] =
        `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
    }

    objects[2] = `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjectIds.length} >>`;

    let pdf = '%PDF-1.4\n';
    const offsets = [0];

    for (let id = 1; id < objects.length; id += 1) {
      if (!objects[id]) continue;
      offsets[id] = Buffer.byteLength(pdf);
      pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
    }

    const xrefOffset = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;

    for (let id = 1; id < objects.length; id += 1) {
      pdf += `${String(offsets[id] ?? 0).padStart(10, '0')} 00000 n \n`;
    }

    pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

    return Buffer.from(pdf);
  }

  /**
   * Create Van
   * ----------
   * Purpose : Create new van or restore soft-deleted van
   *
   * Flow:
   * - Check for existing van (including soft-deleted)
   * - Restore soft-deleted van if found
   * - Create new van if not exists
   *
   * Notes:
   * - Operation is fully transactional
   * - Prevents duplicate active vans
   */
  async create(payload: CreateVanDto) {
    return this.withTransaction(async (session) => {
      // Check existing van (including soft-deleted)
      const existing = await this.findOne(
        {
          $or: [{ vanId: payload.vanId }, { vanNumber: payload.vanNumber }],
        },
        { session, includeDeleted: true },
      );

      // Prevent duplicate active van
      if (existing && !existing.isDeleted) {
        throw new ConflictException(VAN.DUPLICATE);
      }

      await this.validateProductCategories(payload.categoryIds, session);
      const province = await this.validateProvince(payload.provinceId, session);
      if (!province) {
        throw new BadRequestException('Province is required');
      }
      await this.validateRouteProvinces(
        payload.associatedRoutes,
        payload.provinceId,
        session,
      );
      const driverEmployeeId = payload.driverEmployeeId?.trim() || undefined;
      const driver = driverEmployeeId
        ? await this.validateDriver(driverEmployeeId, undefined, session)
        : null;
      // Never store an empty driver: driverEmployeeId has a unique sparse index
      const { driverEmployeeId: _driverEmployeeId, ...vanPayload } = payload;
      const normalizedPayload = {
        ...vanPayload,
        ...(driver ? { driverEmployeeId, driverName: driver.name } : {}),
      } as CreateVanDto & { driverName?: string };

      // Restore soft-deleted van
      if (existing?.isDeleted) {
        await this.updateById(
          existing._id.toString(),
          {
            $set: this.normalizeVanPayload({
              ...normalizedPayload,
              status: 'ACTIVE',
              isDeleted: false,
            } as CreateVanDto),
            ...(driver
              ? {}
              : { $unset: { driverEmployeeId: 1, driverName: 1 } }),
          },
          { session },
        );
        await this.createVanPosition(normalizedPayload, province, session);
        await this.syncDriverPosition(
          existing.vanId,
          driverEmployeeId,
          session,
        );

        return {
          statusCode: HttpStatus.OK,
          message: VAN.CREATED,
          data: { vanId: existing.vanId },
        };
      }

      // Create new van
      const van = await this.save(this.normalizeVanPayload(normalizedPayload), {
        session,
      });
      await this.createVanPosition(normalizedPayload, province, session);
      await this.syncDriverPosition(payload.vanId, driverEmployeeId, session);

      return {
        statusCode: HttpStatus.CREATED,
        message: VAN.CREATED,
        data: van,
      };
    });
  }

  /**
   * Sync Vans From ERP Oracle
   * -------------------------
   * Source table : VAN_MASTER
   * Target table : vans
   */
  async syncVansFromERP() {
    if (!this.oracleRepository.isEnabled()) {
      return {
        statusCode: HttpStatus.OK,
        message: 'OracleDB is disabled. Van sync skipped.',
        data: {
          synced: 0,
          skipped: true,
        },
      };
    }

    const toStringSafe = (value: any): string => {
      return String(value ?? '').trim();
    };

    const rows = await this.oracleRepository.query<any>(
      `
    SELECT
      VC_WAREHOUSE_CODE AS "warehouseCode",
      VC_WAREHOUSE_DESC AS "warehouseDesc",
      VC_ADD1           AS "provinceName",
      VC_ADD2           AS "address2",
      VC_MASTER_CODE    AS "masterCode"
    FROM VAN_MASTER
    WHERE VC_WAREHOUSE_CODE IS NOT NULL
    `,
    );

    if (!rows.length) {
      return {
        statusCode: HttpStatus.OK,
        message: 'No vans found from ERP.',
        data: {
          synced: 0,
        },
      };
    }

    /**
     * Deduplicate by warehouse code because vanId is unique in Mongo.
     */
    const uniqueRowsMap = new Map<string, any>();

    for (const row of rows) {
      const warehouseCode = toStringSafe(row.warehouseCode);

      if (!warehouseCode) continue;

      uniqueRowsMap.set(warehouseCode, row);
    }

    const uniqueRows = Array.from(uniqueRowsMap.values());

    const provinceNameByKey = new Map<
      string,
      { provinceId: string; countryId: string }
    >();
    const ambiguousProvinceNames = new Set<string>();
    const provinceNames = Array.from(
      new Set(
        uniqueRows
          .map((row) => toStringSafe(row.provinceName).toLowerCase())
          .filter(Boolean),
      ),
    );
    const provinces = provinceNames.length
      ? await this.provinceModel
          .find({ status: 'ACTIVE', isDeleted: { $ne: true } })
          .select('provinceId countryId name')
          .lean()
      : [];
    for (const province of provinces as any[]) {
      const key = toStringSafe(province.name).toLowerCase();
      if (!provinceNames.includes(key)) continue;
      if (provinceNameByKey.has(key)) {
        provinceNameByKey.delete(key);
        ambiguousProvinceNames.add(key);
        continue;
      }
      if (!ambiguousProvinceNames.has(key)) {
        provinceNameByKey.set(key, {
          provinceId: province.provinceId,
          countryId: province.countryId,
        });
      }
    }

    const operations = uniqueRows.map((row) => {
      const warehouseCode = toStringSafe(row.warehouseCode);

      const vanId = warehouseCode;
      const vanNumber = warehouseCode;

      const name =
        toStringSafe(row.warehouseDesc) ||
        toStringSafe(row.masterCode) ||
        warehouseCode;
      const province = provinceNameByKey.get(
        toStringSafe(row.provinceName).toLowerCase(),
      );

      return {
        updateOne: {
          filter: {
            vanId,
          },
          update: {
            $set: {
              vanId,
              name,
              vanNumber,
              ...(province ? { provinceId: province.provinceId } : {}),
            },
            $setOnInsert: {
              associatedRoutes: [],
            },
          },
          upsert: true,
        },
      };
    });

    if (!operations.length) {
      return {
        statusCode: HttpStatus.OK,
        message: 'No valid vans found from ERP.',
        data: {
          synced: 0,
        },
      };
    }

    const result = await this.withTransaction(async (session) => {
      const writeResult = await this.model.bulkWrite(operations, {
        ordered: false,
        session,
      });

      for (const row of uniqueRows) {
        const warehouseCode = toStringSafe(row.warehouseCode);
        const province = provinceNameByKey.get(
          toStringSafe(row.provinceName).toLowerCase(),
        );
        if (!province) continue;

        const name =
          toStringSafe(row.warehouseDesc) ||
          toStringSafe(row.masterCode) ||
          warehouseCode;
        await this.createVanPosition(
          { vanId: warehouseCode, name, categoryIds: [] },
          province,
          session,
        );
      }

      return writeResult;
    });

    return {
      statusCode: HttpStatus.OK,
      message: 'ERP vans synced successfully.',
      data: {
        totalERPRecords: rows.length,
        totalUniqueRecords: uniqueRows.length,
        totalValidRecords: operations.length,
        inserted: result.upsertedCount || 0,
        updated: result.modifiedCount || 0,
        matched: result.matchedCount || 0,
        synced: operations.length,
      },
    };
  }

  /**
   * Get Vans (List)
   * --------------
   * Purpose : Retrieve vans with filtering and pagination
   *
   * Supports:
   * - Status-based filtering
   * - Free-text search
   * - Pagination & sorting
   */
  async findAll(query: VanQueryDto) {
    const { page = 1, limit = 20 } = query;

    const result = await this.paginate(await this.buildVanFilter(query), {
      page,
      limit,
      sort: this.getSort(query),
      lean: true,
    });
    const provinceNameById = await this.getProvinceNameMap(result.items);

    return {
      statusCode: HttpStatus.OK,
      message: VAN.FETCHED,
      data: result.items.map((van: any) => ({
        ...van,
        provinceName: van.provinceId
          ? provinceNameById.get(van.provinceId) || ''
          : '',
      })),
      meta: result.meta,
    };
  }

  async exportVans(
    query: VanQueryDto & { fileType?: 'excel' | 'pdf'; columns?: string },
  ) {
    const columns = this.getExportColumns(query.columns);
    const vans = await this.findLean(await this.buildVanFilter(query), {
      sort: this.getSort(query),
    });
    const provinceNameById = await this.getProvinceNameMap(vans);
    const exportRows = vans.map((van: any) => {
      const routes = Array.isArray(van.associatedRoutes)
        ? van.associatedRoutes
        : [];
      const values: Record<string, string> = {
        primary: van.name || '',
        vanId: van.vanId || '',
        secondary: van.vanNumber || '',
        owner: van.driverName || '',
        provinceId: van.provinceId
          ? provinceNameById.get(van.provinceId) || van.provinceId
          : '',
        metric: van.capacity !== undefined ? String(van.capacity) : '',
        madeYear: van.madeYear !== undefined ? String(van.madeYear) : '',
        routes: routes
          .map((route: any) => {
            const fromDate = route.fromDate
              ? new Date(route.fromDate).toISOString().slice(0, 10)
              : '';
            const toDate = route.toDate
              ? new Date(route.toDate).toISOString().slice(0, 10)
              : '';

            return [
              route.routeId,
              fromDate && toDate ? `${fromDate} to ${toDate}` : '',
            ]
              .filter(Boolean)
              .join(' ');
          })
          .filter(Boolean)
          .join(', '),
        status: van.status || '',
      };

      return columns.map((column) => values[column.key] ?? '');
    });
    const headerRow = columns.map((column) => column.title);

    if (query.fileType === 'pdf') {
      return {
        buffer: this.buildPdfBuffer('Van Listing', [headerRow, ...exportRows]),
        fileName: 'van-listing.pdf',
        mimeType: 'application/pdf',
      };
    }

    const worksheet = XLSX.utils.aoa_to_sheet([headerRow, ...exportRows]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Vans');

    return {
      buffer: XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }),
      fileName: 'van-listing.xlsx',
      mimeType:
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    };
  }

  async findByVanId(vanId: string) {
    const today = new Date();

    const pipeline: any[] = [
      { $match: { vanId, isDeleted: false } },

      {
        $unwind: {
          path: '$associatedRoutes',
          preserveNullAndEmptyArrays: true,
        },
      },

      /**
       * ✅ lookup route
       */
      {
        $lookup: {
          from: 'route_master',
          let: { routeId: '$associatedRoutes.routeId' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$routeId', '$$routeId'] },
              },
            },
            {
              $project: {
                _id: 0,
                routeId: 1,
                name: 1,
                day: 1,
                distance: 1,
                provinceId: 1,
                marketId: 1,
                status: 1,
              },
            },
          ],
          as: 'route',
        },
      },

      {
        $addFields: {
          route: { $arrayElemAt: ['$route', 0] },
        },
      },

      /**
       * ✅ active flag
       */
      {
        $addFields: {
          isActive: {
            $and: [
              { $lte: ['$associatedRoutes.fromDate', today] },
              { $gte: ['$associatedRoutes.toDate', today] },
            ],
          },
        },
      },

      /**
       * 🚀 REMOVE DUPLICATES HERE (KEY FIX)
       */
      {
        $group: {
          _id: {
            vanId: '$vanId',
            routeId: '$associatedRoutes.routeId',
          },

          vanId: { $first: '$vanId' },
          name: { $first: '$name' },
          vanNumber: { $first: '$vanNumber' },
          driverName: { $first: '$driverName' },
          provinceId: { $first: '$provinceId' },
          categoryIds: { $first: '$categoryIds' },
          capacity: { $first: '$capacity' },
          madeYear: { $first: '$madeYear' },
          status: { $first: '$status' },

          routeData: {
            $first: {
              routeId: '$associatedRoutes.routeId',
              day: '$associatedRoutes.day',
              fromDate: '$associatedRoutes.fromDate',
              toDate: '$associatedRoutes.toDate',
              isActive: '$isActive',
              route: '$route',
            },
          },
        },
      },

      /**
       * ✅ regroup by van
       */
      {
        $group: {
          _id: '$vanId',
          vanId: { $first: '$vanId' },
          name: { $first: '$name' },
          vanNumber: { $first: '$vanNumber' },
          driverName: { $first: '$driverName' },
          provinceId: { $first: '$provinceId' },
          categoryIds: { $first: '$categoryIds' },
          capacity: { $first: '$capacity' },
          madeYear: { $first: '$madeYear' },
          status: { $first: '$status' },

          routes: {
            $push: '$routeData',
          },
        },
      },

      /**
       * ✅ active route
       */
      {
        $addFields: {
          activeRoute: {
            $first: {
              $filter: {
                input: '$routes',
                as: 'r',
                cond: { $eq: ['$$r.isActive', true] },
              },
            },
          },
        },
      },
      {
        $project: {
          _id: 0,
          vanId: 1,
          name: 1,
          vanNumber: 1,
          driverName: 1,
          provinceId: 1,
          categoryIds: 1,
          capacity: 1,
          madeYear: 1,
          status: 1,
          activeRoute: 1,
          routes: 1,
        },
      },
    ];

    const result = await this.model.aggregate(pipeline);
    const doc = result?.[0];

    if (!doc) {
      throw new NotFoundException(VAN.NOT_FOUND);
    }

    return {
      statusCode: HttpStatus.OK,
      message: VAN.FETCHED,
      data: doc,
    };
  }

  /**
   * Update Van
   * ----------
   * Purpose : Update editable van master fields
   *
   * Notes:
   * - Identity fields remain unchanged
   */
  async update(vanId: string, dto: UpdateVanDto) {
    await this.withTransaction(async (session) => {
      const existing = await this.findOne({ vanId }, { session });

      if (!existing) {
        throw new NotFoundException(VAN.NOT_FOUND);
      }

      // Day-started lock (categories and driver may change mid-day):
      // - status of a van out on its day is frozen
      // - the route the user selected today can't be removed / changed
      const currentVan = existing.toObject
        ? existing.toObject()
        : (existing as any);
      if (changedFields(dto as any, currentVan, ['status']).length) {
        await assertNotOnActiveDay(
          this.model.db,
          { vanIds: [vanId] },
          `change status of van ${vanId}`,
          session,
        );
      }
      if (dto.associatedRoutes !== undefined) {
        const entriesFor = (routes: any[] | undefined, routeId: string) =>
          (routes ?? []).filter((r) => String(r?.routeId) === routeId);
        const touchedRouteIds = [
          ...new Set<string>(
            (currentVan.associatedRoutes ?? []).map((r: any) =>
              String(r?.routeId),
            ),
          ),
        ].filter(
          (routeId) =>
            changedFields(
              { r: entriesFor(dto.associatedRoutes as any[], routeId) },
              { r: entriesFor(currentVan.associatedRoutes, routeId) },
              ['r'],
            ).length > 0,
        );
        await assertRoutesNotSelectedOnVan(
          this.model.db,
          vanId,
          touchedRouteIds,
          `change or remove the selected route on van ${vanId}`,
          session,
        );
      }

      if (dto.vanNumber && dto.vanNumber !== existing.vanNumber) {
        const duplicate = await this.findOne(
          { vanNumber: dto.vanNumber },
          { session },
        );

        if (duplicate && duplicate.vanId !== vanId) {
          throw new ConflictException(VAN.DUPLICATE);
        }
      }

      await this.validateProductCategories(dto.categoryIds, session);
      await this.validateProvince(dto.provinceId, session);
      if (dto.associatedRoutes !== undefined || dto.provinceId !== undefined) {
        await this.validateRouteProvinces(
          dto.associatedRoutes ?? existing.associatedRoutes,
          dto.provinceId ?? existing.provinceId,
          session,
        );
      }
      const driverEmployeeId =
        typeof dto.driverEmployeeId === 'string'
          ? dto.driverEmployeeId.trim()
          : dto.driverEmployeeId;
      const clearDriver =
        dto.driverEmployeeId !== undefined && !driverEmployeeId;
      const driver = driverEmployeeId
        ? await this.validateDriver(driverEmployeeId, vanId, session)
        : null;
      const { driverEmployeeId: _driverEmployeeId, ...vanDto } = dto;
      const vanUpdate = this.normalizeVanPayload({
        ...vanDto,
        ...(driver ? { driverEmployeeId, driverName: driver.name } : {}),
      });
      await this.updateOne(
        { vanId },
        clearDriver
          ? {
              $set: vanUpdate,
              $unset: { driverEmployeeId: 1, driverName: 1 },
            }
          : vanUpdate,
        {
          session,
        },
      );
      if (dto.driverEmployeeId !== undefined) {
        await this.syncDriverPosition(
          vanId,
          driverEmployeeId || undefined,
          session,
        );
      }
      if (dto.categoryIds !== undefined) {
        await this.syncSalesmanPositionCategories(
          vanId,
          dto.categoryIds,
          session,
        );
      }
    });
    const updated = await this.findByVanId(vanId);

    return {
      ...updated,
      message: VAN.UPDATED,
    };
  }

  async updateBreakdown(dto: UpdateVanBreakdownDto) {
    const vanIds = dto.vanIds.map((vanId) => vanId.trim()).filter(Boolean);
    const vans = await this.findLean({ vanId: { $in: vanIds } });
    const foundVanIds = new Set(vans.map((van) => van.vanId));
    const missingVanIds = vanIds.filter((vanId) => !foundVanIds.has(vanId));

    if (missingVanIds.length) {
      throw new BadRequestException(
        `Van not found: ${missingVanIds.join(', ')}`,
      );
    }

    await Promise.all(
      vanIds.map((vanId) => {
        const query = this.model.updateOne(
          { vanId, isDeleted: { $ne: true } },
          {
            $set: {
              status: VanStatus.BREAKDOWN,
              breakdownReason: dto.reason,
              breakdownAt: new Date(),
            },
            $unset: {
              breakdownResolvedAt: 1,
              breakdownResolvedBy: 1,
              breakdownResolvedRemark: 1,
            },
          },
        );
        (query as any)._auditMetadata = {
          breakdownReason: dto.reason,
        };
        return query.exec();
      }),
    );

    return {
      statusCode: HttpStatus.OK,
      message: 'Van breakdown updated successfully',
      data: {
        vanIds,
        status: VanStatus.BREAKDOWN,
        reason: dto.reason,
      },
    };
  }

  /**
   * Mark broken-down vans as working (manager). Breakdown stays in force
   * until this is done, so users cannot pick the van in the meantime.
   */
  async resolveBreakdown(dto: ResolveVanBreakdownDto) {
    const vanIds = dto.vanIds.map((vanId) => vanId.trim()).filter(Boolean);
    const vans = await this.findLean({
      vanId: { $in: vanIds },
      isDeleted: { $ne: true },
    });
    const notBroken = vanIds.filter(
      (vanId) =>
        !vans.some(
          (van) => van.vanId === vanId && van.status === VanStatus.BREAKDOWN,
        ),
    );
    if (notBroken.length) {
      throw new BadRequestException(
        `Van not in breakdown: ${notBroken.join(', ')}`,
      );
    }

    const resolvedBy = RequestContextStore.getStore()?.userId;
    const remark = dto.remark?.trim() || 'Marked as working';
    await Promise.all(
      vanIds.map((vanId) => {
        const query = this.model.updateOne(
          { vanId, isDeleted: { $ne: true }, status: VanStatus.BREAKDOWN },
          {
            $set: {
              status: VanStatus.ACTIVE,
              breakdownResolvedAt: new Date(),
              breakdownResolvedBy: resolvedBy,
              breakdownResolvedRemark: remark,
            },
            $unset: { breakdownReason: 1 },
          },
        );
        (query as any)._auditMetadata = { breakdownResolvedRemark: remark };
        return query.exec();
      }),
    );

    return {
      statusCode: HttpStatus.OK,
      message: 'Vehicle marked as working',
      data: { vanIds, status: VanStatus.ACTIVE, remark },
    };
  }

  /**
   * Delete Van (Soft Delete)
   * -----------------------
   * Purpose : Soft delete van
   *
   * Flow:
   * - Validate existing van
   * - Mark van as deleted
   *
   * Notes:
   * - Records remain for audit purposes
   */
  async delete(vanId: string) {
    const deletedVan = await this.withTransaction(async (session) => {
      const existing = await this.findOne(
        { vanId, isDeleted: false },
        { session },
      );

      if (!existing) {
        throw new NotFoundException(VAN.NOT_FOUND);
      }

      await assertNotOnActiveDay(
        this.model.db,
        { vanIds: [vanId] },
        `delete van ${vanId}`,
        session,
      );
      await this.softDelete({ vanId }, { session });
      await this.model.updateOne(
        { vanId },
        { $unset: { driverEmployeeId: 1, driverName: 1 } },
        { session },
      );
      await this.positionModel.updateMany(
        { vanIds: vanId },
        { $pull: { vanIds: vanId } },
        { session },
      );

      return existing;
    });

    return {
      statusCode: HttpStatus.OK,
      message: VAN.DELETED,
      data: deletedVan,
    };
  }

  async getVanMappedRoutes() {
    const ctx: any = RequestContextStore.getStore();
    const userId = ctx?.userId;

    const today = new Date();
    const position = await this.positionModel
      .findOne({
        employeeId: userId,
        isDeleted: { $ne: true },
      })
      .select('vanIds')
      .lean();

    const pipeline: any[] = [
      /**
       * ✅ Match vans for logged-in user
       */
      {
        $match: {
          vanId: { $in: position?.vanIds || [] },
          status: VanStatus.ACTIVE,
          isDeleted: false,
        },
      },

      /**
       * ✅ Unwind routes
       */
      {
        $unwind: {
          path: '$associatedRoutes',
          // A user can be assigned to a van before routes are assigned to it.
          // Keep that van in the result and return an empty routes array.
          preserveNullAndEmptyArrays: false,
        },
      },

      /**
       * ✅ Lookup route details
       */
      {
        $lookup: {
          from: 'route_master',
          localField: 'associatedRoutes.routeId',
          foreignField: 'routeId',
          as: 'route',
        },
      },

      /**
       * ✅ Convert route array → object
       */
      {
        $addFields: {
          route: { $arrayElemAt: ['$route', 0] },
        },
      },

      /**
       * ✅ Calculate active flag
       */
      {
        $addFields: {
          isActive: {
            $and: [
              { $lte: ['$associatedRoutes.fromDate', today] },
              { $gte: ['$associatedRoutes.toDate', today] },
            ],
          },
        },
      },

      /**
       * ✅ Shape flat structure before grouping
       */
      {
        $project: {
          _id: 0,
          vanId: '$vanId',
          vanName: '$name',
          vanNumber: '$vanNumber',
          provinceId: '$provinceId',
          categoryIds: '$categoryIds',
          status: '$status',
          routeId: '$associatedRoutes.routeId',
          day: '$associatedRoutes.day',
          fromDate: '$associatedRoutes.fromDate',
          toDate: '$associatedRoutes.toDate',
          isActive: 1,
          route: {
            routeId: '$route.routeId',
            name: '$route.name',
            distance: '$route.distance',
            day: '$route.day',
            status: '$route.status',
            outletCount: '$route.outletCount',
            provinceId: '$route.provinceId',
            marketId: '$route.marketId',
            countryId: '$route.countryId',
            customerCategoryId: '$route.customerCategoryId',
          },
        },
      },

      /**
       * 🚀 Group by van (MAIN FIX)
       */
      {
        $group: {
          _id: '$vanId',
          vanName: { $first: '$vanName' },
          vanId: { $first: '$vanId' },
          vanNumber: { $first: '$vanNumber' },
          provinceId: { $first: '$provinceId' },
          categoryIds: { $first: '$categoryIds' },
          status: { $first: '$status' },
          routes: {
            $push: {
              routeId: '$routeId',
              day: '$day',
              fromDate: '$fromDate',
              toDate: '$toDate',
              isActive: '$isActive',
              route: '$route',
            },
          },
        },
      },

      /**
       * ✅ Final response shape
       */
      {
        $project: {
          _id: 0,
          vanName: 1,
          vanId: 1,
          vanNumber: 1,
          provinceId: 1,
          categoryIds: 1,
          status: 1,
          routes: {
            $filter: {
              input: '$routes',
              as: 'mappedRoute',
              cond: { $ne: ['$$mappedRoute.routeId', null] },
            },
          },
        },
      },
    ];

    const result = await this.model.aggregate(pipeline);

    if (!result || result.length === 0) {
      throw new NotFoundException(VAN.NOT_FOUND);
    }

    return {
      statusCode: HttpStatus.OK,
      message: VAN.FETCHED,
      data: result[0],
    };
  }

  async changeVan(
    dto: ChangeVanDto,
    /** set by an approved van change request: the sanctioned mid-day path */
    options?: { viaChangeRequest?: boolean },
  ) {
    const { oldVanId, vanId, employeeId } = dto;

    if (oldVanId === vanId) {
      throw new BadRequestException('Old and new van cannot be same');
    }

    await this.validateVanChangeOption(vanId, employeeId);
    if (!options?.viaChangeRequest) {
      await assertNotOnActiveDay(
        this.model.db,
        { employeeIds: [employeeId], vanIds: [oldVanId, vanId] },
        `change van of employee ${employeeId}`,
      );
    }

    await this.withTransaction(async (session) => {
      const employee = await this.employeeModel
        .findOne({
          employeeId,
          status: 'ACTIVE',
          isDeleted: { $ne: true },
        })
        .select('employeeId')
        .session(session)
        .lean();

      if (!employee) {
        throw new BadRequestException(
          'An active employee position is required to change van',
        );
      }

      const position = await this.positionModel
        .findOne({
          employeeId,
          status: 'ACTIVE',
          isDeleted: { $ne: true },
        })
        .select('positionId offlineAccessAllowed')
        .session(session)
        .lean();

      if (!position) {
        throw new BadRequestException('Active employee position not found');
      }

      // Positions keep their van; the salesman moves to the new van's position
      const targetPosition = await this.positionModel
        .findOne({
          roleId: await this.getSalesmanRoleId(session),
          vanIds: vanId,
          status: 'ACTIVE',
          isDeleted: { $ne: true },
        })
        .select('positionId employeeId hierarchyPath')
        .session(session)
        .lean();

      if (!targetPosition) {
        throw new BadRequestException(
          `Salesman position not found for van: ${vanId}`,
        );
      }
      if (
        targetPosition.employeeId &&
        targetPosition.employeeId !== employeeId
      ) {
        throw new ConflictException(
          `Van ${vanId} position is already assigned to ${targetPosition.employeeId}`,
        );
      }

      await this.positionModel.updateOne(
        { positionId: position.positionId },
        { $unset: { employeeId: 1 } },
        { session },
      );
      // Offline access follows the salesman to the new van's position
      await this.positionModel.updateOne(
        { positionId: targetPosition.positionId },
        {
          $set: {
            employeeId,
            offlineAccessAllowed: position.offlineAccessAllowed === true,
          },
        },
        { session },
      );

      const reportingPositions = targetPosition.hierarchyPath?.length
        ? await this.positionModel
            .find({ positionId: { $in: targetPosition.hierarchyPath } })
            .select('positionId employeeId')
            .session(session)
            .lean()
        : [];
      const employeeIdByPositionId = new Map(
        reportingPositions.map((reporting) => [
          reporting.positionId,
          reporting.employeeId,
        ]),
      );
      await this.employeeModel.updateOne(
        { employeeId, isDeleted: { $ne: true } },
        {
          $set: {
            hierarchyPath: (targetPosition.hierarchyPath || [])
              .map((positionId) => employeeIdByPositionId.get(positionId))
              .filter(Boolean),
          },
        },
        { session },
      );
    });

    return {
      statusCode: HttpStatus.OK,
      message: 'Van changed successfully',
      data: {
        oldVanId,
        newVanId: vanId,
        employeeId,
      },
    };
  }
}
