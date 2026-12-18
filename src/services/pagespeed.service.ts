/**
 * Google PageSpeed Insights API (v5) integration.
 *
 * Calls https://www.googleapis.com/pagespeedonline/v5/runPagespeed for Mobile & Desktop
 * strategies across PERFORMANCE, ACCESSIBILITY, BEST_PRACTICES, and SEO categories.
 * Returns Lighthouse lab data (scores, Core Web Vitals, opportunities, diagnostics)
 * clearly separated from CrUX field data. Never logs or exposes the API key.
 */
export interface PageSpeedResult {
  performance: number;
  fetchedAt: string;
}

export interface PageSpeedOpportunity {
  id: string;
  title: string;
  description: string;
  displayValue: string | null;
  savingsMs: number | null;
}

export interface PageSpeedDiagnostic {
  id: string;
  title: string;
  description: string;
  displayValue: string | null;
}

export interface PageSpeedStrategyReport {
  strategy: 'mobile' | 'desktop';
  status: 'ok' | 'unavailable';
  reason?: 'quota_exceeded' | 'timeout' | 'http_error' | 'network_error' | 'invalid_response';
  requestedUrl: string;
  finalUrl: string;
  fetchedAt: string;
  dataSource: 'lighthouse_lab';
  scores: {
    performance: number | null;
    accessibility: number | null;
    bestPractices: number | null;
    seo: number | null;
  };
  coreWebVitals: {
    lcp: string | null;
    inp: string | null;
    cls: string | null;
    fcp: string | null;
    ttfb: string | null;
  };
  opportunities: PageSpeedOpportunity[];
  diagnostics: PageSpeedDiagnostic[];
}

export interface FullPageSpeedReport {
  mobile: PageSpeedStrategyReport;
  desktop: PageSpeedStrategyReport;
}

export interface PageSpeedService {
  mobilePerformance(url: string): Promise<PageSpeedResult | null>;
  runAudit?(url: string, strategy: 'mobile' | 'desktop'): Promise<PageSpeedStrategyReport>;
  runFullAudit?(url: string): Promise<FullPageSpeedReport>;
}

const PAGESPEED_ENDPOINT = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';
const CATEGORIES = ['PERFORMANCE', 'ACCESSIBILITY', 'BEST_PRACTICES', 'SEO'] as const;

interface RawLighthouseAudit {
  id?: string;
  title?: string;
  description?: string;
  score?: number | null;
  displayValue?: string;
  details?: {
    type?: string;
    overallSavingsMs?: number;
  };
}

interface RawPsiResponse {
  lighthouseResult?: {
    requestedUrl?: string;
    finalUrl?: string;
    finalDisplayedUrl?: string;
    fetchTime?: string;
    categories?: {
      performance?: { score?: unknown };
      accessibility?: { score?: unknown };
      'best-practices'?: { score?: unknown };
      seo?: { score?: unknown };
    };
    audits?: Record<string, RawLighthouseAudit>;
  };
}

function toScore100(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) return null;
  return Math.round(raw * 100);
}

function unavailableReport(
  url: string,
  strategy: 'mobile' | 'desktop',
  reason: NonNullable<PageSpeedStrategyReport['reason']>,
): PageSpeedStrategyReport {
  return {
    strategy,
    status: 'unavailable',
    reason,
    requestedUrl: url,
    finalUrl: url,
    fetchedAt: new Date().toISOString(),
    dataSource: 'lighthouse_lab',
    scores: { performance: null, accessibility: null, bestPractices: null, seo: null },
    coreWebVitals: { lcp: null, inp: null, cls: null, fcp: null, ttfb: null },
    opportunities: [],
    diagnostics: [],
  };
}

export function createPageSpeedService(opts: { apiKey?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {}): PageSpeedService {
  const f = opts.fetchImpl ?? fetch;
  const apiKey = opts.apiKey?.trim() || undefined;
  const timeoutMs = opts.timeoutMs ?? 60_000;

  async function runAudit(url: string, strategy: 'mobile' | 'desktop'): Promise<PageSpeedStrategyReport> {
    const q = new URLSearchParams({ url, strategy });
    for (const cat of CATEGORIES) q.append('category', cat);
    if (apiKey) q.set('key', apiKey);

    try {
      const res = await f(`${PAGESPEED_ENDPOINT}?${q.toString()}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 429) {
        return unavailableReport(url, strategy, 'quota_exceeded');
      }
      if (!res.ok) {
        return unavailableReport(url, strategy, 'http_error');
      }
      const data = (await res.json()) as RawPsiResponse;
      const lr = data?.lighthouseResult;
      if (!lr || typeof lr !== 'object') {
        return unavailableReport(url, strategy, 'invalid_response');
      }

      const cats = lr.categories ?? {};
      const audits = lr.audits ?? {};
      const auditValues = Object.values(audits);

      const opportunities: PageSpeedOpportunity[] = auditValues
        .filter((a) => a?.details?.type === 'opportunity' && typeof a.score === 'number' && a.score < 1 && a.id && a.title)
        .sort((a, b) => (b.details?.overallSavingsMs ?? 0) - (a.details?.overallSavingsMs ?? 0))
        .slice(0, 10)
        .map((a) => ({
          id: String(a.id),
          title: String(a.title),
          description: String(a.description ?? ''),
          displayValue: a.displayValue ?? null,
          savingsMs: typeof a.details?.overallSavingsMs === 'number' ? Math.round(a.details.overallSavingsMs) : null,
        }));

      const diagnostics: PageSpeedDiagnostic[] = auditValues
        .filter((a) => typeof a.score === 'number' && a.score < 0.9 && a.details?.type !== 'opportunity' && a.id && a.title)
        .slice(0, 10)
        .map((a) => ({
          id: String(a.id),
          title: String(a.title),
          description: String(a.description ?? ''),
          displayValue: a.displayValue ?? null,
        }));

      return {
        strategy,
        status: 'ok',
        requestedUrl: url,
        finalUrl: lr.finalDisplayedUrl || lr.finalUrl || url,
        fetchedAt: lr.fetchTime ?? new Date().toISOString(),
        dataSource: 'lighthouse_lab',
        scores: {
          performance: toScore100(cats.performance?.score),
          accessibility: toScore100(cats.accessibility?.score),
          bestPractices: toScore100(cats['best-practices']?.score),
          seo: toScore100(cats.seo?.score),
        },
        coreWebVitals: {
          lcp: audits['largest-contentful-paint']?.displayValue ?? null,
          inp: audits['interaction-to-next-paint']?.displayValue ?? null,
          cls: audits['cumulative-layout-shift']?.displayValue ?? null,
          fcp: audits['first-contentful-paint']?.displayValue ?? null,
          ttfb: audits['server-response-time']?.displayValue ?? null,
        },
        opportunities,
        diagnostics,
      };
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        return unavailableReport(url, strategy, 'timeout');
      }
      return unavailableReport(url, strategy, 'network_error');
    }
  }

  return {
    runAudit,
    async runFullAudit(url) {
      const [mobile, desktop] = await Promise.all([runAudit(url, 'mobile'), runAudit(url, 'desktop')]);
      return { mobile, desktop };
    },
    async mobilePerformance(url) {
      const mobile = await runAudit(url, 'mobile');
      if (mobile.status !== 'ok' || mobile.scores.performance === null) return null;
      return { performance: mobile.scores.performance, fetchedAt: mobile.fetchedAt };
    },
  };
}
