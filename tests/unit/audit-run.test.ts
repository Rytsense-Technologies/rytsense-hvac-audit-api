/** Audit runs without a database: business lookup, validation, grid maths, progress and report text. */
import { describe, expect, it } from 'vitest';

import { RUN_CONSENT_TEXT, RUN_CONSENT_VERSION } from '../../src/config/content';
import { loadConfig } from '../../src/config/env';
import type { AiAnswerDbRow } from '../../src/repositories/ai-answers.repository';
import type { AuditRunRow } from '../../src/repositories/audit-run.repository';
import type { StoredCheckResultRow } from '../../src/repositories/check-results.repository';
import { visitorHints } from '../../src/routes/places.routes';
import { deriveProgress } from '../../src/services/audit-run.service';
import { biasRadiusMetres, gridCheckValues, gridRivals, gridSpots, keywordStats, rankOf, type GridPoint } from '../../src/services/local-grid';
import { buildLocalReport, type LocalReportInputs } from '../../src/services/local-report.service';
import { NO_WEBSITE_FIX, noWebsiteCheckResults } from '../../src/services/no-website';
import { createPlacesLookupService, hoursLine } from '../../src/services/places-lookup.service';
import { parseAuditRun, parseAuditRunUnlock, parseSuggest } from '../../src/validators/audit-run.validator';
import { LEAD_ID, RIVALS, googleStub } from '../helpers/google-stub';

const lookup = (stub = googleStub(), extra = {}) => createPlacesLookupService({ apiKey: 'test-key', fetchImpl: stub.fetchImpl, ...extra });

describe('business lookup', () => {
  it('suggests service-area businesses too, without a region or type filter, exact names first', async () => {
    const stub = googleStub();
    const r = await lookup(stub).suggest('northside hvac', 'session-1234', { country: 'US', location: { lat: 30, lng: -97 } });
    expect(r).toMatchObject({ status: 'ok', value: [{ placeId: LEAD_ID, name: 'Northside HVAC', address: null, serviceArea: true }, { name: 'Northside HVAC Supply', serviceArea: false }] });
    const body = stub.calls.bodies[0]!;
    expect(body).toMatchObject({ input: 'northside hvac', sessionToken: 'session-1234', includePureServiceAreaBusinesses: true });
    expect(body).toHaveProperty('locationBias');
    for (const key of ['includedRegionCodes', 'includedPrimaryTypes', 'locationRestriction', 'includedType']) expect(body).not.toHaveProperty(key);
  });

  it('turns a listing into the business card and remembers it for a day', async () => {
    const stub = googleStub();
    let now = new Date('2026-12-30T12:00:00Z');
    const places = lookup(stub, { now: () => now });
    const r = await places.details(LEAD_ID, 'session-1234');
    expect(r).toMatchObject({
      status: 'ok',
      value: { place: { placeId: LEAD_ID, city: 'Austin', rating: 4.8, reviewCount: 100, category: 'HVAC contractor', phone: '(512) 555-0142', hours: 'Open 24 hours', location: { lat: 30.27, lng: -97.74 }, serviceArea: false, closed: null, hvac: true } },
    });
    expect(stub.calls.urls[0]).toContain('sessionToken=session-1234');
    await places.details(LEAD_ID);
    expect(stub.calls.details).toBe(1);
    now = new Date('2026-12-31T12:00:01Z');
    await places.details(LEAD_ID);
    expect(stub.calls.details).toBe(2);
  });

  it('separates no key, not found and a Google failure, and does not remember a failure', async () => {
    expect(await createPlacesLookupService({ apiKey: undefined }).search('x y')).toEqual({ status: 'no_key' });
    expect(await lookup().details('ChIJunknown0000001')).toEqual({ status: 'not_found' });
    expect(await lookup().area('nowhere at all')).toEqual({ status: 'not_found' });
    let status = 500;
    const flaky = createPlacesLookupService({ apiKey: 'k', fetchImpl: (async () => new Response('{}', { status })) as typeof fetch });
    expect(await flaky.search('abc')).toMatchObject({ status: 'unavailable', permanent: false });
    status = 403;
    expect(await flaky.search('abc')).toMatchObject({ status: 'unavailable', permanent: true });
    status = 200;
    expect(await flaky.search('abc')).toEqual({ status: 'ok', value: [] });
  });

  it('resolves a pasted link through the existing resolver', async () => {
    const places = lookup(googleStub(), { gbpResolver: { resolve: async () => ({ status: 'resolved', placeId: LEAD_ID }) } });
    expect(await places.link('https://maps.app.goo.gl/abc')).toMatchObject({ status: 'ok', value: { place: { name: 'Northside HVAC' } } });
  });

  it("shows today's hours, or 24 hours when every day is", () => {
    const week = ['Monday: 8-5', 'Tuesday: 8-5', 'Wednesday: 9-4', 'Thursday: 8-5', 'Friday: 8-5', 'Saturday: Closed', 'Sunday: Closed'];
    expect(hoursLine({ weekdayDescriptions: week }, new Date('2026-12-30T12:00:00Z'))).toBe('Wednesday: 9-4');
    expect(hoursLine(undefined, new Date())).toBeNull();
  });

  it('reads visitor hints only when they are valid', () => {
    const req = (h: Record<string, string>) => ({ get: (n: string) => h[n] }) as Parameters<typeof visitorHints>[0];
    expect(visitorHints(req({}))).toEqual({ country: null, location: null, language: null });
    expect(visitorHints(req({ 'cf-ipcountry': 'IN', 'cf-iplatitude': '13.1', 'cf-iplongitude': '80.2', 'accept-language': 'en-IN,en;q=0.9' }))).toEqual({ country: 'IN', location: { lat: 13.1, lng: 80.2 }, language: 'en-IN' });
    expect(visitorHints(req({ 'cf-ipcountry': 'XX', 'cf-iplatitude': '999', 'cf-iplongitude': '1' }))).toMatchObject({ country: null, location: null });
  });
});

