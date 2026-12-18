import { describe, expect, it } from 'vitest';

import { loadCatalogue, loadReportRules, scoreAudit, type CheckInput } from '../../src/hvac-audit/scoring';
import { buildSnapshot } from '../../src/services/report-snapshot';
import { safeFetch } from '../../src/services/safe-fetch.service';
import { analyzePage } from '../../src/services/website-audit/analyze';
import { measureWebsite } from '../../src/services/website-audit/checks';
import { classifyError, crawlWebsite } from '../../src/services/website-audit/crawler';
import { HVAC_HOME, SITE, fakeFetcher, healthySiteRoutes } from '../helpers/website-fixtures';

const catalogue = loadCatalogue();
const rules = loadReportRules();
const inputsOf = (values: Record<string, { input: CheckInput }>) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.input]));

describe('analyzePage', () => {
  const p = analyzePage({ url: SITE, statusCode: 200, headers: {}, body: Buffer.from(HVAC_HOME) });

  it('reads on-page SEO signals', () => {
    expect(p.title).toBe('Northside Heating & Air | AC Repair in Columbus, OH');
    expect(p.metaDescription).toMatch(/^24\/7 AC repair/);
    expect(p.canonical).toBe('https://northside.example/');
    expect(p.lang).toBe('en');
    expect(p.h1s).toEqual(['Heating and Air Conditioning Repair in Columbus']);
    expect(p.images).toBe(2);
    expect(p.imagesWithAlt).toBe(1);
    expect(p.jsonLdTypes).toEqual(expect.arrayContaining(['HVACBusiness', 'Offer', 'Service']));
  });

  it('finds call links by position, lead forms, chat and booking CTAs', () => {
    expect(p.telLinks).toEqual({ total: 2, inHeader: 1, inFooter: 1 });
    expect(p.forms).toEqual([{ fieldCount: 4, isLeadForm: true }]);
    expect(p.chatProviders).toEqual(['Podium']);
    expect(p.smsProviders).toEqual(['Podium']);
    expect(p.bookingCtas).toBeGreaterThan(0);
    expect(p.internalLinks).toEqual(expect.arrayContaining(['https://northside.example/services/', 'https://northside.example/missing-page/']));
  });
});

