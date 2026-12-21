/**
 * Regression tests for the four release blockers in PRODUCTION-READINESS-REVIEW.md (R1-R4).
 * Inputs use what Google and real HVAC websites actually returned during the live review.
 */
import { describe, expect, it } from 'vitest';

import { aiBusinessCategory, buildGbpAndAiCheckResults, RIVAL_CATEGORY_QUERY } from '../../src/jobs/audit-collect.handler';
import { loadCatalogue } from '../../src/hvac-audit/scoring';
import { buildGrowthReport } from '../../src/services/growth/build';
import { buildComparison, siteFacts } from '../../src/services/growth/competitors';
import { MIN_CATEGORY_CHECKS, MIN_OVERALL_CHECKS } from '../../src/services/growth/findings';
import { renderGrowthPdf } from '../../src/services/growth/pdf';
import type { GrowthReport } from '../../src/services/growth/types';
import { businessNameKey, createPlacesService, hasHvacEvidence, isRelevantRival } from '../../src/services/places.service';
import { analyzePage, areaFromLocationPath, classifyArea, isMobileViewport, listedAreas } from '../../src/services/website-audit/analyze';
import { measureWebsite } from '../../src/services/website-audit/checks';
import { crawlWebsite, HOMEPAGE_RETRY_TIMEOUT_MS, type Fetcher } from '../../src/services/website-audit/crawler';
import { buildWebsiteProfile, coverageChecks } from '../../src/services/website-audit/profile';
import { BRANDING, googleRows, inputs, NO_GOOGLE, profile, readPdf, rival, row, websiteRows } from '../helpers/growth-fixtures';
import { fakeFetcher, healthySiteRoutes, SITE } from '../helpers/website-fixtures';

const AT = new Date('2026-12-21T10:05:00Z');
const build = (over: Parameters<typeof inputs>[0] = {}) => buildGrowthReport(inputs(over), AT);
const find = (r: GrowthReport, id: string) => r.findings.find((f) => f.id === id);
const unread = (failure = 'timeout') => profile({ readable: false, failure: failure as never, services: [], phones: [], serviceAreas: [], areasWithPage: [], locationPages: [] });

/** Google Places (New) details as returned for real HVAC companies during the review. */
const GOOGLE_GENERAL_CONTRACTOR = { primaryType: 'General Contractor', types: ['general_contractor', 'service', 'point_of_interest', 'establishment'] };
const gbp = (businessName: string, details: Record<string, unknown> = GOOGLE_GENERAL_CONTRACTOR) =>
  new Map(
    buildGbpAndAiCheckResults({ details: { placeId: 'ChIJtest', businessName, rating: 4.8, reviewCount: 200, ...details } as never, rivals: [], aiAnswers: [], catalogueVersion: loadCatalogue().version }).map((r) => [r.result.id, r]),
  );

// ------------------------------------------------------------------------------------------ R1
describe('R1: no false Google category warning', () => {
  it.each([
    ['J&J Heating & Air', GOOGLE_GENERAL_CONTRACTOR],
    ['Thermo Pros', GOOGLE_GENERAL_CONTRACTOR],
    ['Comfort Crew Heating, Cooling & Plumbing', GOOGLE_GENERAL_CONTRACTOR],
    ['AirTech Services', GOOGLE_GENERAL_CONTRACTOR],
    ['Columbus Air Conditioning Co', { primaryType: 'Plumber', types: ['plumber', 'point_of_interest', 'establishment'] }],
    ['Buckeye Comfort', { primaryType: 'Service', types: ['service', 'point_of_interest', 'establishment'] }],
    ['Northside Heating', { types: ['point_of_interest', 'establishment'] }],
  ])('%s: F02 stays Not checked, never Fail or Partial', (name, details) => {
    expect(gbp(name, details).has('F02')).toBe(false);
  });

  it('still passes a category that Google itself reports as HVAC, with related categories', () => {
    const f02 = gbp('Northside Heating', { primaryType: 'Air conditioning contractor', types: ['air_conditioning_contractor', 'plumber'] }).get('F02')!;
    expect(f02.result.status).toBe('Pass');
  });

  it('the other Google checks are still scored from the same answer', () => {
    const out = gbp('Thermo Pros');
    expect(out.get('F09')!.result.status).not.toBe('Not checked');
  });

  const reportWithoutF02 = () => build({ rows: [...websiteRows(), ...googleRows().filter((r) => r.check_id !== 'F02')], audit: { googleCategory: null } });

  it('the report says why F02 is Not Checked and gives no "set an HVAC category" advice', () => {
    const r = reportWithoutF02();
    const f02 = find(r, 'F02')!;
    expect(f02.status).toBe('not_checked');
    expect(f02.finding).toBe('Only visible to the manager of the Google Business Profile.');
    const words = JSON.stringify([r.opportunities, r.actionPlan]);
    expect(words).not.toMatch(/HVAC category|main Google category|General Contractor/i);
  });

  it('an automated F02 failure (old stored data) does not create the category opportunity', () => {
    const rows = [...websiteRows(), ...googleRows().filter((r) => r.check_id !== 'F02'), row('F02', 'Fail', 'api', 'Your main Google category is "General Contractor", not an HVAC category.')];
    const r = build({ rows });
    expect(r.opportunities.map((o) => o.theme)).not.toContain('google_category');
    expect(r.actionPlan.flatMap((a) => a.relatedFindings)).not.toContain('F02');
  });

  it('a reviewer who checked the profile can still raise it', () => {
    const rows = [...websiteRows().slice(0, 4), ...googleRows().filter((r) => r.check_id !== 'F02'), row('F02', 'Fail', 'reviewer', 'Main category in the Business Profile is "Plumber".')];
    const r = build({ rows });
    expect(r.actionPlan.flatMap((a) => a.relatedFindings)).toContain('F02');
    expect(r.actionPlan.find((a) => a.relatedFindings.includes('F02'))!.title).toBe('Review the main category on your Google profile');
  });

  it('the PDF makes no Google category claim from automated data', async () => {
    const { text } = readPdf(await renderGrowthPdf(reportWithoutF02(), BRANDING));
    expect(text).not.toMatch(/General Contractor|not an HVAC category|Google category\s+(?:HVAC|General)/i);
  });

  it('a name with "Tech" or "Cloud" does not switch the AI checks to software prompts', () => {
    expect(aiBusinessCategory(GOOGLE_GENERAL_CONTRACTOR)).toBe('hvac');
    expect(aiBusinessCategory({ primaryType: 'Software company', types: ['software_company'] })).toBe('software_it');
  });
});

