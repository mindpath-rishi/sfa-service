import { Logger, Module } from '@nestjs/common';
import { LocalStorageProvider } from './local.storage.provider';
export const STORAGE_PROVIDER = 'STORAGE_PROVIDER';

/**
 * Images, photos and documents are stored on the server's own disk
 * (`uploads/`, a persistent volume in production). No third-party / cloud
 * storage (e.g. Cloudinary) is used, regardless of configuration.
 */
if (process.env.STORAGE_DRIVER && process.env.STORAGE_DRIVER !== 'LOCAL') {
  new Logger('StorageModule').warn(
    `STORAGE_DRIVER=${process.env.STORAGE_DRIVER} is ignored: uploads are always stored locally.`,
  );
}

@Module({
  providers: [{ provide: STORAGE_PROVIDER, useClass: LocalStorageProvider }],
  exports: [STORAGE_PROVIDER],
})
export class StorageModule {}
