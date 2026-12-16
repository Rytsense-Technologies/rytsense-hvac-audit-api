/**
 * npm run db:seed   load the 45-check catalogue from src/hvac-audit/config/checks.json.
 *
 * Insert-only and safe to repeat. Exits 1 if the catalogue in the database has drifted from
 * checks.json, without changing anything (see src/db/seed.ts for the versioning rules).
 */
import { ConfigError, loadDbConfig, loadDotEnv } from '../src/config/env';
import { CatalogueConflictError, seedCatalogue } from '../src/db/seed';
import { createPool } from '../src/db/pool';
import { createLogger } from '../src/utils/logger';

async function main(): Promise<number> {
  loadDotEnv();
  const config = loadDbConfig();
  const logger = createLogger({ level: config.logLevel === 'silent' ? 'silent' : 'info', base: { script: 'seed' } });
  const pool = createPool(config, logger, { url: config.migrationDatabaseUrl, applicationName: 'rytsense-hvac-audit-seed', max: 1 });
  try {
    const result = await seedCatalogue(pool, { logger });
    switch (result.status) {
      case 'inserted':
        console.log(`Seeded catalogue ${result.version}: ${result.checks} checks (Found 100, Catch 100).`);
        return 0;
      case 'unchanged':
        console.log(`Catalogue ${result.version} is already seeded (${result.checks} checks). Nothing changed.`);
        return 0;
      case 'drift':
        console.error(`Catalogue ${result.version} in the database differs from checks.json. Nothing was changed:`);
        for (const d of result.differences) console.error(`  - ${d}`);
        return 1;
    }
  } finally {
    await pool.end();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    if (err instanceof ConfigError || err instanceof CatalogueConflictError) console.error(err.message);
    else console.error(`Seed failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
