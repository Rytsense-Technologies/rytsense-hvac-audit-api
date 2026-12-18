/**
 * Audit submission and status (brief section 5, first step):
 *   form -> create lead + audit (status new) -> queue collection -> thank-you.
 *
 * Everything for one submission is written in a single transaction: the lead, the audit
 * and the queued collection job either all exist or none do.
 *
 * Duplicate protection (two layers, both inside the transaction):
 *   1. Idempotency-Key header: the same key returns the original audit; the same key with a
 *      different body is a 409 conflict. A replay is how a browser recovers after losing the
 *      first response, so it gets NEW status and report tokens (the stored hashes are
 *      replaced, so tokens from the earlier response stop working). Only the caller that
 *      holds the original key and the identical body can do this.
 *   2. Without a key, an identical submission (same name, email, phone, website, GBP link)
 *      within DUPLICATE_WINDOW_MINUTES returns the original audit instead of a second one,
 *      without tokens: anyone who knows those details could send them, so they prove nothing.
 *   A transaction-scoped advisory lock on the submission fingerprint serialises concurrent
 *   identical requests, so double-clicks cannot race past these checks.
 */
import type { Pool } from 'pg';

import { withTransaction } from '../db/pool';
import { JOB_TYPES, enqueueJob } from '../jobs/queue';
import * as audits from '../repositories/audit.repository';
import { insertLead } from '../repositories/lead.repository';
import { insertPendingPreview, rotatePreviewToken } from '../repositories/report.repository';
import { canTransition, type AuditStatus } from '../types/audit';
import { advisoryLockKey, hashReportToken, hashToken, hexDigestsEqual, newToken, sha256Hex } from '../utils/crypto';
import { AppError, ConflictError, NotFoundError, PG, ServiceUnavailableError, isPgError } from '../utils/errors';
import type { Logger } from '../utils/logger';
import type { AuditSubmission } from '../validators/audit.validator';
import type { CrmService } from './crm.service';
import { buildNewLead, type RequestMeta } from './lead.service';

export interface SubmitResult {
  auditId: string;
  status: AuditStatus;
  /** Returned on first creation and (rotated) on an Idempotency-Key replay; only its hash is stored. */
  statusToken: string | null;
  /** Bearer key of the instant preview report. Same rules as statusToken; only its hash is stored. */
  reportToken: string | null;
  duplicate: boolean;
}

export interface PublicAuditStatus {
  auditId: string;
  status: AuditStatus;
  submittedAt: string;
  statusChangedAt: string;
}

export interface AuditServiceDeps {
  pool: Pool;
  logger: Logger;
  crm: CrmService;
  /** Catalogue version new audits are scored against (checks.json "version"). */
  catalogueVersion: string;
  duplicateWindowMinutes: number;
  /** Days an instant preview report stays readable (default and maximum 30). */
  reportTtlDays?: number;
  /** True when LEAD_SHEET_WEBHOOK_URL is set: queue a Google Sheet mirror for each new lead. */
  sheetConfigured?: boolean;
}

export interface AuditService {
  submit(submission: AuditSubmission, meta: RequestMeta & { idempotencyKey: string | null }): Promise<SubmitResult>;
  getPublicStatus(auditId: string, token: string): Promise<PublicAuditStatus>;
  /** Internal only (collectors, reviewer actions). Never exposed to public requests. */
  transitionStatus(auditId: string, to: AuditStatus, actor: string): Promise<void>;
}

/** Same person, same business, same links. Case-insensitive where the input is. */
export function submissionFingerprint(s: AuditSubmission): string {
  return sha256Hex(
    JSON.stringify(['v1', s.name.trim().toLowerCase(), s.email.trim().toLowerCase(), s.phoneE164, s.website.toLowerCase(), s.gbpLink?.toLowerCase() ?? null, s.noGbp]),
  );
}

export const idempotencyKeyHash = (key: string) => sha256Hex(`idempotency:v1:${key}`);

/** Retention cap for instant previews (their snapshot is purged after expiry). */
export const MAX_REPORT_TTL_DAYS = 30;

