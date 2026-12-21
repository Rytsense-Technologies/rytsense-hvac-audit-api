/**
 * Growth report on the test database: collection jobs -> report.growth job -> stored version and
 * PDF -> customer access, failed integrations, retries, duplicates, regeneration and retention.
 * No network: the crawler, competitor visits and (where needed) the PDF renderer are stubbed.
 */
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import { createAuditWebsiteHandler } from '../../src/jobs/audit-website.handler';
import { createGrowthReportHandler, MAX_WAITS, withGrowthTrigger } from '../../src/jobs/growth-report.handler';
import { JOB_TYPES } from '../../src/jobs/queue';
import { createWorker, PermanentJobError, type JobHandler } from '../../src/jobs/worker';
import { listGrowthReports, purgeExpiredGrowthReports, startGrowthReport } from '../../src/repositories/growth-report.repository';
import { upsertRivals } from '../../src/repositories/rivals.repository';
import { createGrowthReportService, type GrowthReportServiceDeps } from '../../src/services/growth/growth-report.service';
import { crawlWebsite } from '../../src/services/website-audit/crawler';
import { silentLogger } from '../../src/utils/logger';
import { clearAuditData, createTestPool, testAppSettings } from '../helpers/db';
import { uniqueBody } from '../helpers/fixtures';
import { BRANDING, profile, readPdf } from '../helpers/growth-fixtures';
import { SITE, fakeFetcher, healthySiteRoutes, type FakeRoute } from '../helpers/website-fixtures';

const ADMIN = 'test-admin-secret';
let pool: Pool;
let app: Express;

const service = (over: Partial<GrowthReportServiceDeps> = {}) =>
  createGrowthReportService({ pool, branding: BRANDING, profileRival: async (url) => profile({ url }), ...over });

async function submit(over: Record<string, unknown> = {}) {
  const res = await request(app).post('/api/v1/audits').set('Content-Type', 'application/json')
    .send(JSON.stringify(uniqueBody({ website: 'northside.example', company: 'Typed Name HVAC', consent_version: 'hvac-audit-v1-2026-12-17', consent_at: new Date().toISOString(), ...over })));
  expect(res.status).toBe(201);
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM audits ORDER BY created_at DESC LIMIT 1');
  return { auditId: rows[0]!.id, token: res.body.data.reportToken as string };
}
const report = (token: string) => request(app).get('/api/v1/reports/current').set('Authorization', `Bearer ${token}`);
const pdf = (token: string) => request(app).get('/api/v1/reports/pdf').set('Authorization', `Bearer ${token}`).buffer(true).parse((res, cb) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
});

const websiteHandler = (routes: Record<string, FakeRoute> = healthySiteRoutes()) =>
  createAuditWebsiteHandler({ pageSpeed: { mobilePerformance: async () => ({ performance: 72, fetchedAt: '2026-12-20T10:00:00Z' }) }, crawl: () => crawlWebsite(SITE, { fetcher: fakeFetcher(routes).fetcher }) });

/** Runs every ready job; due times are pulled forward so waits and backoff do not slow the test. */
async function drain(handlers: Record<string, JobHandler>, rounds = 12) {
  const w = createWorker({ pool, logger: silentLogger, handlers, pollIntervalMs: 10 });
  for (let i = 0; i < rounds; i += 1) {
    await pool.query("UPDATE jobs SET run_at = now() WHERE status = 'queued'");
    if ((await w.tick()) === 0) break;
  }
}
const collectOk: JobHandler = async () => undefined;
const handlersFor = (over: { website?: JobHandler; collect?: JobHandler; svc?: Partial<GrowthReportServiceDeps> } = {}) => ({
  [JOB_TYPES.auditCollect]: withGrowthTrigger(over.collect ?? collectOk),
  [JOB_TYPES.auditWebsite]: withGrowthTrigger(over.website ?? websiteHandler()),
  [JOB_TYPES.growthReport]: createGrowthReportHandler({ service: () => service(over.svc) }),
});

beforeAll(() => {
  pool = createTestPool(5);
  app = createApp({ config: testAppSettings({ adminApiKey: ADMIN, branding: BRANDING }), pool, logger: silentLogger });
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await clearAuditData(pool);
});