describe('request validation', () => {
  const run = { place_id: LEAD_ID, keywords: ['AC Repair near me'], area_miles: 3.5 };
  const contact = { name: 'Sam Lee', email: 'sam@example.com', phone: '(512) 555-0142', consent: true, consent_version: RUN_CONSENT_VERSION, consent_at: new Date().toISOString() };

  it('accepts a picked business or a typed name, and cleans the keywords', () => {
    expect(parseAuditRun(run)).toMatchObject({ ok: true, value: { placeId: LEAD_ID, keywords: ['ac repair near me'], website: null, center: null } });
    expect(parseAuditRun({ ...run, place_id: undefined, business_name: 'Acme', website: 'acme.example' })).toMatchObject({ ok: true, value: { businessName: 'Acme', website: 'https://acme.example/' } });
  });

  it.each([
    ['no business', { place_id: undefined }],
    ['an unknown field', { score: 1 }],
    ['no keywords', { keywords: [] }],
    ['four keywords', { keywords: ['a', 'b', 'c', 'd'] }],
    ['the same keyword twice', { keywords: ['ac repair', 'AC  repair'] }],
    ['a long keyword', { keywords: ['x'.repeat(61)] }],
    ['an area of 0.5', { area_miles: 0.5 }],
    ['an area of 3.3', { area_miles: 3.3 }],
    ['half a center', { center: { lat: 1 } }],
    ['a private website', { website: 'http://127.0.0.1/' }],
  ])('rejects %s', (_name, change) => {
    expect(parseAuditRun({ ...run, ...change }).ok).toBe(false);
  });

  it('needs consent with the exact version, a US phone and known answers', () => {
    expect(parseAuditRunUnlock({ ...contact, after_hours: 'voicemail', reply_speed: '1h' })).toMatchObject({ ok: true, value: { phoneE164: '+15125550142', afterHours: 'voicemail', replySpeed: '1h' } });
    for (const change of [{ consent: false }, { consent_version: 'v1' }, { consent_at: '' }, { phone: '12' }, { after_hours: 'robot' }, { extra: 1 }]) {
      expect(parseAuditRunUnlock({ ...contact, ...change }).ok).toBe(false);
    }
    expect(parseSuggest({ q: 'a' }).ok).toBe(false);
  });

  it('keeps the approved consent wording', () => {
    expect(RUN_CONSENT_TEXT).toBe('I agree that Rytsense may email, call or text me about my audit. Message and data rates may apply. Reply STOP to opt out.');
  });

  it('reads the grid settings, with defaults when they are empty', () => {
    const env = { DATABASE_URL: 'postgresql://u:p@localhost/x', FRONTEND_ORIGINS: 'http://localhost:3000' };
    expect(loadConfig({ ...env, GRID_KEYWORDS: '', GRID_DAILY_SCAN_CAP: '' }).grid).toEqual({ keywords: 1, dailyScanCap: 20 });
    expect(loadConfig({ ...env, GRID_KEYWORDS: '3', GRID_DAILY_SCAN_CAP: '0' }).grid).toEqual({ keywords: 3, dailyScanCap: 0 });
    expect(() => loadConfig({ ...env, GRID_KEYWORDS: '4' })).toThrow();
  });
});

