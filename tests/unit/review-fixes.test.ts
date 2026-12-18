/**
 * Tests for the pre-merge review fixes (instant preview): scoring units and bands, visible
 * text only, absence never scored as Fail for crawler+reviewer checks, narrow text patterns,
 * site-only crawling, robots.txt, public snapshot wording and privacy, token-safe logging.
 * No network: every fetch is a stub.
 */
import { describe, expect, it } from 'vitest';

import { loggablePath } from '../../src/middleware/request-logger';
import { loadCatalogue, loadReportRules, scoreAudit, type CheckInput } from '../../src/hvac-audit/scoring';
import { PAGESPEED_ATTRIBUTION, PRELIMINARY_NOTE, buildSnapshot } from '../../src/services/report-snapshot';
import { safeFetch, type SafeFetchResult } from '../../src/services/safe-fetch.service';
import { analyzePage, visibleText } from '../../src/services/website-audit/analyze';
import { fraction, measureWebsite } from '../../src/services/website-audit/checks';
import { crawlWebsite, siteOrigins } from '../../src/services/website-audit/crawler';
import { isAllowed, parseRobots } from '../../src/services/website-audit/robots';
import { newToken } from '../../src/utils/crypto';
import { HVAC_PAGE, SITE, fakeFetcher, healthySiteRoutes, type FakeRoute } from '../helpers/website-fixtures';
import { parse } from 'node-html-parser';

const catalogue = loadCatalogue();
const rules = loadReportRules();
const statusOf = (id: string, input: CheckInput) => scoreAudit({ values: { [id]: input } }, catalogue, rules).checks.find((c) => c.id === id)!.status;
const inputsOf = (values: Record<string, { input: CheckInput }>) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.input]));

/** A static page with plenty of visible text and none of the Catch signals. */
const PLAIN = (extra = '', head = '') => `<!doctype html><html lang="en"><head><title>Plain HVAC</title><meta name="description" content="d">
<meta name="viewport" content="width=device-width, initial-scale=1">${head}</head><body><main>
<p>${'We fix heating and cooling systems for homes in our town with care and good workmanship. '.repeat(6)}</p>${extra}</main></body></html>`;

const crawlOne = (body: string, more: Record<string, FakeRoute> = {}) =>
  crawlWebsite(SITE, { fetcher: fakeFetcher({ [SITE]: { body }, 'https://northside.example/robots.txt': { status: 404 }, ...more }).fetcher });

describe('F13 uses a fraction (review item 1)', () => {
  it('band edges at the catalogue thresholds 0.6 and 0.9', () => {
    expect(statusOf('F13', 0.59)).toBe('Fail');
    expect(statusOf('F13', 0.6)).toBe('Partial');
    expect(statusOf('F13', 0.89)).toBe('Partial');
    expect(statusOf('F13', 0.9)).toBe('Pass');
  });

  it('the measured input is a fraction, so 1 page in 8 is a Fail (it used to pass as 12.5)', async () => {
    expect(fraction(1, 8)).toBe(0.125);
    expect(fraction(7, 8)).toBe(0.875);
    expect(fraction(0, 0)).toBe(0);
    const routes = healthySiteRoutes();
    const noMeta = (t: string) => HVAC_PAGE(t).replace(/<meta name="description"[^>]*>/, '');
    routes['https://northside.example/services/'] = { body: noMeta('HVAC Services in Columbus') };
    routes['https://northside.example/contact/'] = { body: noMeta('Contact Northside Heating') };
    routes['https://northside.example/book/'] = { body: noMeta('Book HVAC Service') };
    const m = measureWebsite(await crawlWebsite(SITE, { fetcher: fakeFetcher(routes).fetcher }));
    expect(m.values.F13!.input).toBe(0.25);
    expect(statusOf('F13', m.values.F13!.input)).toBe('Fail');
  });
});

describe('other numeric band edges (catalogue unchanged)', () => {
  it('F21 PageSpeed 49/50/89/90', () => {
    expect([49, 50, 89, 90].map((n) => statusOf('F21', n))).toEqual(['Fail', 'Partial', 'Partial', 'Pass']);
  });
  it('F25 broken links 0/1/5/6', () => {
    expect([0, 1, 5, 6].map((n) => statusOf('F25', n))).toEqual(['Pass', 'Partial', 'Partial', 'Fail']);
  });
  it('C06 form length 0/5/6/8/9', () => {
    expect([0, 5, 6, 8, 9].map((n) => statusOf('C06', n))).toEqual(['Fail', 'Pass', 'Partial', 'Partial', 'Fail']);
  });
});