describe('from submission to PDF', () => {
  it('creates exactly one version, shows it to the token holder and serves the PDF', async () => {
    const { auditId, token } = await submit();
    await drain(handlersFor());
    const versions = await listGrowthReports(pool, auditId);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ version: 1, status: 'ready', pdf_status: 'ready', pdf_attempts: 1, requested_by: 'system', checks_applicable: 45 });

    const res = await report(token);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('ready');
    expect(res.body.data.report).toBeTruthy(); // the existing instant report is unchanged
    expect(res.body.data.growth).toMatchObject({ status: 'ready', pdfReady: true, bookingUrl: BRANDING.bookingUrl, report: { scores: { overall: { applicable: 45 } } } });
    const body = JSON.stringify(res.body.data.growth);
    for (const secret of ['Typed Name HVAC', auditId, 'evidence', 'checkId', 'last_error']) expect(body).not.toContain(secret);

    const file = await pdf(token);
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toContain('application/pdf');
    expect(file.headers['content-disposition']).toMatch(/hvac-growth-audit-[a-z0-9-]+\.pdf/);
    const content = readPdf(file.body as Buffer);
    expect(content.text).toContain('Book Your Free Growth Consultation');
    expect(content.links).toContain(BRANDING.bookingUrl);
  });

  it('says "preparing" and answers the PDF request with 409 until the report exists', async () => {
    const { token } = await submit();
    const { [JOB_TYPES.growthReport]: _later, ...collectors } = handlersFor();
    await drain(collectors);
    expect((await report(token)).body.data.growth).toEqual({ status: 'preparing' });
    const file = await pdf(token);
    expect(file.status).toBe(409);
    expect((file.body as Buffer).toString()).toContain('report_pending');
  });

  it('refuses the PDF without a valid token', async () => {
    const { token } = await submit();
    await drain(handlersFor());
    expect([401, 404]).toContain((await pdf('x'.repeat(43))).status);
    expect((await request(app).get('/api/v1/reports/pdf')).status).toBe(401);
    expect((await pdf(token)).status).toBe(200);
  });
});

describe('failed integrations', () => {
  it('Google collection failing for good still gives a report, with Google items Not Checked', async () => {
    const { auditId } = await submit();
    await drain(handlersFor({ collect: async () => { throw new PermanentJobError('places_down', 'Places API key=SECRET failed'); } }));
    const { rows } = await pool.query('SELECT findings, competitors, report::text AS text FROM growth_reports WHERE audit_id = $1', [auditId]);
    expect(rows).toHaveLength(1);
    const f = (id: string) => rows[0].findings.find((x: { id: string }) => x.id === id);
    expect(f('F09')).toMatchObject({ status: 'not_checked', assessed: 0 });
    expect(f('C01').status).toBe('good');
    expect(rows[0].competitors.status).toBe('unavailable');
    expect(JSON.stringify(rows[0])).not.toContain('SECRET');
  });

  it('an unreachable website still gives a report', async () => {
    const { auditId } = await submit();
    await drain(handlersFor({ website: websiteHandler({ [SITE]: { error: 'socket hang up' } }) }));
    const [v] = await listGrowthReports(pool, auditId);
    expect(v).toMatchObject({ status: 'ready', pdf_status: 'ready', website_score: null });
  });

  it('an unreadable competitor website limits the comparison only', async () => {
    const { auditId } = await submit();
    await upsertRivals(pool, auditId, [{ rank: 1, name: 'Buckeye Comfort', rating: 4.7, reviewCount: 200, website: 'https://buckeye.example/' }]);
    await service({ profileRival: async () => { throw new Error('blocked'); } }).generate(auditId);
    const { rows } = await pool.query('SELECT competitors FROM growth_reports WHERE audit_id = $1', [auditId]);
    expect(rows[0].competitors.competitors[0]).toMatchObject({ name: 'Buckeye Comfort', site: null, reviewCount: 200 });
    expect(rows[0].competitors.status).toBe('limited');
  });
});

describe('waiting for data', () => {
  it('waits while another collector runs, then reports on what exists', async () => {
    const { auditId } = await submit();
    const run = (waits: number) => createGrowthReportHandler({ service: () => service() })(
      { id: '00000000-0000-4000-8000-000000000001', type: JOB_TYPES.growthReport, audit_id: auditId, payload: { auditId, waits }, attempts: 1, max_attempts: 4 } as never,
      { pool, logger: silentLogger },
    );
    await run(0);
    expect(await listGrowthReports(pool, auditId)).toHaveLength(0);
    const { rows } = await pool.query("SELECT payload FROM jobs WHERE type = 'report.growth'");
    expect(rows).toEqual([{ payload: { auditId, waits: 1 } }]);
    await run(MAX_WAITS);
    expect(await listGrowthReports(pool, auditId)).toHaveLength(1);
  });
});

