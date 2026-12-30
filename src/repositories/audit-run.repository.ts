/** SQL for audit runs (audits.flow = 'run'): created before their lead, unlocked by the form. */
import type { Queryable } from '../db/pool';
import type { AuditStatus } from '../types/audit';
import type { JobStatus } from '../jobs/queue';

export interface StoredLatLng {
  latitude: number;
  longitude: number;
}

export interface NewAuditRun {
  runTokenHash: string;
  idempotencyKeyHash: string | null;
  submissionFingerprint: string;
  catalogueVersion: string;
  placeId: string | null;
  gbpLink: string | null;
  website: string | null;
  submittedName: string | null;
  submittedCity: string | null;
  keywords: string[];
  center: StoredLatLng | null;
  areaMiles: number;
}

export interface AuditRunRow {
  id: string;
  lead_id: string | null;
  status: AuditStatus;
  catalogue_version: string;
  submission_fingerprint: string;
  website: string | null;
  gbp_link: string | null;
  place_id: string | null;
  business_name: string | null;
  submitted_name: string | null;
  submitted_city: string | null;
  city: string | null;
  gbp_address: string | null;
  gbp_phone: string | null;
  gbp_website: string | null;
  gbp_rating: string | null;
  gbp_review_count: number | null;
  gbp_location: StoredLatLng | null;
  gbp_maps_url: string | null;
  service_area_business: boolean | null;
  keywords: string[];
  scan_center: StoredLatLng | null;
  area_miles: string;
  collection_diagnostics: Record<string, unknown>;
  created_at: Date;
  unlocked_at: Date | null;
}

const COLUMNS = `id, lead_id, status, catalogue_version, submission_fingerprint, website, gbp_link, place_id, business_name, submitted_name, submitted_city,
  city, gbp_address, gbp_phone, gbp_website, gbp_rating, gbp_review_count, gbp_location, gbp_maps_url, service_area_business, keywords, scan_center,
  area_miles, collection_diagnostics, created_at, unlocked_at`;

