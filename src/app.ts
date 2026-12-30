/**
 * Express application factory. All dependencies are passed in, so tests build the same app
 * against a test database. Nothing here touches the schema: migrations run separately
 * (npm run db:migrate), never on startup.
 */
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { Pool } from 'pg';
import swaggerUi from 'swagger-ui-express';

import { DEFAULT_GRID, toBranding, type AppConfig } from './config/env';
import { buildOpenApiSpec } from './config/openapi';
import { readMigrationFiles, type MigrationFile } from './db/migrator';
import { loadCatalogue } from './hvac-audit/scoring';
import { corsAllowlist } from './middleware/cors';
import { errorHandler, notFound, optionalJson, requireJson } from './middleware/error-handler';
import { createRateLimiter } from './middleware/rate-limit';
import { requestId } from './middleware/request-id';
import { requestLogger } from './middleware/request-logger';
import { auditRoutes } from './routes/audit.routes';
import { adminRoutes } from './routes/admin.routes';
import { reportRoutes } from './routes/report.routes';
import { createGrowthReportService } from './services/growth/growth-report.service';
import { createPdfAssetFetcher } from './services/growth/pdf-assets';
import { createAuditRunService, type AuditRunService } from './services/audit-run.service';
import { createGbpResolver } from './services/gbp-resolver.service';
import { createLocalReportService } from './services/local-report.service';
import { createPlacesLookupService, type PlacesLookupService } from './services/places-lookup.service';
import { createPlacesService } from './services/places.service';
import { auditRunRoutes } from './routes/audit-run.routes';
import { placesRoutes } from './routes/places.routes';
import { createReportService } from './services/report.service';
import { createPdfReportService, type PdfReportService } from './services/pdf-report.service';
import { createReviewedReportService, type ReviewedReportService } from './services/reviewed-report.service';
import { createAnthropicReviewClient, type AnthropicReviewClient } from './services/claude-review.service';
import { healthRoutes } from './routes/health.routes';
import { createAuditService, type AuditService } from './services/audit.service';
import { createCrmService, type CrmService } from './services/crm.service';
import type { Logger } from './utils/logger';

export type AppSettings = Pick<AppConfig, 'nodeEnv' | 'frontendOrigins' | 'trustProxy' | 'rateLimit' | 'duplicateWindowMinutes'> &
  Partial<Pick<AppConfig, 'reportTtlDays' | 'leadSheetWebhookUrl' | 'adminApiKey' | 'anthropic' | 'branding' | 'integrations' | 'grid'>>;

export interface AppDeps {
  config: AppSettings;
  pool: Pool;
  logger: Logger;
  crm?: CrmService;
  /** Defaults to the version in the bundled checks.json. */
  catalogueVersion?: string;
  migrationFiles?: MigrationFile[];
  auditService?: AuditService;
  auditRunService?: AuditRunService;
  /** Google business search. Defaults to the live service (unavailable without an API key). */
  placesLookup?: PlacesLookupService;
  reviewedReportService?: ReviewedReportService;
  pdfReportService?: PdfReportService;
  anthropicReviewClient?: AnthropicReviewClient;
}

export const JSON_BODY_LIMIT = '10kb';

