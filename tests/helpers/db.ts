/**
 * Test database helpers. Guard rails, because these helpers DROP the public schema:
 *   - TEST_DATABASE_URL must be set (no fallback to DATABASE_URL);
 *   - its database name must contain "test";
 *   - it must differ from DATABASE_URL;
 *   - NODE_ENV must not be production.
 */
import type { Pool } from 'pg';

import type { AppSettings } from '../../src/app';
import { loadDotEnv, type DbConfig } from '../../src/config/env';
import { createPool } from '../../src/db/pool';
import { silentLogger } from '../../src/utils/logger';

export function getTestDatabaseUrl(): string {
  loadDotEnv();
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error('TEST_DATABASE_URL is not set. Integration tests need a disposable PostgreSQL database whose name contains "test" (see README "Testing").');
  }
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing to run integration tests with NODE_ENV=production.');
  const dbName = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  if (!/test/i.test(dbName)) throw new Error(`Refusing to use database "${dbName}" for tests: its name must contain "test".`);
  if (process.env.DATABASE_URL && process.env.DATABASE_URL === url) throw new Error('TEST_DATABASE_URL must not be the same as DATABASE_URL.');
  return url;
}

export function testDbConfig(url = getTestDatabaseUrl()): DbConfig {
  return { nodeEnv: 'test', databaseUrl: url, migrationDatabaseUrl: url, databaseSsl: 'auto', dbPoolMax: 10, logLevel: 'silent' };
}

export function createTestPool(max = 10): Pool {
  return createPool(testDbConfig(), silentLogger, { applicationName: 'rytsense-hvac-audit-tests', max });
}

/** Drop and recreate the public schema of the TEST database. */
export async function resetSchema(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ db: string }>('SELECT current_database() AS db');
  if (!/test/i.test(rows[0]?.db ?? '')) throw new Error('resetSchema called on a non-test database');
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA public');
}

/** Remove audit data between tests. The catalogue and migrations are kept. */
export async function clearAuditData(pool: Pool): Promise<void> {
  await pool.query('TRUNCATE leads, audits, audit_status_events, rivals, check_results, ai_answers, ai_reputation, directory_status, owner_answers, reports, jobs CASCADE');
}

export function testAppSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    nodeEnv: 'test',
    frontendOrigins: ['http://localhost:3000', 'https://rytsensetech.com', 'https://www.rytsensetech.com'],
    trustProxy: 0,
    rateLimit: { windowMinutes: 15, apiMax: 10_000, submitMax: 10_000 },
    duplicateWindowMinutes: 10,
    ...overrides,
  };
}

export async function countRows(pool: Pool, table: 'leads' | 'audits' | 'jobs' | 'audit_status_events' | 'reports' | 'check_results'): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`);
  return Number(rows[0]?.n);
}
