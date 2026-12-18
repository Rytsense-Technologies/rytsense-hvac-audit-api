/**
 * End-to-end on the test database: live-form submission -> pending report -> worker runs
 * audit.website (crawler stubbed, no network) and lead.sheet_sync (sheet stubbed) -> public
 * report by Bearer token, privacy, expiry and purge, failure from job state, token recovery,
 * token-free logs, polling limits, and Google Sheet sync status.
 */
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import { purgeExpiredPreviews } from '../../src/repositories/report.repository';
import { createAuditWebsiteHandler } from '../../src/jobs/audit-website.handler';
import { createLeadSheetHandler } from '../../src/jobs/lead-sheet.handler';
import { JOB_TYPES } from '../../src/jobs/queue';
import { createWorker, type JobHandler } from '../../src/jobs/worker';
import type { LeadSheetService, SheetLead } from '../../src/services/lead-sheet.service';
import { crawlWebsite } from '../../src/services/website-audit/crawler';
import { createLogger, silentLogger } from '../../src/utils/logger';
import { clearAuditData, countRows, createTestPool, testAppSettings } from '../helpers/db';
import { uniqueBody } from '../helpers/fixtures';
import { SITE, fakeFetcher, healthySiteRoutes } from '../helpers/website-fixtures';

let pool: Pool;
let app: Express;
const SHEET_URL = 'https://script.google.com/macros/s/TEST123/exec';

const LIVE_FORM = (o: Record<string, unknown> = {}) =>
  uniqueBody({
    website: 'northside.example',
    company: 'Northside HVAC',
    business_type: 'Residential HVAC service',
    monthly_calls: '300 to 1,000',
    start_with: 'Answering calls',
    consent_version: 'hvac-audit-v1-2026-12-17',
    consent_at: new Date(Date.now() - 30_000).toISOString(),
    ...o,
  });

const submit = (body: Record<string, unknown>) =>
  request(app).post('/api/v1/audits').set('Content-Type', 'application/json').set('Origin', 'https://rytsensetech.com').send(JSON.stringify(body));
const getReport = (token: string, target: Express = app) =>
  request(target).get('/api/v1/reports/current').set('Origin', 'https://rytsensetech.com').set('Authorization', `Bearer ${token}`);

function runWorker(handlers: Record<string, JobHandler>) {
  const w = createWorker({ pool, logger: silentLogger, handlers, pollIntervalMs: 10 });
  return async () => {
    for (let i = 0; i < 10 && (await w.tick()) > 0; i += 1);
  };
}

const websiteHandler = (routes = healthySiteRoutes()) =>
  createAuditWebsiteHandler({
    pageSpeed: { mobilePerformance: async () => ({ performance: 72, fetchedAt: '2026-12-17T10:00:00Z' }) },
    // The submitted website is normalised to https://northside.example/; serve the fixture site there.
    crawl: (url) => crawlWebsite(url === SITE ? url : SITE, { fetcher: fakeFetcher(routes).fetcher }),
  });

beforeAll(() => {
  pool = createTestPool(5);
  app = createApp({ config: testAppSettings({ leadSheetWebhookUrl: SHEET_URL }), pool, logger: silentLogger });
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await clearAuditData(pool);
});

