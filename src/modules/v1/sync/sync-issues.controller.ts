import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Permissions } from 'src/core/decorators/permission.decorator';
import { SuperAdminGuard } from 'src/core/guards/super-admin.guard';
import { API_MODULE, V1 } from 'src/shared/constants/api.constants';
import { PERMISSIONS } from 'src/shared/constants/permissions.constants';
import { ResolveSyncIssueDto, SyncIssuesQueryDto } from './dto/sync-issues.dto';
import { SyncIssuesService } from './sync-issues.service';
import { OfflineIntegrityService } from './offline-integrity.service';
import { RequestContextStore } from 'src/core/context/request-context';
import { BackOfficeOnly } from 'src/core/decorators/back-office-only.decorator';

/** Offline sync conflicts and failures, for Super Admin in MIS. */
@ApiTags('Offline Sync Issues')
@UseGuards(SuperAdminGuard)
@BackOfficeOnly()
@Controller({ path: API_MODULE.SYNC_ISSUES, version: V1 })
export class SyncIssuesController {
  constructor(
    private readonly syncIssuesService: SyncIssuesService,
    private readonly integrity: OfflineIntegrityService,
  ) {}

  // Declared before ':auditId' so 'data-checks' is not read as an audit id.
  @Get('data-checks')
  @Permissions(PERMISSIONS.SYNC_ISSUE_VIEW)
  @ApiOperation({
    summary:
      'Offline records (every type) with missing or wrong related data, last 30 days',
  })
  dataChecks(
    @Query('entity') entity?: string,
    @Query('ownerId') ownerId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.integrity.list({
      entity: entity || undefined,
      ownerId: ownerId?.trim() || undefined,
      page: Math.max(Number(page) || 1, 1),
      limit: Math.min(Math.max(Number(limit) || 20, 1), 100),
    });
  }

  @Post('data-checks/:entity/:id/repair')
  @Permissions(PERMISSIONS.SYNC_ISSUE_RESOLVE)
  @ApiOperation({
    summary: 'Fix a record and create its missing related records (no ERP)',
  })
  repairRecord(@Param('entity') entity: string, @Param('id') id: string) {
    return this.integrity.repair(entity, id, this.actor());
  }

  @Post('data-checks/:entity/:id/accept')
  @Permissions(PERMISSIONS.SYNC_ISSUE_RESOLVE)
  @ApiOperation({ summary: 'Accept a record as it is (nothing is changed)' })
  acceptRecord(
    @Param('entity') entity: string,
    @Param('id') id: string,
    @Body() body: { note?: string },
  ) {
    return this.integrity.accept(
      entity,
      id,
      this.actor(),
      typeof body?.note === 'string' ? body.note.slice(0, 500) : undefined,
    );
  }

  private actor() {
    const context = RequestContextStore.getStore();
    return { employeeId: context?.userId, name: context?.name };
  }

  @Get()
  @Permissions(PERMISSIONS.SYNC_ISSUE_VIEW)
  @ApiOperation({ summary: 'Operations whose latest sync attempt failed' })
  findAll(@Query() query: SyncIssuesQueryDto) {
    return this.syncIssuesService.findAll(query);
  }

  @Get(':auditId')
  @Permissions(PERMISSIONS.SYNC_ISSUE_VIEW)
  @ApiOperation({ summary: "Salesman's change vs server record, with history" })
  findOne(@Param('auditId') auditId: string) {
    return this.syncIssuesService.findOne(auditId);
  }

  @Post(':auditId/resolve')
  @Permissions(PERMISSIONS.SYNC_ISSUE_RESOLVE)
  @ApiOperation({ summary: 'Decide how the device should clear this item' })
  resolve(@Param('auditId') auditId: string, @Body() dto: ResolveSyncIssueDto) {
    return this.syncIssuesService.resolve(auditId, dto);
  }

  @Delete(':auditId/resolve')
  @Permissions(PERMISSIONS.SYNC_ISSUE_RESOLVE)
  @ApiOperation({ summary: 'Cancel a decision the device has not applied yet' })
  cancel(@Param('auditId') auditId: string) {
    return this.syncIssuesService.cancel(auditId);
  }
}
