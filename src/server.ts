/**
 * API entry point: validate config, connect, listen. Does not run migrations or seeds.
 * Render start command: node dist/src/server.js
 */
import { createApp } from './app';
import { ConfigError, loadConfig, loadDotEnv } from './config/env';
import { createPool } from './db/pool';
import { createLogger } from './utils/logger';

function main(): void {
  loadDotEnv();
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, base: { service: 'rytsense-hvac-audit-api' } });
  const pool = createPool(config, logger);
  const app = createApp({ config, pool, logger });

  const server = app.listen(config.port, () => {
    logger.info('api listening', { port: config.port, env: config.nodeEnv, origins: config.frontendOrigins });
  });
  server.on('error', (err) => {
    logger.error('server failed to start', { err });
    process.exit(1);
  });

  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info('shutting down', { signal });
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    server.close(() => {
      pool.end().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

try {
  main();
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : `API failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
