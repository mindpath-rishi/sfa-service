import { MongooseModuleOptions } from '@nestjs/mongoose';
import mongoose, { Connection } from 'mongoose';
import { LoggerService } from 'src/core/logger/logger.service';
import { timestampsPlugin } from '../database/mongo/plugins/timestamps.plugin';
import { softDeletePlugin } from '../database/mongo/plugins/soft-delete.plugin';
import { syncAuditPlugin } from '../database/mongo/plugins/sync-audit.plugin';
import {
  deleteRestrictPlugin,
  refIntegrityPlugin,
} from '../database/mongo/plugins/ref-integrity.plugin';
import { queryGuardPlugin } from '../database/mongo/plugins/query-guard.plugin';
import { auditPlugin } from '../database/mongo/plugins/audit-logs.plugin';
import { AUDITED_MODULES } from '../database/mongo/plugins/audit-registry';

/* ==================== VALIDATION ==================== */
// Apply schema validators (required/enum/min/...) on updates too, not just on create.
mongoose.set('runValidators', true);

export const mongoConfig = (
  uri: string,
  logger: LoggerService,
): MongooseModuleOptions => ({
  uri,

  /* ==================== CONNECTION SAFETY ==================== */
  bufferCommands: false,
  serverSelectionTimeoutMS: 5000,
  connectTimeoutMS: 5000,
  socketTimeoutMS: 45000,

  autoIndex: process.env.NODE_ENV !== 'production',

  connectionFactory: (connection: Connection) => {
    logger.setContext('MongoDB');

    /* ==================== GLOBAL PLUGINS ==================== */
    connection.plugin(timestampsPlugin);
    connection.plugin(softDeletePlugin);
    connection.plugin(syncAuditPlugin);
    connection.plugin(refIntegrityPlugin);
    connection.plugin(deleteRestrictPlugin);
    connection.plugin(queryGuardPlugin);
    for (const { schema, entity, idField } of AUDITED_MODULES) {
      schema.plugin(auditPlugin, { entity, idField });
    }

    logger.info(`MongoDB initial readyState: ${connection.readyState}`);

    connection.once('open', () => {
      logger.info('MongoDB connection opened (READY)');
    });

    connection.on('disconnected', () => {
      logger.warn('MongoDB disconnected');
    });

    connection.on('error', (err) => {
      logger.error('MongoDB connection error', err);
    });

    return connection;
  },
});