// ------------------------------------------------------------------------------------------ R2
const HOME = { latitude: 39.96, longitude: -83.0 };
const near = (km: number) => ({ latitude: HOME.latitude + km / 111, longitude: HOME.longitude });
const AUDIT = { category: RIVAL_CATEGORY_QUERY, location: HOME, ownWebsite: 'https://thermopros.example/', ownName: 'Thermo Pros' };
const gc = { primaryType: 'general_contractor', primaryTypeDisplayName: { text: 'General Contractor' }, types: ['general_contractor', 'point_of_interest', 'establishment'], location: near(5) };

describe('R2: competitors are HVAC businesses', () => {
  it('always searches for HVAC contractors', () => {
    expect(RIVAL_CATEGORY_QUERY).toBe('HVAC contractor');
  });

  it.each([
    ['Capital City Heating & Cooling', gc, true],
    ['Columbus Air Conditioning Co', gc, true],
    ['Franklin Air & Conditioning', gc, true],
    ['Westerville HVAC', gc, true],
    ['Delaware Furnace & Heat Pump Pros', gc, true],
    ['Franklin Comfort', { ...gc, primaryTypeDisplayName: { text: 'Air conditioning contractor' } }, true],
    ['Prime Services', { ...gc, websiteUri: 'https://primeheatingandair.example/' }, true],
    ['Buckeye Construction & Remodeling', gc, false],
    ['CloudTech Software Solutions', { ...gc, primaryType: 'software_company', primaryTypeDisplayName: { text: 'Software company' }, types: ['software_company'] }, false],
    ['AirTech Services', gc, false],
    ['Smith Roofing', { ...gc, types: [] }, false],
    ['Comfort Pros', { location: near(5) }, false],
  ])('%s -> relevant: %s', (name, place, expected) => {
    expect(isRelevantRival({ name, ...place }, AUDIT)).toBe(expected);
  });

  it('excludes the prospect itself under another listing, by name or website', () => {
    expect(isRelevantRival({ name: 'Thermo Pros, LLC', ...gc, primaryTypeDisplayName: { text: 'HVAC contractor' } }, AUDIT)).toBe(false);
    expect(isRelevantRival({ name: 'Thermo Pros Heating', ...gc, websiteUri: 'https://www.thermopros.example/contact' }, AUDIT)).toBe(false);
    expect(businessNameKey('J&J Heating & Air, Inc.')).toBe(businessNameKey('J and J Heating and Air'));
  });

  it('HVAC evidence never comes from "Air" or "Tech" alone', () => {
    expect(hasHvacEvidence({ name: 'AirTech Services' })).toBe(false);
    expect(hasHvacEvidence({ name: 'Air Pros Electric' })).toBe(false);
    expect(hasHvacEvidence({ name: 'Bobâ€™s Heating & Air' })).toBe(true);
  });

  const search = async (places: unknown[]) => {
    let body: Record<string, unknown> = {};
    const svc = createPlacesService({
      apiKey: 'k-test',
      fetchImpl: async (_u, init) => {
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ places }), { status: 200 });
      },
    });
    const res = await svc.searchLocalRivals!({ city: 'Columbus', zip: '43215', excludePlaceId: 'ChIJThermoPros01', location: HOME, categoryQuery: RIVAL_CATEGORY_QUERY, ownWebsite: AUDIT.ownWebsite, ownName: 'Thermo Pros' });
    return { body, rivals: res.status === 'ok' ? res.rivals.map((r) => r.name) : res.status };
  };
  const p = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id: `ChIJ${id.padEnd(12, '0')}`, displayName: { text: name }, rating: 4.7, userRatingCount: 150, ...gc, ...extra });

  it('keeps at most three relevant competitors, nearest area first, and drops the rest', async () => {
    const { body, rivals } = await search([
      p('ThermoPros02', 'Thermo Pros', { websiteUri: 'https://thermopros.example/' }),
      p('Buckeye', 'Buckeye Construction & Remodeling'),
      p('CloudTech', 'CloudTech Software Solutions', { primaryType: 'software_company', types: ['software_company'] }),
      p('AirTech', 'AirTech Services'),
      p('Farther', 'Columbus Air Conditioning Co', { location: near(30) }),
      p('Capital', 'Capital City Heating & Cooling', { location: near(6) }),
      p('Closed', 'Dublin Heating', { businessStatus: 'CLOSED_PERMANENTLY' }),
      p('TooFar', 'Delaware Furnace Pros', { location: near(70) }),
      p('Franklin', 'Franklin Comfort', { primaryTypeDisplayName: { text: 'Air conditioning contractor' }, location: near(10) }),
      p('Wville', 'Westerville HVAC', { location: near(12) }),
    ]);
    expect(body.textQuery).toBe('HVAC contractor in Columbus 43215');
    expect(rivals).toEqual(['Capital City Heating & Cooling', 'Franklin Comfort', 'Westerville HVAC']);
  });

  it('returns no competitor rather than an unrelated business', async () => {
    const { rivals } = await search([p('Buckeye', 'Buckeye Construction & Remodeling'), p('AirTech', 'AirTech Services'), p('CloudTech', 'CloudTech Software Solutions')]);
    expect(rivals).toEqual([]);
  });

  it('a listing at the prospect\'s own address and suite is not a competitor', async () => {
    const svc = createPlacesService({ apiKey: 'k', fetchImpl: async () => new Response(JSON.stringify({ places: [p('SameAddr', 'Heating & Cooling Inc', { formattedAddress: '20 S 3rd St Suite 210, Columbus, OH 43215, USA' }), p('Other', 'DRS Heating & Cooling', { formattedAddress: '960 E 5th Ave, Columbus, OH 43201, USA' })] }), { status: 200 }) });
    const res = await svc.searchLocalRivals!({ city: 'Columbus', excludePlaceId: 'ChIJDorMar000001', location: HOME, categoryQuery: RIVAL_CATEGORY_QUERY, ownAddress: '20 S 3rd St Ste 210, Columbus, OH 43215, USA' });
    expect(res.status === 'ok' && res.rivals.map((r) => r.name)).toEqual(['DRS Heating & Cooling']);
  });

  it('prefers established competitors (10+ reviews) over listings with a handful', async () => {
    const { rivals } = await search([p('Tiny1', 'Premier Denver HVAC Pros', { userRatingCount: 3 }), p('Big1', 'Major Heating', { userRatingCount: 517 }), p('Big2', 'B&B Heating', { userRatingCount: 1453 }), p('Big3', 'Denver Air Conditioning Co', { userRatingCount: 40 })]);
    expect(rivals).toEqual(['Major Heating', 'B&B Heating', 'Denver Air Conditioning Co']);
    expect((await search([p('Tiny1', 'Premier Denver HVAC Pros', { userRatingCount: 3 })])).rivals).toEqual(['Premier Denver HVAC Pros']);
  });

  it('uses a farther HVAC competitor when no nearby one exists', async () => {
    const { rivals } = await search([p('Farther', 'Columbus Air Conditioning Co', { location: near(30) })]);
    expect(rivals).toEqual(['Columbus Air Conditioning Co']);
  });
});