describe('visible text only (review item 2)', () => {
  it('script, JSON-LD, style, noscript and template text is not page text', () => {
    const html = `<html><body><p>Hello <b>there</b></p><script>var s="24/7 emergency service, financing"</script>
      <script type="application/ld+json">{"review":"500 reviews","openingHours":"24/7"}</script>
      <style>.financing{}</style><noscript>Free estimates</noscript><template><p>licensed</p></template><p>Bye</p></body></html>`;
    expect(visibleText(parse(html).querySelector('body')!)).toBe('Hello there Bye');
    const p = analyzePage({ url: SITE, statusCode: 200, headers: {}, body: Buffer.from(html) });
    expect(p.text).toBe('hello there bye');
    expect(p.jsonLdTypes).toEqual([]); // JSON-LD is still parsed separately (no @type here)
  });

  it('JSON-LD types are still read even though their text is excluded', () => {
    const p = analyzePage({ url: SITE, statusCode: 200, headers: {}, body: Buffer.from('<html><head><script type="application/ld+json">{"@type":"HVACBusiness"}</script></head><body>x</body></html>') });
    expect(p.jsonLdTypes).toEqual(['HVACBusiness']);
  });

  it('phrases that appear only in script/JSON-LD do not score C10, C11 or C13', async () => {
    const head = `<script type="application/ld+json">{"@type":"HVACBusiness","description":"Licensed and insured. 500 reviews. Satisfaction guarantee. Free estimates. Financing. Service areas: Columbus. 24/7 emergency service."}</script>
      <script>window.cfg={msg:"24/7 emergency service, free estimates, financing, 4.9 out of 5"}</script>`;
    const m = measureWebsite(await crawlOne(PLAIN('', head)));
    expect(m.values.C10).toBeUndefined();
    expect(m.values.C11).toBeUndefined();
    expect(m.values.C13).toBeUndefined();
  });

  it('a single-page app with an inline script bundle is detected as JavaScript-only', async () => {
    const bundle = `<script>${'function a(){return "lorem ipsum dolor sit amet";}'.repeat(200)}</script>`;
    const shell = `<!doctype html><html><head><title>App</title></head><body><div id="root"></div>${bundle}</body></html>`;
    const m = measureWebsite(await crawlOne(shell));
    expect(m.notices.join(' ')).toMatch(/JavaScript/);
    for (const id of ['F14', 'F24', 'C01', 'C05', 'C06', 'C07', 'C09', 'C10', 'C11', 'C13']) expect(m.values[id], id).toBeUndefined();
  });
});

describe('absence is Not checked for crawler+reviewer checks (review item 3)', () => {
  it('nothing found on a static page: reviewer checks are left out, never Fail', async () => {
    const m = measureWebsite(await crawlOne(PLAIN()));
    const reviewerChecks = catalogue.checks.filter((c) => c.collected_by === 'crawler+reviewer').map((c) => c.id);
    expect(reviewerChecks).toEqual(expect.arrayContaining(['F14', 'C05', 'C06', 'C07', 'C09', 'C10', 'C11', 'C13']));
    for (const id of reviewerChecks) expect(m.values[id], id).toBeUndefined();
    // No measured value of a crawler+reviewer check is ever Fail (or 0 fields).
    for (const [id, v] of Object.entries(m.values)) if (reviewerChecks.includes(id)) expect(v.input).not.toBe('Fail');
    // Crawler-only checks on static HTML can still fail.
    expect(m.values.C01!.input).toBe('Fail');
    expect(m.values.F24!.input).toBe('Fail');
  });

  it('F24 is Not checked when the site is JavaScript-rendered', async () => {
    const shell = '<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
    expect(measureWebsite(await crawlOne(shell)).values.F24).toBeUndefined();
  });

  it('positive evidence is still scored (Pass / Partial)', async () => {
    const m = measureWebsite(await crawlOne(PLAIN('<h1>Welcome</h1><p>We are fully insured.</p><p>Call us today.</p>')));
    expect(inputsOf(m.values)).toMatchObject({ F14: 'Partial', C10: 'Partial', C13: 'Partial' });
  });
});

