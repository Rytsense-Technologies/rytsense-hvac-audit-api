/**
 * Express application factory. All dependencies are passed in, so tests build the same app
 * against a test database. Nothing here touches the schema: migrations run separately
 * (npm run db:migrate), never on startup.
 */
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { Pool } from 'pg';

import type { AppConfig } from './config/env';
import { readMigrationFiles, type MigrationFile } from './db/migrator';
import { loadCatalogue } from './hvac-audit/scoring';
import { corsAllowlist } from './middleware/cors';
import { errorHandler, notFound, requireJson } from './middleware/error-handler';
import { createRateLimiter } from './middleware/rate-limit';
import { requestId } from './middleware/request-id';
import { requestLogger } from './middleware/request-logger';
import { auditRoutes } from './routes/audit.routes';
import { healthRoutes } from './routes/health.routes';
import { createAuditService, type AuditService } from './services/audit.service';
import { createCrmService, type CrmService } from './services/crm.service';
import type { Logger } from './utils/logger';

export type AppSettings = Pick<AppConfig, 'nodeEnv' | 'frontendOrigins' | 'trustProxy' | 'rateLimit' | 'duplicateWindowMinutes'>;

export interface AppDeps {
  config: AppSettings;
  pool: Pool;
  logger: Logger;
  crm?: CrmService;
  /** Defaults to the version in the bundled checks.json. */
  catalogueVersion?: string;
  migrationFiles?: MigrationFile[];
  auditService?: AuditService;
}

export const JSON_BODY_LIMIT = '10kb';

export function createApp(deps: AppDeps): Express {
  const { config, pool, logger } = deps;
  const catalogueVersion = deps.catalogueVersion ?? loadCatalogue().version;
  const auditService =
    deps.auditService ??
    createAuditService({ pool, logger, crm: deps.crm ?? createCrmService(), catalogueVersion, duplicateWindowMinutes: config.duplicateWindowMinutes });

  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');

  app.use(requestId);
  app.use(requestLogger(logger));
  app.use(helmet());
  app.use(corsAllowlist(config.frontendOrigins));

  app.use(healthRoutes({ pool, logger, catalogueVersion, migrationFiles: deps.migrationFiles ?? readMigrationFiles() }));

  const window = config.rateLimit.windowMinutes;
  app.use(
    '/api/v1',
    createRateLimiter({ windowMinutes: window, max: config.rateLimit.apiMax, message: 'Too many requests. Please try again later.' }),
    requireJson,
    express.json({ limit: JSON_BODY_LIMIT, strict: true, type: 'application/json' }),
    auditRoutes(auditService, {
      submit: createRateLimiter({ windowMinutes: window, max: config.rateLimit.submitMax, message: 'Too many audit requests from this network. Please try again later.' }),
    }),
  );

  app.use(notFound);
  app.use(errorHandler(logger, { exposeErrors: config.nodeEnv !== 'production' }));
  return app;
}
