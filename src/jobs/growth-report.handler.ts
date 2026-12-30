/**
 * `report.growth` job: builds the growth report once the audit's data collection has finished.
 *
 * The audit.collect and audit.website handlers are wrapped with withGrowthTrigger, which
 * enqueues this job when either finishes, including when it fails for good, so a provider
 * failure still produces a report. While the other collector is still running the job re-queues
 * itself for a while, then reports on the evidence that exists. If that evidence grows later,
 * the next trigger creates a new version; unchanged evidence creates nothing.
 */
import type { Pool } from 'pg';

import { isWaitingForLead } from '../repositories/audit-run.repository';
import { countActiveCollectors } from '../repositories/growth-report.repository';
import type { GrowthReportService } from '../services/growth/growth-report.service';
import { JOB_TYPES, enqueueJob, type Job } from './queue';
import { PermanentJobError, type JobHandler } from './worker';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const WAIT_SECONDS = 15;
/** About four minutes: longer than the collectors' first retries, short enough for a waiting visitor. */
export const MAX_WAITS = 16;

const auditIdOf = (job: Job): string | null => {
  const id = job.audit_id ?? job.payload.auditId;
  return typeof id === 'string' && UUID_RE.test(id) ? id : null;
};

export function createGrowthReportHandler(deps: { service: (pool: Pool) => GrowthReportService; now?: () => number }): JobHandler {
  const now = deps.now ?? Date.now;
  return async (job, { pool, logger }) => {
    const auditId = auditIdOf(job);
    if (!auditId) throw new PermanentJobError('invalid_job_payload', 'Job is missing a valid auditId');
    const { payload } = job;
    const trigger = typeof payload.triggerJobId === 'string' && UUID_RE.test(payload.triggerJobId) ? payload.triggerJobId : null;
    const waits = typeof payload.waits === 'number' ? payload.waits : 0;

    if (waits < MAX_WAITS && (await countActiveCollectors(pool, auditId, trigger)) > 0) {
      await enqueueJob(pool, {
        type: JOB_TYPES.growthReport,
        auditId,
        payload: { ...payload, auditId, waits: waits + 1 },
        dedupeKey: `${JOB_TYPES.growthReport}:${auditId}:wait:${waits + 1}`,
        runAt: new Date(now() + WAIT_SECONDS * 1000),
        maxAttempts: job.max_attempts,
      });
      logger.info('report.growth waiting for data collection', { auditId, waits: waits + 1 });
      return;
    }

    const result = await deps.service(pool).generate(auditId, {
      force: payload.force === true,
      retry: job.attempts > 1,
      ...(typeof payload.requestedBy === 'string' ? { requestedBy: payload.requestedBy } : {}),
    });
    if (result.outcome === 'not_found') throw new PermanentJobError('audit_not_found', `Audit ${auditId} does not exist`);
    logger.info('report.growth finished', { auditId, outcome: result.outcome, version: result.version });
  };
}

/** Enqueue report.growth when a collector finishes or will not be retried. Never changes its outcome. */
export function withGrowthTrigger(handler: JobHandler): JobHandler {
  return async (job, ctx) => {
    const trigger = async () => {
      const auditId = auditIdOf(job);
      if (!auditId) return;
      try {
        // An audit run gets its growth report when the visitor unlocks it, not before.
        if (await isWaitingForLead(ctx.pool, auditId)) return;
        await enqueueJob(ctx.pool, {
          type: JOB_TYPES.growthReport,
          auditId,
          payload: { auditId, triggerJobId: job.id },
          dedupeKey: `${JOB_TYPES.growthReport}:${auditId}:${job.type}`,
          maxAttempts: 4,
        });
      } catch (err) {
        ctx.logger.error('could not queue the growth report', { auditId, err });
      }
    };
    try {
      await handler(job, ctx);
    } catch (err) {
      if (err instanceof PermanentJobError || job.attempts >= job.max_attempts) await trigger();
      throw err;
    }
    await trigger();
  };
}
