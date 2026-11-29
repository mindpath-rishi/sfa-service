import './core/config/timezone'; // first: sets the business time zone (TZ)
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { RequestMethod, ValidationPipe, VersioningType } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import helmet from 'helmet';
import compression from 'compression';
import { GlobalExceptionFilter } from './core/filters/exception.filter';
import { ResponseInterceptor } from './core/interceptors/response.interceptor';
import * as bodyParser from 'body-parser';
import { Logger, PinoLogger } from 'nestjs-pino';
import cookieParser from 'cookie-parser';
import { utcIsoMiddleware } from './core/middlewares/utc-iso.middleware';
import { API_MODULE, API_PREFIX, V1 } from './shared/constants/api.constants';
import {
  BODY_PARSER_LIMIT,
  ENVIRONMENT,
  SWAGGER_API_DESCRIPTION,
  SWAGGER_API_TITLE,
  SWAGGER_API_VERSION,
  SWAGGER_AUTH,
  SWAGGER_ENDPOINT,
} from './shared/constants/app.constants';
import { RequestContextInterceptor } from './core/interceptors/request-context.interceptor';
import { LoggerService } from './core/logger/logger.service';
import { AppLogger } from './core/logger/app-logger';
import { NestExpressApplication } from '@nestjs/platform-express';
import { join } from 'path';
import { SeederRunner } from './core/seeds/seed.runner';
import { CustomerService } from './modules/v1/customer/customer.service';
import * as oracledb from 'oracledb';
import { ORACLE_POOL } from './core/database/oracle/oracle.provider';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Hold Nest's startup logs until pino is attached, so they share its format.
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));

  app.useStaticAssets(join(process.cwd(), 'uploads'), {
    prefix: '/uploads',
  });

  const logger = await app.resolve(LoggerService);
  AppLogger.init(await app.resolve(LoggerService));
  registerProcessErrorHandlers(logger);

  /* ---------------- ORACLE POOL STARTUP CHECK ---------------- */
  try {
    const oraclePool = app.get<oracledb.Pool>(ORACLE_POOL, {
      strict: false,
    });

    if (oraclePool) {
      logger.setContext('OracleDB');

      logger.info(
        `OracleDB pool ready: open=${oraclePool.connectionsOpen}, inUse=${oraclePool.connectionsInUse}`,
      );
    }
  } catch (error) {
    logger.error('OracleDB pool initialization failed', error);
    throw error;
  }

  /* ---------------- SECURITY & PERF ---------------- */
  app.use(helmet());
  app.use(compression());
  app.use(cookieParser());

  /* ---------------- REQUEST SIZE LIMIT ---------------- */
  app.use(bodyParser.json({ limit: BODY_PARSER_LIMIT }));
  app.use(bodyParser.urlencoded({ extended: true, limit: BODY_PARSER_LIMIT }));
  // Store every time as UTC ISO-8601, whatever zone the client sent
  app.use(utcIsoMiddleware);

  /* ---------------- CORS (COOKIE + SWAGGER SAFE) ---------------- */
  app.enableCors({
    origin: true,
    credentials: true,
  });

  /* ---------------- API PREFIX & VERSIONING ---------------- */
  app.setGlobalPrefix(API_PREFIX, {
    exclude: [{ path: API_MODULE.METRIC, method: RequestMethod.GET }],
  });

  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: V1,
  });

  /* ---------------- GLOBAL VALIDATION ---------------- */
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  /* ---------------- GLOBAL FILTERS & INTERCEPTORS ---------------- */
  app.useGlobalFilters(new GlobalExceptionFilter());

  app.useGlobalInterceptors(
    new RequestContextInterceptor(await app.resolve(PinoLogger)),
    new ResponseInterceptor(),
  );

  /* ---------------- SWAGGER (DEV ONLY) ---------------- */
  if (process.env.NODE_ENV !== ENVIRONMENT.PRODUCTION) {
    const config = new DocumentBuilder()
      .setTitle(SWAGGER_API_TITLE)
      .setDescription(SWAGGER_API_DESCRIPTION)
      .setVersion(SWAGGER_API_VERSION)
      .addBearerAuth(
        {
          type: SWAGGER_AUTH.TYPE,
          scheme: SWAGGER_AUTH.SCHEME,
          bearerFormat: SWAGGER_AUTH.BEARER_FORMAT,
        },
        SWAGGER_AUTH.TOKEN,
      )
      .addCookieAuth(SWAGGER_AUTH.TYPE)
      .build();

    const document = SwaggerModule.createDocument(app, config);

    SwaggerModule.setup(SWAGGER_ENDPOINT, app, document, {
      useGlobalPrefix: false,
      swaggerOptions: {
        docExpansion: 'none',
      },
    });
  }

  /* ---------------- GRACEFUL SHUTDOWN ---------------- */
  app.enableShutdownHooks();

  await app.listen(process.env.PORT || 3000);

  logger.setContext('Bootstrap');
  logger.info(
    `Server running on http://localhost:${process.env.PORT || 3000}`,
    {
      env: process.env.NODE_ENV,
    },
  );

  if (process.env.SEED_PERMISSIONS === 'true') {
    // Seeding is idempotent housekeeping and runs on every start; a failure
    // (e.g. inconsistent seed data) must never take the running API down.
    try {
      const seederRunner = app.get(SeederRunner);
      await seederRunner.run();
    } catch (error) {
      logger.error('Seeding failed; the API keeps running', error);
    }
  }

  /* ---------------- IMPORT EXCEL ---------------- */
  if (process.env.IMPORT_CUSTOMERS === 'true') {
    try {
      const customerService = app.get(CustomerService);

      await customerService.importFromExcel('./uploads/Outlet Master.xlsx');

      logger.info('Customer import completed');
    } catch (error) {
      logger.error('Customer import failed', error);
    }
  }
}

/**
 * Without these, an unhandled rejection is printed by Node without a request
 * id or timestamp, and an uncaught exception kills the process silently.
 */
function registerProcessErrorHandlers(logger: LoggerService) {
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', reason);
  });

  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception; shutting down', error);
    // State is unknown after an uncaught exception: exit and let the
    // process manager restart us. Give pino a moment to flush.
    setTimeout(() => process.exit(1), 500).unref();
  });
}

bootstrap().catch((error) => {
  // The pino logger may not exist yet, so fall back to stderr.
  console.error('Fatal: application failed to start', error);
  process.exit(1);
});
