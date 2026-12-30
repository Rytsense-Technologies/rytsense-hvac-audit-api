/**
 * Audit runs on the test database: create without a lead -> worker (Google, crawl and AI are
 * stubbed) -> progress -> unlock -> report, plus grid reuse, cap and retries, the no-website and
 * typed-in cases, privacy, and the purge of runs nobody unlocked.
 */
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import { RUN_CONSENT_TEXT, RUN_CONSENT_VERSION } from '../../src/config/content';
import { withTransaction } from '../../src/db/pool';
import { createAuditCollectHandler } from '../../src/jobs/audit-collect.handler';
import { createAuditGridHandler } from '../../src/jobs/audit-grid.handler';
import { createAuditWebsiteHandler } from '../../src/jobs/audit-website.handler';
import { createGrowthReportHandler, withGrowthTrigger } from '../../src/jobs/growth-report.handler';
import { JOB_TYPES } from '../../src/jobs/queue';
import { createWorker } from '../../src/jobs/worker';
import { purgeAbandonedRuns } from '../../src/repositories/audit-run.repository';
import { toBranding } from '../../src/config/env';
import { evaluateAiAnswer, type AiVisibilityService } from '../../src/services/ai-visibility.service';
import { createGbpResolver } from '../../src/services/gbp-resolver.service';
import { createGrowthReportService } from '../../src/services/growth/growth-report.service';
import { createPlacesLookupService } from '../../src/services/places-lookup.service';
import { createPlacesService, type PlacesService } from '../../src/services/places.service';
import { crawlWebsite } from '../../src/services/website-audit/crawler';
import { silentLogger } from '../../src/utils/logger';
import { clearAuditData, countRows, createTestPool, testAppSettings } from '../helpers/db';
import { LEAD_ID, googleStub } from '../helpers/google-stub';
import { SITE, fakeFetcher, healthySiteRoutes } from '../helpers/website-fixtures';

let pool: Pool;
const SHEET_URL = 'https://script.google.com/macros/s/TEST123/exec';
const ORIGIN = 'https://rytsensetech.com';
const RUN = { place_id: LEAD_ID, keywords: ['ac repair near me', 'hvac company near me'], area_miles: 6 };
const contact = (o: Record<string, unknown> = {}) => ({
  name: 'Sam Lee', email: 'sam@example.com', phone: '(512) 555-0142', consent: true, consent_version: RUN_CONSENT_VERSION, consent_at: new Date().toISOString(), after_hours: 'voicemail', reply_speed: 'next_day', ...o,
});

const ai: AiVisibilityService = {
  runVisibilityChecks: async (ctx) => ({
    answers: [1, 2].flatMap((no) =>
      (['ChatGPT', 'Gemini'] as const).map((engine) =>
        evaluateAiAnswer({ prompt: { no, intent: 'Discovery', template: '' } as never, promptText: `Question ${no}?`, engine, modelShown: 'stub', answerText: '1. Polar Air is a good choice in Austin.', ctx }),
      ),
    ),
    engineStatuses: (['ChatGPT', 'Gemini'] as const).map((engine) => ({ engine, status: 'ok', promptsAttempted: 2, answersCollected: 2 })),
  }) as never,
};

