/**
 * Database: migrations, catalogue seeding, constraints, foreign keys and status rules.
 * Runs against the real PostgreSQL in TEST_DATABASE_URL (migrated + seeded in global setup).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MigrationError, findProjectRoot, getMigrationStatus, readMigrationFiles, runMigrations } from '../../src/db/migrator';
import { CatalogueConflictError, findCatalogueDrift, seedCatalogue } from '../../src/db/seed';
import checksJson from '../../src/hvac-audit/config/checks.json';
import { loadCatalogue } from '../../src/hvac-audit/scoring';
import { createAuditService } from '../../src/services/audit.service';
import { createCrmService } from '../../src/services/crm.service';
import { ConflictError, PG } from '../../src/utils/errors';
import { silentLogger } from '../../src/utils/logger';
import { parseAuditSubmission } from '../../src/validators/audit.validator';
import { clearAuditData, createTestPool } from '../helpers/db';
import { uniqueBody } from '../helpers/fixtures';

const catalogue = loadCatalogue();
const VERSION = catalogue.version;
let pool: Pool;

const pgCode = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
};

async function createAudit(): Promise<{ auditId: string; leadId: string }> {
  const parsed = parseAuditSubmission(uniqueBody());
  if (!parsed.ok) throw new Error('fixture invalid');
  const service = createAuditService({ pool, logger: silentLogger, crm: createCrmService(), catalogueVersion: VERSION, duplicateWindowMinutes: 10 });
  const r = await service.submit(parsed.value, { idempotencyKey: null, ip: '203.0.113.9', userAgent: 'vitest' });
  const { rows } = await pool.query<{ lead_id: string }>('SELECT lead_id FROM audits WHERE id = $1', [r.auditId]);
  return { auditId: r.auditId, leadId: rows[0]!.lead_id };
}

beforeAll(() => {
  pool = createTestPool();
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await clearAuditData(pool);
});

describe('migrations', () => {
  it('applied every migration file, with matching checksums', async () => {
    const files = readMigrationFiles();
    const status = await getMigrationStatus(pool, files);
    expect(status.pending).toEqual([]);
    expect(status.applied).toEqual(files.map((f) => f.file));
    const { rows } = await pool.query<{ version: string; checksum: string }>('SELECT version, checksum FROM schema_migrations ORDER BY version');
    expect(rows).toEqual(files.map((f) => ({ version: f.version, checksum: f.checksum })));
  });

  it('created all ten brief tables plus the job queue', async () => {
    const { rows } = await pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
    const tables = rows.map((r) => r.table_name);
    for (const t of ['check_catalogue', 'leads', 'audits', 'rivals', 'check_results', 'ai_answers', 'ai_reputation', 'directory_status', 'owner_answers', 'reports', 'jobs']) {
      expect(tables).toContain(t);
    }
  });

  it('re-running is a no-op', async () => {
    const result = await runMigrations(pool, { logger: silentLogger });
    expect(result.applied).toEqual([]);
    expect(result.alreadyApplied).toEqual(readMigrationFiles().map((f) => f.file));
  });

  it('refuses to continue if an applied migration file was changed', async () => {
    const { rows } = await pool.query<{ checksum: string }>("SELECT checksum FROM schema_migrations WHERE version = '0001'");
    const original = rows[0]!.checksum;
    await pool.query("UPDATE schema_migrations SET checksum = repeat('0', 64) WHERE version = '0001'");
    try {
      await expect(runMigrations(pool, { logger: silentLogger })).rejects.toThrow(MigrationError);
      await expect(runMigrations(pool, { logger: silentLogger })).rejects.toThrow(/changed after it was applied/);
    } finally {
      await pool.query("UPDATE schema_migrations SET checksum = $1 WHERE version = '0001'", [original]);
    }
  });

  it('refuses to run when the database has a migration the code does not know', async () => {
    await pool.query("INSERT INTO schema_migrations (version, name, checksum) VALUES ('9999', 'from_the_future', repeat('a', 64))");
    try {
      await expect(getMigrationStatus(pool)).rejects.toThrow(/no matching file exists/);
    } finally {
      await pool.query("DELETE FROM schema_migrations WHERE version = '9999'");
    }
  });

  it('migration files never drop or truncate tables', () => {
    for (const f of readMigrationFiles(path.join(findProjectRoot(), 'migrations'))) {
      const sql = readFileSync(path.join(findProjectRoot(), 'migrations', f.file), 'utf8').replace(/--.*$/gm, '');
      expect(sql).not.toMatch(/\bDROP\s+(TABLE|SCHEMA|DATABASE)\b/i);
      expect(sql).not.toMatch(/\bTRUNCATE\b/i);
      expect(sql).not.toMatch(/\bDELETE\s+FROM\b/i);
    }
  });
});

describe('catalogue seeding', () => {
  it('holds exactly 45 checks for the current version, in catalogue order', async () => {
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM check_catalogue WHERE version = $1 ORDER BY sort_order', [VERSION]);
    expect(rows).toHaveLength(45);
    expect(rows.map((r) => r.id)).toEqual(catalogue.checks.map((c) => c.id));
  });

  it('Found weights total 100 and Catch weights total 100', async () => {
    const { rows } = await pool.query<{ score: string; total: string; n: string }>(
      'SELECT score, sum(weight) AS total, count(*) AS n FROM check_catalogue WHERE version = $1 GROUP BY score ORDER BY score',
      [VERSION],
    );
    expect(rows.map((r) => [r.score, Number(r.total), Number(r.n)])).toEqual([
      ['Catch', 100, 16],
      ['Found', 100, 29],
    ]);
    const v = await pool.query<{ found_weight_total: string; catch_weight_total: string; check_count: number }>(
      'SELECT found_weight_total, catch_weight_total, check_count FROM catalogue_versions WHERE version = $1',
      [VERSION],
    );
    expect(v.rows[0]).toEqual({ found_weight_total: '100', catch_weight_total: '100', check_count: 45 });
  });

  it('preserves every field of checks.json exactly (ids, score, weights, thresholds, kinds, rules, sources, client text, links, effort)', async () => {
    expect(await findCatalogueDrift(pool, catalogue)).toEqual([]);
    const { rows } = await pool.query('SELECT * FROM check_catalogue WHERE version = $1 AND id = $2', [VERSION, 'C08']);
    const c08 = catalogue.checks.find((c) => c.id === 'C08')!;
    expect(rows[0]).toMatchObject({ kind: 'lower_is_better', pass_at: '5', partial_at: '60', client_fix: c08.client_fix, link_phrase: c08.link_phrase, link_url: c08.link_url, effort: c08.effort });
  });

  it('seeding again changes nothing and does not duplicate', async () => {
    const result = await seedCatalogue(pool, { logger: silentLogger });
    expect(result).toEqual({ status: 'unchanged', version: VERSION, checks: 45 });
    const { rows } = await pool.query<{ n: string }>('SELECT count(*) AS n FROM check_catalogue WHERE version = $1', [VERSION]);
    expect(Number(rows[0]!.n)).toBe(45);
  });

  it('the database rejects a duplicate catalogue entry', async () => {
    const code = await pgCode(
      pool.query(
        `INSERT INTO check_catalogue (version, id, sort_order, score, area, internal_name, client_name, weight, kind, rule, data_source, collected_by, internal_fix, client_fix, effort)
         VALUES ($1, 'F01', 999, 'Found', 'GMB', 'dup', 'dup', 1, 'pick', 'r', 's', 'reviewer', '', 'fix', 'Easy to set up')`,
        [VERSION],
      ),
    );
    expect(code).toBe(PG.uniqueViolation);
  });

  it('refuses a changed checks.json that keeps the same version, leaving rows untouched', async () => {
    const changed = JSON.parse(JSON.stringify(checksJson));
    changed.checks[0].client_fix = 'Changed text';
    await expect(seedCatalogue(pool, { raw: changed, logger: silentLogger })).rejects.toThrow(CatalogueConflictError);
    const { rows } = await pool.query<{ client_fix: string }>("SELECT client_fix FROM check_catalogue WHERE version = $1 AND id = 'F01'", [VERSION]);
    expect(rows[0]!.client_fix).toBe(catalogue.checks[0]!.client_fix);
  });

  it('reports manual edits as drift instead of overwriting them', async () => {
    await pool.query("UPDATE check_catalogue SET client_fix = 'Edited by hand' WHERE version = $1 AND id = 'F01'", [VERSION]);
    try {
      const result = await seedCatalogue(pool, { logger: silentLogger });
      expect(result.status).toBe('drift');
      expect(result.status === 'drift' && result.differences).toEqual(['F01.client_fix differs from checks.json']);
      const { rows } = await pool.query<{ client_fix: string }>("SELECT client_fix FROM check_catalogue WHERE version = $1 AND id = 'F01'", [VERSION]);
      expect(rows[0]!.client_fix).toBe('Edited by hand');
    } finally {
      await pool.query('UPDATE check_catalogue SET client_fix = $2 WHERE version = $1 AND id = $3', [VERSION, catalogue.checks[0]!.client_fix, 'F01']);
    }
  });

  it('a new catalogue version is added alongside the old one', async () => {
    const next = JSON.parse(JSON.stringify(checksJson));
    next.version = 'test-next-version';
    try {
      expect(await seedCatalogue(pool, { raw: next, logger: silentLogger })).toEqual({ status: 'inserted', version: 'test-next-version', checks: 45 });
      const { rows } = await pool.query<{ version: string; n: string }>('SELECT version, count(*) AS n FROM check_catalogue GROUP BY version ORDER BY version');
      expect(rows.map((r) => [r.version, Number(r.n)])).toEqual(expect.arrayContaining([[VERSION, 45], ['test-next-version', 45]]));
    } finally {
      await pool.query("DELETE FROM check_catalogue WHERE version = 'test-next-version'");
      await pool.query("DELETE FROM catalogue_versions WHERE version = 'test-next-version'");
    }
  });

  it('rejects a catalogue whose weights do not total 100 before touching the database', async () => {
    const broken = JSON.parse(JSON.stringify(checksJson));
    broken.version = 'test-broken';
    broken.checks[0].weight += 1;
    await expect(seedCatalogue(pool, { raw: broken, logger: silentLogger })).rejects.toThrow(/Found weights total 101/);
    const { rowCount } = await pool.query("SELECT 1 FROM catalogue_versions WHERE version = 'test-broken'");
    expect(rowCount).toBe(0);
  });
});

describe('foreign keys and constraints', () => {
  it('an audit cannot reference a lead that does not exist', async () => {
    const code = await pgCode(
      pool.query(
        `INSERT INTO audits (lead_id, website, catalogue_version, submission_fingerprint)
         VALUES (gen_random_uuid(), 'https://x.example/', $1, repeat('a', 64))`,
        [VERSION],
      ),
    );
    expect(code).toBe(PG.foreignKeyViolation);
  });

  it('an audit cannot reference an unknown catalogue version', async () => {
    const { leadId } = await createAudit();
    const code = await pgCode(
      pool.query(`INSERT INTO audits (lead_id, website, catalogue_version, submission_fingerprint) VALUES ($1, 'https://x.example/', 'nope', repeat('b', 64))`, [leadId]),
    );
    expect(code).toBe(PG.foreignKeyViolation);
  });

  it('a lead with audits cannot be deleted', async () => {
    const { leadId } = await createAudit();
    expect(await pgCode(pool.query('DELETE FROM leads WHERE id = $1', [leadId]))).toBe(PG.restrictViolation);
  });

  it('a check result must reference a check in its audit\'s catalogue version', async () => {
    const { auditId } = await createAudit();
    const insert = (checkId: string) =>
      pool.query(
        `INSERT INTO check_results (audit_id, catalogue_version, check_id, status, factor, earned, assessed, lost, source)
         VALUES ($1, $2, $3, 'Pass', 1, 3, 3, 0, 'reviewer')`,
        [auditId, VERSION, checkId],
      );
    expect(await pgCode(insert('F99'))).toBe(PG.foreignKeyViolation);
    await insert('F01');
    // Same audit, but claiming a different catalogue version than the audit uses.
    expect(
      await pgCode(
        pool.query(`INSERT INTO check_results (audit_id, catalogue_version, check_id, status, source) VALUES ($1, 'other', 'F02', 'Not checked', 'api')`, [auditId]),
      ),
    ).toBe(PG.foreignKeyViolation);
  });

  it('"Not checked" can never carry points', async () => {
    const { auditId } = await createAudit();
    const code = await pgCode(
      pool.query(
        `INSERT INTO check_results (audit_id, catalogue_version, check_id, status, factor, earned, assessed, lost, source)
         VALUES ($1, $2, 'F01', 'Not checked', NULL, 0, 3, 3, 'reviewer')`,
        [auditId, VERSION],
      ),
    );
    expect(code).toBe(PG.checkViolation);
  });

  it('a lead cannot be stored without consent, or with an inconsistent GBP state', async () => {
    const base = `INSERT INTO leads (gbp_link, no_gbp, website, name, email, phone, phone_e164, consent, consent_text, consent_version)
                  VALUES ($1, $2, 'https://x.example/', 'A', 'a@b.example', '6145550142', '+16145550142', $3, 'text', 'v')`;
    expect(await pgCode(pool.query(base, ['https://maps.app.goo.gl/x', false, false]))).toBe(PG.checkViolation);
    expect(await pgCode(pool.query(base, [null, false, true]))).toBe(PG.checkViolation);
    expect(await pgCode(pool.query(base, ['https://maps.app.goo.gl/x', true, true]))).toBe(PG.checkViolation);
    await pool.query(base, [null, true, true]);
  });

  it('rivals need a rank of 1-3 and an existing audit', async () => {
    const { auditId } = await createAudit();
    await pool.query("INSERT INTO rivals (audit_id, rank, name) VALUES ($1, 1, 'Rival A')", [auditId]);
    expect(await pgCode(pool.query("INSERT INTO rivals (audit_id, rank, name) VALUES ($1, 4, 'Rival D')", [auditId]))).toBe(PG.checkViolation);
    expect(await pgCode(pool.query("INSERT INTO rivals (audit_id, rank, name) VALUES (gen_random_uuid(), 1, 'X')"))).toBe(PG.foreignKeyViolation);
  });
});

describe('audit status rules', () => {
  const service = () => createAuditService({ pool, logger: silentLogger, crm: createCrmService(), catalogueVersion: VERSION, duplicateWindowMinutes: 10 });

  it('follows new -> collecting -> in_review -> approved -> sent and records each change', async () => {
    const { auditId } = await createAudit();
    for (const to of ['collecting', 'in_review', 'approved', 'sent'] as const) await service().transitionStatus(auditId, to, 'test-reviewer');
    const { rows } = await pool.query<{ status: string; approved_at: Date | null; sent_at: Date | null }>('SELECT status, approved_at, sent_at FROM audits WHERE id = $1', [auditId]);
    expect(rows[0]!.status).toBe('sent');
    expect(rows[0]!.approved_at).toBeInstanceOf(Date);
    expect(rows[0]!.sent_at).toBeInstanceOf(Date);
    const events = await pool.query<{ from_status: string | null; to_status: string; changed_by: string | null }>(
      'SELECT from_status, to_status, changed_by FROM audit_status_events WHERE audit_id = $1 ORDER BY id',
      [auditId],
    );
    expect(events.rows).toEqual([
      { from_status: null, to_status: 'new', changed_by: null },
      { from_status: 'new', to_status: 'collecting', changed_by: 'test-reviewer' },
      { from_status: 'collecting', to_status: 'in_review', changed_by: 'test-reviewer' },
      { from_status: 'in_review', to_status: 'approved', changed_by: 'test-reviewer' },
      { from_status: 'approved', to_status: 'sent', changed_by: 'test-reviewer' },
    ]);
  });

  it('the service refuses a skipped or backward transition', async () => {
    const { auditId } = await createAudit();
    await expect(service().transitionStatus(auditId, 'approved', 'x')).rejects.toThrow(ConflictError);
    await expect(service().transitionStatus(auditId, 'new', 'x')).rejects.toThrow(ConflictError);
  });

  it('the database trigger refuses invalid transitions even from raw SQL', async () => {
    const { auditId } = await createAudit();
    expect(await pgCode(pool.query("UPDATE audits SET status = 'approved', approved_at = now() WHERE id = $1", [auditId]))).toBe(PG.checkViolation);
    // An unknown status is refused too (the transition trigger fires before the foreign key).
    expect(await pgCode(pool.query("UPDATE audits SET status = 'bogus' WHERE id = $1", [auditId]))).toBe(PG.checkViolation);
  });

  it('a new audit must start as new; sent needs sent_at', async () => {
    const { leadId, auditId } = await createAudit();
    expect(
      await pgCode(pool.query(`INSERT INTO audits (lead_id, website, catalogue_version, submission_fingerprint, status) VALUES ($1, 'https://x.example/', $2, repeat('c', 64), 'collecting')`, [leadId, VERSION])),
    ).toBe(PG.checkViolation);
    for (const s of ['collecting', 'in_review']) await pool.query('UPDATE audits SET status = $2 WHERE id = $1', [auditId, s]);
    await pool.query("UPDATE audits SET status = 'approved', approved_at = now() WHERE id = $1", [auditId]);
    expect(await pgCode(pool.query("UPDATE audits SET status = 'sent' WHERE id = $1", [auditId]))).toBe(PG.checkViolation);
  });
});
