/**
 * npm run db:migrate          apply pending migrations
 * npm run db:migrate -- --status   list applied and pending migrations, change nothing
 *
 * Uses MIGRATION_DATABASE_URL if set (recommended: Neon's direct, non-pooled URL),
 * otherwise DATABASE_URL. Never drops or truncates anything.
 */
import { ConfigError, loadDbConfig, loadDotEnv } from '../src/config/env';
import { getMigrationStatus, runMigrations } from '../src/db/migrator';
import { createPool } from '../src/db/pool';
import { createLogger } from '../src/utils/logger';

async function main(): Promise<number> {
  loadDotEnv();
  const config = loadDbConfig();
  const logger = createLogger({ level: config.logLevel === 'silent' ? 'silent' : 'info', base: { script: 'migrate' } });
  const pool = createPool(config, logger, { url: config.migrationDatabaseUrl, applicationName: 'rytsense-hvac-audit-migrate', max: 1 });
  try {
    if (process.argv.includes('--status')) {
      const status = await getMigrationStatus(pool);
      console.log(`Applied (${status.applied.length}): ${status.applied.join(', ') || 'none'}`);
      console.log(`Pending (${status.pending.length}): ${status.pending.join(', ') || 'none'}`);
      return 0;
    }
    const result = await runMigrations(pool, { logger });
    console.log(result.applied.length ? `Applied ${result.applied.length} migration(s): ${result.applied.join(', ')}` : 'Database schema is up to date. Nothing to apply.');
    return 0;
  } finally {
    await pool.end();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    if (err instanceof ConfigError) console.error(err.message);
    else console.error(`Migration failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