const spots = gridSpots({ lat: 30, lng: -97 }, 6);
const points = (rank: (row: number, col: number) => number, keywordNo = 1, keyword = 'ac repair'): GridPoint[] =>
  spots.map((s) => ({
    keywordNo,
    keyword,
    ...s,
    rank: rank(s.row, s.col),
    top3: RIVALS.map((r) => ({ placeId: r.id, name: r.name, rating: r.rating, reviewCount: r.reviews, location: { latitude: 30.1, longitude: -97.1 } })),
  }));

describe('Google Maps grid', () => {
  it('lays out 7 x 7 points, north-west first, around the exact center', () => {
    expect(spots).toHaveLength(49);
    expect(spots[24]).toEqual({ row: 4, col: 4, lat: 30, lng: -97 });
    expect(spots[0]!.lat).toBeGreaterThan(30);
    expect(spots[0]!.lng).toBeLessThan(-97);
    expect(spots[0]!.lat - spots[7]!.lat).toBeCloseTo(1 / 69, 5);
    expect(biasRadiusMetres(6)).toBe(805);
    expect(gridSpots({ lat: 0, lng: 180 }, 20).every((s) => Math.abs(s.lng) <= 180)).toBe(true);
  });

  it('ranks by place id only; outside the first 20 is 21', () => {
    expect(rankOf([{ placeId: 'a' }, { placeId: 'b' }], 'b')).toBe(2);
    expect(rankOf([...Array(20).fill({ placeId: 'x' }), { placeId: 'b' }], 'b')).toBe(21);
  });

  it('scores the points that were measured, whatever the number of keywords', () => {
    const one = points((row) => (row === 1 ? 2 : 21));
    expect(gridCheckValues(one)).toMatchObject({ F18: (7 * 2 + 42 * 21) / 49, F19: 7 / 49, F20: 7 / 147, points: 49 });
    expect(gridCheckValues([...one, ...points(() => 1, 2, 'hvac')])).toMatchObject({ F18: (7 * 2 + 42 * 21) / 49, F19: 56 / 98 });
    expect(gridCheckValues(one.slice(0, 24))).toBeNull();
    expect(keywordStats(one)[0]).toMatchObject({ avgRank: 18.3, top3: 7, centerRank: 21, points: 49 });
  });

  it('takes the businesses seen most often as rivals, never the lead itself', () => {
    const p = points(() => 1);
    p[0]!.top3 = [{ placeId: 'dup', name: 'Northside HVAC', rating: 5, reviewCount: 1, location: null }, { placeId: LEAD_ID, name: 'x', rating: 5, reviewCount: 1, location: null }];
    expect(gridRivals(p, { placeId: LEAD_ID, name: 'Northside HVAC' }).map((r) => r.name)).toEqual(['Polar Air', 'Metro Heating', 'City Comfort']);
  });
});