function world(opts: Parameters<typeof googleStub>[0] & { cap?: number; keywords?: number; key?: string | undefined; placesService?: PlacesService } = {}) {
  const stub = googleStub(opts);
  const places = createPlacesLookupService({ apiKey: 'key' in opts ? opts.key : 'test-key', fetchImpl: stub.fetchImpl, gbpResolver: createGbpResolver() });
  const grid = { keywords: opts.keywords ?? 1, dailyScanCap: opts.cap ?? 20 };
  const app = createApp({ config: testAppSettings({ leadSheetWebhookUrl: SHEET_URL, grid, rateLimit: { windowMinutes: 15, apiMax: 10_000, submitMax: 10_000, runMax: 10_000, placesMax: 10_000 } }), pool, logger: silentLogger, placesLookup: places });
  const growth = createGrowthReportService({ pool, branding: toBranding(), profileRival: async () => null });
  const worker = createWorker({
    pool,
    logger: silentLogger,
    pollIntervalMs: 10,
    handlers: {
      [JOB_TYPES.auditGrid]: withGrowthTrigger(createAuditGridHandler({ places, grid, sleep: async () => {} })),
      [JOB_TYPES.auditWebsite]: withGrowthTrigger(
        createAuditWebsiteHandler({
          pageSpeed: { mobilePerformance: async () => ({ performance: 72, fetchedAt: '2026-12-17T10:00:00Z' }) },
          crawl: () => crawlWebsite(SITE, { fetcher: fakeFetcher(healthySiteRoutes()).fetcher }),
        }),
      ),
      [JOB_TYPES.auditCollect]: withGrowthTrigger(createAuditCollectHandler({ gbpResolver: createGbpResolver(), placesService: opts.placesService ?? createPlacesService({ apiKey: undefined }), aiVisibilityService: ai })),
      [JOB_TYPES.growthReport]: createGrowthReportHandler({ service: () => growth }),
    },
  });
  const drain = async () => {
    for (let i = 0; i < 40; i += 1) {
      await pool.query("UPDATE jobs SET run_at = now() WHERE status = 'queued'");
      if ((await worker.tick()) === 0) break;
    }
    return (await pool.query<{ type: string; last_error: string }>("SELECT type, last_error FROM jobs WHERE status = 'failed'")).rows;
  };
  const post = (path: string, body: object, headers: Record<string, string> = {}) => request(app).post(`/api/v1${path}`).set('Origin', ORIGIN).set(headers).send(body);
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
  const start = async (body: object = RUN) => {
    const r = await post('/audit-runs', body);
    expect(r.status).toBe(201);
    return r.body.data.runToken as string;
  };
  const progress = (t: string) => request(app).get('/api/v1/audit-runs/current').set(bearer(t));
  const unlock = (t: string, body: object = contact()) => post('/audit-runs/unlock', body, bearer(t));
  const report = (t: string) => request(app).get('/api/v1/reports/current').set(bearer(t));
  return { app: app as Express, stub, drain, tick: () => worker.tick(), post, start, progress, unlock, report };
}

beforeAll(() => {
  pool = createTestPool(8);
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await clearAuditData(pool);
  await pool.query('TRUNCATE grid_scans');
});

