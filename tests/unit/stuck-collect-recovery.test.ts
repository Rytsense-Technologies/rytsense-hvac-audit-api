import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { auditCollectGiveUpHandler, createAuditCollectHandler } from '../../src/jobs/audit-collect.handler';
import type { Job } from '../../src/jobs/queue';
import { createWorker, PermanentJobError } from '../../src/jobs/worker';
import { silentLogger } from '../../src/utils/logger';

const AUDIT_ID = '11111111-1111-4111-8111-111111111111';
const LEAD_ID = '22222222-2222-4222-8222-222222222222';

/** Fake pool holding one audit: tracks status, diagnostics and actors. */
function createAuditPool(initialStatus: string) {
  const state = { status: initialStatus, diagnostics: { rivalsStatus: 'completed' } as Record<string, unknown>, actors: [] as string[] };
  const query = async (sql: string, values: unknown[] = []) => {
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [], rowCount: 0 };
    if (sql.includes("set_config('app.actor'")) {
      state.actors.push(String(values[0]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM audits') && sql.includes('WHERE id = $1')) {
      return {
        rows: [{ id: AUDIT_ID, lead_id: LEAD_ID, website: 'https://acme.example', catalogue_version: 'x', gbp_link: 'https://maps.app.goo.gl/x', status: state.status, place_id: null, business_name: null, city: null, zip: null, neighborhood: null, collection_diagnostics: state.diagnostics }],
        rowCount: 1,
      };
    }
    if (sql.startsWith('UPDATE audits SET status = $3')) {
      if (state.status !== values[1]) return { rows: [], rowCount: 0 };
      state.status = String(values[2]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE audits SET')) {
      if (values[15]) state.diagnostics = JSON.parse(String(values[15])) as Record<string, unknown>;
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected SQL in fake pool: ${sql}`);
  };
  return { pool: { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool, state };
}

const job = (attempts: number, overrides: Partial<Job> = {}): Job => ({
  id: '33333333-3333-4333-8333-333333333333',
  type: 'audit.collect',
  audit_id: AUDIT_ID,
  payload: { auditId: AUDIT_ID },
  status: 'running',
  attempts,
  max_attempts: 5,
  run_at: new Date(),
  locked_by: 'w1',
  last_error: null,
  created_at: new Date(),
  started_at: new Date(),
  completed_at: null,
  ...overrides,
});

const transientGbpHandler = () =>
  createAuditCollectHandler({
    gbpResolver: { resolve: async () => ({ status: 'transient_error', reason: 'timeout', detail: 'Google did not answer' }) },
    placesService: { getPlaceDetails: async () => ({ status: 'transient_error', reason: 'timeout', detail: 'unused' }) },
  });

describe('audit.collect never leaves an audit stuck in collecting', () => {
  it('keeps retrying (plain error, audit unchanged) while attempts remain', async () => {
    const { pool, state } = createAuditPool('collecting');
    const err = await transientGbpHandler()(job(4), { pool, logger: silentLogger }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PermanentJobError);
    expect(state.status).toBe('collecting');
  });

  it('on the last attempt, moves the audit to in_review with the failure in diagnostics', async () => {
    const { pool, state } = createAuditPool('collecting');
    const err = await transientGbpHandler()(job(5), { pool, logger: silentLogger }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PermanentJobError);
    expect((err as PermanentJobError).reason).toBe('manual_review:retries_exhausted');
    expect(state.status).toBe('in_review');
    expect(state.diagnostics).toMatchObject({
      rivalsStatus: 'completed', // existing diagnostics are kept
      collectStatus: 'retries_exhausted',
      collectAttempts: 5,
      collectError: expect.stringContaining('GBP resolution transient error'),
    });
    expect(state.actors).toContain('worker:audit.collect:manual_review:retries_exhausted');
  });

  it('give-up handler (worker died on the last attempt) moves a collecting audit to in_review', async () => {
    const { pool, state } = createAuditPool('collecting');
    await auditCollectGiveUpHandler(job(5, { status: 'failed', last_error: 'Worker stopped responding; lock released' }), { pool, logger: silentLogger });
    expect(state.status).toBe('in_review');
    expect(state.diagnostics).toMatchObject({ collectStatus: 'worker_stopped', collectError: 'Worker stopped responding; lock released' });
  });

  it('give-up handler leaves an audit that already moved on alone', async () => {
    const { pool, state } = createAuditPool('approved');
    await auditCollectGiveUpHandler(job(5, { status: 'failed' }), { pool, logger: silentLogger });
    expect(state.status).toBe('approved');
    expect(state.diagnostics).not.toHaveProperty('collectStatus');
  });
});

describe('worker give-up hook', () => {
  it('runs the give-up handler for jobs releaseStaleJobs marks failed, and survives its errors', async () => {
    const givenUp = job(5, { status: 'failed', locked_by: null });
    const other = { ...givenUp, id: '44444444-4444-4444-8444-444444444444', type: 'lead.sheet_sync' };
    const seen: string[] = [];
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("last_error = 'Worker stopped responding")) return { rows: [givenUp, other], rowCount: 2 };
        return { rows: [], rowCount: 0 }; // claimJobs: nothing ready
      },
    } as unknown as Pool;
    const worker = createWorker({
      pool,
      logger: silentLogger,
      handlers: { 'audit.collect': async () => {} },
      giveUpHandlers: {
        'audit.collect': async (j) => {
          seen.push(j.id);
          throw new Error('database unavailable');
        },
      },
    });

    await expect(worker.tick()).resolves.toBe(0);
    expect(seen).toEqual([givenUp.id]);
  });
});
