
/**
 * API entry point: starts Express API and embedded job worker.
 * Render Free Web Service: one process, one database pool.
 */
import { createApp } from './app';
import { ConfigError, loadConfig, loadDotEnv } from './config/env';
import { createPool } from './db/pool';
import { createAuditCollectHandler } from './jobs/audit-collect.handler';
import { JOB_TYPES } from './jobs/queue';
import { createWorker, type JobHandler } from './jobs/worker';
import { createGbpResolver } from './services/gbp-resolver.service';
import { createPlacesService } from './services/places.service';
import { createLogger } from './utils/logger';

function main(): void {
  loadDotEnv();

  const config = loadConfig();
  const logger = createLogger({
    level: config.logLevel,
    base: { service: 'rytsense-hvac-audit-api' },
  });

  // Shared PostgreSQL pool for API and worker.
  const pool = createPool(config, logger);

  const handlers: Record<string, JobHandler> = {
    [JOB_TYPES.auditCollect]: createAuditCollectHandler({
      gbpResolver: createGbpResolver(),
      placesService: createPlacesService({
        apiKey: config.integrations.googlePlacesApiKey,
      }),
    }),
  };

  const worker = createWorker({ pool, logger, handlers });

  const app = createApp({ config, pool, logger });

  const server = app.listen(config.port, () => {
    logger.info('api listening', {
      port: config.port,
      env: config.nodeEnv,
      origins: config.frontendOrigins,
    });

    worker.start();
    logger.info('embedded job worker started');
  });

  let closing = false;

  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;

    logger.info('shutting down', { signal });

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
