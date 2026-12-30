/** SQL for the leads table. Parameterised queries only; no business rules here. */
import type { Queryable } from '../db/pool';

export interface NewLead {
  gbpLink: string | null;
  noGbp: boolean;
  website: string | null;
  name: string;
  email: string;
  phone: string;
  phoneE164: string;
  consentText: string;
  consentVersion: string;
  consentIp: string | null;
  consentUserAgent: string | null;
  source: string;
  crmSyncStatus: 'not_configured' | 'pending';
  /** Company name typed on the live form (leads.company stays the Google profile name). */
  submittedCompany?: string | null;
  qualifiers?: Record<string, string>;
  /** When the visitor ticked the consent box (browser clock). */
  consentClientAt?: Date | null;
  sheetSyncStatus?: 'not_configured' | 'pending';
}

export interface LeadRow {
  id: string;
  created_at: Date;
}

export async function insertLead(db: Queryable, lead: NewLead): Promise<LeadRow> {
  const { rows } = await db.query<LeadRow>(
    `INSERT INTO leads (gbp_link, no_gbp, website, name, email, phone, phone_e164,
                        consent, consent_text, consent_version, consent_ip, consent_user_agent,
                        source, crm_sync_status, submitted_company, qualifiers, consent_client_at, sheet_sync_status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9, $10::inet, $11, $12, $13, $14, $15::jsonb, $16, $17)
     RETURNING id, created_at`,
    [
      lead.gbpLink, lead.noGbp, lead.website, lead.name, lead.email, lead.phone, lead.phoneE164,
      lead.consentText, lead.consentVersion, lead.consentIp, lead.consentUserAgent, lead.source, lead.crmSyncStatus,
      lead.submittedCompany ?? null, JSON.stringify(lead.qualifiers ?? {}), lead.consentClientAt ?? null, lead.sheetSyncStatus ?? 'not_configured',
    ],
  );
  return rows[0] as LeadRow;
}

export interface LeadEnrichmentUpdate {
  placeId?: string | null;
  company?: string | null;
}

/**
 * Persist verified Place ID and company name without overwriting existing verified values
 * or touching the contact person's `name`.
 */
export async function updateLeadEnrichment(db: Queryable, id: string, update: LeadEnrichmentUpdate): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE leads SET
       place_id = COALESCE($2, place_id),
       company = COALESCE($3, company)
     WHERE id = $1`,
    [id, update.placeId ?? null, update.company ?? null],
  );
  return rowCount === 1;
}

export interface SheetLeadRow {
  audit_id: string;
  lead_id: string;
  name: string;
  email: string;
  phone: string;
  submitted_company: string | null;
  website: string | null;
  gbp_link: string | null;
  qualifiers: Record<string, string>;
  consent_version: string;
  consent_text: string;
  consent_at: Date;
  consent_client_at: Date | null;
  created_at: Date;
  sheet_sync_status: 'not_configured' | 'pending' | 'synced' | 'failed';
  flow?: 'form' | 'run';
}

/** Lead fields for the Google Sheet mirror, looked up by audit. */
export async function findSheetLeadByAuditId(db: Queryable, auditId: string): Promise<SheetLeadRow | null> {
  const { rows } = await db.query<SheetLeadRow>(
    `SELECT a.id AS audit_id, l.id AS lead_id, l.name, l.email, l.phone, a.flow,
            COALESCE(l.submitted_company, CASE WHEN a.flow = 'run' THEN COALESCE(a.business_name, a.submitted_name) END) AS submitted_company, l.website, l.gbp_link,
            l.qualifiers, l.consent_version, l.consent_text, l.consent_at, l.consent_client_at, l.created_at, l.sheet_sync_status
       FROM audits a JOIN leads l ON l.id = a.lead_id
      WHERE a.id = $1`,
    [auditId],
  );
  return rows[0] ?? null;
}

export async function updateSheetSync(db: Queryable, leadId: string, status: 'synced' | 'failed' | 'pending', error: string | null): Promise<void> {
  await db.query(
    `UPDATE leads SET sheet_sync_status = $2,
            sheet_synced_at = CASE WHEN $2 = 'synced' THEN now() ELSE sheet_synced_at END,
            sheet_last_error = $3
      WHERE id = $1`,
    [leadId, status, error ? error.slice(0, 2000) : null],
  );
}
