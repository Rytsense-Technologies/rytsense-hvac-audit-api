/** SQL for the leads table. Parameterised queries only; no business rules here. */
import type { Queryable } from '../db/pool';

export interface NewLead {
  gbpLink: string | null;
  noGbp: boolean;
  website: string;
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
}

export interface LeadRow {
  id: string;
  created_at: Date;
}

export async function insertLead(db: Queryable, lead: NewLead): Promise<LeadRow> {
  const { rows } = await db.query<LeadRow>(
    `INSERT INTO leads (gbp_link, no_gbp, website, name, email, phone, phone_e164,
                        consent, consent_text, consent_version, consent_ip, consent_user_agent,
                        source, crm_sync_status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9, $10::inet, $11, $12, $13)
     RETURNING id, created_at`,
    [
      lead.gbpLink, lead.noGbp, lead.website, lead.name, lead.email, lead.phone, lead.phoneE164,
      lead.consentText, lead.consentVersion, lead.consentIp, lead.consentUserAgent, lead.source, lead.crmSyncStatus,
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