describe('duplicates, retries and regeneration', () => {
  it('unchanged evidence is not generated twice; new evidence or a forced request is', async () => {
    const { auditId } = await submit();
    expect(await service().generate(auditId)).toEqual({ outcome: 'created', version: 1 });
    expect(await service().generate(auditId)).toEqual({ outcome: 'unchanged', version: 1 });
    expect(await service().generate(auditId, { force: true, requestedBy: 'admin:api' })).toEqual({ outcome: 'created', version: 2 });
    await upsertRivals(pool, auditId, [{ rank: 1, name: 'New Rival', reviewCount: 5 }]);
    expect(await service().generate(auditId)).toEqual({ outcome: 'created', version: 3 });
    expect((await listGrowthReports(pool, auditId)).map((v) => v.version)).toEqual([3, 2, 1]);
  });

  it('two workers at once produce one version', async () => {
    const { auditId } = await submit();
    const results = await Promise.allSettled([service().generate(auditId), service().generate(auditId)]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    expect(await listGrowthReports(pool, auditId)).toHaveLength(1);
  });

  it('a version left "generating" by a crashed worker does not block forever', async () => {
    const { auditId } = await submit();
    const p = { auditId, inputsHash: 'a'.repeat(64), requestedBy: 'system' };
    expect(await startGrowthReport(pool, p)).toMatchObject({ version: 1 });
    expect(await startGrowthReport(pool, p)).toBeNull();
    await pool.query("UPDATE growth_reports SET created_at = now() - interval '5 minutes'");
    expect(await startGrowthReport(pool, p)).toMatchObject({ version: 2 });
  });

  it('a failed PDF is recorded and retried without building a new version', async () => {
    const { auditId, token } = await submit();
    const broken = service({ render: async () => { throw new Error('font missing'); } });
    await expect(broken.generate(auditId)).rejects.toThrow('font missing');
    expect((await listGrowthReports(pool, auditId))[0]).toMatchObject({ status: 'ready', pdf_status: 'failed', pdf_attempts: 1, last_error: 'Error: font missing' });
    expect(await service().generate(auditId)).toEqual({ outcome: 'pdf_retried', version: 1 });
    expect((await listGrowthReports(pool, auditId))[0]).toMatchObject({ pdf_status: 'ready', pdf_attempts: 2, last_error: null });
    expect(token).toBeTruthy();
  });

  it('unknown audits are reported, not created', async () => {
    expect(await service().generate('00000000-0000-4000-8000-000000000000')).toEqual({ outcome: 'not_found', version: null });
  });
});

describe('admin endpoints', () => {
  const admin = (r: request.Test) => r.set('Authorization', `Bearer ${ADMIN}`);
  it('regenerates on request and lists the history', async () => {
    const { auditId } = await submit();
    await drain(handlersFor());
    const url = `/api/v1/admin/audits/${auditId}`;
    expect((await request(app).post(`${url}/growth-report`)).status).toBe(401);
    const first = await admin(request(app).post(`${url}/growth-report`));
    expect(first.status).toBe(202);
    expect(first.body.data.queued).toBe(true);
    expect((await admin(request(app).post(`${url}/growth-report`))).body.data.queued).toBe(false);
    await drain(handlersFor());
    const history = await admin(request(app).get(`${url}/growth-reports`));
    expect(history.body.data.versions.map((v: { version: number; requestedBy: string }) => [v.version, v.requestedBy])).toEqual([[2, 'admin:api'], [1, 'system']]);
    expect((await admin(request(app).get('/api/v1/admin/audits/00000000-0000-4000-8000-000000000000/growth-reports'))).status).toBe(404);
  });
});

describe('older audits and retention', () => {
  it('an audit without a growth report keeps the previous PDF', async () => {
    const { token } = await submit();
    await drain({ [JOB_TYPES.auditWebsite]: websiteHandler() });
    const res = await report(token);
    expect(res.body.data.status).toBe('ready');
    expect(res.body.data).not.toHaveProperty('growth');
    const file = await pdf(token);
    expect(file.status).toBe(200);
    expect(file.headers['content-disposition']).not.toContain('hvac-growth-audit-');
  });

  it('purges expired content and PDF but keeps the history', async () => {
    const { auditId } = await submit();
    await drain(handlersFor());
    expect(await purgeExpiredGrowthReports(pool)).toBe(0);
    expect(await purgeExpiredGrowthReports(pool, new Date(Date.now() + 365 * 86_400_000))).toBe(1);
    const { rows } = await pool.query('SELECT pdf, report, pdf_status, version FROM growth_reports WHERE audit_id = $1', [auditId]);
    expect(rows).toEqual([{ pdf: null, report: null, pdf_status: 'purged', version: 1 }]);
  });

  it('jobs of one audit never touch another', async () => {
    const a = await submit();
    const b = await submit({ website: 'other.example' });
    await service().generate(a.auditId);
    expect(await listGrowthReports(pool, b.auditId)).toHaveLength(0);
  });
});
