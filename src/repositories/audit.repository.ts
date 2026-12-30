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

export type AuditFlow = 'form' | 'run';

export interface AuditCollectRow {
  id: string;
  /** Null for an audit run whose visitor has not left contact details yet. */
  lead_id: string | null;
  /** Null for an audit run of a business without a website. */
  website: string | null;
  flow?: AuditFlow;
  submitted_name?: string | null;
  submitted_city?: string | null;
  catalogue_version: string;
  gbp_link: string | null;
  status: AuditStatus;
  place_id: string | null;
  business_name: string | null;
  city: string | null;
  zip: string | null;
  neighborhood: string | null;
  gbp_address?: string | null;
  gbp_phone?: string | null;
  gbp_website?: string | null;
  gbp_rating?: string | number | null;
  gbp_review_count?: number | null;
  gbp_primary_type?: string | null;
  gbp_types?: string[];
  gbp_opening_hours?: unknown;
  gbp_location?: { latitude: number; longitude: number } | null;
  collection_diagnostics?: Record<string, unknown>;
}

export interface AuditEnrichmentUpdate {
  placeId?: string | null;
  businessName?: string | null;
  city?: string | null;
  zip?: string | null;
  neighborhood?: string | null;
  gbpAddress?: string | null;
  gbpPhone?: string | null;
  gbpWebsite?: string | null;
  gbpRating?: number | null;
  gbpReviewCount?: number | null;
  gbpPrimaryType?: string | null;
  gbpTypes?: string[] | null;
  gbpOpeningHours?: unknown;
  gbpLocation?: { latitude: number; longitude: number } | null;
  collectionDiagnostics?: Record<string, unknown> | null;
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
       flow,
       submitted_name,
       submitted_city,
       catalogue_version,
       gbp_link,
       status,
       place_id,
       business_name,
       city,
       zip,
       neighborhood,
       gbp_address,
       gbp_phone,
       gbp_website,
       gbp_rating,
       gbp_review_count,
       gbp_primary_type,
       gbp_types,
       gbp_opening_hours,
       gbp_location,
       collection_diagnostics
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
       gbp_address = COALESCE($7, gbp_address),
       gbp_phone = COALESCE($8, gbp_phone),
       gbp_website = COALESCE($9, gbp_website),
       gbp_rating = COALESCE($10, gbp_rating),
       gbp_review_count = COALESCE($11, gbp_review_count),
       gbp_primary_type = COALESCE($12, gbp_primary_type),
       gbp_types = CASE WHEN $13::text[] IS NOT NULL AND array_length($13::text[], 1) > 0 THEN $13::text[] ELSE gbp_types END,
       gbp_opening_hours = COALESCE($14::jsonb, gbp_opening_hours),
       gbp_location = COALESCE($15::jsonb, gbp_location),
       collection_diagnostics = COALESCE($16::jsonb, collection_diagnostics),
       updated_at = now()
     WHERE id = $1`,
    [
      id,
      update.placeId ?? null,
      update.businessName ?? null,
      update.city ?? null,
      update.zip ?? null,
      update.neighborhood ?? null,
      update.gbpAddress ?? null,
      update.gbpPhone ?? null,
      update.gbpWebsite ?? null,
      update.gbpRating ?? null,
      update.gbpReviewCount ?? null,
      update.gbpPrimaryType ?? null,
      update.gbpTypes ?? null,
      update.gbpOpeningHours !== undefined ? JSON.stringify(update.gbpOpeningHours) : null,
      update.gbpLocation !== undefined && update.gbpLocation !== null ? JSON.stringify(update.gbpLocation) : null,
      update.collectionDiagnostics !== undefined && update.collectionDiagnostics !== null ? JSON.stringify(update.collectionDiagnostics) : null,
    ],
  );
  return rowCount === 1;
}

export async function saveWebsiteProfile(db: Queryable, id: string, profile: object): Promise<void> {
  await db.query('UPDATE audits SET website_profile = $2::jsonb WHERE id = $1', [id, JSON.stringify(profile)]);
}

/** Replace the status token hash (idempotent replay issues a fresh status token). */
export async function rotateStatusTokenHash(db: Queryable, id: string, tokenHash: string): Promise<void> {
  await db.query('UPDATE audits SET status_token_hash = $2, updated_at = now() WHERE id = $1', [id, tokenHash]);
}
