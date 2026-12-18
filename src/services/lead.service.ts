/** Builds the lead record for a validated submission, including the consent snapshot. */
import { CONSENT_TEXT, CONSENT_VERSION, LEAD_SOURCE } from '../config/content';
import type { NewLead } from '../repositories/lead.repository';
import type { AuditSubmission } from '../validators/audit.validator';
import type { CrmService } from './crm.service';

export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
}

export function buildNewLead(submission: AuditSubmission, meta: RequestMeta, crm: CrmService, sheetConfigured = false): NewLead {
  return {
    gbpLink: submission.gbpLink,
    noGbp: submission.noGbp,
    website: submission.website,
    name: submission.name,
    email: submission.email,
    phone: submission.phone,
    phoneE164: submission.phoneE164,
    // The server's copy of the wording is stored, not text supplied by the browser.
    consentText: CONSENT_TEXT,
    consentVersion: CONSENT_VERSION,
    consentIp: meta.ip,
    consentUserAgent: meta.userAgent ? meta.userAgent.slice(0, 512) : null,
    source: LEAD_SOURCE,
    crmSyncStatus: crm.initialSyncStatus,
    submittedCompany: submission.company,
    qualifiers: submission.qualifiers,
    consentClientAt: submission.consentClientAt,
    sheetSyncStatus: sheetConfigured ? 'pending' : 'not_configured',
  };
}
