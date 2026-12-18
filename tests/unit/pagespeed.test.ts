import { describe, expect, it } from 'vitest';

import { createPageSpeedService } from '../../src/services/pagespeed.service';

describe('Google PageSpeed Insights service', () => {
  it('runs Mobile and Desktop audits across all 4 categories and extracts CWV and opportunities', async () => {
    const seenUrls: string[] = [];
    const svc = createPageSpeedService({
      apiKey: 'secret-psi-key',
      fetchImpl: async (url) => {
        const u = String(url);
        seenUrls.push(u);
        const isDesktop = u.includes('strategy=desktop');
        return new Response(
          JSON.stringify({
            lighthouseResult: {
              finalDisplayedUrl: 'https://northside.example/',
              fetchTime: '2026-12-18T10:00:00.000Z',
              categories: {
                performance: { score: isDesktop ? 0.92 : 0.68 },
                accessibility: { score: 0.95 },
                'best-practices': { score: 0.88 },
                seo: { score: 0.91 },
              },
              audits: {
                'largest-contentful-paint': { displayValue: isDesktop ? '1.2 s' : '3.4 s' },
                'cumulative-layout-shift': { displayValue: '0.04' },
                'first-contentful-paint': { displayValue: '1.1 s' },
                'server-response-time': { displayValue: '180 ms' },
                'unused-javascript': {
                  id: 'unused-javascript',
                  title: 'Reduce unused JavaScript',
                  description: 'Defer unused scripts.',
                  score: 0.4,
                  displayValue: 'Potential savings of 420 ms',
                  details: { type: 'opportunity', overallSavingsMs: 420 },
                },
                'uses-long-cache-ttl': {
                  id: 'uses-long-cache-ttl',
                  title: 'Serve static assets with an efficient cache policy',
                  description: 'Set Cache-Control.',
                  score: 0.5,
                  displayValue: '5 resources found',
                },
              },
            },
          }),
          { status: 200 },
        );
      },
    });

    const full = await svc.runFullAudit!('https://northside.example/');
    expect(seenUrls).toHaveLength(2);
    for (const u of seenUrls) {
      expect(u).toContain('category=PERFORMANCE');
      expect(u).toContain('category=ACCESSIBILITY');
      expect(u).toContain('category=BEST_PRACTICES');
      expect(u).toContain('category=SEO');
      expect(u).toContain('key=secret-psi-key');
    }

    expect(full.mobile.status).toBe('ok');
    expect(full.mobile.dataSource).toBe('lighthouse_lab');
    expect(full.mobile.scores).toEqual({ performance: 68, accessibility: 95, bestPractices: 88, seo: 91 });
    expect(full.mobile.coreWebVitals).toEqual({ lcp: '3.4 s', inp: null, cls: '0.04', fcp: '1.1 s', ttfb: '180 ms' });
    expect(full.mobile.opportunities[0]).toMatchObject({ id: 'unused-javascript', savingsMs: 420 });
    expect(full.mobile.diagnostics[0]).toMatchObject({ id: 'uses-long-cache-ttl' });

    expect(full.desktop.status).toBe('ok');
    expect(full.desktop.scores.performance).toBe(92);
    expect(full.desktop.coreWebVitals.lcp).toBe('1.2 s');
  });

  it('handles quota exhaustion (429), server errors, timeout, and malformed JSON safely without leaking key', async () => {
    const quotaSvc = createPageSpeedService({
      apiKey: 'super-secret-psi',
      fetchImpl: async () => new Response('quota exceeded', { status: 429 }),
    });
    const qRes = await quotaSvc.runAudit!('https://northside.example/', 'mobile');
    expect(qRes.status).toBe('unavailable');
    expect(qRes.reason).toBe('quota_exceeded');
    expect(qRes.scores.performance).toBeNull();
    expect(JSON.stringify(qRes)).not.toContain('super-secret-psi');

    const errSvc = createPageSpeedService({ fetchImpl: async () => new Response('err', { status: 503 }) });
    expect((await errSvc.runAudit!('https://northside.example/', 'desktop')).reason).toBe('http_error');

    const timeoutSvc = createPageSpeedService({
      timeoutMs: 10,
      fetchImpl: (_u, init) =>
        new Promise((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            const e = new Error('Timed out');
            e.name = 'AbortError';
            rej(e);
          });
        }),
    });
    expect((await timeoutSvc.runAudit!('https://northside.example/', 'mobile')).reason).toBe('timeout');

    const badJsonSvc = createPageSpeedService({ fetchImpl: async () => new Response('{}', { status: 200 }) });
    expect((await badJsonSvc.runAudit!('https://northside.example/', 'mobile')).reason).toBe('invalid_response');
  });
});
