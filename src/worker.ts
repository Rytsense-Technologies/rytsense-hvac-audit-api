/**
 * Background worker entry point (Render Background Worker: `node dist/src/worker.js`).
 */
import { ConfigError, loadDotEnv, loadWorkerConfig } from './config/env';
import { createPool } from './db/pool';
import { createAuditCollectHandler } from './jobs/audit-collect.handler';
import { JOB_TYPES } from './jobs/queue';
import { createWorker, type JobHandler } from './jobs/worker';
import { createGbpResolver } from './services/gbp-resolver.service';
import { createPlacesService } from './services/places.service';
import { createLogger } from './utils/logger';

function main(): void {
  loadDotEnv();
  const config = loadWorkerConfig();
  const logger = createLogger({ level: config.logLevel, base: { service: 'rytsense-hvac-audit-worker' } });
  const pool = createPool(config, logger, { applicationName: 'rytsense-hvac-audit-worker', max: 2 });

  const handlers: Record<string, JobHandler> = {
    [JOB_TYPES.auditCollect]: createAuditCollectHandler({
      gbpResolver: createGbpResolver(),
      placesService: createPlacesService({ apiKey: config.googlePlacesApiKey }),
    }),
  };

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

try {
  main();
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : `Worker failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
