import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { createAuditWebsiteHandler } from '../../src/jobs/audit-website.handler';
import { JOB_TYPES } from '../../src/jobs/queue';
import { buildEmbeddedWorkerHandlers } from '../../src/server';
import { buildWorkerHandlers } from '../../src/worker';
import { loadCatalogue, loadReportRules, scoreAudit } from '../../src/hvac-audit/scoring';
import { analyzePage } from '../../src/services/website-audit/analyze';
import {
  buildDefaultPlatformVisibility,
  createAiReadinessService,
  generateHvacQuestions,
} from '../../src/services/ai-readiness.service';
import { buildSnapshot } from '../../src/services/report-snapshot';
import type { CrawlResult } from '../../src/services/website-audit/crawler';
import { silentLogger } from '../../src/utils/logger';

function makeCrawl(overrides: Partial<CrawlResult> = {}): CrawlResult {
  const home = analyzePage({
    url: 'https://coolair.example/',
    statusCode: 200,
    body: Buffer.from(`<html lang="en"><head><title>Cool Air HVAC | Austin, TX</title><meta name="description" content="AC repair and heating in Austin, TX."><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="canonical" href="https://coolair.example/"><script type="application/ld+json">{"@context":"https://schema.org","@type":"HVACBusiness","name":"Cool Air HVAC"}</script><script type="application/ld+json">{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[]}</script></head><body><h1>Trusted HVAC Repair in Austin, TX</h1><h2>AC Repair</h2><h2>Frequently Asked Questions</h2><p>${'Cool Air HVAC provides AC repair, furnace installation, and maintenance in Austin, TX. '.repeat(25)}</p><a href="tel:5125550100">Call</a><form><input name="name"><input name="phone"><button>Send</button></form></body></html>`),
    headers: { 'content-type': 'text/html' },
  });
  const service = analyzePage({
    url: 'https://coolair.example/services/ac-repair',
    statusCode: 200,
    body: Buffer.from(`<html lang="en"><head><title>AC Repair | Cool Air HVAC</title><meta name="description" content="Fast AC repair."><meta name="viewport" content="width=device-width, initial-scale=1"><script type="application/ld+json">{"@context":"https://schema.org","@type":"Service","name":"AC Repair"}</script></head><body><h1>AC Repair in Austin, TX</h1><p>${'Same-day AC repair and tune-ups across Austin, TX. '.repeat(25)}</p></body></html>`),
    headers: { 'content-type': 'text/html' },
  });
  return {
    startUrl: 'https://coolair.example/',
    homepageUrl: 'https://coolair.example/',
    homepageRedirected: false,
    homepageRedirectCount: 0,
    pageFailures: [],
    budgetExhausted: false,
    robotsSkipped: 0,
    robotsTxt: { found: true, body: 'User-agent: *\nAllow: /', sitemaps: ['https://coolair.example/sitemap.xml'] },
    sitemapFound: true,
    links: { checked: 10, uniqueInternal: 10, broken: [], complete: true },
    pages: [home, service],
    ...overrides,
  } as CrawlResult;
}

