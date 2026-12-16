/**
 * Seed check_catalogue from the original checks.json (Milestone 1 config, unchanged).
 *
 * Versioning strategy (never overwrites):
 * - Rows are keyed by (version, id). A new checks.json "version" adds a new set of 45 rows
 *   next to the old ones; audits keep the version they were created with.
 * - Same version, same file: nothing happens (safe to run any number of times).
 * - Same version, different file: refused. Bump "version" in checks.json instead.
 * - Same version, same file, but database rows edited by hand: reported as drift and left
 *   untouched; the command exits non-zero so someone decides what to do.
 *
 * Validation reuses loadCatalogue() from the Milestone 1 scoring engine, which asserts 45
 * unique ids, known kinds, thresholds where needed, and Found/Catch weights of exactly 100.
 * The totals are checked again in SQL before the transaction commits.
 */
import type { Pool } from 'pg';

import { loadCatalogue, type Catalogue, type Check } from '../hvac-audit/scoring';
import { advisoryLockKey, sha256Hex } from '../utils/crypto';
import type { Logger } from '../utils/logger';
import { withTransaction, type Queryable } from './pool';

const SEED_LOCK = sha256Hex('check_catalogue_seed');

export class CatalogueConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogueConflictError';
  }
}

export type SeedResult =
  | { status: 'inserted'; version: string; checks: number }
  | { status: 'unchanged'; version: string; checks: number }
  | { status: 'drift'; version: string; differences: string[] };

/** Columns copied from checks.json, in table order. */
const CHECK_FIELDS = [
  'score', 'area', 'internal_name', 'client_name', 'weight', 'kind', 'pass_at', 'partial_at', 'rule',
  'data_source', 'collected_by', 'internal_fix', 'client_fix', 'link_phrase', 'link_url', 'effort',
] as const satisfies readonly (keyof Check)[];

export const catalogueSourceHash = (raw: unknown) => sha256Hex(JSON.stringify(raw));

interface CatalogueRow extends Record<string, unknown> {
  id: string;
  sort_order: number;
}

/** pg returns numeric as string; compare as numbers. */
function sameValue(dbValue: unknown, jsonValue: unknown): boolean {
  if (jsonValue === null || jsonValue === undefined) return dbValue === null;
  if (typeof jsonValue === 'number') return dbValue !== null && Number(dbValue) === jsonValue;
  return dbValue === jsonValue;
}

export async function findCatalogueDrift(db: Queryable, catalogue: Catalogue): Promise<string[]> {
  const { rows } = await db.query<CatalogueRow>('SELECT * FROM check_catalogue WHERE version = $1 ORDER BY sort_order', [catalogue.version]);
  const differences: string[] = [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  catalogue.checks.forEach((check, i) => {
    const row = byId.get(check.id);
    if (!row) {
      differences.push(`${check.id}: missing from the database`);
      return;
    }
    if (row.sort_order !== i + 1) differences.push(`${check.id}: sort_order is ${row.sort_order}, expected ${i + 1}`);
    for (const f of CHECK_FIELDS) {
      if (!sameValue(row[f], check[f])) differences.push(`${check.id}.${f} differs from checks.json`);
    }
    byId.delete(check.id);
  });
  for (const extra of byId.keys()) differences.push(`${extra}: in the database but not in checks.json`);
  return differences;
}

export async function seedCatalogue(pool: Pool, opts: { raw?: unknown; logger: Logger }): Promise<SeedResult> {
  const catalogue = opts.raw === undefined ? loadCatalogue() : loadCatalogue(opts.raw);
  const sourceHash = catalogueSourceHash(opts.raw ?? catalogue);
  const totals = { Found: 0, Catch: 0 };
  for (const c of catalogue.checks) totals[c.score] += c.weight;

  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [advisoryLockKey(SEED_LOCK)]);

    const existing = await client.query<{ source_sha256: string; check_count: number }>(
      'SELECT source_sha256, check_count FROM catalogue_versions WHERE version = $1',
      [catalogue.version],
    );
    const current = existing.rows[0];
    if (current) {
      if (current.source_sha256 !== sourceHash) {
        throw new CatalogueConflictError(
          `Catalogue version "${catalogue.version}" is already seeded from a different checks.json. ` +
            'Existing rows were left untouched. Give the changed file a new "version" and seed again.',
        );
      }
      const differences = await findCatalogueDrift(client, catalogue);
      if (differences.length) {
        opts.logger.warn('catalogue drift detected; rows left untouched', { version: catalogue.version, differences: differences.length });
        return { status: 'drift', version: catalogue.version, differences };
      }
      return { status: 'unchanged', version: catalogue.version, checks: current.check_count };
    }

    await client.query(
      `INSERT INTO catalogue_versions (version, check_count, found_weight_total, catch_weight_total, areas_client_names, source_sha256)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [catalogue.version, catalogue.checks.length, totals.Found, totals.Catch, JSON.stringify(catalogue.areas_client_names), sourceHash],
    );

    const columns = ['version', 'id', 'sort_order', ...CHECK_FIELDS];
    const values: unknown[] = [];
    const tuples = catalogue.checks.map((check, i) => {
      const row = [catalogue.version, check.id, i + 1, ...CHECK_FIELDS.map((f) => check[f] ?? null)];
      const placeholders = row.map((v) => {
        values.push(v);
        return `$${values.length}`;
      });
      return `(${placeholders.join(', ')})`;
    });
    await client.query(`INSERT INTO check_catalogue (${columns.join(', ')}) VALUES ${tuples.join(', ')}`, values);

    // Belt and braces: re-check what actually landed in the table before committing.
    const check = await client.query<{ score: string; total: string; n: string }>(
      'SELECT score, sum(weight) AS total, count(*) AS n FROM check_catalogue WHERE version = $1 GROUP BY score',
      [catalogue.version],
    );
    const stored = Object.fromEntries(check.rows.map((r) => [r.score, Number(r.total)]));
    const count = check.rows.reduce((n, r) => n + Number(r.n), 0);
    if (stored.Found !== 100 || stored.Catch !== 100 || count !== catalogue.checks.length) {
      throw new Error(`Seed verification failed: Found=${stored.Found}, Catch=${stored.Catch}, checks=${count}`);
    }

    opts.logger.info('catalogue seeded', { version: catalogue.version, checks: count });
    return { status: 'inserted', version: catalogue.version, checks: count };
  });
}
