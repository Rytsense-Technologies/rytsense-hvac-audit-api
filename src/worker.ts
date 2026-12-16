/**
 * Background worker entry point (future Render Background Worker: `node dist/src/worker.js`).
 * Milestone 2 has no job handlers; see src/jobs/worker.ts. Do not deploy a paid worker
 * service until Milestone 3 registers handlers.
 */
import { ConfigError, loadDbConfig, loadDotEnv } from './config/env';
import { createPool } from './db/pool';
import { createWorker, type JobHandler } from './jobs/worker';
import { createLogger } from './utils/logger';

/** Milestone 3 registers collectors here, e.g. { 'audit.collect': collectAudit }. */
const handlers: Record<string, JobHandler> = {};

function main(): void {
  loadDotEnv();
  const config = loadDbConfig();
  const logger = createLogger({ level: config.logLevel, base: { service: 'rytsense-hvac-audit-worker' } });
  const pool = createPool(config, logger, { applicationName: 'rytsense-hvac-audit-worker', max: 2 });
  const worker = createWorker({ pool, logger, handlers });
  worker.start();

  const shutdown = (signal: string) => {
    logger.info('shutting down', { signal });
    worker
      .stop()
      .then(() => pool.end())
      .then(() => process.exit(0), () => process.exit(1));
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