describe('narrow text patterns (review item 5)', () => {
  it('a "Reviews" menu link, a coupon price and "within 24 hours" are not evidence', async () => {
    const extra = '<nav><a href="/reviews/">Reviews</a><a href="/testimonials/">Testimonials</a></nav><p>$20 off your next tune-up.</p><p>We reply within 24 hours.</p><p>We serve our customers well.</p>';
    const m = measureWebsite(await crawlOne(PLAIN(extra)));
    expect(m.values.C10).toBeUndefined();
    expect(m.values.C11).toBeUndefined();
    expect(m.values.C13).toBeUndefined();
  });

  it('real statements are found', async () => {
    const extra = '<p>Licensed and fully insured. Rated 4.9 out of 5 from 312 Google reviews. 100% satisfaction guarantee.</p><p>Proudly serving Columbus and surrounding areas. Free in-home estimates. Special financing available.</p><p>24/7 emergency repair.</p>';
    const v = inputsOf(measureWebsite(await crawlOne(PLAIN(extra))).values);
    expect(v).toMatchObject({ C10: 'Pass', C11: 'Pass', C13: 'Pass' });
  });
});

describe('F22 interim rule until the owner decides (review item 11)', () => {
  it('both fine -> Pass; both missing -> Fail; exactly one issue -> Not checked', async () => {
    expect(measureWebsite(await crawlOne(PLAIN())).values.F22!.input).toBe('Pass');
    const noViewport = PLAIN().replace(/<meta name="viewport"[^>]*>/, '');
    expect(measureWebsite(await crawlOne(noViewport)).values.F22).toBeUndefined();
    const httpSite = 'http://northside.example/';
    const r = await crawlWebsite(httpSite, { fetcher: fakeFetcher({ [httpSite]: { body: noViewport }, 'http://northside.example/robots.txt': { status: 404 } }).fetcher });
    expect(measureWebsite(r).values.F22!.input).toBe('Fail');
    const r2 = await crawlWebsite(httpSite, { fetcher: fakeFetcher({ [httpSite]: { body: PLAIN() }, 'http://northside.example/robots.txt': { status: 404 } }).fetcher });
    expect(measureWebsite(r2).values.F22).toBeUndefined();
  });
});

