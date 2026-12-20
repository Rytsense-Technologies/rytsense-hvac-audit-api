/**
 * Job worker loop for the Render Background Worker.
 *
 * A worker only claims job types it has a handler for. Registered handlers process
 * claimed jobs, while `PermanentJobError` marks a job failed immediately without retries.
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Pool } from 'pg';

import type { Logger } from '../utils/logger';
import { claimJobs, completeJob, failJob, releaseStaleJobs, type Job } from './queue';

export type JobHandler = (job: Job, ctx: { pool: Pool; logger: Logger }) => Promise<void>;

/**
 * Thrown by a job handler when an outcome is permanent (e.g. invalid payload, unresolvable
 * GBP link, manual-review routing) and must not be retried with backoff.
 */
export class PermanentJobError extends Error {
  constructor(
    public readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'PermanentJobError';
  }
}

export interface WorkerOptions {
  pool: Pool;
  logger: Logger;
  handlers: Record<string, JobHandler>;
  /**
   * Run when releaseStaleJobs marks a job of that type failed after its last attempt (its
   * worker died), so the job's domain state is not left half-done. Errors are logged only.
   */
  giveUpHandlers?: Record<string, JobHandler>;
  pollIntervalMs?: number;
  staleAfterSeconds?: number;
  workerId?: string;
}

export interface Worker {
  /** Claim and run at most one batch. Returns the number of jobs processed. */
  tick(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

export function createWorker(opts: WorkerOptions): Worker {
  const workerId = opts.workerId ?? `${hostname()}:${process.pid}`;
  const types = Object.keys(opts.handlers);
  const log = opts.logger.child({ workerId });
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> | undefined;
  let started = false;
  let stopped = false;
  let stopPromise: Promise<void> | undefined;

  async function runJob(job: Job, claimToken: string): Promise<void> {
    const handler = opts.handlers[job.type];
    try {
      if (!handler) throw new Error(`No handler registered for job type ${job.type}`);
      await handler(job, { pool: opts.pool, logger: log.child({ jobId: job.id, jobType: job.type }) });
      const completed = await completeJob(opts.pool, job.id, claimToken);

      if (!completed) {
        log.warn('job completion skipped; claim ownership lost', {
          jobId: job.id,
          jobType: job.type,
          attempt: job.attempts,
        });
        return;
      }

      log.info('job succeeded', {
        jobId: job.id,
        jobType: job.type,
        attempt: job.attempts,
      });
    } catch (err) {
      const permanent = err instanceof PermanentJobError;
      try {
        const status = await failJob(opts.pool, job.id, claimToken, err, { permanent });
        log.warn('job attempt failed', { jobId: job.id, jobType: job.type, attempt: job.attempts, permanent, nextStatus: status, err });
      } catch (recordErr) {
        log.error('failed to record job failure', { jobId: job.id, jobType: job.type, attempt: job.attempts, permanent, err: recordErr, originalErr: err });
      }
    }
  }

  async function releaseStale(): Promise<void> {
    const { givenUp } = await releaseStaleJobs(opts.pool, opts.staleAfterSeconds ?? 900);
    for (const job of givenUp) {
      log.warn('stale job given up after its last attempt', { jobId: job.id, jobType: job.type, attempt: job.attempts });
      const onGiveUp = opts.giveUpHandlers?.[job.type];
      if (!onGiveUp) continue;
      try {
        await onGiveUp(job, { pool: opts.pool, logger: log.child({ jobId: job.id, jobType: job.type }) });
      } catch (err) {
        log.error('give-up handler failed', { jobId: job.id, jobType: job.type, err });
      }
    }
  }

  async function tick(): Promise<number> {
    await releaseStale();

    const claimToken = randomUUID();

    const jobs = await claimJobs(opts.pool, {
      workerId: claimToken,
      types,
      limit: 1,
    });

    for (const job of jobs) {
      await runJob(job, claimToken);
    }

    return jobs.length;
  }

  function schedule(delay: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      running = tick()
        .then((n) => schedule(n > 0 ? 0 : (opts.pollIntervalMs ?? 5000)))
        .catch((err: unknown) => {
          log.error('worker tick failed', { err });
          schedule(opts.pollIntervalMs ?? 5000);
        });
    }, delay);
  }

    return {
    tick,

    start() {
      // Prevent multiple polling loops.
      if (started || stopped) return;

      started = true;

      if (!types.length) {
        log.warn('worker started with no job handlers registered; it will only release stale locks');
      }

      log.info('worker started', { types });
      schedule(0);
    },

    stop() {
      // All shutdown callers share the same promise.
      if (stopPromise) return stopPromise;

      stopped = true;

      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }

      stopPromise = (async () => {
        // Wait for the current tick and active job to finish.
        await running;
        log.info('worker stopped');
      })();

      return stopPromise;
    },
  };
}
