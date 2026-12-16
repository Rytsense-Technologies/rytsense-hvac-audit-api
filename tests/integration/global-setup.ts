/** Runs once before the integration suite: rebuild the test schema, migrate, seed. */
import { runMigrations } from '../../src/db/migrator';
import { seedCatalogue } from '../../src/db/seed';
import { silentLogger } from '../../src/utils/logger';
import { createTestPool, resetSchema } from '../helpers/db';

export default async function setup(): Promise<void> {
  const pool = createTestPool(2);
  try {
    await resetSchema(pool);
    await runMigrations(pool, { logger: silentLogger });
    await seedCatalogue(pool, { logger: silentLogger });
  } finally {
    await pool.end();
  }
}
