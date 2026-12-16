/**
 * Job worker loop for the future Render Background Worker.
 *
 * A worker only claims job types it has a handler for. Milestone 2 registers no handlers,
 * so queued `audit.collect` jobs stay queued (honestly "not started") until Milestone 3
 * adds the collectors. Nothing here pretends collection happened.
 */
import { hostname } from 'node:os';
import type { Pool } from 'pg';

import type { Logger } from '../utils/logger';
import { claimJobs, completeJob, failJob, releaseStaleJobs, type Job } from './queue';

export type JobHandler = (job: Job, ctx: { pool: Pool; logger: Logger }) => Promise<void>;

export interface WorkerOptions {
  pool: Pool;
  logger: Logger;
  handlers: Record<string, JobHandler>;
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
  let stopped = false;

  async function runJob(job: Job): Promise<void> {
    const handler = opts.handlers[job.type];
    try {
      if (!handler) throw new Error(`No handler registered for job type ${job.type}`);
      await handler(job, { pool: opts.pool, logger: log.child({ jobId: job.id, jobType: job.type }) });
      await completeJob(opts.pool, job.id, workerId);
      log.info('job succeeded', { jobId: job.id, jobType: job.type, attempt: job.attempts });
    } catch (err) {
      const status = await failJob(opts.pool, job.id, workerId, err);
      log.warn('job attempt failed', { jobId: job.id, jobType: job.type, attempt: job.attempts, nextStatus: status, err });
    }
  }

  async function tick(): Promise<number> {
    await releaseStaleJobs(opts.pool, opts.staleAfterSeconds ?? 900);
    const jobs = await claimJobs(opts.pool, { workerId, types, limit: 1 });
    for (const job of jobs) await runJob(job);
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
      if (!types.length) log.warn('worker started with no job handlers registered; it will only release stale locks');
      log.info('worker started', { types });
      schedule(0);
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
      log.info('worker stopped');
    },
  };
}
