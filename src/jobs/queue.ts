/**
 * PostgreSQL-backed job queue (table `jobs`, migration 0001).
 *
 * Safe concurrency: claimJobs() selects ready rows with FOR UPDATE SKIP LOCKED and marks
 * them running in the same statement, so two workers can never claim the same job. Only
 * the worker that holds a job (locked_by) can complete or fail it.
 *
 * Retries: a failed attempt goes back to `queued` with exponential backoff until
 * max_attempts is reached (or immediately becomes `failed` when `permanent` is true).
 * Jobs left `running` by a crashed worker are returned to the queue by releaseStaleJobs().
 */
import type { Queryable } from '../db/pool';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** Background job types. */
export const JOB_TYPES = {
  auditCollect: 'audit.collect',
  /** Instant preview report from the public website (crawler + PageSpeed). */
  auditWebsite: 'audit.website',
  /** Mirror the lead into the existing Google Sheet via the shared Apps Script. */
  leadSheetSync: 'lead.sheet_sync',
  /** HVAC Growth Audit Report and its PDF, after the collectors finish. */
  growthReport: 'report.growth',
} as const;

export interface Job {
  id: string;
  type: string;
  audit_id: string | null;
  payload: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  run_at: Date;
  locked_by: string | null;
  last_error: string | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}

export interface EnqueueOptions {
  type: string;
  payload?: Record<string, unknown>;
  auditId?: string | null;
  /** At most one queued/running job per dedupe key. Duplicate enqueues return null. */
  dedupeKey?: string | null;
  runAt?: Date;
  maxAttempts?: number;
  priority?: number;
}

const JOB_COLUMNS = 'id, type, audit_id, payload, status, attempts, max_attempts, run_at, locked_by, last_error, created_at, started_at, completed_at';
const MAX_ERROR_LENGTH = 4000;

export async function enqueueJob(db: Queryable, opts: EnqueueOptions): Promise<Job | null> {
  const { rows } = await db.query<Job>(
    `INSERT INTO jobs (type, payload, audit_id, dedupe_key, run_at, max_attempts, priority)
     VALUES ($1, $2, $3, $4, COALESCE($5, now()), $6, $7)
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running') DO NOTHING
     RETURNING ${JOB_COLUMNS}`,
    [opts.type, JSON.stringify(opts.payload ?? {}), opts.auditId ?? null, opts.dedupeKey ?? null, opts.runAt ?? null, opts.maxAttempts ?? 5, opts.priority ?? 0],
  );
  return rows[0] ?? null;
}

/**
 * Atomically claim up to `limit` ready jobs of the given types for `workerId`.
 * Never returns a job another worker holds.
 */
export async function claimJobs(db: Queryable, opts: { workerId: string; types: readonly string[]; limit?: number }): Promise<Job[]> {
  if (!opts.types.length) return [];
  const { rows } = await db.query<Job>(
    `WITH ready AS (
       SELECT id FROM jobs
       WHERE status = 'queued' AND run_at <= now() AND type = ANY($2::text[]) AND attempts < max_attempts
       ORDER BY priority DESC, run_at, created_at
       LIMIT $3
       FOR UPDATE SKIP LOCKED
     )
     UPDATE jobs j SET status = 'running', attempts = j.attempts + 1, locked_by = $1, locked_at = now(),
                       started_at = now()
     FROM ready WHERE j.id = ready.id
     RETURNING ${JOB_COLUMNS.split(', ').map((c) => `j.${c}`).join(', ')}`,
    [opts.workerId, opts.types, opts.limit ?? 1],
  );
  return rows;
}

export async function completeJob(db: Queryable, jobId: string, workerId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE jobs SET status = 'succeeded', completed_at = now(), locked_by = NULL, locked_at = NULL
     WHERE id = $1 AND status = 'running' AND locked_by = $2`,
    [jobId, workerId],
  );
  return rowCount === 1;
}

/** Backoff before retry n (1-based): 30s, 60s, 120s ... capped at 1 hour. */
export const retryDelaySeconds = (attempt: number) => Math.min(30 * 2 ** Math.max(0, attempt - 1), 3600);

/**
 * Record a failed attempt. Requeues with backoff while attempts remain (unless `permanent`
 * is true), otherwise marks the job failed. Returns the resulting status, or null if this
 * worker did not hold it.
 */
export async function failJob(
  db: Queryable,
  jobId: string,
  workerId: string,
  error: unknown,
  opts: { permanent?: boolean } = {},
): Promise<JobStatus | null> {
  const message = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, MAX_ERROR_LENGTH);
  const { rows } = await db.query<{ status: JobStatus }>(
    `UPDATE jobs SET
       last_error = $3,
       locked_by = NULL, locked_at = NULL,
       status = CASE WHEN NOT $4 AND attempts < max_attempts THEN 'queued' ELSE 'failed' END,
       run_at = CASE WHEN NOT $4 AND attempts < max_attempts
                     THEN now() + make_interval(secs => LEAST(30 * power(2, GREATEST(attempts - 1, 0)), 3600))
                     ELSE run_at END,
       completed_at = CASE WHEN NOT $4 AND attempts < max_attempts THEN NULL ELSE now() END
     WHERE id = $1 AND status = 'running' AND locked_by = $2
     RETURNING status`,
    [jobId, workerId, message, opts.permanent ?? false],
  );
  return rows[0]?.status ?? null;
}

export interface StaleJobRelease {
  /** Jobs touched: requeued or given up. */
  released: number;
  /** Jobs marked failed because they had used all their attempts. */
  givenUp: Job[];
}

/**
 * Return jobs stuck in `running` longer than `olderThanSeconds` (worker crashed) to the
 * queue, or mark them failed if they have used all attempts. The given-up jobs are returned
 * so the worker can finish their domain state (e.g. move a `collecting` audit to review).
 */
export async function releaseStaleJobs(db: Queryable, olderThanSeconds: number): Promise<StaleJobRelease> {
  const { rows } = await db.query<Job>(
    `UPDATE jobs SET
       last_error = 'Worker stopped responding; lock released',
       locked_by = NULL, locked_at = NULL,
       status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END,
       completed_at = CASE WHEN attempts < max_attempts THEN NULL ELSE now() END,
       run_at = now()
     WHERE status = 'running' AND locked_at < now() - make_interval(secs => $1)
     RETURNING ${JOB_COLUMNS}`,
    [olderThanSeconds],
  );
  return { released: rows.length, givenUp: rows.filter((j) => j.status === 'failed') };
}

/** True while a job of `type` for this audit is queued or running (any dedupe key). */
export async function hasActiveJob(db: Queryable, opts: { auditId: string; type: string }): Promise<boolean> {
  const { rows } = await db.query<{ active: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM jobs WHERE audit_id = $1 AND type = $2 AND status IN ('queued', 'running')) AS active`,
    [opts.auditId, opts.type],
  );
  return rows[0]?.active === true;
}
