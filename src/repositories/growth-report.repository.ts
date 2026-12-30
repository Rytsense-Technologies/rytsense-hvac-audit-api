/** SQL for `growth_reports`: one row per generated version of an audit's growth report. */
import type { Pool } from 'pg';

import { withTransaction, type Queryable } from '../db/pool';
import type { CheckRow } from '../services/growth/findings';
import type { GrowthReport } from '../services/growth/types';

export interface GrowthReportRow {
  id: string;
  audit_id: string;
  version: number;
  status: 'generating' | 'ready' | 'failed';
  inputs_hash: string;
  pdf_status: 'pending' | 'ready' | 'failed' | 'purged';
  pdf_filename: string | null;
  generated_at: Date | null;
  created_at: Date;
  /** Assembled from the stored parts; null while generating, after a failure or once purged. */
  report: GrowthReport | null;
}

const COLUMNS = `id, audit_id, version, status, inputs_hash, pdf_status, pdf_filename, generated_at, created_at,
  CASE WHEN report IS NULL THEN NULL
       ELSE report || jsonb_build_object('findings', findings, 'competitors', competitors, 'opportunities', opportunities, 'actionPlan', action_plan) END AS report`;

/** PostgreSQL "undefined table": the code is deployed but migration 0004 has not been applied yet. */
export const isMissingGrowthTable = (err: unknown) => (err as { code?: string } | null)?.code === '42P01';

export async function findLatestGrowthReport(db: Queryable, auditId: string, onlyReady = false): Promise<GrowthReportRow | null> {
  const { rows } = await db.query<GrowthReportRow>(
    `SELECT ${COLUMNS} FROM growth_reports WHERE audit_id = $1 ${onlyReady ? "AND status = 'ready'" : ''} ORDER BY version DESC LIMIT 1`,
    [auditId],
  );
  return rows[0] ?? null;
}

/**
 * Reserves the next version. The audit row lock makes concurrent workers take turns. Null when
 * another worker is already generating, or has just finished, a version from the same evidence.
 * A version still "generating" after two minutes belongs to a crashed worker and does not block.
 */
export async function startGrowthReport(pool: Pool, p: { auditId: string; inputsHash: string; requestedBy: string; force?: boolean }): Promise<{ id: string; version: number } | null> {
  return withTransaction(pool, async (client) => {
    await client.query('SELECT id FROM audits WHERE id = $1 FOR UPDATE', [p.auditId]);
    const same = await client.query(
      `SELECT 1 FROM (SELECT * FROM growth_reports WHERE audit_id = $1 ORDER BY version DESC LIMIT 1) g
       WHERE inputs_hash = $2 AND ((status = 'ready' AND report IS NOT NULL AND NOT $3) OR (status = 'generating' AND created_at > now() - interval '2 minutes'))`,
      [p.auditId, p.inputsHash, p.force === true],
    );
    if (same.rowCount) return null;
    const { rows } = await client.query<{ id: string; version: number }>(
      `INSERT INTO growth_reports (audit_id, version, inputs_hash, requested_by)
       SELECT $1, COALESCE(MAX(version), 0) + 1, $2, $3 FROM growth_reports WHERE audit_id = $1
       RETURNING id, version`,
      [p.auditId, p.inputsHash, p.requestedBy],
    );
    return rows[0]!;
  });
}

export async function saveGrowthContent(db: Queryable, id: string, r: GrowthReport): Promise<void> {
  const { findings, competitors, opportunities, actionPlan, ...rest } = r;
  const { overall, localSearch, website } = r.scores;
  await db.query(
    `UPDATE growth_reports SET status = 'ready', generated_at = $2, report = $3::jsonb, findings = $4::jsonb, competitors = $5::jsonb,
            opportunities = $6::jsonb, action_plan = $7::jsonb, overall_score = $8, local_search_score = $9, website_score = $10,
            checks_completed = $11, checks_not_checked = $12, checks_applicable = $13, last_error = NULL
     WHERE id = $1`,
    [
      id, r.generatedAt, JSON.stringify(rest), JSON.stringify(findings), JSON.stringify(competitors), JSON.stringify(opportunities), JSON.stringify(actionPlan),
      overall.score, localSearch.score, website.score, overall.completed, overall.notChecked, overall.applicable,
    ],
  );
}

export async function saveGrowthPdf(db: Queryable, id: string, p: { pdf: Buffer; filename: string; sha256: string }): Promise<void> {
  await db.query(
    `UPDATE growth_reports SET pdf_status = 'ready', pdf = $2, pdf_filename = $3, pdf_sha256 = $4, pdf_bytes = $5, pdf_attempts = pdf_attempts + 1, last_error = NULL
     WHERE id = $1 AND pdf_status <> 'purged'`,
    [id, p.pdf, p.filename, p.sha256, p.pdf.byteLength],
  );
}

export async function markGrowthFailed(db: Queryable, id: string, stage: 'content' | 'pdf', error: unknown): Promise<void> {
  const message = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 2000);
  await db.query(
    stage === 'content'
      ? `UPDATE growth_reports SET status = 'failed', last_error = $2 WHERE id = $1`
      : `UPDATE growth_reports SET pdf_status = 'failed', pdf_attempts = pdf_attempts + 1, last_error = $2 WHERE id = $1 AND pdf_status <> 'ready'`,
    [id, message],
  );
}

