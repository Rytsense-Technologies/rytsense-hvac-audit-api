/**
 * Background worker entry point (Render Background Worker: `node dist/src/worker.js`).
 * Registers all supported job handlers (`audit.collect`, `audit.website`, `report.growth`, `lead.sheet_sync`).
 */
import { ConfigError, DEFAULT_GRID, loadDotEnv, loadWorkerConfig, toBranding, type WorkerConfig } from './config/env';
import { createPool } from './db/pool';
import { createAuditCollectHandler } from './jobs/audit-collect.handler';
import { createAuditGridHandler } from './jobs/audit-grid.handler';
import { createAuditWebsiteHandler } from './jobs/audit-website.handler';
import { createGrowthReportHandler, withGrowthTrigger } from './jobs/growth-report.handler';
import { createLeadSheetHandler } from './jobs/lead-sheet.handler';
import { JOB_TYPES } from './jobs/queue';
import { createWorker, type JobHandler } from './jobs/worker';
import { createPlacesLookupService } from './services/places-lookup.service';
import { createAiReadinessService } from './services/ai-readiness.service';
import { createAiVisibilityService } from './services/ai-visibility.service';
import { createGbpResolver } from './services/gbp-resolver.service';
import { createLeadSheetService } from './services/lead-sheet.service';
import { createPageSpeedService } from './services/pagespeed.service';
import { createPlacesService } from './services/places.service';
import { createGrowthReportService } from './services/growth/growth-report.service';
import { createPdfAssetFetcher } from './services/growth/pdf-assets';
import { createLogger } from './utils/logger';

export function buildWorkerHandlers(config: WorkerConfig): Record<string, JobHandler> {
  return {
    [JOB_TYPES.auditCollect]: withGrowthTrigger(createAuditCollectHandler({
      gbpResolver: createGbpResolver(),
      placesService: createPlacesService({ apiKey: config.googlePlacesApiKey }),
      aiVisibilityService: createAiVisibilityService({
        openAiApiKey: config.openAiApiKey,
        geminiApiKey: config.geminiApiKey,
        perplexityApiKey: config.perplexityApiKey,
        maxOutputTokens: config.aiVisibilityMaxTokens,
      }),
    })),
    [JOB_TYPES.auditWebsite]: withGrowthTrigger(createAuditWebsiteHandler({
      pageSpeed: createPageSpeedService({ apiKey: config.pagespeedApiKey }),
      aiReadiness: createAiReadinessService({ geminiApiKey: config.geminiApiKey }),
    })),
    [JOB_TYPES.auditGrid]: withGrowthTrigger(createAuditGridHandler({
      places: createPlacesLookupService({ apiKey: config.googlePlacesApiKey }),
      grid: config.grid ?? DEFAULT_GRID,
    })),
    [JOB_TYPES.growthReport]: createGrowthReportHandler({
      service: (pool) => createGrowthReportService({ pool, branding: config.branding ?? toBranding(), pdfAssets: createPdfAssetFetcher({ staticMapsApiKey: config.staticMapsApiKey }) }),
    }),
    [JOB_TYPES.leadSheetSync]: createLeadSheetHandler({
      sheet: createLeadSheetService({ url: config.leadSheetWebhookUrl }),
    }),
  };
}

function main(): void {
  loadDotEnv();
  const config = loadWorkerConfig();
  const logger = createLogger({ level: config.logLevel, base: { service: 'rytsense-hvac-audit-worker' } });
  const pool = createPool(config, logger, { applicationName: 'rytsense-hvac-audit-worker', max: 2 });

  const handlers = buildWorkerHandlers(config);
  const worker = createWorker({ pool, logger, handlers });
  worker.start();

  let shuttingDown = false;

  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info('shutting down', { signal });

    void (async () => {
      let exitCode = 0;

      try {
        await worker.stop();
      } catch (err) {
        exitCode = 1;
        logger.error('worker shutdown failed', { err });
      }

      try {
        await pool.end();
      } catch (err) {
        exitCode = 1;
        logger.error('database pool shutdown failed', { err });
      }

      process.exit(exitCode);
    })();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof ConfigError ? err.message : `Worker failed to start: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