export async function insertAuditRun(db: Queryable, r: NewAuditRun): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO audits (flow, run_token_hash, idempotency_key_hash, submission_fingerprint, catalogue_version, place_id, gbp_link, website,
                         submitted_name, submitted_city, keywords, scan_center, area_miles)
     VALUES ('run', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text[], $11::jsonb, $12)
     RETURNING id`,
    [
      r.runTokenHash, r.idempotencyKeyHash, r.submissionFingerprint, r.catalogueVersion, r.placeId, r.gbpLink, r.website,
      r.submittedName, r.submittedCity, r.keywords, r.center ? JSON.stringify(r.center) : null, r.areaMiles,
    ],
  );
  return rows[0]!.id;
}

/** Listing facts that only audit runs keep (updateAuditEnrichment stores the shared ones). */
export async function setRunListing(db: Queryable, id: string, p: { mapsUrl: string | null; serviceArea: boolean }): Promise<void> {
  await db.query('UPDATE audits SET gbp_maps_url = $2, service_area_business = $3 WHERE id = $1', [id, p.mapsUrl, p.serviceArea]);
}

export async function findRunById(db: Queryable, id: string): Promise<AuditRunRow | null> {
  const { rows } = await db.query<AuditRunRow>(`SELECT ${COLUMNS} FROM audits WHERE id = $1 AND flow = 'run'`, [id]);
  return rows[0] ?? null;
}

export async function findRunByTokenHash(db: Queryable, tokenHash: string, opts: { lock?: boolean } = {}): Promise<AuditRunRow | null> {
  const { rows } = await db.query<AuditRunRow>(`SELECT ${COLUMNS} FROM audits WHERE run_token_hash = $1 AND flow = 'run' ${opts.lock ? 'FOR UPDATE' : ''}`, [tokenHash]);
  return rows[0] ?? null;
}

export async function findRunByIdempotencyKeyHash(db: Queryable, keyHash: string): Promise<{ id: string; flow: 'form' | 'run'; submission_fingerprint: string } | null> {
  const { rows } = await db.query<{ id: string; flow: 'form' | 'run'; submission_fingerprint: string }>('SELECT id, flow, submission_fingerprint FROM audits WHERE idempotency_key_hash = $1', [keyHash]);
  return rows[0] ?? null;
}

export async function rotateRunToken(db: Queryable, id: string, tokenHash: string): Promise<void> {
  await db.query('UPDATE audits SET run_token_hash = $2 WHERE id = $1', [id, tokenHash]);
}

export async function attachLead(db: Queryable, id: string, leadId: string): Promise<void> {
  await db.query('UPDATE audits SET lead_id = $2, unlocked_at = now() WHERE id = $1 AND lead_id IS NULL', [id, leadId]);
}

/** True for a run whose visitor has not left contact details: nothing is made for a lead yet. */
export async function isWaitingForLead(db: Queryable, id: string): Promise<boolean> {
  const { rows } = await db.query<{ waiting: boolean }>(`SELECT flow = 'run' AND lead_id IS NULL AS waiting FROM audits WHERE id = $1`, [id]);
  return rows[0]?.waiting ?? false;
}

export interface RunJobRow {
  type: string;
  status: JobStatus;
  attempts: number;
}

/** The newest job of each type. */
export async function findRunJobs(db: Queryable, id: string): Promise<RunJobRow[]> {
  const { rows } = await db.query<RunJobRow>(
    `SELECT DISTINCT ON (type) type, status, attempts FROM jobs WHERE audit_id = $1 AND type IN ('audit.collect', 'audit.website', 'audit.grid')
     ORDER BY type, (status IN ('queued', 'running')) DESC, created_at DESC`,
    [id],
  );
  return rows;
}

export interface RunCounts {
  checks: number;
  to_fix: number;
  spots: number;
  rivals: number;
  assistants: number;
}

export async function countRunResults(db: Queryable, id: string): Promise<RunCounts> {
  const { rows } = await db.query<RunCounts>(
    `SELECT (SELECT count(*)::int FROM check_results WHERE audit_id = $1 AND status <> 'Not checked') AS checks,
            -- A missing website is one thing to fix, not one per website check.
            (SELECT (count(*) FILTER (WHERE NOT evidence ? 'noWebsite') + max(CASE WHEN evidence ? 'noWebsite' THEN 1 ELSE 0 END))::int
               FROM check_results WHERE audit_id = $1 AND lost > 0) AS to_fix,
            (SELECT count(*)::int FROM grid_points WHERE audit_id = $1) AS spots,
            (SELECT count(*)::int FROM rivals WHERE audit_id = $1) AS rivals,
            (SELECT count(DISTINCT engine)::int FROM ai_answers WHERE audit_id = $1) AS assistants`,
    [id],
  );
  return { ...rows[0]!, to_fix: rows[0]!.to_fix ?? 0 };
}

/**
 * Deletes runs whose preview expired before anyone left contact details, with everything
 * collected for them. Call in a transaction. A run being unlocked right now is skipped.
 */
export async function purgeAbandonedRuns(db: Queryable, now: Date = new Date()): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT a.id FROM audits a
     WHERE a.flow = 'run' AND a.lead_id IS NULL
       AND EXISTS (SELECT 1 FROM reports r WHERE r.audit_id = a.id AND r.kind = 'instant_preview' AND r.expires_at <= $1)
       AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.audit_id = a.id AND r.kind = 'reviewed')
     FOR UPDATE OF a SKIP LOCKED LIMIT 500`,
    [now],
  );
  if (!rows.length) return 0;
  const ids = rows.map((r) => r.id);
  await db.query('DELETE FROM reports WHERE audit_id = ANY($1::uuid[])', [ids]);
  const { rowCount } = await db.query('DELETE FROM audits WHERE id = ANY($1::uuid[])', [ids]);
  return rowCount ?? 0;
}