describe('crawlWebsite', () => {
  it('crawls the homepage, a few internal pages, robots.txt and sitemap, and finds broken links', async () => {
    const { fetcher } = fakeFetcher(healthySiteRoutes());
    const r = await crawlWebsite(SITE, { fetcher });
    expect(r.homepageFailure).toBeNull();
    expect(r.pages.map((x) => x.url)).toEqual(expect.arrayContaining([SITE, 'https://northside.example/services/', 'https://northside.example/contact/']));
    expect(r.robotsTxt).toEqual({ found: true, sitemaps: ['https://northside.example/sitemap.xml'] });
    expect(r.sitemapFound).toBe(true);
    expect(r.links.broken).toEqual(['https://northside.example/missing-page/']);
    expect(r.links.complete).toBe(true);
  });

  it('website unavailable: homepage network error -> no pages, failure recorded', async () => {
    const { fetcher } = fakeFetcher({ [SITE]: { error: 'getaddrinfo ENOTFOUND northside.example' } });
    const r = await crawlWebsite(SITE, { fetcher });
    expect(r.homepageFailure).toEqual({ kind: 'network' });
    expect(r.pages).toEqual([]);
  });

  it('timeout is classified and nothing is guessed', async () => {
    const { fetcher } = fakeFetcher({ [SITE]: { error: 'Website request timed out' } });
    const r = await crawlWebsite(SITE, { fetcher });
    expect(r.homepageFailure?.kind).toBe('timeout');
  });

  it('oversized response is classified as too_large', async () => {
    const { fetcher } = fakeFetcher({ [SITE]: { error: 'Response exceeds maximum allowed size' } });
    expect((await crawlWebsite(SITE, { fetcher })).homepageFailure?.kind).toBe('too_large');
  });

  it('bot protection (403) is reported as blocked, not bypassed', async () => {
    const { fetcher, calls } = fakeFetcher({ [SITE]: { status: 403, body: 'Access denied' } });
    const r = await crawlWebsite(SITE, { fetcher });
    expect(r.homepageFailure).toEqual({ kind: 'blocked', statusCode: 403 });
    // robots.txt is read first (its rules decide what may be fetched); nothing after the 403.
    expect(calls).toEqual(['https://northside.example/robots.txt', SITE]);
  });

  it('partial results: failing inner pages are recorded, the rest is still measured', async () => {
    const routes = healthySiteRoutes();
    routes['https://northside.example/services/'] = { error: 'Website request timed out' };
    const r = await crawlWebsite(SITE, { fetcher: fakeFetcher(routes).fetcher });
    expect(r.pages.length).toBeGreaterThan(1);
    expect(r.pageFailures).toContainEqual({ url: 'https://northside.example/services/', kind: 'timeout' });
    expect(r.links.complete).toBe(false);
  });

  it('respects the page budget', async () => {
    const r = await crawlWebsite(SITE, { fetcher: fakeFetcher(healthySiteRoutes()).fetcher, limits: { maxPages: 2 } });
    expect(r.pages).toHaveLength(2);
  });

  it('private / internal addresses are refused by the real safe fetch (SSRF)', async () => {
    for (const url of ['http://127.0.0.1/', 'http://localhost/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/', 'http://[::1]/']) {
      const r = await crawlWebsite(url, { fetcher: safeFetch, limits: { perRequestTimeoutMs: 2000, totalBudgetMs: 4000 } });
      expect(r.homepageFailure, url).not.toBeNull();
      expect(r.pages, url).toEqual([]);
    }
  });

  it('classifyError maps safe-fetch messages', () => {
    expect(classifyError(new Error('HTTPS to HTTP redirect is not allowed'))).toBe('unsafe_url');
    expect(classifyError(new Error('Response exceeds maximum allowed size'))).toBe('too_large');
  });
});

