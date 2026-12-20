import type { Queryable } from '../db/pool';
import type { AuditScore } from '../hvac-audit/scoring';
import type { PublicSnapshot } from '../services/report-snapshot';

export type PreviewStatus = 'pending' | 'ready' | 'failed' | 'expired';

export interface PreviewRow {
  audit_id: string;
  kind: 'instant_preview' | 'reviewed';
  preview_status: PreviewStatus | null;
  snapshot: PublicSnapshot | null;
  expires_at: Date | null;
  created_at: Date;
}

/** A preview plus the state of its latest audit.website job (null when there is none). */
export interface PreviewWithJobRow extends PreviewRow {
  job_status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | null;
}

/** Creates the pending instant preview for a new audit (same transaction as the audit). */
export async function insertPendingPreview(db: Queryable, p: { auditId: string; tokenHash: string; expiresAt: Date }): Promise<void> {
  await db.query(
    `INSERT INTO reports (audit_id, kind, preview_status, report_url_token_hash, expires_at,
                          found_earned, found_assessed, found_coverage, catch_earned, catch_assessed, catch_coverage)
     VALUES ($1, 'instant_preview', 'pending', $2, $3, 0, 0, 0, 0, 0, 0)`,
    [p.auditId, p.tokenHash, p.expiresAt],
  );
}

export async function findPreviewByTokenHash(db: Queryable, tokenHash: string): Promise<PreviewWithJobRow | null> {
  const { rows } = await db.query<PreviewWithJobRow>(
    `SELECT r.audit_id, r.kind, r.preview_status, r.snapshot, r.expires_at, r.created_at, j.status AS job_status
     FROM reports r
     LEFT JOIN LATERAL (
       SELECT status FROM jobs WHERE audit_id = r.audit_id AND type = 'audit.website' ORDER BY created_at DESC LIMIT 1
     ) j ON true
     WHERE r.report_url_token_hash = $1 AND r.kind = 'instant_preview'`,
    [tokenHash],
  );
  return rows[0] ?? null;
}

/**
 * Replace the report token hash of an instant preview (idempotent replay). Returns false when
 * the audit has no instant preview (audits created before migration 0002).
 */
export async function rotatePreviewToken(db: Queryable, auditId: string, tokenHash: string): Promise<boolean> {
  const { rowCount } = await db.query(`UPDATE reports SET report_url_token_hash = $2 WHERE audit_id = $1 AND kind = 'instant_preview'`, [auditId, tokenHash]);
  return (rowCount ?? 0) > 0;
}

export async function findPreviewByAuditId(db: Queryable, auditId: string): Promise<PreviewRow | null> {
  const { rows } = await db.query<PreviewRow>(
    `SELECT audit_id, kind, preview_status, snapshot, expires_at, created_at
     FROM reports WHERE audit_id = $1 AND kind = 'instant_preview'`,
    [auditId],
  );
  return rows[0] ?? null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Stores the finished preview. Only touches rows that are still an instant preview, so a
 * reviewed report is never overwritten by a late or repeated collector run.
 */
export async function markPreviewReady(db: Queryable, auditId: string, score: AuditScore, snapshot: PublicSnapshot): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE reports SET
       preview_status = 'ready', generated_at = $2, snapshot = $3,
       found_score = $4, found_earned = $5, found_assessed = $6, found_coverage = $7, found_grade = $8,
       catch_score = $9, catch_earned = $10, catch_assessed = $11, catch_coverage = $12, catch_grade = $13,
       strengths = $14, top_fixes = $15, next_fixes = $16
     WHERE audit_id = $1 AND kind = 'instant_preview'`,
    [
      auditId,
      snapshot.generatedAt,
      JSON.stringify(snapshot),
      score.found.score,
      round2(score.found.earned),
      round2(score.found.assessed),
      round2(score.found.coverage),
      score.found.grade,
      score.catch.score,
      round2(score.catch.earned),
      round2(score.catch.assessed),
      round2(score.catch.coverage),
      score.catch.grade,
      JSON.stringify(snapshot.strengths),
      JSON.stringify(score.top_fixes),
      JSON.stringify(score.next_fixes),
    ],
  );
  return (rowCount ?? 0) > 0;
}

export async function markPreviewFailed(db: Queryable, auditId: string): Promise<void> {
  await db.query(`UPDATE reports SET preview_status = 'failed' WHERE audit_id = $1 AND kind = 'instant_preview' AND preview_status = 'pending'`, [auditId]);
}

/**
 * Retention: once an instant preview has expired, drop its snapshot (the only copy of the
 * report's content) and mark it expired. Scores and fix lists kept on the row contain check
 * IDs only, no lead or Google data. Returns the number of previews purged.
 */
export async function purgeExpiredPreviews(db: Queryable, now: Date = new Date()): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE reports SET snapshot = NULL, strengths = '[]'::jsonb, preview_status = 'expired'
     WHERE kind = 'instant_preview' AND expires_at <= $1 AND preview_status IS DISTINCT FROM 'expired'`,
    [now],
  );
  return rowCount ?? 0;
}

