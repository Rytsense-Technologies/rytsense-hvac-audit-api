import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import type { Job } from '../../src/jobs/queue';
import { createWorker } from '../../src/jobs/worker';
import { silentLogger } from '../../src/utils/logger';

const makeJob = (id: string, type: string): Job => ({
  id,
  type,
  audit_id: null,
  payload: {},
  status: 'running',
  attempts: 1,
  max_attempts: 5,
  run_at: new Date(),
  locked_by: 'x',
  last_error: null,
  created_at: new Date(),
  started_at: new Date(),
  completed_at: null,
});

/** Fake queue: claimJobs hands out the next queued job of any requested type. */
function queuePool(queued: Record<string, Job[]>) {
  return {
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.includes('WITH ready AS')) {
        for (const type of values[1] as string[]) {
          const next = queued[type]?.shift();
          if (next) return { rows: [next], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("status = 'succeeded'")) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 }; // releaseStaleJobs: nothing stale
    },
  } as unknown as Pool;
}

const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms))]);

describe('worker lanes', () => {
  it('runs audit.website jobs while a long audit.collect job is still running', async () => {
    let releaseCollect!: () => void;
    const collectGate = new Promise<void>((r) => (releaseCollect = r));
    let websiteRan!: () => void;
    const websiteDone = new Promise<void>((r) => (websiteRan = r));

    const worker = createWorker({
      pool: queuePool({ 'audit.collect': [makeJob('c1', 'audit.collect')], 'audit.website': [makeJob('w1', 'audit.website')] }),
      logger: silentLogger,
      pollIntervalMs: 5,
      lanes: [['audit.website']],
      handlers: {
        'audit.collect': () => collectGate,
        'audit.website': async () => websiteRan(),
      },
    });

    worker.start();
    try {
      await within(websiteDone, 1000);
    } finally {
      releaseCollect();
      await worker.stop();
    }
  });

  it('tick() still claims across every registered type', async () => {
    const seen: string[] = [];
    const worker = createWorker({
      pool: queuePool({ 'audit.website': [makeJob('w1', 'audit.website')] }),
      logger: silentLogger,
      lanes: [['audit.website']],
      handlers: {
        'audit.collect': async (j) => void seen.push(j.id),
        'audit.website': async (j) => void seen.push(j.id),
      },
    });
    expect(await worker.tick()).toBe(1);
    expect(seen).toEqual(['w1']);
  });
});