describe('audit runs', () => {
  it('runs without a lead, then unlocks into a full report', async () => {
    const w = world({ rankAt: (lat) => (lat > 30.29 ? 2 : 21) });
    const created = await w.post('/audit-runs', RUN);
    expect(created.status).toBe(201);
    expect(Object.keys(created.body.data)).toEqual(['runToken']);
    const token = created.body.data.runToken as string;
    expect(await countRows(pool, 'leads')).toBe(0);

    const waiting = await w.progress(token);
    expect(waiting.headers['cache-control']).toBe('no-store');
    expect(waiting.body.data).toMatchObject({ state: 'running', counts: { checks: 0, spots: 0 } });
    expect((await w.unlock(token)).status).toBe(409);

    expect(await w.drain()).toEqual([]);
    expect(w.stub.calls.grid).toBe(49);
    const ready = await w.progress(token);
    expect(ready.body.data).toMatchObject({ state: 'ready', counts: { spots: 49, assistants: 2, fixes: 5 }, retryAfterSeconds: 0 });
    expect(ready.body.data.steps.every((s: { state: string }) => s.state === 'done')).toBe(true);
    expect(JSON.stringify(ready.body)).not.toMatch(/score"|grade/);
    // Nothing is prepared for a lead that does not exist yet.
    expect((await pool.query("SELECT 1 FROM jobs WHERE type IN ('report.growth', 'lead.sheet_sync')")).rowCount).toBe(0);

    const unlocked = await w.unlock(token);
    expect(unlocked.status).toBe(200);
    const { rows: leads } = await pool.query('SELECT * FROM leads');
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ consent_text: RUN_CONSENT_TEXT, consent_version: RUN_CONSENT_VERSION, no_gbp: false, place_id: LEAD_ID, company: 'Northside HVAC', sheet_sync_status: 'pending' });
    expect(leads[0].qualifiers).toMatchObject({ keywords: 'ac repair near me, hvac company near me', afterHours: 'voicemail', replySpeed: 'next_day' });
    const { rows: owner } = await pool.query("SELECT check_id, status, source FROM check_results WHERE source = 'owner' ORDER BY check_id");
    expect(owner).toEqual([{ check_id: 'C03', status: 'Fail', source: 'owner' }, { check_id: 'C08', status: 'Fail', source: 'owner' }]);

    const reportToken = unlocked.body.data.reportToken as string;
    const first = await w.report(reportToken);
    expect(first.body.data).toMatchObject({ status: 'ready', local: { pdfReady: false } });
    const local = first.body.data.local;
    expect(local.business).toMatchObject({ name: 'Northside HVAC', city: 'Austin', reviewCount: 100, location: { lat: 30.27, lng: -97.74 } });
    expect(local.grid.keywords).toHaveLength(1);
    expect(local.grid.keywords[0].points).toHaveLength(49);
    expect(local.rivals.items.map((r: { name: string }) => r.name)).toEqual(['Polar Air', 'Metro Heating', 'City Comfort']);
    expect(local.fixes).toHaveLength(5);
    expect(local.scores.found.score).toEqual(expect.any(Number));
    expect(first.body.data.report.scores.found.score).toBe(local.scores.found.score);
    expect(JSON.stringify(first.body)).not.toMatch(/sam@example\.com|555-0142.*Sam|Sam Lee/);

    await w.drain();
    expect((await w.report(reportToken)).body.data.local.pdfReady).toBe(true);
    expect((await w.progress(token)).body.data.state).toBe('unlocked');
  });

  it('a repeated unlock gives a fresh token and no second lead', async () => {
    const w = world();
    const token = await w.start();
    await w.drain();
    const a = (await w.unlock(token)).body.data.reportToken;
    const b = (await w.unlock(token)).body.data.reportToken;
    expect(a).not.toBe(b);
    expect((await w.report(a)).status).toBe(404);
    expect((await w.report(b)).status).toBe(200);
    expect(await countRows(pool, 'leads')).toBe(1);
  });

  it('two unlocks at the same moment save one lead', async () => {
    const w = world();
    const token = await w.start();
    await w.drain();
    const both = await Promise.all([w.unlock(token), w.unlock(token)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(await countRows(pool, 'leads')).toBe(1);
  });

  it('replays an Idempotency-Key with a new token and refuses another body', async () => {
    const w = world();
    const key = { 'Idempotency-Key': 'run-key-12345678' };
    const a = await w.post('/audit-runs', RUN, key);
    const b = await w.post('/audit-runs', RUN, key);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(await countRows(pool, 'audits')).toBe(1);
    expect((await w.progress(a.body.data.runToken)).status).toBe(404);
    expect((await w.progress(b.body.data.runToken)).status).toBe(200);
    expect((await w.post('/audit-runs', { ...RUN, area_miles: 7 }, key)).status).toBe(409);
  });

  it('refuses a permanently closed or unknown business and stores nothing', async () => {
    expect((await world({ listing: { businessStatus: 'CLOSED_PERMANENTLY' } }).post('/audit-runs', RUN)).status).toBe(422);
    expect((await world().post('/audit-runs', { ...RUN, place_id: 'ChIJunknown0000001' })).status).toBe(404);
    expect((await world().post('/audit-runs', { ...RUN, keywords: [] })).status).toBe(400);
    expect(await countRows(pool, 'audits')).toBe(0);
  });

  it('asks for a token, and an unknown one is not found', async () => {
    const w = world();
    expect((await request(w.app).get('/api/v1/audit-runs/current')).status).toBe(401);
    expect((await w.progress('x'.repeat(43))).status).toBe(404);
    expect((await w.unlock('x'.repeat(43))).status).toBe(404);
  });

  it('audits a business without a website: the website checks fail as one fix', async () => {
    const w = world({ listing: { website: null } });
    const token = await w.start();
    await w.drain();
    const p = (await w.progress(token)).body.data;
    expect(p.state).toBe('ready');
    expect(p.steps.find((s: { key: string }) => s.key === 'website').state).toBe('skipped');
    const r = await w.report((await w.unlock(token)).body.data.reportToken);
    expect(r.body.data.status).toBe('ready');
    expect(r.body.data.local.business.website).toBeNull();
    expect(r.body.data.local.fixes.filter((f: { title: string }) => f.title === 'A website customers can find')).toHaveLength(1);
    await w.drain();
    expect((await pool.query("SELECT status FROM growth_reports")).rows).toEqual([{ status: 'ready' }]);
  });

  it('audits typed-in details without Google: no grid, website and AI only', async () => {
    const w = world({ key: undefined });
    const token = await w.start({ business_name: 'Typed Co', city: 'Austin', website: 'northside.example', keywords: ['ac repair'], area_miles: 3.5 });
    await w.drain();
    expect(w.stub.calls.urls).toHaveLength(0);
    const p = (await w.progress(token)).body.data;
    expect(p).toMatchObject({ state: 'ready', counts: { spots: 0, assistants: 2 } });
    const r = await w.report((await w.unlock(token)).body.data.reportToken);
    expect(r.body.data.local).toMatchObject({ business: { name: 'Typed Co', city: 'Austin' }, grid: null, rivals: null });
    expect((await pool.query('SELECT no_gbp, gbp_link FROM leads')).rows[0]).toEqual({ no_gbp: true, gbp_link: null });
  });

  it('the older form still needs a lead and a website', async () => {
    await expect(pool.query("INSERT INTO audits (catalogue_version, submission_fingerprint) SELECT version, repeat('a', 64) FROM catalogue_versions LIMIT 1")).rejects.toThrow(/audits_form_is_complete/);
  });
});

describe('grid searches', () => {
  it('reuses the same grid within 24 hours, but not for another area', async () => {
    const w = world();
    await w.start();
    await w.drain();
    await w.start();
    await w.drain();
    expect(w.stub.calls.grid).toBe(49);
    expect((await pool.query('SELECT count(*)::int AS n FROM grid_points')).rows[0].n).toBe(98);
    await w.start({ ...RUN, area_miles: 8 });
    await w.drain();
    expect(w.stub.calls.grid).toBe(98);
  });

  it('stops at the daily cap and still finishes the audit', async () => {
    const w = world({ cap: 1, keywords: 2 });
    const token = await w.start();
    await w.drain();
    expect(w.stub.calls.grid).toBe(49);
    expect((await w.progress(token)).body.data.state).toBe('ready');
    const off = world({ cap: 0 });
    const second = await off.start({ ...RUN, area_miles: 9 });
    await off.drain();
    expect(off.stub.calls.grid).toBe(0);
    expect((await off.progress(second)).body.data.steps[1]).toEqual({ key: 'grid', state: 'skipped' });
  });

  it('asks again only for the points Google did not answer', async () => {
    // Searches 1 to 3 are the same failing batch; every later one works.
    const w = world({ gridStatus: (n) => (n <= 18 ? 503 : 200) });
    const token = await w.start();
    await w.tick();
    const { rows } = await pool.query("SELECT status, attempts FROM jobs WHERE type = 'audit.grid'");
    expect(rows[0]).toEqual({ status: 'queued', attempts: 1 });
    expect((await w.progress(token)).body.data.counts.spots).toBe(43);
    await w.drain();
    expect(w.stub.calls.grid).toBe(18 + 43 + 6);
    expect((await w.progress(token)).body.data.counts.spots).toBe(49);
    expect((await pool.query('SELECT count(*)::int AS n FROM grid_scans')).rows[0].n).toBe(1);
  });

  it('gives up at once when Google refuses the key', async () => {
    const w = world({ gridStatus: () => 403 });
    const token = await w.start();
    await w.drain();
    expect(w.stub.calls.grid).toBe(6);
    expect((await w.progress(token)).body.data).toMatchObject({ state: 'ready', counts: { spots: 0 } });
  });

  it("finishes without waiting when Google's daily quota is used up", async () => {
    let rivalSearches = 0;
    const placesService: PlacesService = {
      ...createPlacesService({ apiKey: undefined }),
      searchLocalRivals: async () => {
        rivalSearches += 1;
        return { status: 'transient_error', reason: 'rate_limited', detail: 'Places search rate limited (HTTP 429)' };
      },
    };
    const w = world({ gridStatus: () => 429, gridError: { error: { details: [{ metadata: { quota_limit: 'SearchTextRequestPerDayPerProject', quota_limit_value: '100' } }] } }, placesService });
    const token = await w.start();
    await w.drain();
    expect(w.stub.calls.grid).toBe(6);
    expect(rivalSearches).toBe(1);
    const { rows } = await pool.query("SELECT type, status, attempts, last_error FROM jobs WHERE type IN ('audit.grid', 'audit.collect') ORDER BY type");
    expect(rows).toMatchObject([{ type: 'audit.collect', status: 'succeeded', attempts: 1 }, { type: 'audit.grid', status: 'failed', attempts: 1 }]);
    expect(rows[1].last_error).toContain('SearchTextRequestPerDayPerProject = 100');
    const { state, steps } = (await w.progress(token)).body.data;
    expect(state).toBe('ready');
    expect(steps.map((s: { state: string }) => s.state)).toEqual(['done', 'skipped', 'skipped', 'done', 'done', 'done']);
  });

  it('keeps retrying a short burst limit', async () => {
    const w = world({ gridStatus: (n) => (n <= 6 ? 429 : 200) });
    const token = await w.start();
    await w.drain();
    expect((await w.progress(token)).body.data.counts.spots).toBe(49);
  });
});

describe('abandoned runs', () => {
  it('are deleted once expired; unlocked runs and form audits stay', async () => {
    const w = world();
    const left = await w.start();
    const kept = await w.start();
    await w.drain();
    await w.unlock(kept);
    await pool.query("UPDATE reports SET expires_at = now() - interval '1 minute'");
    expect((await w.progress(left)).status).toBe(410);
    expect(await withTransaction(pool, (c) => purgeAbandonedRuns(c))).toBe(1);
    expect(await countRows(pool, 'audits')).toBe(1);
    expect(await countRows(pool, 'leads')).toBe(1);
    expect((await w.progress(left)).status).toBe(404);
    // The paid searches still count against the day's cap.
    expect((await pool.query('SELECT count(*)::int AS n FROM grid_scans')).rows[0].n).toBe(1);
  });
});

describe('places routes', () => {
  it('answer in the agreed shapes', async () => {
    const w = world();
    const s = await w.post('/places/suggest', { q: 'northside', session: 'session-1234' });
    expect(s.body.data.items[0]).toEqual({ placeId: expect.any(String), name: expect.any(String), address: 'Dallas, TX', serviceArea: false });
    expect((await w.post('/places/search', { q: 'northside' })).body.data.items).toHaveLength(1);
    const d = (await w.post('/places/details', { place_id: LEAD_ID })).body.data.place;
    expect(Object.keys(d)).toEqual(['placeId', 'name', 'address', 'city', 'rating', 'reviewCount', 'category', 'website', 'phone', 'hours', 'location', 'serviceArea', 'mapsUrl', 'closed', 'hvac']);
    const link = await w.post('/places/link', { url: `https://www.google.com/maps/place/?q=place_id:${LEAD_ID}` });
    expect(link.body.data.place.placeId).toBe(LEAD_ID);
    expect((await w.post('/places/area', { q: 'Austin' })).body.data).toEqual({ address: '12 Main St, Austin, TX 78701, USA', location: { lat: 30.27, lng: -97.74 } });
    expect((await w.post('/places/area', { q: 'nowhere at all' })).status).toBe(404);
    expect((await w.post('/places/search', { q: 'northside', type: 'x' })).status).toBe(400);
  });

  it('answer 503 without a Google key', async () => {
    const w = world({ key: undefined });
    for (const [path, body] of [['suggest', { q: 'abc' }], ['search', { q: 'abc' }], ['link', { url: 'https://maps.app.goo.gl/x' }], ['details', { place_id: LEAD_ID }], ['area', { q: 'abc' }]] as const) {
      expect((await w.post(`/places/${path}`, body)).status).toBe(503);
    }
  });
});
