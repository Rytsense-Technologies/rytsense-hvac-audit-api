/**
 * Versioned SQL migrations.
 *
 * - Files live in backend/migrations as NNNN_description.sql and run in filename order.
 * - Each file runs in its own transaction together with its schema_migrations row, so a
 *   failed migration leaves nothing half-applied.
 * - A transaction-scoped advisory lock serialises concurrent runners. It is transaction
 *   scoped (not session scoped) so it also works through Neon's PgBouncer pooler.
 * - Applied files are checksummed. If an applied file changes, or the database has a
 *   migration this code does not know, the run stops rather than guessing.
 * - The migrator only ever applies files. It never drops or truncates anything.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';

import { sha256Hex } from '../utils/crypto';
import type { Logger } from '../utils/logger';
import { withTransaction, type Queryable } from './pool';

const MIGRATION_LOCK_KEY = '7342001'; // arbitrary, fixed: identifies "schema migration" locks
const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export interface MigrationFile {
  version: string;
  name: string;
  file: string;
  sql: string;
  checksum: string;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

/** Walk up from this file to the folder holding package.json (works from src/ and dist/). */
export function findProjectRoot(start = __dirname): string {
  let dir = start;
  for (;;) {
    if (existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('Could not locate the backend project root (package.json)');
    dir = parent;
  }
}

export const defaultMigrationsDir = () => path.join(findProjectRoot(), 'migrations');

/** Line endings are normalised so a Windows checkout (CRLF) has the same checksum as Linux. */
export const migrationChecksum = (sql: string) => sha256Hex(sql.replace(/\r\n/g, '\n'));

export function readMigrationFiles(dir = defaultMigrationsDir()): MigrationFile[] {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const seen = new Set<string>();
  return files.map((file) => {
    const m = FILE_PATTERN.exec(file);
    if (!m) throw new MigrationError(`Migration file "${file}" must be named NNNN_description.sql (lowercase, underscores)`);
    const [, version, name] = m as unknown as [string, string, string];
    if (seen.has(version)) throw new MigrationError(`Two migration files share version ${version}`);
    seen.add(version);
    const sql = readFileSync(path.join(dir, file), 'utf8');
    return { version, name, file, sql, checksum: migrationChecksum(sql) };
  });
}

const CREATE_TRACKING_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version    text PRIMARY KEY,
    name       text NOT NULL,
    checksum   text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`;

interface AppliedRow {
  version: string;
  name: string;
  checksum: string;
}

async function appliedMigrations(db: Queryable): Promise<Map<string, AppliedRow>> {
  const exists = await db.query<{ present: boolean }>(`SELECT to_regclass('schema_migrations') IS NOT NULL AS present`);
  if (!exists.rows[0]?.present) return new Map();
  const { rows } = await db.query<AppliedRow>('SELECT version, name, checksum FROM schema_migrations ORDER BY version');
  return new Map(rows.map((r) => [r.version, r]));
}

function verifyHistory(files: MigrationFile[], applied: Map<string, AppliedRow>): void {
  const byVersion = new Map(files.map((f) => [f.version, f]));
  for (const row of applied.values()) {
    const file = byVersion.get(row.version);
    if (!file) {
      throw new MigrationError(`Database has migration ${row.version}_${row.name} but no matching file exists. Deploy the newer code instead of rolling back migrations.`);
    }
    if (file.checksum !== row.checksum) {
      throw new MigrationError(`Migration ${file.file} was changed after it was applied (checksum mismatch). Restore the original file and add a new migration for the change.`);
    }
  }
}

export interface MigrationStatus {
  applied: string[];
  pending: string[];
}

/** Read-only: which migration files are applied and which are pending. */
export async function getMigrationStatus(db: Queryable, files: MigrationFile[] = readMigrationFiles()): Promise<MigrationStatus> {
  const applied = await appliedMigrations(db);
  verifyHistory(files, applied);
  return {
    applied: files.filter((f) => applied.has(f.version)).map((f) => f.file),
    pending: files.filter((f) => !applied.has(f.version)).map((f) => f.file),
  };
}

export interface MigrationRunResult {
  applied: string[];
  alreadyApplied: string[];
}

export async function runMigrations(pool: Pool, opts: { dir?: string; logger: Logger }): Promise<MigrationRunResult> {
  const files = readMigrationFiles(opts.dir);
  const result: MigrationRunResult = { applied: [], alreadyApplied: [] };

  await withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
    await client.query(CREATE_TRACKING_TABLE);
  });

  for (const file of files) {
    await withTransaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
      // Re-read inside the lock: another runner may have applied it meanwhile.
      const applied = await appliedMigrations(client);
      verifyHistory(files, applied);
      if (applied.has(file.version)) {
        result.alreadyApplied.push(file.file);
        return;
      }
      opts.logger.info('applying migration', { migration: file.file });
      await client.query(file.sql);
      await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [file.version, file.name, file.checksum]);
      result.applied.push(file.file);
    });
  }
  return result;
}