describe('progress', () => {
  const now = new Date();
  const run = { lead_id: null, place_id: LEAD_ID, business_name: 'Northside HVAC', created_at: now };
  const none = { checks: 0, to_fix: 0, spots: 0, rivals: 0, assistants: 0 };
  const job = (type: string, status: string, attempts = 0) => ({ type, status, attempts }) as Parameters<typeof deriveProgress>[0]['jobs'][number];
  const states = (r: ReturnType<typeof deriveProgress>) => Object.fromEntries(r.steps.map((s) => [s.key, s.state]));

  it('follows the real jobs', () => {
    const r = deriveProgress({ run, counts: { ...none, spots: 12 }, now, jobs: [job('audit.grid', 'running', 1), job('audit.website', 'queued'), job('audit.collect', 'queued')] });
    expect(r.state).toBe('running');
    expect(states(r)).toEqual({ listing: 'done', grid: 'running', rivals: 'waiting', website: 'waiting', ai: 'waiting', scoring: 'waiting' });
    expect(r.retryAfterSeconds).toBe(3);
  });

  it('is ready with results, failed without any, and unlocked with a lead', () => {
    const jobs = [job('audit.grid', 'failed', 3), job('audit.website', 'succeeded', 1), job('audit.collect', 'succeeded', 1)];
    const ready = deriveProgress({ run, counts: { ...none, checks: 9, to_fix: 8 }, now, jobs });
    expect(ready).toMatchObject({ state: 'ready', counts: { fixes: 5 }, retryAfterSeconds: 0 });
    expect(states(ready)).toEqual({ listing: 'done', grid: 'skipped', rivals: 'skipped', website: 'done', ai: 'skipped', scoring: 'done' });
    expect(deriveProgress({ run, counts: none, now, jobs }).state).toBe('failed');
    expect(deriveProgress({ run: { ...run, lead_id: 'x' }, counts: none, now, jobs }).state).toBe('unlocked');
  });
});