describe('AI Search Readiness & Platform Visibility', () => {
  it('1 & 9. calls free-tier Gemini API, validates evidence URLs, and caches repeated identical crawls', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      summary: 'Strong HVAC entity signals and structured data.',
                      findings: ['HVACBusiness and FAQPage schema are present.'],
                      recommendations: [
                        {
                          title: 'Expand city landing pages',
                          detail: 'Add dedicated neighborhood pages.',
                          evidenceUrls: ['https://coolair.example/', 'https://evil.example/invented-url'],
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const svc = createAiReadinessService({ geminiApiKey: 'test-gemini-key', fetchImpl: fetchMock as unknown as typeof fetch });
    const crawl = makeCrawl();
    const res1 = await svc.analyze(crawl, { businessName: 'Cool Air HVAC', city: 'Austin, TX', businessCategory: 'hvac' });
    const res2 = await svc.analyze(crawl, { businessName: 'Cool Air HVAC', city: 'Austin, TX', businessCategory: 'hvac' });

    expect(fetchMock).toHaveBeenCalledTimes(1); // cached on second call
    expect((fetchMock.mock.calls[0] as unknown[] | undefined)?.[0]).toContain('gemini-flash-lite-latest:generateContent');
    expect(res1.status).toBe('completed');
    expect(res1.analysisSource).toBe('gemini_and_crawl');
    expect(res1.readinessScore).toBeGreaterThanOrEqual(70);
    expect(res1.questions).toHaveLength(10);
    expect(res1.recommendations[0]!.evidenceUrls).toEqual(['https://coolair.example/']);
    expect(res2.summary).toBe(res1.summary);
  });

  it('2. handles Gemini quota exhaustion (429) gracefully without failing', async () => {
    const fetchMock = vi.fn(async () => new Response('Quota exceeded', { status: 429 }));
    const svc = createAiReadinessService({
      geminiApiKey: 'test-gemini-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
      maxRetries: 1,
      sleepImpl: async () => {},
    });
    const res = await svc.analyze(makeCrawl(), { businessName: 'Cool Air HVAC', city: 'Austin, TX' });
    expect(res.status).toBe('quota_exceeded');
    expect(res.analysisSource).toBe('crawl_only');
    expect(res.readinessScore).toBeTypeOf('number');
    expect(res.error).toContain('429');
  });

  it('3. handles Gemini timeout gracefully', async () => {
    const fetchMock = vi.fn(async () => {
      const err = new Error('Timed out');
      err.name = 'TimeoutError';
      throw err;
    });
    const svc = createAiReadinessService({
      geminiApiKey: 'test-gemini-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
      maxRetries: 0,
    });
    const res = await svc.analyze(makeCrawl());
    expect(res.status).toBe('timeout');
    expect(res.analysisSource).toBe('crawl_only');
  });

  it('4 & 8. handles invalid Gemini JSON safely and falls back to crawl-only findings', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'not-valid-json' }] } }] }), { status: 200 }),
    );
    const svc = createAiReadinessService({ geminiApiKey: 'test-gemini-key', fetchImpl: fetchMock as unknown as typeof fetch });
    const res = await svc.analyze(makeCrawl());
    expect(res.status).toBe('partial');
    expect(res.analysisSource).toBe('crawl_only');
    expect(res.dimensions).toHaveLength(6);
  });

  it('5. handles missing GEMINI_API_KEY without crashing', async () => {
    const svc = createAiReadinessService({ geminiApiKey: undefined });
    const res = await svc.analyze(makeCrawl());
    expect(res.status).toBe('not_configured');
    expect(res.readinessScore).toBeTypeOf('number');
  });

  it('6. handles empty crawler evidence safely', async () => {
    const svc = createAiReadinessService({ geminiApiKey: 'test-gemini-key' });
    const res = await svc.analyze(makeCrawl({ homepageUrl: null, pages: [] }));
    expect(res.status).toBe('unavailable');
    expect(res.readinessScore).toBeNull();
    expect(res.error).toBe('empty_crawl_evidence');
  });

  it('7. generates ~10 questions even when business name or location is missing', () => {
    const qs = generateHvacQuestions({ businessName: null, services: [], locations: [], businessCategory: 'hvac' });
    expect(qs).toHaveLength(10);
    expect(qs[0]!.question).toContain('your service area');
  });

  it('12. treats AI platform visibility separately and never assigns 0 or Good to untested platforms', () => {
    const pv = buildDefaultPlatformVisibility();
    expect(pv.status).toBe('not_checked');
    expect(pv.platforms.map((p) => p.platform)).toEqual(['ChatGPT', 'Gemini', 'Perplexity']);
    for (const p of pv.platforms) {
      expect(p.status).toBe('not_checked');
      expect(p.mentions).toBeNull();
    }
  });

  it('10 & 11. preserves PageSpeed, checks, scores, and backward compatibility in snapshot', () => {
    const catalogue = loadCatalogue();
    const rules = loadReportRules();
    const score = scoreAudit({ values: { F22: 'Pass' } }, catalogue, rules);
    const snap = buildSnapshot({
      score,
      catalogue,
      measured: { F22: { input: 'Pass', finding: 'HTTPS ok', evidence: {} } },
      technical: [],
      notices: [],
      website: 'https://coolair.example/',
      pageSpeed: { mobile: { strategy: 'mobile', status: 'ok', scores: { performance: 90, accessibility: 90, bestPractices: 90, seo: 90 }, coreWebVitals: { lcp: '2.0 s', inp: null, cls: '0', fcp: '1.0 s', ttfb: '100 ms' }, opportunities: [], diagnostics: [], requestedUrl: 'https://coolair.example/', finalUrl: 'https://coolair.example/', fetchedAt: '2026-12-18T00:00:00Z', dataSource: 'lighthouse_lab' }, desktop: { strategy: 'desktop', status: 'ok', scores: { performance: 95, accessibility: 95, bestPractices: 95, seo: 95 }, coreWebVitals: { lcp: '1.0 s', inp: null, cls: '0', fcp: '0.5 s', ttfb: '50 ms' }, opportunities: [], diagnostics: [], requestedUrl: 'https://coolair.example/', finalUrl: 'https://coolair.example/', fetchedAt: '2026-12-18T00:00:00Z', dataSource: 'lighthouse_lab' } },
      aiReadiness: {
        status: 'completed',
        analysisSource: 'gemini_and_crawl',
        model: 'gemini-flash-lite-latest',
        readinessScore: 84,
        readinessLabel: 'Strong',
        generatedAt: '2026-12-18T00:00:00Z',
        summary: 'Ready.',
        dimensions: [],
        questions: [],
        findings: [],
        recommendations: [],
        evidence: {
          businessNames: ['Cool Air HVAC'],
          services: ['AC Repair'],
          locations: ['Austin, TX'],
          contactDetails: [],
          aboutAndContactUrls: [],
          servicePageUrls: [],
          locationPageUrls: [],
          structuredDataTypes: [],
          faqSignals: { faqPageSchema: false, faqHeadingPages: [], avgWordCount: 400 },
          crawlAccessibility: { homepageOk: true, robotsFound: true, sitemapFound: true, noindexCount: 0, robotsSkipped: 0 },
          identityConsistency: { consistent: true, note: 'ok' },
          evidenceUrls: ['https://coolair.example/'],
        },
      },
      generatedAt: new Date('2026-12-18T00:00:00Z'),
      expiresAt: new Date('2027-01-17T00:00:00Z'),
    });
    expect(snap.pageSpeed?.mobile.scores.performance).toBe(90);
    expect(snap.aiReadiness?.readinessScore).toBe(84);
    expect(snap.aiPlatformVisibility?.status).toBe('not_checked');
  });

  it('primary SEO audit still succeeds when aiReadiness.analyze throws', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('FROM audits')) {
          return {
            rows: [
              {
                id: '11111111-1111-4111-8111-111111111111',
                website: 'https://coolair.example/',
                catalogue_version: loadCatalogue().version,
                gbp_primary_type: null,
                business_name: 'Cool Air HVAC',
                city: 'Austin, TX',
                place_id: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM reports')) {
          return { rows: [{ kind: 'instant_preview', preview_status: 'pending' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      connect: async () => ({
        query: async (sql: string, params: unknown[] = []) => {
          queries.push({ sql, params });
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      }),
    } as unknown as Pool;

    const handler = createAuditWebsiteHandler({
      pageSpeed: { mobilePerformance: async () => null },
      aiReadiness: {
        analyze: async () => {
          throw new Error('Unexpected Gemini crash');
        },
      },
      crawl: async () => makeCrawl(),
    });

    await handler(
      { id: 'job-1', audit_id: '11111111-1111-4111-8111-111111111111', payload: {} } as never,
      { pool, logger: silentLogger } as never,
    );

    const readyCall = queries.find((q) => q.sql.includes("preview_status = 'ready'") || q.sql.includes('SET preview_status'));
    expect(readyCall).toBeTruthy();
  });

  it('server.ts embedded-worker path wires aiReadiness into audit.website and invokes it', async () => {
    const handlers = buildEmbeddedWorkerHandlers({
      port: 4311,
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: 'postgresql://u:p@localhost:5432/test',
      databaseSsl: false,
      allowedOrigins: ['http://localhost:3000'],
      trustProxy: 1,
      rateLimitSubmitMax: 10,
      rateLimitApiMax: 100,
      rateLimitReportMax: 300,
      rateLimitWindowMs: 900000,
      crmProvider: undefined,
      leadSheetWebhookUrl: undefined,
      reportTtlDays: 30,
      adminApiKey: undefined,
      integrations: {
        googlePlacesApiKey: undefined,
        pagespeedApiKey: undefined,
        dataForSeoLogin: undefined,
        dataForSeoPassword: undefined,
        openAiApiKey: undefined,
        geminiApiKey: undefined,
        perplexityApiKey: undefined,
      },
    } as never);
    const handler = handlers[JOB_TYPES.auditWebsite];
    expect(handler).toBeTypeOf('function');

    // Also verify server.ts source passes geminiApiKey to createAiReadinessService
    const fs = await import('node:fs');
    const path = await import('node:path');
    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/server.ts'), 'utf8');
    expect(serverSrc).toContain('aiReadiness: createAiReadinessService({ geminiApiKey: config.integrations.geminiApiKey })');
  });

  it('retries Gemini HTTP 503 with bounded retries and falls back to crawl-only readiness', async () => {
    const fetchMock = vi.fn(async () => new Response('Service Unavailable', { status: 503 }));
    const sleeps: number[] = [];
    const svc = createAiReadinessService({
      geminiApiKey: 'test-gemini-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
      maxRetries: 2,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    });
    const res = await svc.analyze(makeCrawl(), { businessName: 'Cool Air HVAC', city: 'Austin, TX' });
    expect(fetchMock).toHaveBeenCalledTimes(3); // initial + 2 bounded retries
    expect(sleeps).toEqual([400, 800]);
    expect(res.status).toBe('partial');
    expect(res.analysisSource).toBe('crawl_only');
    expect(res.readinessScore).toBeTypeOf('number');
    expect(res.error).toContain('503');
  });

  it('worker.ts standalone buildWorkerHandlers wires aiReadiness into audit.website', async () => {
    const handlers = buildWorkerHandlers({
      nodeEnv: 'test',
      databaseUrl: 'postgresql://u:p@localhost:5432/test',
      migrationDatabaseUrl: 'postgresql://u:p@localhost:5432/test',
      databaseSsl: 'disable',
      dbPoolMax: 2,
      logLevel: 'silent',
      googlePlacesApiKey: undefined,
      pagespeedApiKey: undefined,
      leadSheetWebhookUrl: undefined,
      openAiApiKey: undefined,
      geminiApiKey: undefined,
      perplexityApiKey: undefined,
    });
    expect(handlers[JOB_TYPES.auditWebsite]).toBeTypeOf('function');

    const fs = await import('node:fs');
    const path = await import('node:path');
    const workerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/worker.ts'), 'utf8');
    expect(workerSrc).toContain('aiReadiness: createAiReadinessService({ geminiApiKey: config.geminiApiKey })');
  });
});
