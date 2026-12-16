/**
 * Audit submission and status (brief section 5, first step):
 *   form -> create lead + audit (status new) -> queue collection -> thank-you.
 *
 * Everything for one submission is written in a single transaction: the lead, the audit
 * and the queued collection job either all exist or none do.
 *
 * Duplicate protection (two layers, both inside the transaction):
 *   1. Idempotency-Key header: the same key returns the original audit; the same key with a
 *      different body is a 409 conflict.
 *   2. Without a key, an identical submission (same name, email, phone, website, GBP link)
 *      within DUPLICATE_WINDOW_MINUTES returns the original audit instead of a second one.
 *   A transaction-scoped advisory lock on the submission fingerprint serialises concurrent
 *   identical requests, so double-clicks cannot race past these checks.
 */
import type { Pool } from 'pg';

import { withTransaction } from '../db/pool';
import { JOB_TYPES, enqueueJob } from '../jobs/queue';
import * as audits from '../repositories/audit.repository';
import { insertLead } from '../repositories/lead.repository';
import { canTransition, type AuditStatus } from '../types/audit';
import { advisoryLockKey, hashToken, hexDigestsEqual, newToken, sha256Hex } from '../utils/crypto';
import { AppError, ConflictError, NotFoundError, PG, ServiceUnavailableError, isPgError } from '../utils/errors';
import type { Logger } from '../utils/logger';
import type { AuditSubmission } from '../validators/audit.validator';
import type { CrmService } from './crm.service';
import { buildNewLead, type RequestMeta } from './lead.service';

export interface SubmitResult {
  auditId: string;
  status: AuditStatus;
  /** Returned only when the audit is first created; only its hash is stored. */
  statusToken: string | null;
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
            return { auditId: existing.id, status: existing.status, statusToken: null, duplicate: true };
          }
        }

        const recent = await audits.findRecentByFingerprint(client, fingerprint, deps.duplicateWindowMinutes);
        if (recent) return { auditId: recent.id, status: recent.status, statusToken: null, duplicate: true };

        const lead = await insertLead(client, buildNewLead(submission, meta, deps.crm));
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

        log.info('audit submitted', { auditId: audit.id, leadId: lead.id, noGbp: submission.noGbp, crmSync: deps.crm.initialSyncStatus });
        return { auditId: audit.id, status: audit.status, statusToken, duplicate: false };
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