describe('local report', () => {
  const run = {
    id: 'a', lead_id: 'l', status: 'in_review', website: 'https://northside.example/', place_id: LEAD_ID, business_name: 'Northside HVAC', submitted_name: null, submitted_city: null,
    city: 'Austin', gbp_address: '12 Main St', gbp_phone: null, gbp_website: null, gbp_rating: '4.8', gbp_review_count: 100, gbp_location: { latitude: 30, longitude: -97 }, gbp_maps_url: 'https://maps.google.com/?cid=1',
    service_area_business: false, keywords: ['ac repair'], scan_center: null, area_miles: '6.0', collection_diagnostics: {}, created_at: new Date('2026-12-30T10:00:00Z'), unlocked_at: null,
  } as unknown as AuditRunRow;
  const check = (check_id: string, status: string, raw_value: unknown = null, note = 'measured', extra: Record<string, unknown> = {}, source = 'api') =>
    ({ check_id, status, raw_value, source, evidence: { note, ...extra } }) as unknown as StoredCheckResultRow;
  const answer = (prompt_no: number, engine: string, named: boolean, rival1_named = false) =>
    ({ prompt_no, engine, named, rival1_named, rival2_named: false, rival3_named: false, prompt_text: `Question ${prompt_no}` }) as unknown as AiAnswerDbRow;
  const rivals = RIVALS.map((r, i) => ({ rank: i + 1, name: r.name, place_id: r.id, rating: String(r.rating), review_count: r.reviews, location: null })) as unknown as LocalReportInputs['rivals'];
  const base: LocalReportInputs = { run, checks: [], rivals: [], points: [], answers: [], directories: [], bookingUrl: 'https://book.example/', pdfReady: false };
  const full: LocalReportInputs = {
    ...base,
    checks: [
      check('F09', 'Pass', 4.8), check('F08', 'Fail', 100 / 300), check('F18', 'Fail', 18.3), check('F19', 'Fail', 7 / 49), check('F29', 'Fail', 10),
      check('C03', 'Fail', null, 'After-hours calls go to voicemail, so night and weekend emergencies call the next company.', { answer: 'voicemail' }, 'owner'),
    ],
    rivals,
    points: points((row) => (row === 1 ? 2 : 21)),
    answers: [answer(1, 'ChatGPT', false), answer(1, 'Gemini', true), answer(2, 'ChatGPT', false, true), answer(3, 'ChatGPT', true, true)],
    directories: [{ directory_name: 'Yelp', status: 'Not listed' }],
  };
  const text = (r: ReturnType<typeof buildLocalReport>) => r.summary.parts.map((p) => p.t).join('');

  it('says only what was measured', () => {
    const r = buildLocalReport(full);
    expect(r.summary.verdict).toEqual({ lead: 'Homeowners who find you trust you.', rest: 'Most of them never find you.' });
    expect(text(r)).toBe(
      'Customers who find you rate you 4.8 stars. The problem is reach. You average #18.3 on Google Maps for “ac repair”. Your rivals have 3x as many reviews (300 on average vs your 100). 1 of 2 AI assistants named you as a top HVAC company in Austin. When a call comes in at night or on a weekend, it goes to voicemail.',
    );
    expect(r.tiles.map((t) => [t.label, t.value, t.tone])).toEqual([['Google Maps', '#18.3', 'bad'], ['Google reviews', '100', 'bad'], ['AI assistants', '1 of 2', 'bad'], ['After-hours calls', 'Voicemail', 'bad']]);
    expect(r.rivals).toMatchObject({ keyword: 'ac repair', ownAvgRank: 18.3, gap: 'same star rating, but they have 3x as many reviews.' });
    expect(r.ai).toEqual({ question: 'Question 1', engines: [{ name: 'ChatGPT', found: false }, { name: 'Gemini', found: true }], line: 'Across 2 more questions homeowners ask, you were named once. Polar Air was named 2 times.' });
    expect(r.grid!.keywords[0]!.points).toHaveLength(49);
    expect(r.grid!.pins).toHaveLength(3);
    expect(r.directories.find((d) => d.name === 'Google Business Profile')!.listed).toBe(true);
    expect(r.directories.find((d) => d.name === 'Yelp')!.listed).toBe(false);
    expect(r.directories.find((d) => d.name === 'Angi')!.listed).toBeNull();
    expect(r.fixes.length).toBeLessThanOrEqual(5);
    expect(r.fixes.find((f) => f.title === 'Calls answered after hours')).toMatchObject({ linkPhrase: 'AI receptionist', linkUrl: expect.stringMatching(/^https:/) });
  });

  it('never shows check ids, points or em dashes', () => {
    const s = JSON.stringify(buildLocalReport(full));
    expect(s).not.toMatch(/"[FC]\d\d"|\u2014|coverage|weight|"lost"/);
  });

  it('leaves out everything that was not measured', () => {
    const r = buildLocalReport({ ...base, run: { ...run, gbp_rating: null, gbp_review_count: null, place_id: null, business_name: null, submitted_name: 'Typed Co' } });
    expect(r).toMatchObject({ scores: { found: null, catch: null }, tiles: [], rivals: null, grid: null, ai: null, health: [], fixes: [], checksDone: 0, business: { name: 'Typed Co' } });
    expect(r.summary.parts).toEqual([]);
    expect(r.directories.every((d) => d.listed === null)).toBe(true);
  });

  it('shows a missing website as one fix', () => {
    const checks = noWebsiteCheckResults().map((c) => ({ check_id: c.result.id, status: c.result.status, raw_value: c.result.value, source: c.source, evidence: c.evidence })) as unknown as StoredCheckResultRow[];
    expect(checks.every((c) => c.status === 'Fail')).toBe(true);
    expect(buildLocalReport({ ...base, checks }).fixes).toEqual([{ ...NO_WEBSITE_FIX, linkPhrase: null, linkUrl: null }]);
  });
});