describe('site-only crawling (review item 9)', () => {
  it('siteOrigins covers http/https with and without www', () => {
    expect(siteOrigins('https://www.northside.example/x')).toEqual(['https://northside.example', 'https://www.northside.example', 'http://northside.example', 'http://www.northside.example']);
  });

  it('every request is limited to the site origins', async () => {
    const seen: string[][] = [];
    const { fetcher } = fakeFetcher(healthySiteRoutes());
    await crawlWebsite(SITE, { fetcher: (u, o) => (seen.push([...(o.allowedOrigins ?? [])]), fetcher(u, o)) });
    expect(seen.length).toBeGreaterThan(3);
    for (const o of seen) expect(o).toEqual(siteOrigins(SITE));
  });

  it('a homepage that ends up on another domain is not crawled or scored', async () => {
    const r = await crawlWebsite(SITE, { fetcher: fakeFetcher({ [SITE]: { body: PLAIN(), finalUrl: 'https://other-brand.example/' }, 'https://northside.example/robots.txt': { status: 404 } }).fetcher });
    expect(r.homepageFailure?.kind).toBe('off_site');
    expect(r.pages).toEqual([]);
    expect(measureWebsite(r).notices[0]).toMatch(/different website/);
  });

  it('an internal link redirecting off-site is recorded, not analysed as the lead\'s page', async () => {
    const routes = healthySiteRoutes();
    routes['https://northside.example/services/'] = { body: PLAIN(), finalUrl: 'https://franchise.example/services/' };
    const r = await crawlWebsite(SITE, { fetcher: fakeFetcher(routes).fetcher });
    expect(r.pages.map((p) => p.url)).not.toContain('https://franchise.example/services/');
    expect(r.pageFailures).toContainEqual(expect.objectContaining({ url: 'https://northside.example/services/', kind: 'off_site' }));
  });

  it('real safeFetch refuses a redirect to another origin and allows the www variant', async () => {
    const hop = (location: string): SafeFetchResult => ({ url: '', statusCode: 301, headers: { location }, body: Buffer.alloc(0) });
    const ok = (url: URL): SafeFetchResult => ({ url: url.toString(), statusCode: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<html></html>') });
    const deps = (to: string) => ({
      resolveIpv4: async () => ['93.184.216.34'],
      requestOnce: async (url: URL) => (url.hostname === 'northside.example' ? hop(to) : ok(url)),
    });
    await expect(safeFetch(SITE, { allowedOrigins: siteOrigins(SITE) }, deps('https://evil.example/'))).rejects.toThrow(/origin does not match/);
    await expect(safeFetch(SITE, { allowedOrigins: siteOrigins(SITE) }, deps('https://www.northside.example/'))).resolves.toMatchObject({ statusCode: 200 });
  });
});

/** Like the real safeFetch: any non-2xx, non-redirect answer is thrown, not returned. */
function throwingFetcher(routes: Record<string, FakeRoute>) {
  const inner = fakeFetcher(routes);
  const fetcher = async (url: string, o: Parameters<typeof inner.fetcher>[1]) => {
    const r = await inner.fetcher(url, o);
    if (r.statusCode < 200 || r.statusCode >= 300) throw new Error(`Website returned HTTP ${r.statusCode}`);
    return r;
  };
  return { fetcher, calls: inner.calls };
}

describe('real safeFetch error shape: HTTP errors are thrown (found in the local rehearsal)', () => {
  it('a 404 internal link still counts as broken and a 404 robots.txt means no rules', async () => {
    const routes = healthySiteRoutes();
    routes['https://northside.example/robots.txt'] = { status: 404, body: 'nope' };
    const r = await crawlWebsite(SITE, { fetcher: throwingFetcher(routes).fetcher });
    expect(r.homepageFailure).toBeNull();
    expect(r.robotsTxt).toEqual({ found: false, sitemaps: [] });
    expect(r.links.broken).toEqual(['https://northside.example/missing-page/']);
    expect(r.links.complete).toBe(true);
    expect(measureWebsite(r).values.F25!.input).toBe(1);
  });

  it('a 403 homepage is reported as blocked; a 503 robots.txt as unreachable', async () => {
    const blocked = await crawlWebsite(SITE, { fetcher: throwingFetcher({ [SITE]: { status: 403 }, 'https://northside.example/robots.txt': { status: 404 } }).fetcher });
    expect(blocked.homepageFailure).toEqual({ kind: 'blocked', statusCode: 403 });
    const down = await crawlWebsite(SITE, { fetcher: throwingFetcher({ [SITE]: { body: PLAIN() }, 'https://northside.example/robots.txt': { status: 503 } }).fetcher });
    expect(down.homepageFailure?.kind).toBe('robots_unreachable');
  });
});

describe('robots.txt (review item 9)', () => {
  it('parser: own group beats *, longest match wins, Allow wins ties, wildcards and $', () => {
    const p = parseRobots(['User-agent: *', 'Disallow: /', '', 'User-agent: Rytsense-HVAC-Audit', 'Disallow: /private', 'Allow: /private/ok', 'Disallow: /*.pdf$', 'Sitemap: https://n.example/s.xml'].join('\n'));
    expect(isAllowed(p, 'https://n.example/')).toBe(true);
    expect(isAllowed(p, 'https://n.example/private/x')).toBe(false);
    expect(isAllowed(p, 'https://n.example/private/ok/1')).toBe(true);
    expect(isAllowed(p, 'https://n.example/a/b.pdf')).toBe(false);
    expect(isAllowed(p, 'https://n.example/a/b.pdf?x')).toBe(true);
    expect(p.sitemaps).toEqual(['https://n.example/s.xml']);
    const star = parseRobots('User-agent: *\nDisallow: /contact\nAllow: /contact\n');
    expect(isAllowed(star, 'https://n.example/contact')).toBe(true);
    expect(isAllowed(parseRobots('User-agent: *\nDisallow:\n'), 'https://n.example/x')).toBe(true);
  });

  it('disallowed pages are not fetched, and the broken-link count is marked incomplete', async () => {
    const routes = healthySiteRoutes();
    routes['https://northside.example/robots.txt'] = { body: 'User-agent: *\nDisallow: /contact/\nDisallow: /missing-page/', headers: { 'content-type': 'text/plain' } };
    const { fetcher, calls } = fakeFetcher(routes);
    const r = await crawlWebsite(SITE, { fetcher });
    expect(calls[0]).toBe('https://northside.example/robots.txt');
    expect(calls).not.toContain('https://northside.example/contact/');
    expect(calls).not.toContain('https://northside.example/missing-page/');
    expect(r.robotsSkipped).toBe(2);
    expect(r.links.complete).toBe(false);
    expect(measureWebsite(r).values.F25).toBeUndefined();
    expect(measureWebsite(r).notices.join(' ')).toMatch(/robots\.txt/);
  });

  it('Disallow: / stops before the homepage; an unreachable robots.txt (5xx) is treated as disallow all', async () => {
    for (const [route, kind, robotsCalls] of [
      [{ body: 'User-agent: *\nDisallow: /', headers: { 'content-type': 'text/plain' } }, 'robots_disallowed', 1],
      [{ status: 503, body: 'down' }, 'robots_unreachable', 1],
      [{ error: 'Website request timed out' }, 'robots_unreachable', 2], // one retry
    ] as [FakeRoute, string, number][]) {
      const routes = healthySiteRoutes();
      routes['https://northside.example/robots.txt'] = route;
      const { fetcher, calls } = fakeFetcher(routes);
      const r = await crawlWebsite(SITE, { fetcher });
      expect(r.homepageFailure?.kind, kind).toBe(kind);
      expect(calls).toEqual(Array(robotsCalls).fill('https://northside.example/robots.txt'));
      expect(measureWebsite(r).values).toEqual({});
    }
  });

  it('a single transient robots.txt timeout is retried once before giving up', async () => {
    const routes = healthySiteRoutes();
    let n = 0;
    const { fetcher } = fakeFetcher(routes);
    const flaky = async (u: string, o: Parameters<typeof fetcher>[1]) => {
      if (u.endsWith('/robots.txt') && n++ === 0) throw new Error('DNS lookup timed out');
      return fetcher(u, o);
    };
    const r = await crawlWebsite(SITE, { fetcher: flaky });
    expect(n).toBe(2);
    expect(r.homepageFailure).toBeNull();
    expect(r.robotsTxt?.found).toBe(true);
  });

  it('no robots.txt (404) means no rules', async () => {
    const r = await crawlOne(PLAIN());
    expect(r.homepageFailure).toBeNull();
    expect(r.robotsTxt).toEqual({ found: false, sitemaps: [] });
  });
});

describe('public snapshot (review item 6)', () => {
  const snapFor = async (withF21: boolean) => {
    const m = measureWebsite(await crawlWebsite(SITE, { fetcher: fakeFetcher(healthySiteRoutes()).fetcher }));
    const measured = { ...m.values, ...(withF21 ? { F21: { input: 72, finding: 'Mobile speed score: 72/100.', evidence: {} } } : {}) };
    const s = scoreAudit({ values: inputsOf(measured) }, catalogue, rules);
    return buildSnapshot({ score: s, catalogue, measured, technical: m.technical, notices: m.notices, website: SITE, generatedAt: new Date('2026-12-17T10:00:00Z'), expiresAt: new Date('2027-01-16T10:00:00Z') });
  };

  it('is marked Provisional and never shows internal IDs (F##, C## or T##)', async () => {
    const snap = await snapFor(true);
    expect(snap.provisional).toBe(true);
    expect(snap.provisionalLabel).toBe('Provisional');
    expect(snap.preliminaryNote).toBe(PRELIMINARY_NOTE);
    const json = JSON.stringify(snap);
    expect(json).not.toMatch(/\b[FCT]\d{2}\b/);
    expect(snap.technical.every((t) => !('id' in t))).toBe(true);
  });

  it('makes no promise of a full report, manual work or a rival comparison', async () => {
    const snap = await snapFor(true);
    const json = JSON.stringify(snap).toLowerCase();
    for (const phrase of ['full report', 'our team', 'by hand', 'walkthrough', 'we will', "we'll"]) expect(json, phrase).not.toContain(phrase);
    // Catalogue item names may mention rivals ("Number of Google reviews vs rivals"); the
    // footer must not claim a rival comparison was made.
    expect(snap.footer.toLowerCase()).not.toContain('rivals');
  });

  it('credits Google PageSpeed Insights only when the speed score is shown', async () => {
    expect((await snapFor(true)).attributions).toEqual([PAGESPEED_ATTRIBUTION]);
    expect((await snapFor(false)).attributions).toEqual([]);
  });

  it('carries no business name (no Google Places data, no lead-typed company)', async () => {
    const snap = await snapFor(false);
    expect(snap.business).toEqual({ website: SITE });
  });
});

describe('tokens never reach logs (review item 4)', () => {
  it('token-shaped path segments are masked and query strings dropped', () => {
    const t = newToken();
    expect(loggablePath(`/api/v1/reports/${t}`)).toBe('/api/v1/reports/:token');
    expect(loggablePath(`/api/v1/reports/${t}/x?token=${t}`)).toBe('/api/v1/reports/:token/x');
    expect(loggablePath('/api/v1/reports/current')).toBe('/api/v1/reports/current');
    expect(loggablePath('/api/v1/audits/3f2b8a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b/status')).toBe('/api/v1/audits/3f2b8a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b/status');
  });
});