export interface ReviewedReportRow {
  audit_id: string;
  kind: 'instant_preview' | 'reviewed';
  snapshot: Record<string, unknown> | null;
  approved_by: string | null;
  approved_at: Date | null;
  generated_at: Date | null;
}

/**
 * Insert or refresh the reviewed report of an audit.
 *   - The report token is kept across regenerations, so a link already sent keeps working;
 *     `tokenHash` is stored only for a new row or when `rotateToken` is true.
 *   - An approved row is never replaced by an unapproved snapshot (`stored` is then false).
 * `tokenIssued` says whether `tokenHash` is now the row's token.
 */
export async function upsertReviewedReport(
  db: Queryable,
  params: {
    auditId: string;
    tokenHash: string;
    rotateToken?: boolean;
    score: AuditScore;
    aiScore: number | null;
    aiDiagnostics: Record<string, unknown>;
    snapshot: Record<string, unknown>;
    strengths: string[];
    directories: unknown[];
    approvedBy: string | null;
    approvedAt: Date | null;
    generatedAt: Date;
  },
): Promise<{ stored: boolean; tokenIssued: boolean }> {
  const { rows, rowCount } = await db.query<{ token_issued: boolean }>(
    `INSERT INTO reports (
       audit_id, kind, preview_status, report_url_token_hash, generated_at, expires_at,
       found_score, found_earned, found_assessed, found_coverage, found_grade,
       catch_score, catch_earned, catch_assessed, catch_coverage, catch_grade,
       ai_score, ai_diagnostics, strengths, top_fixes, next_fixes, directories,
       snapshot, approved_by, approved_at
     )
     VALUES (
       $1, 'reviewed', NULL, $2, $3, NULL,
       $4, $5, $6, $7, $8,
       $9, $10, $11, $12, $13,
       $14, $15::jsonb, $16::jsonb, $17::jsonb, $18::jsonb, $19::jsonb,
       $20::jsonb, $21, $22
     )
     ON CONFLICT (audit_id, kind) DO UPDATE SET
       preview_status = NULL,
       report_url_token_hash = CASE WHEN $23 OR reports.report_url_token_hash IS NULL
                                    THEN EXCLUDED.report_url_token_hash ELSE reports.report_url_token_hash END,
       generated_at = EXCLUDED.generated_at,
       expires_at = NULL,
       found_score = EXCLUDED.found_score,
       found_earned = EXCLUDED.found_earned,
       found_assessed = EXCLUDED.found_assessed,
       found_coverage = EXCLUDED.found_coverage,
       found_grade = EXCLUDED.found_grade,
       catch_score = EXCLUDED.catch_score,
       catch_earned = EXCLUDED.catch_earned,
       catch_assessed = EXCLUDED.catch_assessed,
       catch_coverage = EXCLUDED.catch_coverage,
       catch_grade = EXCLUDED.catch_grade,
       ai_score = EXCLUDED.ai_score,
       ai_diagnostics = EXCLUDED.ai_diagnostics,
       strengths = EXCLUDED.strengths,
       top_fixes = EXCLUDED.top_fixes,
       next_fixes = EXCLUDED.next_fixes,
       directories = EXCLUDED.directories,
       snapshot = EXCLUDED.snapshot,
       approved_by = COALESCE(EXCLUDED.approved_by, reports.approved_by),
       approved_at = COALESCE(EXCLUDED.approved_at, reports.approved_at)
     WHERE reports.approved_at IS NULL OR EXCLUDED.approved_at IS NOT NULL
     RETURNING (report_url_token_hash = $2) AS token_issued`,
    [
      params.auditId,
      params.tokenHash,
      params.generatedAt,
      params.score.found.score,
      round2(params.score.found.earned),
      round2(params.score.found.assessed),
      round2(params.score.found.coverage),
      params.score.found.grade,
      params.score.catch.score,
      round2(params.score.catch.earned),
      round2(params.score.catch.assessed),
      round2(params.score.catch.coverage),
      params.score.catch.grade,
      params.aiScore,
      JSON.stringify(params.aiDiagnostics),
      JSON.stringify(params.strengths),
      JSON.stringify(params.score.top_fixes),
      JSON.stringify(params.score.next_fixes),
      JSON.stringify(params.directories),
      JSON.stringify(params.snapshot),
      params.approvedBy,
      params.approvedAt,
      params.rotateToken ?? false,
    ],
  );
  return { stored: (rowCount ?? 0) > 0, tokenIssued: rows[0]?.token_issued === true };
}

