import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import {
  ALL_PERMISSIONS,
  FIELD_PERMISSIONS,
  FIELD_ROLES,
} from 'src/shared/constants/role-permissions.constants';
import {
  DRIVER_PERMISSIONS,
  DRIVER_ROLE,
  SALESMAN_ROLE,
} from 'src/shared/constants/driver.constants';
import { Status } from 'src/shared/enums/app.enums';
import { Role } from '../database/mongo/schema/role.schema';

/**
 * Grants every role the permissions its routes need, so the global
 * PermissionsGuard does not lock anyone out.
 * - ADMIN: every permission
 * - MANAGER / TEAM_LEADER / SALESMAN: permissions of field (non back-office) routes
 *
 * Only ever adds ($addToSet); permissions removed by hand in MIS for other
 * keys are left alone. SUPER_ADMIN bypasses the guard and is not touched.
 */
@Injectable()
export class RolePermissionsSeeder {
  private readonly logger = new Logger(RolePermissionsSeeder.name);

  constructor(
    @InjectModel(Role.name) private readonly roleModel: Model<Role>,
  ) {}

  async seed(): Promise<void> {
    await this.grant(['ADMIN'], ALL_PERMISSIONS);
    await this.grant([...FIELD_ROLES], FIELD_PERMISSIONS);
    await this.seedDriverRole();
  }

  /**
   * The DRIVER role may already exist under a generated roleId, so it is found
   * by name. It reports to the same role as SALESMAN; a parent set by hand is
   * kept.
   */
  private async seedDriverRole() {
    const salesman = await this.roleModel
      .findOne({ name: SALESMAN_ROLE, isDeleted: { $ne: true } })
      .select('parentRoleId hierarchyLevel hierarchyPath')
      .lean();
    const place = {
      parentRoleId: salesman?.parentRoleId,
      hierarchyLevel: salesman?.hierarchyLevel,
      hierarchyPath: salesman?.hierarchyPath ?? [],
    };

    const existing = await this.roleModel
      .findOne({ name: DRIVER_ROLE })
      .select('parentRoleId')
      .lean();
    if (!existing) {
      await this.roleModel.create({
        roleId: DRIVER_ROLE,
        name: DRIVER_ROLE,
        displayName: 'Driver',
        description: 'Van driver; can switch to Salesman in the app',
        permissions: [...DRIVER_PERMISSIONS],
        status: Status.ACTIVE,
        ...place,
      });
      return;
    }
    await this.roleModel.updateOne(
      { _id: existing._id },
      {
        $addToSet: { permissions: { $each: [...DRIVER_PERMISSIONS] } },
        ...(!existing.parentRoleId && place.parentRoleId
          ? { $set: place }
          : {}),
      },
    );
  }

  private async grant(roleIds: string[], permissions: readonly string[]) {
    const res = await this.roleModel.updateMany(
      { roleId: { $in: roleIds }, isDeleted: { $ne: true } },
      { $addToSet: { permissions: { $each: [...permissions] } } },
    );
    this.logger.log(
      `Role permissions: ${roleIds.join(', ')} -> ${permissions.length} keys (${res.modifiedCount} updated)`,
    );
  }
}