export function createAuditService(deps: AuditServiceDeps): AuditService {
  const log = deps.logger.child({ component: 'audit.service' });

  async function submit(submission: AuditSubmission, meta: RequestMeta & { idempotencyKey: string | null }): Promise<SubmitResult> {
    const fingerprint = submissionFingerprint(submission);
    const keyHash = meta.idempotencyKey ? idempotencyKeyHash(meta.idempotencyKey) : null;

    try {
      return await withTransaction(deps.pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [advisoryLockKey(fingerprint)]);

        if (keyHash) {
          const existing = await audits.findByIdempotencyKeyHash(client, keyHash);
          if (existing) {
            if (existing.submission_fingerprint !== fingerprint) {
              throw new ConflictError('This Idempotency-Key was already used for a different submission.', 'idempotency_key_reused');
            }
            // Idempotent replay: issue fresh tokens so a browser that lost the first response
            // can still reach its status and report.
            const statusToken = newToken();
            await audits.rotateStatusTokenHash(client, existing.id, hashToken(statusToken));
            const reportToken = newToken();
            const rotated = await rotatePreviewToken(client, existing.id, hashReportToken(reportToken));
            log.info('audit replayed with idempotency key; tokens rotated', { auditId: existing.id, reportToken: rotated ? 'rotated' : 'none' });
            return { auditId: existing.id, status: existing.status, statusToken, reportToken: rotated ? reportToken : null, duplicate: true };
          }
        }

        const recent = await audits.findRecentByFingerprint(client, fingerprint, deps.duplicateWindowMinutes);
        if (recent) return { auditId: recent.id, status: recent.status, statusToken: null, reportToken: null, duplicate: true };

        const lead = await insertLead(client, buildNewLead(submission, meta, deps.crm, deps.sheetConfigured ?? false));
        const statusToken = newToken();
        const audit = await audits.insertAudit(client, {
          leadId: lead.id,
          website: submission.website,
          gbpLink: submission.gbpLink,
          catalogueVersion: deps.catalogueVersion,
          statusTokenHash: hashToken(statusToken),
          idempotencyKeyHash: keyHash,
          submissionFingerprint: fingerprint,
        });
        // Queued for Milestone 3 collectors. The audit stays 'new' until a collector starts.
        await enqueueJob(client, { type: JOB_TYPES.auditCollect, auditId: audit.id, payload: { auditId: audit.id }, dedupeKey: `${JOB_TYPES.auditCollect}:${audit.id}` });

        // Instant preview report: a pending row now (so the page can poll), filled by audit.website.
        const reportToken = newToken();
        const ttlDays = Math.min(deps.reportTtlDays ?? MAX_REPORT_TTL_DAYS, MAX_REPORT_TTL_DAYS);
        await insertPendingPreview(client, { auditId: audit.id, tokenHash: hashReportToken(reportToken), expiresAt: new Date(Date.now() + ttlDays * 86_400_000) });
        await enqueueJob(client, { type: JOB_TYPES.auditWebsite, auditId: audit.id, payload: { auditId: audit.id }, dedupeKey: `${JOB_TYPES.auditWebsite}:${audit.id}`, priority: 10, maxAttempts: 2 });
        if (deps.sheetConfigured) {
          await enqueueJob(client, { type: JOB_TYPES.leadSheetSync, auditId: audit.id, payload: { auditId: audit.id }, dedupeKey: `${JOB_TYPES.leadSheetSync}:${audit.id}`, priority: 5, maxAttempts: 6 });
        }

        log.info('audit submitted', { auditId: audit.id, leadId: lead.id, noGbp: submission.noGbp, crmSync: deps.crm.initialSyncStatus });
        return { auditId: audit.id, status: audit.status, statusToken, reportToken, duplicate: false };
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      // Two concurrent requests with the same key but different bodies: the loser hits the
      // unique index after the winner commits.
      if (isPgError(err, PG.uniqueViolation) && err.constraint === 'audits_idempotency_key_hash_key') {
        throw new ConflictError('This Idempotency-Key was already used for a different submission.', 'idempotency_key_reused');
      }
      if (isPgError(err, PG.foreignKeyViolation) && err.constraint === 'audits_catalogue_version_fkey') {
        log.error('catalogue version is not seeded; run npm run db:seed', { catalogueVersion: deps.catalogueVersion });
        throw new ServiceUnavailableError('The audit service is not ready yet. Please try again later.');
      }
      throw err;
    }
  }

  async function getPublicStatus(auditId: string, token: string): Promise<PublicAuditStatus> {
    const row = await audits.findStatusById(deps.pool, auditId);
    // Unknown audit and wrong token look identical, so ids cannot be probed.
    if (!row || !row.status_token_hash || !hexDigestsEqual(row.status_token_hash, hashToken(token))) {
      throw new NotFoundError('Audit not found.');
    }
    return {
      auditId: row.id,
      status: row.status,
      submittedAt: row.created_at.toISOString(),
      statusChangedAt: row.status_changed_at.toISOString(),
    };
  }

  async function transitionStatus(auditId: string, to: AuditStatus, actor: string): Promise<void> {
    await withTransaction(deps.pool, async (client) => {
      const current = await audits.findStatusById(client, auditId);
      if (!current) throw new NotFoundError('Audit not found.');
      if (!canTransition(current.status, to)) {
        throw new ConflictError(`Audit status cannot change from ${current.status} to ${to}.`, 'invalid_status_transition');
      }
      await client.query("SELECT set_config('app.actor', $1, true)", [actor]);
      const changed = await audits.updateStatus(client, auditId, current.status, to, { approvedAt: to === 'approved', sentAt: to === 'sent' });
      if (!changed) throw new ConflictError('The audit status changed while updating. Reload and try again.', 'status_changed_concurrently');
    });
  }

  return { submit, getPublicStatus, transitionStatus };
}
