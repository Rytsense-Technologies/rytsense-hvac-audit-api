
/**
 * API entry point: starts Express API and embedded job worker.
 * Render Free Web Service: one process, one database pool.
 */
import { createApp } from './app';
import { ConfigError, DEFAULT_GRID, loadConfig, loadDotEnv, toBranding, type AppConfig } from './config/env';
import { createPool } from './db/pool';
import { createAuditCollectHandler } from './jobs/audit-collect.handler';
import { createAuditGridHandler } from './jobs/audit-grid.handler';
import { createAuditWebsiteHandler } from './jobs/audit-website.handler';
import { createGrowthReportHandler, withGrowthTrigger } from './jobs/growth-report.handler';
import { createLeadSheetHandler } from './jobs/lead-sheet.handler';
import { createLeadSheetService } from './services/lead-sheet.service';
import { createPageSpeedService } from './services/pagespeed.service';
import { startMaintenance, type Maintenance } from './jobs/maintenance';
import { JOB_TYPES } from './jobs/queue';
import { createWorker, type JobHandler } from './jobs/worker';
import { createGbpResolver } from './services/gbp-resolver.service';
import { createPlacesService } from './services/places.service';
import { createPlacesLookupService } from './services/places-lookup.service';
import { createAiReadinessService } from './services/ai-readiness.service';
import { createAiVisibilityService } from './services/ai-visibility.service';
import { createGrowthReportService } from './services/growth/growth-report.service';
import { createPdfAssetFetcher } from './services/growth/pdf-assets';
import { createLogger } from './utils/logger';

export function buildEmbeddedWorkerHandlers(config: AppConfig): Record<string, JobHandler> {
  return {
    [JOB_TYPES.auditCollect]: withGrowthTrigger(createAuditCollectHandler({
      gbpResolver: createGbpResolver(),
      placesService: createPlacesService({
        apiKey: config.integrations.googlePlacesApiKey,
      }),
      aiVisibilityService: createAiVisibilityService({
        openAiApiKey: config.integrations.openAiApiKey,
        geminiApiKey: config.integrations.geminiApiKey,
        perplexityApiKey: config.integrations.perplexityApiKey,
        maxOutputTokens: config.aiVisibilityMaxTokens,
      }),
    })),
    [JOB_TYPES.auditWebsite]: withGrowthTrigger(createAuditWebsiteHandler({
      pageSpeed: createPageSpeedService({ apiKey: config.integrations.pagespeedApiKey }),
      aiReadiness: createAiReadinessService({ geminiApiKey: config.integrations.geminiApiKey }),
    })),
    [JOB_TYPES.auditGrid]: withGrowthTrigger(createAuditGridHandler({
      places: createPlacesLookupService({ apiKey: config.integrations.googlePlacesApiKey }),
      grid: config.grid ?? DEFAULT_GRID,
    })),
    [JOB_TYPES.growthReport]: createGrowthReportHandler({
      service: (pool) => createGrowthReportService({ pool, branding: config.branding ?? toBranding(), pdfAssets: createPdfAssetFetcher({ staticMapsApiKey: config.integrations.staticMapsApiKey }) }),
    }),
    [JOB_TYPES.leadSheetSync]: createLeadSheetHandler({
      sheet: createLeadSheetService({ url: config.leadSheetWebhookUrl }),
    }),
  };
}

function main(): void {
  loadDotEnv();

  const config = loadConfig();
  const logger = createLogger({
    level: config.logLevel,
    base: { service: 'rytsense-hvac-audit-api' },
  });

  // Shared PostgreSQL pool for API and worker.
  const pool = createPool(config, logger);

  const handlers = buildEmbeddedWorkerHandlers(config);

  const worker = createWorker({ pool, logger, handlers });

  const app = createApp({ config, pool, logger });
  let maintenance: Maintenance | undefined;

  const server = app.listen(config.port, () => {
    logger.info('api listening', {
      port: config.port,
      env: config.nodeEnv,
      origins: config.frontendOrigins,
    });

    worker.start();
    logger.info('embedded job worker started');
    maintenance = startMaintenance({ pool, logger });
  });

  let closing = false;

  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;

    logger.info('shutting down', { signal });
    maintenance?.stop();

    const force = setTimeout(() => {
      logger.error('graceful shutdown timed out');
      process.exit(1);
    }, 10_000);
    force.unref();

    void (async () => {
      let exitCode = 0;

      try {
        await Promise.all([
          new Promise<void>((resolve, reject) => {
            server.close((err) => {
              if (err) reject(err);
              else resolve();
            });
          }),
          worker.stop(),
        ]);
      } catch (err) {
        exitCode = 1;
        logger.error('API or worker shutdown failed', { err });
      }

      try {
        await pool.end();
      } catch (err) {
        exitCode = 1;
        logger.error('database pool shutdown failed', { err });
      }

      clearTimeout(force);
      process.exit(exitCode);
    })();
  };

  server.on('error', (err) => {
    logger.error('server failed', { err });
    shutdown('SERVER_ERROR');
  });

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(
      err instanceof ConfigError
        ? err.message
        : `API failed to start: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