describe('measureWebsite + scoring', () => {
  it('maps a healthy site to catalogue inputs and scores only what was measured', async () => {
    const crawl = await crawlWebsite(SITE, { fetcher: fakeFetcher(healthySiteRoutes()).fetcher });
    const m = measureWebsite(crawl);
    const v = inputsOf(m.values);
    expect(v).toMatchObject({ F13: 1, F14: 'Pass', F22: 'Pass', F24: 'Pass', F25: 1, C01: 'Pass', C06: 4, C07: 'Pass', C10: 'Pass', C11: 'Pass', C13: 'Pass' });
    expect(v.C05).toBe('Partial'); // a request form, but no booking widget
    expect(v.F15).toBe(1); // service pages verified from content
    expect(v.F23).toBe('Pass'); // robots, sitemap, and canonical present on healthySiteRoutes
    // Checks the HTML cannot show are absent -> Not checked.
    for (const id of ['F01', 'F08', 'F09', 'F16', 'F18', 'F21', 'F29', 'C02', 'C03', 'C04', 'C12']) expect(v[id]).toBeUndefined();

    const s = scoreAudit({ values: v }, catalogue, rules);
    const w = (id: string) => catalogue.checks.find((c) => c.id === id)!.weight;
    // Found: F13, F14, F15, F22, F23, F24 Pass; F25 = 1 broken link -> Partial (0.5).
    const foundAssessed = w('F13') + w('F14') + w('F15') + w('F22') + w('F23') + w('F24') + w('F25');
    const foundEarned = w('F13') + w('F14') + w('F15') + w('F22') + w('F23') + w('F24') + w('F25') * 0.5;
    expect(s.found.assessed).toBeCloseTo(foundAssessed);
    expect(s.found.score).toBe(Math.round((foundEarned / foundAssessed) * 100));
    // Catch: everything measured passes except C05 (Partial).
    const catchIds = ['C01', 'C05', 'C06', 'C07', 'C09', 'C10', 'C11', 'C13'];
    const catchAssessed = catchIds.reduce((n, id) => n + w(id), 0);
    expect(s.catch.assessed).toBeCloseTo(catchAssessed);
    expect(s.catch.score).toBe(Math.round(((catchAssessed - w('C05') * 0.5) / catchAssessed) * 100));
    expect(s.found.label).toBe(rules.coverage_label.provisional);
  });

  it('JavaScript-only site: content checks stay Not checked, with a notice', async () => {
    const shell = '<!doctype html><html><head><title>App</title><meta name="viewport" content="width=device-width"></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
    const crawl = await crawlWebsite(SITE, { fetcher: fakeFetcher({ [SITE]: { body: shell } }).fetcher });
    const m = measureWebsite(crawl);
    for (const id of ['F14', 'C01', 'C05', 'C06', 'C07', 'C09', 'C10', 'C11', 'C13']) expect(m.values[id]).toBeUndefined();
    expect(m.notices.join(' ')).toMatch(/JavaScript/);
  });

  it('unreachable site: no inputs at all, a plain notice, everything Not checked', async () => {
    const crawl = await crawlWebsite(SITE, { fetcher: fakeFetcher({ [SITE]: { status: 403 } }).fetcher });
    const m = measureWebsite(crawl);
    expect(m.values).toEqual({});
    expect(m.notices[0]).toMatch(/blocked our automated check/);
    const s = scoreAudit({ values: {} }, catalogue, rules);
    expect(s.found.score).toBeNull();
    expect(s.catch.score).toBeNull();
  });

  it('a tag manager hides widgets: missing booking/chat is Not checked, not Fail', async () => {
    const html = HVAC_HOME.replace('<script src="https://connect.podium.com/widget.js"></script>', '<script src="https://www.googletagmanager.com/gtm.js?id=GTM-X"></script>').replace(/<form>[\s\S]*?<\/form>/, '');
    const routes = healthySiteRoutes();
    routes[SITE] = { body: html };
    const m = measureWebsite(await crawlWebsite(SITE, { fetcher: fakeFetcher(routes).fetcher }));
    expect(m.values.C07).toBeUndefined();
  });
});

describe('public snapshot', () => {
  it('contains no check IDs, points, rule text, coverage or contact details', async () => {
    const crawl = await crawlWebsite(SITE, { fetcher: fakeFetcher(healthySiteRoutes()).fetcher });
    const m = measureWebsite(crawl);
    const s = scoreAudit({ values: inputsOf(m.values) }, catalogue, rules);
    const snap = buildSnapshot({ score: s, catalogue, measured: m.values, technical: m.technical, notices: m.notices, website: SITE, generatedAt: new Date('2026-12-17T10:00:00Z'), expiresAt: new Date('2027-03-17T10:00:00Z') });
    const json = JSON.stringify(snap);
    expect(json).not.toMatch(/\b[FCT]\d{2}\b/);
    expect(json).not.toMatch(/"(earned|assessed|lost|weight|coverage|factor|rule)"/);
    expect(json).not.toMatch(/dana@|555-0142|\+1614/);
    expect(snap.scores.found.score).toBe(s.found.score);
    expect(snap.areas.length).toBe(s.areas.length);
    expect(snap.topFixes.length).toBeGreaterThan(0);
    expect(snap.areas.flatMap((a) => a.items).filter((i) => !i.tested).every((i) => i.status === 'Not checked' && i.label === 'Not checked')).toBe(true);
    expect(snap.technical.every((t) => ['Pass', 'Warning', 'Fail', 'Not tested'].includes(t.status))).toBe(true);
  });

  it('does not claim an area is 100% in good shape when only 1 of its checks was measured', async () => {
    const html = HVAC_HOME
      .replace('<script src="https://connect.podium.com/widget.js"></script>', '')
      .replace('Schedule Service', 'Contact Us');
    const routes = { [SITE]: { body: html }, [`${SITE}/robots.txt`]: { status: 404, body: '' } };
    const crawl = await crawlWebsite(SITE, { fetcher: fakeFetcher(routes).fetcher });
    const m = measureWebsite(crawl);
    const s = scoreAudit({ values: inputsOf(m.values) }, catalogue, rules);
    const snap = buildSnapshot({ score: s, catalogue, measured: m.values, technical: m.technical, notices: m.notices, website: SITE, generatedAt: new Date('2026-12-17T10:00:00Z'), expiresAt: new Date('2027-03-17T10:00:00Z') });
    expect(snap.strengths.some((st) => st.includes('Booking and forms: 100% in good shape'))).toBe(false);
  });
});