export async function findGrowthPdf(db: Queryable, id: string): Promise<{ pdf: Buffer; filename: string } | null> {
  const { rows } = await db.query<{ pdf: Buffer; filename: string }>(
    `SELECT pdf, pdf_filename AS filename FROM growth_reports WHERE id = $1 AND pdf_status = 'ready'`,
    [id],
  );
  return rows[0] ?? null;
}

export interface GrowthHistoryRow {
  id: string;
  version: number;
  status: string;
  pdf_status: string;
  pdf_attempts: number;
  pdf_bytes: number | null;
  requested_by: string;
  overall_score: number | null;
  local_search_score: number | null;
  website_score: number | null;
  checks_completed: number;
  checks_not_checked: number;
  checks_applicable: number;
  last_error: string | null;
  generated_at: Date | null;
  created_at: Date;
}

export async function listGrowthReports(db: Queryable, auditId: string): Promise<GrowthHistoryRow[]> {
  const { rows } = await db.query<GrowthHistoryRow>(
    `SELECT id, version, status, pdf_status, pdf_attempts, pdf_bytes, requested_by, overall_score, local_search_score, website_score,
            checks_completed, checks_not_checked, checks_applicable, last_error, generated_at, created_at
     FROM growth_reports WHERE audit_id = $1 ORDER BY version DESC LIMIT 100`,
    [auditId],
  );
  return rows;
}

export async function isGrowthJobActive(db: Queryable, auditId: string): Promise<boolean> {
  const { rows } = await db.query<{ active: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM jobs WHERE audit_id = $1 AND type = 'report.growth' AND status IN ('queued', 'running')) AS active`,
    [auditId],
  );
  return rows[0]?.active ?? false;
}

/**
 * Retention: the report content and PDF go when the instant report they were delivered with
 * expires. Scores, counts and the version history stay. Audits with a reviewed report keep them.
 */
export async function purgeExpiredGrowthReports(db: Queryable, now: Date = new Date()): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE growth_reports g SET report = NULL, findings = '[]'::jsonb, competitors = NULL, opportunities = '[]'::jsonb, action_plan = '[]'::jsonb,
            pdf = NULL, pdf_status = 'purged'
     FROM reports r
     WHERE r.audit_id = g.audit_id AND r.kind = 'instant_preview' AND r.expires_at <= $1 AND g.pdf_status <> 'purged'
       AND NOT EXISTS (SELECT 1 FROM reports v WHERE v.audit_id = g.audit_id AND v.kind = 'reviewed')`,
    [now],
  );
  return rowCount ?? 0;
}

export interface GrowthAuditRow {
  id: string;
  /** Null when an audit run's business has no website. */
  website: string | null;
  created_at: Date;
  place_id: string | null;
  business_name: string | null;
  city: string | null;
  gbp_address: string | null;
  gbp_phone: string | null;
  gbp_website: string | null;
  gbp_rating: string | null;
  gbp_review_count: number | null;
  gbp_primary_type: string | null;
  gbp_opening_hours: unknown;
  collection_diagnostics: Record<string, unknown> | null;
  website_profile: unknown;
  no_gbp: boolean;
  company: string | null;
  reviewed_snapshot: Record<string, unknown> | null;
  reviewed_approved_at: Date | null;
  preview_status: string | null;
  preview_expires_at: Date | null;
}

export async function findGrowthAudit(db: Queryable, auditId: string): Promise<GrowthAuditRow | null> {
  const { rows } = await db.query<GrowthAuditRow>(
    `SELECT a.id, a.website, a.created_at, a.place_id, a.business_name, a.city, a.gbp_address, a.gbp_phone, a.gbp_website, a.gbp_rating,
            a.gbp_review_count, a.gbp_primary_type, a.gbp_opening_hours, a.collection_diagnostics, a.website_profile,
            COALESCE(l.no_gbp, a.place_id IS NULL AND a.gbp_link IS NULL) AS no_gbp, COALESCE(l.company, a.submitted_name) AS company, v.snapshot AS reviewed_snapshot, v.approved_at AS reviewed_approved_at,
            p.preview_status, p.expires_at AS preview_expires_at
     FROM audits a
     LEFT JOIN leads l ON l.id = a.lead_id
     LEFT JOIN reports v ON v.audit_id = a.id AND v.kind = 'reviewed'
     LEFT JOIN reports p ON p.audit_id = a.id AND p.kind = 'instant_preview'
     WHERE a.id = $1`,
    [auditId],
  );
  return rows[0] ?? null;
}

export async function findGrowthCheckRows(db: Queryable, auditId: string): Promise<CheckRow[]> {
  const { rows } = await db.query<CheckRow>(
    `SELECT audit_id, catalogue_version, check_id, raw_value, status, factor, earned, assessed, lost, source, evidence, updated_by, updated_at
     FROM check_results WHERE audit_id = $1 ORDER BY check_id`,
    [auditId],
  );
  return rows;
}

/** Data-collection jobs of this audit that may still add evidence (excluding the finished trigger). */
export async function countActiveCollectors(db: Queryable, auditId: string, exceptJobId: string | null): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM jobs
     WHERE audit_id = $1 AND type IN ('audit.collect', 'audit.website', 'audit.grid') AND status IN ('queued', 'running') AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [auditId, exceptJobId],
  );
  return rows[0]?.n ?? 0;
}