describe('instant report', () => {
  it('live form submission creates the lead, a pending report and 3 jobs, and returns a report token', async () => {
    const res = await submit(LIVE_FORM());
    expect(res.status).toBe(201);
    expect(res.body.data.reportToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await countRows(pool, 'reports')).toBe(1);
    const { rows: jobs } = await pool.query('SELECT type FROM jobs ORDER BY priority DESC');
    expect(jobs.map((j) => j.type)).toEqual([JOB_TYPES.auditWebsite, JOB_TYPES.leadSheetSync, JOB_TYPES.auditCollect]);
    const { rows } = await pool.query('SELECT submitted_company, qualifiers, consent_text, consent_version, consent_client_at, sheet_sync_status, company FROM leads');
    expect(rows[0]).toMatchObject({
      submitted_company: 'Northside HVAC',
      company: null,
      qualifiers: { businessType: 'Residential HVAC service', monthlyCalls: '300 to 1,000', startWith: 'Answering calls' },
      consent_text: 'I agree that Rytsense may contact me by email and phone about my free HVAC audit request.',
      consent_version: 'hvac-audit-v1-2026-12-17',
      sheet_sync_status: 'pending',
    });
    expect(rows[0].consent_client_at).toBeInstanceOf(Date);

    const pending = await getReport(res.body.data.reportToken);
    expect(pending.status).toBe(200);
    expect(pending.body.data).toEqual({ status: 'pending', retryAfterSeconds: 3 });
    expect(pending.headers['retry-after']).toBe('3');
    expect(pending.headers['cache-control']).toBe('no-store');
    expect(pending.headers['x-robots-tag']).toMatch(/noindex/);
  });

  it('missing consent and missing website are rejected server-side; nothing is stored', async () => {
    expect((await submit(LIVE_FORM({ consent: false }))).status).toBe(400);
    expect((await submit(LIVE_FORM({ website: '' }))).status).toBe(400);
    expect((await submit(LIVE_FORM({ website: 'http://127.0.0.1/' }))).status).toBe(400);
    expect(await countRows(pool, 'leads')).toBe(0);
    expect(await countRows(pool, 'reports')).toBe(0);
  });

  it('worker builds the report: scores, areas, fixes; public JSON has no contact details', async () => {
    const res = await submit(LIVE_FORM());
    const token = res.body.data.reportToken as string;
    await runWorker({ [JOB_TYPES.auditWebsite]: websiteHandler() })();

    const r = await getReport(token);
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('ready');
    const rep = r.body.data.report;
    expect(rep.kind).toBe('instant_preview');
    expect(rep.scores.found.score).toEqual(expect.any(Number));
    expect(rep.scores.catch.score).toEqual(expect.any(Number));
    expect(rep.scores.found.checked).toBeLessThan(rep.scores.found.total);
    expect(rep.areas.length).toBe(11);
    expect(rep.technical.length).toBeGreaterThan(10);

    const body = JSON.stringify(r.body);
    const lead = (await pool.query('SELECT name, email, phone FROM leads')).rows[0];
    for (const pii of [lead.email, lead.phone, lead.name, 'Northside HVAC', '300 to 1,000']) expect(body).not.toContain(pii);
    expect(body).not.toMatch(/\b[FCT]\d{2}\b/);
    expect(rep.provisional).toBe(true);
    expect(rep.provisionalLabel).toBe('Provisional');
    expect(rep.attributions).toEqual(['Mobile speed score from Google PageSpeed Insights.']);

    // Scored rows are stored with their source; PageSpeed (F21) came from the API.
    const { rows } = await pool.query("SELECT check_id, source FROM check_results WHERE check_id IN ('F13','F21','C06') ORDER BY check_id");
    expect(rows).toEqual([
      { check_id: 'C06', source: 'crawler' },
      { check_id: 'F13', source: 'crawler' },
      { check_id: 'F21', source: 'api' },
    ]);
  });

  it('a reviewer-entered result is never overwritten by the collector', async () => {
    const res = await submit(LIVE_FORM());
    const { rows } = await pool.query('SELECT id, catalogue_version FROM audits');
    await pool.query(
      `INSERT INTO check_results (audit_id, catalogue_version, check_id, status, factor, earned, assessed, lost, source, updated_by)
       VALUES ($1, $2, 'C06', 'Fail', 0, 0, 8, 8, 'reviewer', 'reviewer:test')`,
      [rows[0].id, rows[0].catalogue_version],
    );
    await runWorker({ [JOB_TYPES.auditWebsite]: websiteHandler() })();
    const c06 = (await pool.query("SELECT status, source FROM check_results WHERE check_id = 'C06'")).rows[0];
    expect(c06).toEqual({ status: 'Fail', source: 'reviewer' });
    expect((await getReport(res.body.data.reportToken)).body.data.status).toBe('ready');
  });

  it('unreachable website still produces an honest report (nothing scored, plain notice)', async () => {
    const res = await submit(LIVE_FORM());
    await runWorker({ [JOB_TYPES.auditWebsite]: websiteHandler({ [SITE]: { status: 403 } }) })();
    const rep = (await getReport(res.body.data.reportToken)).body.data.report;
    expect(rep.scores.found.score).toBeNull();
    expect(rep.scores.catch.score).toBeNull();
    expect(rep.notices[0]).toMatch(/blocked our automated check/);
  });

  it('missing or malformed token -> 401; unknown token -> 404; expired -> 410', async () => {
    expect((await request(app).get('/api/v1/reports/current')).status).toBe(401);
    expect((await getReport('abc')).status).toBe(401);
    expect((await getReport('A'.repeat(43))).status).toBe(404);
    const res = await submit(LIVE_FORM());
    await pool.query("UPDATE reports SET expires_at = now() - interval '1 second'");
    const r = await getReport(res.body.data.reportToken);
    expect(r.status).toBe(410);
    expect(r.body.success).toBe(false);
  });

  it('Google Sheet sync: success is recorded; a script rejection is recorded as failed (never silent)', async () => {
    const sent: SheetLead[] = [];
    const ok: LeadSheetService = { configured: true, push: async (l) => (sent.push(l), { ok: true, duplicate: false }) };
    await submit(LIVE_FORM());
    await runWorker({ [JOB_TYPES.leadSheetSync]: createLeadSheetHandler({ sheet: ok }) })();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.company).toBe('Northside HVAC');
    expect(sent[0]!.consentVersion).toBe('hvac-audit-v1-2026-12-17');
    expect((await pool.query('SELECT sheet_sync_status, sheet_synced_at FROM leads')).rows[0].sheet_sync_status).toBe('synced');

    await clearAuditData(pool);
    const rejecting: LeadSheetService = { configured: true, push: async () => ({ ok: false, retryable: false, reason: 'script_rejected' }) };
    await submit(LIVE_FORM());
    await runWorker({ [JOB_TYPES.leadSheetSync]: createLeadSheetHandler({ sheet: rejecting }) })();
    expect((await pool.query('SELECT sheet_sync_status, sheet_last_error FROM leads')).rows[0]).toEqual({ sheet_sync_status: 'failed', sheet_last_error: 'script_rejected' });
  });

  it('the old path-token route is gone, and the status token cannot read the report', async () => {
    const res = await submit(LIVE_FORM());
    expect((await request(app).get(`/api/v1/reports/${res.body.data.reportToken}`)).status).toBe(404);
    expect((await getReport(res.body.data.statusToken)).status).toBe(404);
    expect((await getReport(res.body.data.reportToken)).status).toBe(200);
  });

  it('the report token never appears in request logs', async () => {
    const lines: string[] = [];
    const logged = createApp({ config: testAppSettings(), pool, logger: createLogger({ level: 'debug', write: (l) => lines.push(l) }) });
    const res = await request(logged).post('/api/v1/audits').set('Content-Type', 'application/json').send(JSON.stringify(LIVE_FORM()));
    const token = res.body.data.reportToken as string;
    await getReport(token, logged);
    await request(logged).get(`/api/v1/reports/${token}`); // a client putting it in the path anyway
    await request(logged).get(`/api/v1/reports/current?token=${token}`);
    expect(lines.length).toBeGreaterThan(3);
    const all = lines.join('\n');
    expect(all).not.toContain(token);
    expect(all).not.toContain(res.body.data.statusToken);
    expect(all).toContain('/api/v1/reports/current');
    expect(all).toContain('/api/v1/reports/:token');
  });

  it('idempotent replay returns new working tokens; the old report token stops working', async () => {
    const body = LIVE_FORM();
    const key = 'replay-0000-4000-8000-000000000001';
    const first = await submit(body).set('Idempotency-Key', key);
    const second = await submit(body).set('Idempotency-Key', key);
    expect(second.status).toBe(200);
    expect(second.body.data.duplicate).toBe(true);
    expect(second.body.data.reportToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second.body.data.reportToken).not.toBe(first.body.data.reportToken);
    expect((await getReport(second.body.data.reportToken)).status).toBe(200);
    expect((await getReport(first.body.data.reportToken)).status).toBe(404);
    expect(await countRows(pool, 'reports')).toBe(1);
    expect(await countRows(pool, 'jobs')).toBe(3);
  });

  it('a duplicate without a key creates no extra jobs or reports and returns no tokens', async () => {
    const body = LIVE_FORM();
    await submit(body);
    const again = await submit(body);
    expect(again.status).toBe(200);
    expect(again.body.data.duplicate).toBe(true);
    expect(again.body.data.reportToken).toBeUndefined();
    expect(again.body.data.statusToken).toBeUndefined();
    expect(await countRows(pool, 'reports')).toBe(1);
    expect(await countRows(pool, 'jobs')).toBe(3);
  });

  it('when every attempt fails the report becomes failed (from job state, not elapsed time)', async () => {
    const res = await submit(LIVE_FORM());
    const token = res.body.data.reportToken as string;
    const boom = createAuditWebsiteHandler({
      pageSpeed: { mobilePerformance: async () => null },
      crawl: async () => {
        throw new Error('simulated crawler crash');
      },
    });
    const run = runWorker({ [JOB_TYPES.auditWebsite]: boom });
    await run(); // attempt 1 of 2 -> requeued with backoff
    expect((await getReport(token)).body.data.status).toBe('pending');
    await pool.query("UPDATE jobs SET run_at = now() WHERE type = 'audit.website'");
    await run(); // attempt 2 of 2 -> failed
    const { rows } = await pool.query("SELECT status, attempts FROM jobs WHERE type = 'audit.website'");
    expect(rows[0]).toEqual({ status: 'failed', attempts: 2 });
    expect((await pool.query('SELECT preview_status FROM reports')).rows[0].preview_status).toBe('failed');
    expect((await getReport(token)).body.data).toEqual({ status: 'failed' });
  });

  it('a crashed worker whose job is given up by the stale-lock sweep also reads as failed', async () => {
    const res = await submit(LIVE_FORM());
    await pool.query("UPDATE jobs SET status = 'running', attempts = max_attempts, locked_by = 'dead', locked_at = now() - interval '1 hour' WHERE type = 'audit.website'");
    expect((await getReport(res.body.data.reportToken)).body.data.status).toBe('pending');
    await runWorker({})(); // tick runs releaseStaleJobs
    expect((await pool.query("SELECT status FROM jobs WHERE type = 'audit.website'")).rows[0].status).toBe('failed');
    expect((await getReport(res.body.data.reportToken)).body.data).toEqual({ status: 'failed' });
  });

  it('expired previews are purged: snapshot removed, 410 afterwards', async () => {
    const res = await submit(LIVE_FORM());
    await runWorker({ [JOB_TYPES.auditWebsite]: websiteHandler() })();
    expect((await pool.query('SELECT snapshot IS NOT NULL AS has FROM reports')).rows[0].has).toBe(true);
    expect(await purgeExpiredPreviews(pool)).toBe(0); // not expired yet
    await pool.query("UPDATE reports SET expires_at = now() - interval '1 minute'");
    expect(await purgeExpiredPreviews(pool)).toBe(1);
    expect(await purgeExpiredPreviews(pool)).toBe(0); // idempotent
    const row = (await pool.query('SELECT snapshot, preview_status, strengths FROM reports')).rows[0];
    expect(row).toEqual({ snapshot: null, preview_status: 'expired', strengths: [] });
    expect((await getReport(res.body.data.reportToken)).status).toBe(410);
  });

  it('a new preview expires within 30 days', async () => {
    await submit(LIVE_FORM());
    const { rows } = await pool.query("SELECT expires_at - created_at <= interval '30 days 1 minute' AS ok FROM reports");
    expect(rows[0].ok).toBe(true);
  });

  it('report polling has its own rate limit and does not use up the submit/status budget', async () => {
    const tight = createApp({ config: testAppSettings({ rateLimit: { windowMinutes: 15, apiMax: 3, submitMax: 100, reportMax: 5 } }), pool, logger: silentLogger });
    const res = await request(tight).post('/api/v1/audits').set('Content-Type', 'application/json').send(JSON.stringify(LIVE_FORM()));
    expect(res.status).toBe(201);
    const codes: number[] = [];
    for (let i = 0; i < 6; i += 1) codes.push((await getReport(res.body.data.reportToken, tight)).status);
    expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
    // The shared /api/v1 budget (3) was used once by the submit, not by the polls.
    const status = await request(tight).get(`/api/v1/audits/${res.body.data.auditId}/status`).set('Authorization', `Bearer ${res.body.data.statusToken}`);
    expect(status.status).toBe(200);
  });

  it('Google Sheet outage: the lead and audit stay intact in Neon and the sync is recorded as failed', async () => {
    const down: LeadSheetService = { configured: true, push: async () => ({ ok: false, retryable: true, reason: 'http_503' }) };
    const res = await submit(LIVE_FORM());
    expect(res.status).toBe(201);
    const run = runWorker({ [JOB_TYPES.leadSheetSync]: createLeadSheetHandler({ sheet: down }) });
    for (let i = 0; i < 6; i += 1) {
      await run();
      await pool.query("UPDATE jobs SET run_at = now() WHERE type = 'lead.sheet_sync' AND status = 'queued'");
    }
    expect((await pool.query("SELECT status, attempts FROM jobs WHERE type = 'lead.sheet_sync'")).rows[0]).toEqual({ status: 'failed', attempts: 6 });
    expect((await pool.query('SELECT sheet_sync_status, sheet_last_error FROM leads')).rows[0]).toEqual({ sheet_sync_status: 'failed', sheet_last_error: 'http_503' });
    expect(await countRows(pool, 'leads')).toBe(1);
    expect(await countRows(pool, 'audits')).toBe(1);
    expect((await getReport(res.body.data.reportToken)).status).toBe(200);
  });

  it('Sheet retry after a lost response: the Apps Script dedupe answer counts as synced, one row only', async () => {
    const sheetRows = new Set<string>();
    let calls = 0;
    // Stand-in for the Apps Script with hvacAuditDedupe.gs installed.
    const script: LeadSheetService = {
      configured: true,
      push: async (l) => {
        calls += 1;
        if (sheetRows.has(l.auditId)) return { ok: true, duplicate: true };
        sheetRows.add(l.auditId);
        if (calls === 1) return { ok: false, retryable: true, reason: 'timeout' }; // row written, response lost
        return { ok: true, duplicate: false };
      },
    };
    await submit(LIVE_FORM());
    const run = runWorker({ [JOB_TYPES.leadSheetSync]: createLeadSheetHandler({ sheet: script }) });
    await run();
    await pool.query("UPDATE jobs SET run_at = now() WHERE type = 'lead.sheet_sync' AND status = 'queued'");
    await run();
    expect(calls).toBe(2);
    expect(sheetRows.size).toBe(1);
    expect((await pool.query('SELECT sheet_sync_status FROM leads')).rows[0].sheet_sync_status).toBe('synced');
  });

  it('without LEAD_SHEET_WEBHOOK_URL no sheet job is queued and the lead is marked not_configured', async () => {
    const plain = createApp({ config: testAppSettings(), pool, logger: silentLogger });
    const res = await request(plain).post('/api/v1/audits').set('Content-Type', 'application/json').send(JSON.stringify(LIVE_FORM()));
    expect(res.status).toBe(201);
    expect((await pool.query('SELECT type FROM jobs ORDER BY type')).rows.map((r) => r.type)).toEqual([JOB_TYPES.auditCollect, JOB_TYPES.auditWebsite]);
    expect((await pool.query('SELECT sheet_sync_status FROM leads')).rows[0].sheet_sync_status).toBe('not_configured');
  });
});