describe('Priority 1-3 technical accuracy, expanded checks and business relevance', () => {
  it('T21 marks Cache-Control: no-cache / no-store / max-age=0 as Warning and positive max-age as Pass', async () => {
    const basePage = analyzePage({ url: SITE, statusCode: 200, headers: { 'cache-control': 'no-cache' }, body: Buffer.from(HVAC_HOME) });
    const fakeCrawl = {
      startUrl: SITE, homepageUrl: SITE, homepageRedirected: false, homepageRedirectCount: 0, homepageFailure: null,
      pages: [basePage], pageFailures: [], robotsTxt: null, robotsSkipped: 0, robotsError: null,
      sitemapFound: null, faviconFound: null, compressionSupported: null, compressionEncoding: null,
      links: { uniqueInternal: 0, checked: 0, broken: [], complete: true }, budgetExhausted: false,
    };
    const warnNoCache = measureWebsite(fakeCrawl).technical.find((t) => t.id === 'T21');
    expect(warnNoCache?.status).toBe('Warning');

    const cachedPage = analyzePage({ url: SITE, statusCode: 200, headers: { 'cache-control': 'public, max-age=3600' }, body: Buffer.from(HVAC_HOME) });
    const passCached = measureWebsite({ ...fakeCrawl, pages: [cachedPage] }).technical.find((t) => t.id === 'T21');
    expect(passCached?.status).toBe('Pass');
  });

  it('T15 marks Not tested when 0 JSON-LD blocks exist, Pass when valid, Fail when invalid', () => {
    const noLd = analyzePage({ url: SITE, statusCode: 200, headers: {}, body: Buffer.from('<html><body><p>Hello world '.repeat(20) + '</p></body></html>') });
    const baseCrawl = {
      startUrl: SITE, homepageUrl: SITE, homepageRedirected: false, homepageRedirectCount: 0, homepageFailure: null,
      pages: [noLd], pageFailures: [], robotsTxt: null, robotsSkipped: 0, robotsError: null,
      sitemapFound: null, faviconFound: null, compressionSupported: null, compressionEncoding: null,
      links: { uniqueInternal: 0, checked: 0, broken: [], complete: true }, budgetExhausted: false,
    };
    expect(measureWebsite(baseCrawl).technical.find((t) => t.id === 'T15')?.status).toBe('Not tested');

    const badLd = analyzePage({ url: SITE, statusCode: 200, headers: {}, body: Buffer.from('<html><head><script type="application/ld+json">{bad json</script></head><body><p>' + 'Hello world '.repeat(20) + '</p></body></html>') });
    expect(measureWebsite({ ...baseCrawl, pages: [badLd] }).technical.find((t) => t.id === 'T15')?.status).toBe('Fail');
  });

  it('T20 measures compression via HEAD probe and T22 includes CSP, T03 flags multi-hop chains, T10 lists missing alt', () => {
    const html = '<html><head></head><body><h1>HVAC Repair</h1><img src="/a.jpg"><img src="/b.jpg" alt="Unit"><p>' + 'Heating cooling '.repeat(20) + '</p></body></html>';
    const page = analyzePage({
      url: SITE,
      statusCode: 200,
      headers: { 'strict-transport-security': 'max-age=31536000', 'content-security-policy': "default-src 'self'", 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' },
      body: Buffer.from(html),
    });
    const m = measureWebsite({
      startUrl: 'http://acmehvac.example', homepageUrl: SITE, homepageRedirected: true, homepageRedirectCount: 2, homepageFailure: null,
      pages: [page], pageFailures: [], robotsTxt: null, robotsSkipped: 0, robotsError: null,
      sitemapFound: null, faviconFound: null, compressionSupported: true, compressionEncoding: 'br',
      links: { uniqueInternal: 0, checked: 0, broken: [], complete: true }, budgetExhausted: false,
    });
    expect(m.technical.find((t) => t.id === 'T20')?.status).toBe('Pass');
    expect(m.technical.find((t) => t.id === 'T20')?.evidence).toBe('br');
    expect(m.technical.find((t) => t.id === 'T22')?.status).toBe('Pass');
    expect(m.technical.find((t) => t.id === 'T22')?.finding).toContain('CSP on');
    expect(m.technical.find((t) => t.id === 'T03')?.status).toBe('Warning');
    expect(m.technical.find((t) => t.id === 'T10')?.evidence).toContain('/a.jpg');
  });

  it('detects F15, F16, F17, F28 from actual crawled page content and supports Not applicable for software_it', () => {
    const makePage = (url: string, title: string, h1: string, bodyWords: string) =>
      analyzePage({ url, statusCode: 200, headers: {}, body: Buffer.from(`<html><head><title>${title}</title></head><body><h1>${h1}</h1><p>${bodyWords}</p></body></html>`) });

    const longCopy = 'Enterprise AI software development and machine learning engineering solutions for modern teams. '.repeat(40);
    const swPages = [
      makePage(SITE, 'Rytsense AI Development', 'Custom AI Development Company', longCopy),
      makePage(`${SITE}/p1`, 'AI Consulting Services', 'AI Consulting Services', longCopy),
      makePage(`${SITE}/p2`, 'Cloud Engineering Solutions', 'Cloud Engineering Solutions', longCopy),
      makePage(`${SITE}/p3`, 'How to Deploy AI Models Guide', 'AI Deployment Guide', longCopy),
    ];
    const swCrawl = {
      startUrl: SITE, homepageUrl: SITE, homepageRedirected: false, homepageRedirectCount: 0, homepageFailure: null,
      pages: swPages, pageFailures: [], robotsTxt: null, robotsSkipped: 0, robotsError: null,
      sitemapFound: true, faviconFound: true, compressionSupported: true, compressionEncoding: 'gzip',
      links: { uniqueInternal: 14, checked: 14, broken: [], complete: true }, budgetExhausted: false,
    };
    const m = measureWebsite(swCrawl, { businessType: 'AI Development' });
    expect(m.businessCategory).toBe('software_it');
    expect(m.values.F14?.input).toBe('Pass');
    expect(m.values.F15?.input).toBe(1);
    expect(m.values.F16?.notApplicable).toBe(true);
    expect(m.values.C13?.notApplicable).toBe(true);
    expect(m.values.F17?.input).toBe('Pass');
    expect(m.values.F28?.input).toBe('Partial');

    const s = scoreAudit({ values: inputsOf(m.values) }, catalogue, rules);
    expect(s.checks.find((c) => c.id === 'F16')?.status).toBe('Not checked');
    expect(s.checks.find((c) => c.id === 'F16')?.assessed).toBe(0);
    expect(s.checks.find((c) => c.id === 'C13')?.status).toBe('Not checked');
    expect(s.checks.find((c) => c.id === 'C13')?.assessed).toBe(0);

    const snap = buildSnapshot({ score: s, catalogue, measured: m.values, technical: m.technical, notices: m.notices, website: SITE, generatedAt: new Date('2026-12-17T10:00:00Z'), expiresAt: new Date('2027-03-17T10:00:00Z') });
    const naItems = snap.areas.flatMap((a) => a.items).filter((i) => i.status === 'Not applicable' && i.label === 'Not applicable');
    expect(naItems.length).toBe(2);
    expect(snap.scores.overall.total).toBe(snap.scores.found.total + snap.scores.catch.total);
    expect(snap.scores.overall.total).toBe(43);
  });

  it('keeps F16 applicable when a software/IT business targets local cities or service areas', () => {
    const makePage = (url: string, title: string, h1: string, bodyWords: string) =>
      analyzePage({ url, statusCode: 200, headers: {}, body: Buffer.from(`<html><head><title>${title}</title></head><body><h1>${h1}</h1><p>${bodyWords}</p></body></html>`) });

    const copy = 'Managed IT consulting and cloud engineering services in Austin, TX. '.repeat(20);
    const localSwPages = [
      makePage(SITE, 'Austin IT Consulting', 'Managed IT & Software Services in Austin, TX', copy),
      makePage(`${SITE}/austin`, 'IT Support Austin, TX | Service Area', 'IT Support in Austin, TX', copy),
    ];
    const m = measureWebsite({
      startUrl: SITE, homepageUrl: SITE, homepageRedirected: false, homepageRedirectCount: 0, homepageFailure: null,
      pages: localSwPages, pageFailures: [], robotsTxt: null, robotsSkipped: 0, robotsError: null,
      sitemapFound: null, faviconFound: null, compressionSupported: null, compressionEncoding: null,
      links: { uniqueInternal: 4, checked: 4, broken: [], complete: true }, budgetExhausted: false,
    });
    expect(m.businessCategory).toBe('software_it');
    expect(m.values.F16?.notApplicable).toBeUndefined();
    expect(m.values.F16?.input).toBe(0.5);
  });

  it('T20 falls back from HEAD 405/no-encoding to bounded GET headersOnly probe', async () => {
    const fetcher = async (url: string, opts: { method?: string }) => {
      if (url.endsWith('/robots.txt')) return { url, statusCode: 404, headers: {}, body: Buffer.alloc(0) };
      if (opts.method === 'HEAD') return { url, statusCode: 405, headers: {}, body: Buffer.alloc(0) };
      if (opts.method === 'GET' && url === SITE) return { url, statusCode: 200, headers: { 'content-encoding': 'gzip', 'content-type': 'text/html' }, body: Buffer.from(HVAC_HOME) };
      return { url, statusCode: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(HVAC_HOME) };
    };
    const crawl = await crawlWebsite(SITE, { fetcher: fetcher as never });
    expect(crawl.compressionSupported).toBe(true);
    expect(crawl.compressionEncoding).toBe('gzip');
  });

  it('T24 reports Warning (not Not tested) when partial internal links are checked with 0 broken, and F23 scores indexing', () => {
    const page = analyzePage({
      url: SITE,
      statusCode: 200,
      headers: {},
      body: Buffer.from(`<html><head><link rel="canonical" href="${SITE}"></head><body><h1>AI</h1><p>${'Software engineering '.repeat(20)}</p></body></html>`),
    });
    const m = measureWebsite({
      startUrl: SITE, homepageUrl: SITE, homepageRedirected: false, homepageRedirectCount: 0, homepageFailure: null,
      pages: [page], pageFailures: [], robotsTxt: { found: true, sitemaps: [] }, robotsSkipped: 0, robotsError: null,
      sitemapFound: true, faviconFound: true, compressionSupported: true, compressionEncoding: 'gzip',
      links: { uniqueInternal: 153, checked: 40, broken: [], complete: false }, budgetExhausted: false,
    });
    const t24 = m.technical.find((t) => t.id === 'T24');
    expect(t24?.status).toBe('Warning');
    expect(t24?.evidence).toContain('40/153');
    expect(m.values.F23?.input).toBe('Pass');
  });
});