export function createApp(deps: AppDeps): Express {
  const { config, pool, logger } = deps;
  const catalogueVersion = deps.catalogueVersion ?? loadCatalogue().version;
  const auditService =
    deps.auditService ??
    createAuditService({
      pool,
      logger,
      crm: deps.crm ?? createCrmService(),
      catalogueVersion,
      duplicateWindowMinutes: config.duplicateWindowMinutes,
      reportTtlDays: config.reportTtlDays,
      sheetConfigured: !!config.leadSheetWebhookUrl,
    });
  const growthReports = createGrowthReportService({
    pool,
    branding: config.branding ?? toBranding(),
    logger,
    // Logos and map are fetched over the network, so never in tests.
    ...(config.nodeEnv === 'test' ? {} : { pdfAssets: createPdfAssetFetcher({ staticMapsApiKey: config.integrations?.staticMapsApiKey }) }),
  });
  const localReports = createLocalReportService({ pool, bookingUrl: (config.branding ?? toBranding()).bookingUrl });
  const reportService = createReportService({ pool, growth: growthReports, local: localReports });
  const placesApiKey = config.integrations?.googlePlacesApiKey;
  const hintLookup = createPlacesService({ apiKey: placesApiKey }).resolvePlaceIdFromHints;
  const placesLookup =
    deps.placesLookup ?? createPlacesLookupService({ apiKey: placesApiKey, gbpResolver: createGbpResolver(), ...(hintLookup ? { resolveHints: hintLookup } : {}) });
  const auditRunService =
    deps.auditRunService ??
    createAuditRunService({
      pool,
      logger,
      crm: deps.crm ?? createCrmService(),
      places: placesLookup,
      gridKeywords: (config.grid ?? DEFAULT_GRID).keywords,
      catalogueVersion,
      reportTtlDays: config.reportTtlDays,
      sheetConfigured: !!config.leadSheetWebhookUrl,
    });
  const reviewedReportService = deps.reviewedReportService ?? createReviewedReportService({ pool });
  const pdfReportService = deps.pdfReportService ?? createPdfReportService({ pool, growth: growthReports });

  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');

  app.use(requestId);
  app.use(requestLogger(logger));
  app.use(helmet());
  app.use(corsAllowlist(config.frontendOrigins));

  app.use(healthRoutes({ pool, logger, catalogueVersion, migrationFiles: deps.migrationFiles ?? readMigrationFiles() }));

  const openApiSpec = buildOpenApiSpec();
  app.get('/api-docs.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use(
    '/api-docs',
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec, {
      customSiteTitle: 'Rytsense HVAC Audit API Docs',
      swaggerOptions: { url: '/api-docs.json' },
    }),
  );

  const window = config.rateLimit.windowMinutes;
  const apiLimiter = createRateLimiter({
    windowMinutes: window,
    max: config.rateLimit.apiMax,
    message: 'Too many requests. Please try again later.',
  });
  // Report polling first, with its own limiter: a page waiting for its report must not use up
  // the shared /api/v1 budget (and vice versa).
  app.use(
    '/api/v1',
    reportRoutes(
      reportService,
      {
        poll: createRateLimiter({ windowMinutes: window, max: config.rateLimit.reportMax ?? 300, message: 'Too many report requests. Please wait a moment and try again.' }),
      },
      reviewedReportService,
      pdfReportService,
    ),
  );
  // The audit page: search, run, progress and unlock, each with its own budget.
  const jsonBody = [requireJson, express.json({ limit: JSON_BODY_LIMIT, strict: true, type: 'application/json' })];
  app.use('/api/v1', placesRoutes(placesLookup, logger, createRateLimiter({ windowMinutes: 1, max: config.rateLimit.placesMax ?? 30, message: 'Too many searches. Please wait a moment and try again.' }), jsonBody));
  app.use(
    '/api/v1',
    auditRunRoutes(
      auditRunService,
      {
        create: createRateLimiter({ windowMinutes: window, max: config.rateLimit.runMax ?? 5, message: 'Too many audits from this network. Please try again later.' }),
        poll: createRateLimiter({ windowMinutes: window, max: config.rateLimit.reportMax ?? 300, message: 'Too many requests. Please wait a moment and try again.' }),
        unlock: createRateLimiter({ windowMinutes: window, max: config.rateLimit.submitMax, message: 'Too many requests from this network. Please try again later.' }),
      },
      jsonBody,
    ),
  );
  app.use('/api/v1', apiLimiter);
  app.use(
    '/api/v1',
    optionalJson,
    express.json({ limit: JSON_BODY_LIMIT, strict: true, type: 'application/json' }),
    adminRoutes({
      reviewedReports: reviewedReportService,
      pool,
      adminApiKey: config.adminApiKey,
      anthropicClient: deps.anthropicReviewClient ?? createAnthropicReviewClient(config.anthropic),
    }),
  );
  app.use(
    '/api/v1',
    requireJson,
    express.json({ limit: JSON_BODY_LIMIT, strict: true, type: 'application/json' }),
    auditRoutes(auditService, {
      submit: createRateLimiter({ windowMinutes: window, max: config.rateLimit.submitMax, message: 'Too many audit requests from this network. Please try again later.' }),
    }),
  );

  app.use(notFound);
  // Stack traces only when NODE_ENV is explicitly development, never by omission.
  app.use(errorHandler(logger, { exposeErrors: config.nodeEnv === 'development' }));
  return app;
}
