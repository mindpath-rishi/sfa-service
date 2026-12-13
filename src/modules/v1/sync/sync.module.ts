import { SaleModule } from '../sale/sale.module';
import { Module } from '@nestjs/common';

import { SyncController } from './sync.controller';
import { SyncService } from './sync.service';
import { SyncIssuesController } from './sync-issues.controller';
import { SyncIssuesService } from './sync-issues.service';
import { OfflineIntegrityService } from './offline-integrity.service';
import { NotificationModule } from '../notification/notification.module';

@Module({
  imports: [NotificationModule, SaleModule],
  controllers: [SyncController, SyncIssuesController],
  providers: [SyncService, SyncIssuesService, OfflineIntegrityService],
  exports: [SyncService],
})
export class SyncModule {}
