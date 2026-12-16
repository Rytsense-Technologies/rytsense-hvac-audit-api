/**
 * CRM integration foundation (brief section 1: "The lead goes to the CRM tagged
 * source: free audit").
 *
 * Marketing has not yet supplied the CRM provider, credentials, required fields, pipeline
 * stage or lead owner (brief section 15). Until they do, the CRM is "not configured":
 *   - leads are stored with crm_sync_status = 'not_configured';
 *   - no request is sent anywhere, and nothing is recorded as synced;
 *   - setting CRM_PROVIDER fails startup (see config/env.ts), so nobody can believe a
 *     sync is happening when it is not.
 *
 * When the details arrive: implement CrmClient for the chosen provider, map
 * CrmLeadSnapshot to the provider's fields exactly as marketing specifies, enqueue a
 * `crm.push_lead` job per lead (set crm_sync_status = 'pending'), and record crm_id /
 * crm_synced_at on success. Only then mark the CRM item done.
 */

/**
 * The lead data this system holds and could send. This is NOT a CRM field mapping: the
 * provider's field names, pipeline stage and owner are still to be supplied by marketing.
 */
export interface CrmLeadSnapshot {
  leadId: string;
  auditId: string;
  source: string;
  name: string;
  email: string;
  phoneE164: string;
  website: string;
  gbpLink: string | null;
  /** Empty until filled from the Google profile name (Milestone 3). Never asked of the lead. */
  company: string | null;
  consent: { given: true; text: string; version: string; channels: readonly string[]; at: Date };
  createdAt: Date;
}

export interface CrmPushResult {
  crmId: string;
}

/** Contract a real provider implementation must satisfy. */
export interface CrmClient {
  readonly provider: string;
  pushLead(lead: CrmLeadSnapshot): Promise<CrmPushResult>;
}

export interface CrmService {
  readonly configured: boolean;
  /** crm_sync_status a new lead starts with. */
  readonly initialSyncStatus: 'not_configured' | 'pending';
}

export class CrmNotConfiguredError extends Error {
  constructor() {
    super('CRM integration is not configured. Marketing must supply the CRM provider, credentials, field mapping, pipeline stage and lead owner.');
    this.name = 'CrmNotConfiguredError';
  }
}

/** The only implementation for now: explicitly disabled. */
export function createCrmService(client: CrmClient | null = null): CrmService {
  if (client) {
    // Reserved for when a provider is implemented and tested against a real account.
    return { configured: true, initialSyncStatus: 'pending' };
  }
  return { configured: false, initialSyncStatus: 'not_configured' };
}
