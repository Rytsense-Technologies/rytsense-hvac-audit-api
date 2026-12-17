/** SQL for the audits table. Parameterised queries only; no business rules here. */
import type { Queryable } from '../db/pool';
import type { AuditStatus } from '../types/audit';

export interface NewAudit {
  leadId: string;
  website: string;
  gbpLink: string | null;
  catalogueVersion: string;
  statusTokenHash: string;
  idempotencyKeyHash: string | null;
  submissionFingerprint: string;
}

export interface AuditSummaryRow {
  id: string;
  status: AuditStatus;
  submission_fingerprint: string;
  created_at: Date;
}

/** Only the columns the public status endpoint may use. No lead data. */
export interface AuditStatusRow {
  id: string;
  status: AuditStatus;
  status_token_hash: string | null;
  created_at: Date;
  status_changed_at: Date;
}

export interface AuditCollectRow {
  id: string;
  lead_id: string;
  website: string;
  catalogue_version: string;
  gbp_link: string | null;
  status: AuditStatus;
  place_id: string | null;
  business_name: string | null;
  city: string | null;
  zip: string | null;
  neighborhood: string | null;
}

export interface AuditEnrichmentUpdate {
  placeId?: string | null;
  businessName?: string | null;
  city?: string | null;
  zip?: string | null;
  neighborhood?: string | null;
}

export async function insertAudit(db: Queryable, audit: NewAudit): Promise<AuditSummaryRow> {
  const { rows } = await db.query<AuditSummaryRow>(
    `INSERT INTO audits (lead_id, website, gbp_link, catalogue_version, status_token_hash, idempotency_key_hash, submission_fingerprint)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, status, submission_fingerprint, created_at`,
    [audit.leadId, audit.website, audit.gbpLink, audit.catalogueVersion, audit.statusTokenHash, audit.idempotencyKeyHash, audit.submissionFingerprint],
  );
  return rows[0] as AuditSummaryRow;
}

export async function findByIdempotencyKeyHash(db: Queryable, keyHash: string): Promise<AuditSummaryRow | null> {
  const { rows } = await db.query<AuditSummaryRow>(
    'SELECT id, status, submission_fingerprint, created_at FROM audits WHERE idempotency_key_hash = $1',
    [keyHash],
  );
  return rows[0] ?? null;
}

export async function findRecentByFingerprint(db: Queryable, fingerprint: string, windowMinutes: number): Promise<AuditSummaryRow | null> {
  if (windowMinutes <= 0) return null;
  const { rows } = await db.query<AuditSummaryRow>(
    `SELECT id, status, submission_fingerprint, created_at FROM audits
     WHERE submission_fingerprint = $1 AND created_at > now() - make_interval(mins => $2)
     ORDER BY created_at DESC LIMIT 1`,
    [fingerprint, windowMinutes],
  );
  return rows[0] ?? null;
}

export async function findStatusById(db: Queryable, id: string): Promise<AuditStatusRow | null> {
  const { rows } = await db.query<AuditStatusRow>(
    'SELECT id, status, status_token_hash, created_at, status_changed_at FROM audits WHERE id = $1',
    [id],
  );
  return rows[0] ?? null;
}

/**
 * Compare-and-set status change. Returns false if the audit is not currently in `from`
 * (someone else moved it). The database trigger enforces the allowed transitions too.
 */
export async function updateStatus(
  db: Queryable,
  id: string,
  from: AuditStatus,
  to: AuditStatus,
  extra: { approvedAt?: boolean; sentAt?: boolean } = {},
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE audits SET status = $3,
            approved_at = CASE WHEN $4 THEN now() ELSE approved_at END,
            sent_at = CASE WHEN $5 THEN now() ELSE sent_at END
     WHERE id = $1 AND status = $2`,
    [id, from, to, extra.approvedAt ?? false, extra.sentAt ?? false],
  );
  return rowCount === 1;
}

export async function findForCollectionById(
  db: Queryable,
  id: string,
): Promise<AuditCollectRow | null> {
  const { rows } = await db.query<AuditCollectRow>(
    `SELECT
       id,
       lead_id,
       website,
       catalogue_version,
       gbp_link,
       status,
       place_id,
       business_name,
       city,
       zip,
       neighborhood
     FROM audits
     WHERE id = $1`,
    [id],
  );

  return rows[0] ?? null;
}

/**
 * Persist verified business details without overwriting existing verified values with null.
 */
export async function updateAuditEnrichment(db: Queryable, id: string, update: AuditEnrichmentUpdate): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE audits SET
       place_id = COALESCE($2, place_id),
       business_name = COALESCE($3, business_name),
       city = COALESCE($4, city),
       zip = COALESCE($5, zip),
       neighborhood = COALESCE($6, neighborhood),
       updated_at = now()
     WHERE id = $1`,
    [id, update.placeId ?? null, update.businessName ?? null, update.city ?? null, update.zip ?? null, update.neighborhood ?? null],
  );
  return rowCount === 1;
}
