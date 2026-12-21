/** PostgreSQL job queue: claiming, exclusivity under concurrency, retries, stale locks. */
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { claimJobs, completeJob, enqueueJob, failJob, releaseStaleJobs, retryDelaySeconds, type Job } from '../../src/jobs/queue';
import { createWorker } from '../../src/jobs/worker';
import { silentLogger } from '../../src/utils/logger';
import { clearAuditData, createTestPool } from '../helpers/db';

let pool: Pool;
const T = 'test.job';

const jobRow = async (id: string) =>
  (await pool.query<Job & { locked_at: Date | null }>('SELECT * FROM jobs WHERE id = $1', [id])).rows[0]!;

beforeAll(() => {
  pool = createTestPool(12);
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await clearAuditData(pool);
});

describe('job queue', () => {
  it('creates a queued job with attempts 0 and timestamps', async () => {
    const job = (await enqueueJob(pool, { type: T, payload: { a: 1 } }))!;
    expect(job).toMatchObject({ type: T, status: 'queued', attempts: 0, max_attempts: 5, payload: { a: 1 }, completed_at: null, started_at: null });
    expect(job.created_at).toBeInstanceOf(Date);
  });

  it('claims, then completes, recording start and completion', async () => {
    const job = (await enqueueJob(pool, { type: T }))!;
    const [claimed] = await claimJobs(pool, { workerId: 'w1', types: [T] });
    expect(claimed).toMatchObject({ id: job.id, status: 'running', attempts: 1, locked_by: 'w1' });
    expect(await completeJob(pool, job.id, 'w2')).toBe(false); // not the holder
    expect(await completeJob(pool, job.id, 'w1')).toBe(true);
    const row = await jobRow(job.id);
    expect(row).toMatchObject({ status: 'succeeded', locked_by: null });
    expect(row.started_at).toBeInstanceOf(Date);
    expect(row.completed_at).toBeInstanceOf(Date);
  });

  it('only claims requested types and ready jobs', async () => {
    await enqueueJob(pool, { type: 'other.job' });
    await enqueueJob(pool, { type: T, runAt: new Date(Date.now() + 60_000) });
    expect(await claimJobs(pool, { workerId: 'w1', types: [T] })).toEqual([]);
    expect(await claimJobs(pool, { workerId: 'w1', types: [] })).toEqual([]);
  });

  it('two workers claiming at the same moment never get the same job', async () => {
    await enqueueJob(pool, { type: T });
    await enqueueJob(pool, { type: T });
    const [a, b] = await Promise.all([claimJobs(pool, { workerId: 'w1', types: [T] }), claimJobs(pool, { workerId: 'w2', types: [T] })]);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0]!.id).not.toBe(b[0]!.id);
  });

  it('many concurrent workers process every job exactly once (FOR UPDATE SKIP LOCKED)', async () => {
    const N = 40;
    for (let i = 0; i < N; i++) await enqueueJob(pool, { type: T, payload: { i } });
    const claimedBy = new Map<string, string>();
    const duplicates: string[] = [];
    const worker = async (id: string) => {
      for (;;) {
        const jobs = await claimJobs(pool, { workerId: id, types: [T], limit: 2 });
        if (!jobs.length) return;
        for (const j of jobs) {
          if (claimedBy.has(j.id)) duplicates.push(j.id);
          claimedBy.set(j.id, id);
          expect(await completeJob(pool, j.id, id)).toBe(true);
        }
      }
    };
    await Promise.all(['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8'].map(worker));
    expect(duplicates).toEqual([]);
    expect(claimedBy.size).toBe(N);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM jobs WHERE status = 'succeeded' AND attempts = 1");
    expect(rows[0].n).toBe(N);
  });

  it('a failed attempt is retried later with backoff, storing the error', async () => {
    const job = (await enqueueJob(pool, { type: T, maxAttempts: 3 }))!;
    await claimJobs(pool, { workerId: 'w1', types: [T] });
    expect(await failJob(pool, job.id, 'w1', new Error('Places API timeout'))).toBe('queued');
    const row = await jobRow(job.id);
    expect(row).toMatchObject({ status: 'queued', attempts: 1, locked_by: null, last_error: 'Error: Places API timeout', completed_at: null });
    const delay = (row.run_at.getTime() - Date.now()) / 1000;
    expect(delay).toBeGreaterThan(retryDelaySeconds(1) - 5);
    expect(delay).toBeLessThanOrEqual(retryDelaySeconds(1) + 1);
    // Not claimable until run_at.
    expect(await claimJobs(pool, { workerId: 'w1', types: [T] })).toEqual([]);
  });

  it('a job that uses all its attempts becomes failed', async () => {
    const job = (await enqueueJob(pool, { type: T, maxAttempts: 2 }))!;
    for (let attempt = 1; attempt <= 2; attempt++) {
      await pool.query('UPDATE jobs SET run_at = now() WHERE id = $1', [job.id]);
      const [c] = await claimJobs(pool, { workerId: 'w1', types: [T] });
      expect(c!.attempts).toBe(attempt);
      expect(await failJob(pool, job.id, 'w1', 'still broken')).toBe(attempt < 2 ? 'queued' : 'failed');
    }
    const row = await jobRow(job.id);
    expect(row).toMatchObject({ status: 'failed', attempts: 2, last_error: 'still broken' });
    expect(row.completed_at).toBeInstanceOf(Date);
    await pool.query('UPDATE jobs SET run_at = now() WHERE id = $1', [job.id]);
    expect(await claimJobs(pool, { workerId: 'w1', types: [T] })).toEqual([]);
  });

  it('returns jobs held by a crashed worker to the queue', async () => {
    const job = (await enqueueJob(pool, { type: T }))!;
    await claimJobs(pool, { workerId: 'crashed', types: [T] });
    await pool.query("UPDATE jobs SET locked_at = now() - interval '1 hour' WHERE id = $1", [job.id]);
    expect(await releaseStaleJobs(pool, 900)).toMatchObject({ released: 1, givenUp: [] });
    expect(await jobRow(job.id)).toMatchObject({ status: 'queued', locked_by: null, attempts: 1 });
    const [again] = await claimJobs(pool, { workerId: 'w2', types: [T] });
    expect(again).toMatchObject({ id: job.id, attempts: 2, locked_by: 'w2' });
  });

  it('dedupe keys allow one active job per key', async () => {
    const first = await enqueueJob(pool, { type: T, dedupeKey: 'audit.collect:abc' });
    expect(first).not.toBeNull();
    expect(await enqueueJob(pool, { type: T, dedupeKey: 'audit.collect:abc' })).toBeNull();
    await claimJobs(pool, { workerId: 'w1', types: [T] });
    await completeJob(pool, first!.id, 'w1');
    expect(await enqueueJob(pool, { type: T, dedupeKey: 'audit.collect:abc' })).not.toBeNull();
  });

  it('the database keeps job states consistent', async () => {
    const job = (await enqueueJob(pool, { type: T }))!;
    await expect(pool.query("UPDATE jobs SET status = 'running' WHERE id = $1", [job.id])).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query("UPDATE jobs SET status = 'succeeded' WHERE id = $1", [job.id])).rejects.toMatchObject({ code: '23514' });
    await expect(enqueueJob(pool, { type: 'Bad Type!' })).rejects.toMatchObject({ code: '23514' });
  });
});

describe('worker', () => {

     it('starts only one polling loop and stops safely while work is active', async () => {
    const first = await enqueueJob(pool, { type: T });
    const second = await enqueueJob(pool, { type: T });

    let active = 0;
    let maxActive = 0;

    const worker = createWorker({
      pool,
      logger: silentLogger,
      workerId: 'lifecycle-test',
      pollIntervalMs: 5,
      handlers: {
        [T]: async () => {
          active++;
          maxActive = Math.max(maxActive, active);

          await new Promise((resolve) => setTimeout(resolve, 30));

          active--;
        },
      },
    });

    worker.start();
    worker.start();

    const deadline = Date.now() + 5000;

    while (Date.now() < deadline) {
      const { rows } = await pool.query(
        "SELECT count(*)::int AS n FROM jobs WHERE id = ANY($1::uuid[]) AND status = 'succeeded'",
        [[first!.id, second!.id]],
      );

      if (rows[0].n === 2) break;

      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    await Promise.all([worker.stop(), worker.stop()]);

    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM jobs WHERE id = ANY($1::uuid[]) AND status = 'succeeded'",
      [[first!.id, second!.id]],
    );

    expect(rows[0].n).toBe(2);
    expect(maxActive).toBe(1);
  });

});