/**
 * Client-facing read: only an approved reviewed report is returned. An unapproved one looks
 * the same as an unknown token, so a draft never reaches the client.
 */
export async function findReviewedByTokenHash(db: Queryable, tokenHash: string): Promise<ReviewedReportRow | null> {
  const { rows } = await db.query<ReviewedReportRow>(
    `SELECT audit_id, kind, snapshot, approved_by, approved_at, generated_at
     FROM reports WHERE report_url_token_hash = $1 AND kind = 'reviewed' AND approved_at IS NOT NULL`,
    [tokenHash],
  );
  return rows[0] ?? null;
}

export interface PdfReportBundleRow {
  audit_id: string;
  matched_kind: 'instant_preview' | 'reviewed';
  matched_preview_status: PreviewStatus | null;
  matched_expires_at: Date | null;
  instant_snapshot: PublicSnapshot | null;
  instant_preview_status: PreviewStatus | null;
  instant_generated_at: Date | null;
  /** Changes whenever the row changes (incl. in-place snapshot patches): a cache version. */
  instant_updated_at: Date | null;
  reviewed_snapshot: Record<string, unknown> | null;
  reviewed_approved_at: Date | null;
  reviewed_generated_at: Date | null;
  reviewed_updated_at: Date | null;
}

/**
 * Resolve both instant_preview and reviewed rows for an audit from either report token.
 * Client-facing: a reviewed row that has not been approved is ignored, and its own token
 * resolves to nothing.
 */
export async function findReportsForPdfByTokenHash(db: Queryable, tokenHash: string): Promise<PdfReportBundleRow | null> {
  const { rows } = await db.query<{
    audit_id: string;
    matched_kind: 'instant_preview' | 'reviewed';
    matched_preview_status: PreviewStatus | null;
    matched_expires_at: Date | null;
    kind: 'instant_preview' | 'reviewed';
    preview_status: PreviewStatus | null;
    expires_at: Date | null;
    snapshot: Record<string, unknown> | null;
    approved_at: Date | null;
    generated_at: Date | null;
    updated_at: Date | null;
  }>(
    `WITH matched AS (
       SELECT audit_id, kind, preview_status, expires_at
       FROM reports
       WHERE report_url_token_hash = $1
       LIMIT 1
     )
     SELECT m.audit_id, m.kind AS matched_kind, m.preview_status AS matched_preview_status, m.expires_at AS matched_expires_at,
            r.kind, r.preview_status, r.expires_at, r.snapshot, r.approved_at, r.generated_at, r.updated_at
     FROM matched m
     JOIN reports r ON r.audit_id = m.audit_id`,
    [tokenHash],
  );

  if (!rows.length) return null;

  const matched = rows[0]!;
  const instantRow = rows.find((r) => r.kind === 'instant_preview');
  const reviewedRow = rows.find((r) => r.kind === 'reviewed' && r.approved_at !== null);
  if (matched.matched_kind === 'reviewed' && !reviewedRow) return null;

  return {
    audit_id: matched.audit_id,
    matched_kind: matched.matched_kind,
    matched_preview_status: matched.matched_preview_status,
    matched_expires_at: matched.matched_expires_at,
    instant_snapshot: (instantRow?.snapshot as PublicSnapshot | null) ?? null,
    instant_preview_status: instantRow?.preview_status ?? null,
    instant_generated_at: instantRow?.generated_at ?? null,
    instant_updated_at: instantRow?.updated_at ?? null,
    reviewed_snapshot: reviewedRow?.snapshot ?? null,
    reviewed_approved_at: reviewedRow?.approved_at ?? null,
    reviewed_generated_at: reviewedRow?.generated_at ?? null,
    reviewed_updated_at: reviewedRow?.updated_at ?? null,
  };
}
