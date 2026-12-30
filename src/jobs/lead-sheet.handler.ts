/**
 * `lead.sheet_sync` job handler: mirror one free-audit lead into the existing Google Sheet.
 * Retryable failures (timeouts, 5xx, 429) are retried by the queue; on the last attempt or
 * a permanent failure the lead is marked `failed` with the reason (no contact details logged).
 */
import { findSheetLeadByAuditId, updateSheetSync } from '../repositories/lead.repository';
import type { LeadSheetService } from '../services/lead-sheet.service';
import { PermanentJobError, type JobHandler } from './worker';

export function createLeadSheetHandler(deps: { sheet: LeadSheetService }): JobHandler {
  return async (job, { pool, logger }) => {
    const auditId = job.audit_id ?? (typeof job.payload.auditId === 'string' ? job.payload.auditId : null);
    if (!auditId) throw new PermanentJobError('invalid_job_payload', 'Job is missing auditId');
    const lead = await findSheetLeadByAuditId(pool, auditId);
    if (!lead) throw new PermanentJobError('audit_not_found', `Audit ${auditId} does not exist`);
    if (lead.sheet_sync_status === 'synced') return;

    const result = await deps.sheet.push({
      auditId,
      flow: lead.flow ?? 'form',
      name: lead.name,
      email: lead.email,
      phone: lead.phone,
      company: lead.submitted_company,
      website: lead.website,
      gbpLink: lead.gbp_link,
      qualifiers: lead.qualifiers ?? {},
      consentVersion: lead.consent_version,
      consentText: lead.consent_text,
      consentAt: lead.consent_client_at ?? lead.consent_at,
      createdAt: lead.created_at,
    });

    if (result.ok) {
      await updateSheetSync(pool, lead.lead_id, 'synced', null);
      logger.info('lead.sheet_sync synced', { auditId, outcome: result.duplicate ? 'already_in_sheet' : 'synced' });
      return;
    }
    const lastAttempt = job.attempts >= job.max_attempts;
    if (!result.retryable || lastAttempt) {
      await updateSheetSync(pool, lead.lead_id, 'failed', result.reason);
      logger.warn('lead.sheet_sync failed', { auditId, outcome: 'failed', reason: result.reason });
      throw new PermanentJobError(`sheet_sync:${result.reason}`, `Google Sheet sync failed: ${result.reason}`);
    }
    logger.warn('lead.sheet_sync will retry', { auditId, reason: result.reason, attempt: job.attempts });
    throw new Error(`Google Sheet sync failed (${result.reason}); will retry`);
  };
}