// ------------------------------------------------------------------------------------------ R3
describe('R3: only real place names become service areas', () => {
  // The junk values come from the live review (3 audits and a sample of 40 HVAC websites).
  it.each([
    ['Proudly serving Columbus and Beyond. We are a family-owned company.', []],
    ['Service Areas Tulsa, OK View All About Us', []],
    ['Areas we serve: Columbus, OH Company About', []],
    ['Proudly serving our COMMUNITY Bob, Dana Townsend', []],
    ['Service Areas: Columbus, These Areas Bexley', []],
    ['Serving OKC, Tulsa', []],
    ['Service areas: Awards, Recognition Reviews, Testimonials Careers Contact', []],
    ['Areas We Serve\nHomes\nBusinesses Columbus', []],
    ['We are serving customers well, and quickly.', []],
    ['Service Areas\nColumbus, OH\nDublin, OH\nPowell, OH\nWesterville, OH\nWorthington, OH\nAnd More\nThe Surrounding Areas', ['Columbus', 'Dublin', 'Powell', 'Westerville', 'Worthington']],
    ['Serving Central Ohio\nColumbus, OH\nDublin, OH\nGrove City, OH\nHilliard, OH', ['Columbus', 'Dublin', 'Grove City', 'Hilliard']],
    ['Service Areas: Tulsa, Broken Arrow, Jenks, Coweta, Sapulpa, Catoosa, OK Call', ['Tulsa', 'Broken Arrow', 'Jenks', 'Coweta', 'Sapulpa', 'Catoosa']],
    ['Serving Tulsa, Broken Arrow, Bixby, Jenks, Owasso, Sand Springs, Sapulpa, Glenpool, Dowd Heat & Air Shop', ['Tulsa', 'Broken Arrow', 'Bixby', 'Jenks', 'Owasso', 'Sand Springs', 'Sapulpa', 'Glenpool']],
    ['SERVICE AREAS: TULSA, BROKEN ARROW, JENKS, OWASSO, BIXBY, SAPULPA', ['Tulsa', 'Broken Arrow', 'Jenks', 'Owasso', 'Bixby', 'Sapulpa']],
    ['Serving Greater Tulsa, Broken Arrow, Bixby and Glenpool.', ['Broken Arrow', 'Bixby', 'Glenpool']],
    ['Service Area: Creek County, OK Osage County, OK Rogers County, OK About Us', ['Creek County', 'Osage County', 'Rogers County']],
    ['Service areas: Columbus, Dublin and Westerville. Free estimates.', ['Columbus', 'Dublin', 'Westerville']],
    ['Proudly serving St. Louis & Ladue since 1990', ['St. Louis', 'Ladue']],
    ['Serving Mountain View, South Bend and Oklahoma City.', ['Mountain View', 'South Bend', 'Oklahoma City']],
    ['Serving Phoenix, Scottsdale, Mesa, Tempe & Chandler', ['Phoenix', 'Scottsdale', 'Mesa', 'Tempe', 'Chandler']],
    ['Serving the following areas: McKinney, DeSoto, Frisco', ['McKinney', 'DeSoto', 'Frisco']],
    ['Serving Columbus and Dublin. Call today.', ['Columbus', 'Dublin']],
    // Found in the live validation run (HVAC-LIVE-AUDIT-VALIDATION.md).
    ['Serving Dallas, Tarrant, Denton & Collin Counties since 1975', []],
    ['Serving St. Louis & Nashville\nImproving homes since 1914', ['St. Louis', 'Nashville']],
    ['Areas we serve\nWesterville\nWhitehall\nWorthington\nCopyright Â© 2025 The Heating and Cooling Pro', ['Westerville', 'Whitehall', 'Worthington']],
    ['Service areas: Brookside, Midtown, South Tulsa, North & South Bixby', ['Brookside', 'Midtown', 'South Tulsa']],
  ])('%j -> %j', (text, expected) => {
    expect(listedAreas(text)).toEqual(expected);
  });

  it.each([['US-OH', 'skip'], ['US-AZ', 'skip'], ['OH', 'skip'], ['Ohio', 'skip'], ['Central Ohio', 'skip'], ['Greater Tulsa', 'skip'], ['OH Dublin', 'place'], ['OH View All', 'stop'], ['Beyond We', 'stop'], ['Kansas City', 'place'], ['Virginia Beach', 'place']])('%s is %s', (raw, kind) => {
    expect(classifyArea(raw).kind).toBe(kind);
  });

  it.each([
    ['/locations/highlands-ranch/', 'Highlands Ranch'],
    ['/location/mesa-arizona/air-conditioning/', 'Mesa'],
    ['/service-areas/dublin-oh/', 'Dublin'],
    ['/service-area/st-louis-mo/', 'St. Louis'],
    ['/locations/oklahoma-city/', 'Oklahoma City'],
    ['/locations/west-virginia/', null],
    ['/locations/hvac-services/', null],
    ['/locations/', null],
    ['/service-area/edwardsville-office', 'Edwardsville'], // Hoffmann Brothers, live
    ['/service-areas/mcadenville/', 'McAdenville'], // Horne, live
  ])('location page %s names the area %s', (path, expected) => {
    expect(areaFromLocationPath(path)).toBe(expected);
  });

  it('areas come from location page addresses too, matched anywhere in the address', async () => {
    const urlset = (...paths: string[]) => ({ body: `<?xml version="1.0"?><urlset>${paths.map((x) => `<url><loc>https://northside.example${x}</loc></url>`).join('')}</urlset>`, headers: { 'content-type': 'application/xml' } });
    const c = await crawlWebsite(SITE, { fetcher: fakeFetcher({ ...healthySiteRoutes(), 'https://northside.example/sitemap.xml': urlset('/', '/contact/', '/services/', '/location/mesa-arizona/air-conditioning/', '/locations/highlands-ranch/') }).fetcher, sleep: noSleep });
    const p = buildWebsiteProfile(c, { collectedAt: AT });
    expect(p.serviceAreas).toEqual(expect.arrayContaining(['Mesa', 'Highlands Ranch']));
    expect(p.areasWithPage).toEqual(expect.arrayContaining(['Mesa', 'Highlands Ranch']));
    expect(coverageChecks(p).F16?.finding).not.toMatch(/No separate page was found for[^.]*(Mesa|Highlands Ranch)/);
  });

  it('F16 wording: what we found, with correct grammar', () => {
    const f16 = coverageChecks(profile({ serviceAreas: ['Columbus', 'Dublin', 'Hilliard'], areasWithPage: ['Dublin', 'Hilliard'] })).F16!;
    expect(f16.finding).toBe('We found 3 service areas named on your website, and 2 of them have their own page. No separate page was found for Columbus.');
  });

  it('structured data codes such as "US-OH" are not service areas', () => {
    const ld = JSON.stringify({ '@type': 'HVACBusiness', areaServed: ['Columbus, OH', 'Dublin', 'US-OH', { '@type': 'City', name: 'Westerville' }, 'Ohio'] });
    const page = analyzePage({ url: 'https://northside.example/', statusCode: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(`<html><head><script type="application/ld+json">${ld}</script></head><body><p>Hello</p></body></html>`) });
    expect(page.areasServed).toEqual(['Columbus', 'Dublin', 'Westerville']);
  });

  it('menus and page headers are not read for service areas; the footer is', () => {
    const body = `<html><body>
      <header><p>Serving Columbus, Dublin and Powell</p></header>
      <nav><ul><li>Service Areas</li><li><a href="/a">Hilliard, OH</a></li><li><a href="/b">Grove City, OH</a></li><li><a href="/c">View All</a></li></ul></nav>
      <main><h1>AC repair</h1><p>We fix air conditioners.</p></main>
      <footer><h4>Areas we serve</h4><ul><li>Westerville</li><li>Worthington</li><li>Gahanna</li></ul><p>Call today</p></footer>
    </body></html>`;
    const page = analyzePage({ url: 'https://northside.example/', statusCode: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(body) });
    expect(page.areasServed).toEqual(['Westerville', 'Worthington', 'Gahanna']);
  });

  it('F16 is Not Checked when a site names no verifiable areas, and the title invents none', () => {
    const p = profile({ serviceAreas: [], areasWithPage: [] });
    expect(coverageChecks(p).F16).toBeNull();
    const r = build({ profile: p, rows: [...websiteRows().filter((x) => x.check_id !== 'F16'), ...googleRows()] });
    expect(find(r, 'F16')!.status).toBe('not_checked');
    expect(JSON.stringify(r)).not.toMatch(/starting with/);
  });

  it('with clean areas the opportunity names real towns only', () => {
    const r = build({ profile: profile({ serviceAreas: ['Columbus', 'Dublin', 'Westerville'], areasWithPage: ['Dublin'] }) });
    const title = r.opportunities.find((o) => o.theme === 'location_pages')?.title ?? r.actionPlan.find((a) => a.relatedFindings.includes('F16'))?.title;
    if (title) expect(title).toBe('Add location pages, starting with Columbus and Westerville');
  });
});

// ------------------------------------------------------------------------------------------ R4
/** A fetcher whose homepage answers fail the first `fails` times, with the given failure. */
function flakyHome(fails: number, failure: { error?: string; status?: number }) {
  const base = fakeFetcher(healthySiteRoutes());
  let homeCalls = 0;
  const timeouts: number[] = [];
  const fetcher: Fetcher = async (url, o) => {
    if (url === SITE) {
      homeCalls += 1;
      timeouts.push(o.timeoutMs ?? 0);
      if (homeCalls <= fails) {
        if (failure.error) throw new Error(failure.error);
        return { url, statusCode: failure.status!, headers: { 'content-type': 'text/html' }, body: Buffer.alloc(0) };
      }
    }
    return base.fetcher(url, o);
  };
  return { fetcher, homeCalls: () => homeCalls, timeouts };
}
const noSleep = async () => {};

describe('R4: one slow homepage does not decide the score', () => {
  it('homepage loads on the first attempt: no retry', async () => {
    const f = flakyHome(0, {});
    const c = await crawlWebsite(SITE, { fetcher: f.fetcher, sleep: noSleep });
    expect(c.homepageFailure).toBeNull();
    expect(c.homepageAttempts).toBe(1);
    expect(f.timeouts[0]).toBe(10_000);
  });

  it.each([
    ['a timeout', { error: 'Request timed out after 10000ms' }],
    ['a network error', { error: 'socket hang up' }],
    ['HTTP 503', { status: 503 }],
    ['HTTP 502', { status: 502 }],
  ])('homepage succeeds on the retry after %s, with a longer time limit and one page record', async (_n, failure) => {
    const f = flakyHome(1, failure);
    const c = await crawlWebsite(SITE, { fetcher: f.fetcher, sleep: noSleep });
    expect(c.homepageFailure).toBeNull();
    expect(c.homepageAttempts).toBe(2);
    expect(f.timeouts[1]).toBe(HOMEPAGE_RETRY_TIMEOUT_MS);
    expect(c.pages.filter((pg) => pg.url === SITE)).toHaveLength(1);
    expect(buildWebsiteProfile(c, { collectedAt: AT }).readable).toBe(true);
  });

  it('homepage fails twice: reported once as unreadable', async () => {
    const f = flakyHome(2, { error: 'Request timed out after 10000ms' });
    const c = await crawlWebsite(SITE, { fetcher: f.fetcher, sleep: noSleep });
    expect(c.homepageFailure).toEqual({ kind: 'timeout' });
    expect(f.homeCalls()).toBe(2);
    expect(c.pages).toHaveLength(0);
  });

  it.each([[403], [404]])('HTTP %s is a refusal or a missing page, not retried', async (status) => {
    const f = flakyHome(5, { status });
    const c = await crawlWebsite(SITE, { fetcher: f.fetcher, sleep: noSleep });
    expect(f.homeCalls()).toBe(1);
    expect(c.homepageFailure?.statusCode).toBe(status);
  });

  it('no retry when the crawl budget is nearly spent', async () => {
    let t = 0;
    const f = flakyHome(1, { error: 'Request timed out' });
    const c = await crawlWebsite(SITE, { fetcher: async (u, o) => { if (u === SITE) t += 42_000; return f.fetcher(u, o); }, now: () => t, sleep: noSleep });
    expect(f.homeCalls()).toBe(1);
    expect(c.homepageFailure).toEqual({ kind: 'timeout' });
  });

  it('a page failing after the homepage keeps the rest of the website evidence', async () => {
    const routes = { ...healthySiteRoutes(), 'https://northside.example/services/': { error: 'Request timed out' } };
    const c = await crawlWebsite(SITE, { fetcher: fakeFetcher(routes).fetcher, sleep: noSleep });
    expect(c.homepageFailure).toBeNull();
    expect(c.pages.length).toBeGreaterThan(1);
    expect(c.pageFailures).toEqual(expect.arrayContaining([expect.objectContaining({ url: 'https://northside.example/services/', kind: 'timeout' })]));
  });

  // The live J&J Heating & Air audit: 4.9 stars from 147 reviews, homepage timed out once.
  // Before the fix: overall 27/100 from 3 Google checks.
  it('J&J Heating & Air: Google succeeds, website fails -> Not Scored with the reason', () => {
    const r = build({
      audit: { businessName: 'J&J Heating & Air', city: 'Tulsa', rating: 4.9, reviewCount: 147, googleCategory: null },
      profile: unread('timeout'),
      rows: [row('F08', 0.35, 'api'), row('F09', 4.9, 'api')],
    });
    expect(r.scores.overall.score).toBeNull();
    expect(r.scores.overall.notScoredReason).toMatch(/website could not be checked/);
    expect(r.scores.website).toMatchObject({ score: null, completed: 0, limitedData: true });
    expect(r.scores.localSearch.score).toBeNull();
    expect(r.scores.localSearch.notScoredReason).toBe(`Only 2 of these checks could be completed. A fair score needs at least ${MIN_CATEGORY_CHECKS}.`);
    // The facts that were collected are still reported, without points for anything unseen.
    expect(find(r, 'F09')!.status).toBe('good');
    for (const f of r.findings.filter((x) => x.category === 'website_conversion' && x.scored)) expect(f.status).toBe('not_checked');
  });

  it('website succeeds but Google data is unavailable -> website scored, overall Not Scored', () => {
    const r = build({ audit: NO_GOOGLE, rows: websiteRows(), rivals: [] });
    expect(r.scores.website.score).not.toBeNull();
    expect(r.scores.overall.score).toBeNull();
    expect(r.scores.overall.notScoredReason).toMatch(/Google/);
  });

  it('the owner saying "no Google profile yet" is Google evidence', () => {
    const r = build({ audit: { ...NO_GOOGLE, noGbp: true }, rows: websiteRows(), rivals: [] });
    expect(find(r, 'F01')!.status).toBe('needs_attention');
    expect(r.scores.overall.notScoredReason ?? '').not.toMatch(/no Google Business Profile data/);
  });

  it('very limited completed checks -> Not Scored, never a number', () => {
    const r = build({ rows: [...websiteRows().slice(0, 5), row('F09', 4.6, 'api')], rivals: [] });
    expect(r.scores.overall.completed).toBeLessThan(MIN_OVERALL_CHECKS);
    expect(r.scores.overall.score).toBeNull();
    expect(r.scores.overall.notScoredReason).not.toBeNull();
  });

  it('a partial crawl with enough checks on both sides is scored', () => {
    const r = build();
    expect(r.scores.overall.completed).toBeGreaterThanOrEqual(MIN_OVERALL_CHECKS);
    expect(r.scores.overall.score).not.toBeNull();
    expect(r.scores.overall.notScoredReason).toBeNull();
  });

  it('all external integrations fail -> no scores and no claims', () => {
    const r = build({ audit: NO_GOOGLE, profile: unread('blocked'), rows: [], rivals: [] });
    for (const s of Object.values(r.scores)) {
      expect(s.score).toBeNull();
      expect(s.notScoredReason).toBeTruthy();
    }
    expect(r.opportunities).toEqual([]);
  });

  it('the PDF shows "Not Scored" and the reason', async () => {
    const report = build({ profile: unread('timeout'), rows: [row('F08', 0.35, 'api'), row('F09', 4.9, 'api')] });
    const { text } = readPdf(await renderGrowthPdf(report, BRANDING));
    expect(text).toContain('Not Scored');
    expect(text).toContain('your website could not be checked fully');
    expect(text).not.toMatch(/\b27\s*\/\s*100\b/);
  });
});

// -------------------------------------------------------------------- R8 (found in live validation)
describe('F28: only real articles, guides and FAQs count', () => {
  const page = (path: string, h1: string, h2s = 0) =>
    analyzePage({ url: `https://northside.example${path}`, statusCode: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(`<html><head><title>${h1}</title></head><body><h1>${h1}</h1>${'<h2>Section</h2>'.repeat(h2s)}<p>${'Furnace and air conditioner service for homes in Columbus. '.repeat(60)}</p></body></html>`) });
  const measure = (pages: ReturnType<typeof page>[]) =>
    measureWebsite({ startUrl: SITE, homepageUrl: SITE, homepageRedirected: false, homepageFailure: null, pages: [page('/', 'Northside Heating'), ...pages], pageFailures: [], robotsTxt: null, robotsSkipped: 0, robotsError: null, sitemapFound: true, faviconFound: true, links: { uniqueInternal: 5, checked: 5, broken: [], complete: true }, budgetExhausted: false }, { businessType: 'HVAC' }).values.F28;

  it('long service pages with subheadings are not articles', () => {
    expect(measure([page('/ac-repair/', 'AC Repair', 4), page('/furnace-installation/', 'Furnace Installation', 5)])).toBeUndefined();
  });
  it('blog posts and FAQ pages count, with the real number', () => {
    const f28 = measure([page('/blog/when-to-replace-your-furnace/', 'When to Replace Your Furnace'), page('/faq/', 'Frequently Asked Questions'), page('/ac-repair/', 'AC Repair', 4)])!;
    expect(f28.input).toBe('Pass');
    expect(f28.evidence).toMatchObject({ count: 2 });
  });
  it('the report says what was counted', () => {
    const r = build({ rows: [...websiteRows(), ...googleRows(), row('F28', 'Pass', 'crawler', 'x', { pages: ['a', 'b'], count: 7 })] });
    expect(find(r, 'F28')!.finding).toBe('Among the pages we checked, 7 are articles, guides or FAQ pages.');
  });
});

// ------------------------------------------------------- viewport (found in live validation)
describe('mobile viewport: initial-scale without width=device-width is mobile-ready', () => {
  // The exact tag on J&J Heating & Air's homepage, which the report wrongly called "no mobile viewport tag".
  const JJ = 'initial-scale=1, minimum-scale=1, maximum-scale=5, viewport-fit=cover';
  it.each([
    [JJ, true],
    ['width=device-width, initial-scale=1', true],
    ['width=device-width', true],
    ['initial-scale=1.0', true],
    ['width=1024', false],
    ['width=1024, initial-scale=1', false],
    ['initial-scale=0.5', false],
    ['', false],
    [null, false],
  ])('%s -> %s', (tag, ok) => expect(isMobileViewport(tag)).toBe(ok));

  const home = (viewport: string | null) =>
    analyzePage({ url: SITE, statusCode: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(`<html><head><title>Northside Heating</title>${viewport === null ? '' : `<meta name="viewport" content="${viewport}">`}</head><body><h1>Northside Heating</h1><p>Furnace repair.</p></body></html>`) });
  const crawl = (viewport: string | null) => ({ startUrl: SITE, homepageUrl: SITE, homepageRedirected: false, homepageFailure: null, pages: [home(viewport)], pageFailures: [], robotsTxt: null, robotsSkipped: 0, robotsError: null, sitemapFound: true, faviconFound: true, links: { uniqueInternal: 1, checked: 1, broken: [], complete: true }, budgetExhausted: false });

  it("J&J's tag passes T16 and counts as mobile-ready", () => {
    const m = measureWebsite(crawl(JJ), { businessType: 'HVAC' });
    expect(m.technical.find((t) => t.id === 'T16')!.status).toBe('Pass');
    expect(buildWebsiteProfile(crawl(JJ), { collectedAt: new Date() }).mobileReady).toBe(true);
  });
  it('a missing tag is still reported as missing', () => {
    expect(measureWebsite(crawl(null), { businessType: 'HVAC' }).technical.find((t) => t.id === 'T16')!.status).toBe('Fail');
    expect(buildWebsiteProfile(crawl(null), { collectedAt: new Date() }).mobileReady).toBe(false);
  });
});

// ---------------------------------------------- wording found in live validation
describe('report wording matches the evidence', () => {
  it('a competitor with no website on Google is not described as unreadable', () => {
    const self = { name: 'Us', website: null, address: null, rating: 4.6, reviewCount: 120, onGoogle: true, site: siteFacts(profile()) };
    const c = buildComparison({ self, rivals: [rival(), rival({ name: 'Columbus Heating And Cooling Pros', website: null }, null), rival({ name: 'Logic Heating & Air' }, null)] });
    expect(c.limitation).toContain('Google lists no website for Columbus Heating And Cooling Pros');
    expect(c.limitation).toContain('We could not read the website of Logic Heating & Air');
    expect(c.limitation).not.toContain('could not read the website of Columbus Heating And Cooling Pros');
  });
  it('"1 of 2 services has its own page", not "have their"', () => {
    const p = profile({}, { ac_repair: 'mentioned', hvac_installation: 'not_found', emergency_hvac: 'not_found', heating_cooling: 'dedicated_page', ac_maintenance: 'not_found', commercial_hvac: 'not_found' });
    expect(coverageChecks(p).F15!.finding).toMatch(/^1 of 2 HVAC services mentioned on your website has its own page\./);
  });
  it("Cloudflare's email-protection link is not reported as broken", async () => {
    const routes = healthySiteRoutes();
    routes[SITE] = { ...routes[SITE], body: routes[SITE].body!.replace('</body>', '<a href="/cdn-cgi/l/email-protection#abc">Email us</a></body>') };
    const c = await crawlWebsite(SITE, { fetcher: fakeFetcher(routes).fetcher, sleep: async () => {} });
    expect(c.links.broken.some((u) => u.includes('/cdn-cgi/'))).toBe(false);
    expect(c.links.broken).toContain('https://northside.example/missing-page/');
  });
  it('a location-page count at the stored cap is reported as "at least", never as an exact tie', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `https://northside.example/locations/town-${i}/`);
    const self = { name: 'Us', website: null, address: null, rating: 4.6, reviewCount: 120, onGoogle: true, site: siteFacts(profile({ locationPages: many(50) })) };
    const c = buildComparison({ self, rivals: [rival({}, profile({ url: 'https://rival.example/', locationPages: many(50) })), rival({ name: 'Small Air' }, profile({ url: 'https://small.example/', locationPages: many(12) }))] });
    const row = c.rows.find((r) => r.key === 'location_pages')!;
    expect(row).toMatchObject({ self: '50+', competitors: ['50+', '12'], outcome: 'level' });
    const r = build({ profile: profile({ locationPages: many(50) }), rows: [...websiteRows(), ...googleRows()] });
    expect(find(r, 'location_pages')!.finding).toBe('We found at least 50 pages for a specific city or service area.');
  });
  it("a service page named by its folder counts: Applewood's /air-conditioning/repairs/", async () => {
    const urlset = (...paths: string[]) => ({ body: `<?xml version="1.0"?><urlset>${paths.map((x) => `<url><loc>https://northside.example${x}</loc></url>`).join('')}</urlset>`, headers: { 'content-type': 'application/xml' } });
    const run = async (...paths: string[]) => buildWebsiteProfile(await crawlWebsite(SITE, { fetcher: fakeFetcher({ ...healthySiteRoutes(), 'https://northside.example/sitemap.xml': urlset('/', '/contact/', ...paths) }).fetcher, sleep: async () => {} }), { collectedAt: AT });
    const ac = (p: Awaited<ReturnType<typeof run>>) => p.services.find((x) => x.key === 'ac_repair')!;
    expect(ac(await run('/air-conditioning/repairs/'))).toMatchObject({ status: 'dedicated_page', url: 'https://northside.example/air-conditioning/repairs/' });
    // A blog post about AC repair is not a service page.
    expect(ac(await run('/blog/air-conditioning/repairs/')).status).not.toBe('dedicated_page');
  });
  const indexing = (over: { robots?: 'found' | 'missing' | null; sitemapFound?: boolean | null; canonical?: boolean }) => {
    const robots = over.robots === undefined ? 'found' : over.robots;
    const home = analyzePage({ url: SITE, statusCode: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(`<html><head><title>Northside Heating</title>${over.canonical === false ? '' : `<link rel="canonical" href="${SITE}">`}</head><body><h1>Northside Heating</h1></body></html>`) });
    return measureWebsite({ startUrl: SITE, homepageUrl: SITE, homepageRedirected: false, homepageFailure: null, pages: [home], pageFailures: [], robotsTxt: robots === null ? null : { found: robots === 'found', sitemaps: [] }, robotsSkipped: 0, robotsError: null, sitemapFound: over.sitemapFound === undefined ? true : over.sitemapFound, faviconFound: true, links: { uniqueInternal: 1, checked: 1, broken: [], complete: true }, budgetExhausted: false }, { businessType: 'HVAC' }).values.F23;
  };
  it('F23: a sitemap that was never checked is not reported as missing (theheatingandcoolingpro.com, live)', () => {
    const f23 = indexing({ sitemapFound: null, canonical: false })!;
    expect(f23.input).toBe('Partial');
    expect(f23.finding).toContain('sitemap: not checked');
    expect(f23.evidence).toMatchObject({ hasSitemap: null, hasCanonical: false });
    const r = build({ rows: [...websiteRows().filter((x) => x.check_id !== 'F23'), ...googleRows(), row('F23', 'Partial', 'crawler', f23.finding, f23.evidence as Record<string, unknown>)] });
    expect(find(r, 'F23')!.finding).toBe('We could not find a main-address tag on the homepage.');
  });
  it('F23 is Not Checked when the only open question is a signal we could not check', () => {
    expect(indexing({ sitemapFound: null })).toBeUndefined();
    expect(indexing({ robots: null })).toBeUndefined();
    expect(indexing({ sitemapFound: false })!.finding).toContain('sitemap: missing');
    expect(indexing({})!.input).toBe('Pass');
  });
  it("an embedded review widget counts as reviews shown (Horne's Trustindex widget, live)", () => {
    const page = (extra: string) => analyzePage({ url: SITE, statusCode: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(`<html><head><title>Northside Heating</title></head><body><h1>Northside Heating</h1><p>Licensed and insured HVAC contractor. ${'Furnace and air conditioner service for homes in Columbus. '.repeat(10)}</p>${extra}</body></html>`) });
    const crawlOf = (extra: string) => ({ startUrl: SITE, homepageUrl: SITE, homepageRedirected: false, homepageFailure: null, pages: [page(extra)], pageFailures: [], robotsTxt: null, robotsSkipped: 0, robotsError: null, sitemapFound: true, faviconFound: true, links: { uniqueInternal: 1, checked: 1, broken: [], complete: true }, budgetExhausted: false });
    const widget = '<script defer async src="https://cdn.trustindex.io/loader.js?d29a4aa337674847fa861d70867"></script>';
    expect(page(widget).reviewWidgets).toEqual(['Trustindex']);
    expect(buildWebsiteProfile(crawlOf(widget), { collectedAt: AT }).trust.reviews).toBe(true);
    expect(measureWebsite(crawlOf(widget), { businessType: 'HVAC' }).values.C10!.finding).toContain('reviews');
    expect(buildWebsiteProfile(crawlOf(''), { collectedAt: AT }).trust.reviews).toBe(false);
  });
  it("a script-driven Book Online button counts (J&J's Housecall Pro widget, live)", () => {
    const html = `<html><head><title>Reviews | J&amp;J Heating &amp; Air</title></head><body><a href="tel:+19185685757">Call Us</a><div data-widget-config="x"><a onclick="HCPWidget.openModal()"><div class="dmWidget button-class"><span class="text">Book Online</span></div></a></div></body></html>`;
    const p = analyzePage({ url: SITE, statusCode: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(html) });
    expect(p.bookingCtas).toBe(1);
    expect(p.bookingProviders).toContain('Housecall Pro');
    const plain = analyzePage({ url: SITE, statusCode: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<html><body><a onclick="go()">Our story</a></body></html>') });
    expect(plain.bookingCtas).toBe(0);
    expect(plain.bookingProviders).toEqual([]);
  });
});
