/**
 * Small, polite crawl of a lead's website for the instant audit.
 *
 * Every request goes through safeFetch (public IPv4 only, private/link-local/localhost blocked,
 * every redirect re-validated, HTTPS->HTTP downgrade refused, size and time capped).
 * No JavaScript is run, no login, CAPTCHA or bot wall is bypassed: a blocked or failed
 * request is recorded as such and the dependent checks stay "Not checked".
 *
 * Scope: only the submitted site is fetched. Every request is limited to the site's own
 * origins (http/https, with and without "www."), so a redirect to another domain is refused
 * and never scored as the lead's site. robots.txt is read first and its rules for our
 * product token (or "*") are obeyed for every page and link check.
 */
import { safeFetch, type SafeFetchOptions, type SafeFetchResult } from '../safe-fetch.service';
import { analyzePage, type PageSignals } from './analyze';
import { ALLOW_ALL, DISALLOW_ALL, isAllowed, parseRobots, type RobotsPolicy } from './robots';

export type Fetcher = (url: string, options: SafeFetchOptions) => Promise<SafeFetchResult>;

export type FetchFailureKind =
  | 'timeout'
  | 'blocked'
  | 'not_found'
  | 'server_error'
  | 'too_large'
  | 'unsafe_url'
  | 'not_html'
  | 'network'
  /** The request left the submitted site (e.g. a redirect to another domain). */
  | 'off_site'
  /** robots.txt asks crawlers not to fetch this URL. */
  | 'robots_disallowed'
  /** robots.txt could not be fetched (5xx, 429, timeout): treated as "disallow all" (RFC 9309). */
  | 'robots_unreachable';

export interface CrawlLimits {
  maxPages: number;
  maxLinkChecks: number;
  perRequestTimeoutMs: number;
  totalBudgetMs: number;
  maxBytes: number;
}

export const DEFAULT_LIMITS: CrawlLimits = {
  maxPages: 8,
  maxLinkChecks: 80,
  perRequestTimeoutMs: 10_000,
  totalBudgetMs: 45_000,
  maxBytes: 2_000_000,
};

export interface CrawlResult {
  startUrl: string;
  /** Final URL of the homepage after redirects, when it loaded. */
  homepageUrl: string | null;
  homepageRedirected: boolean;
  homepageRedirectCount?: number;
  /** Why the homepage could not be audited; null when it loaded. */
  homepageFailure: { kind: FetchFailureKind; statusCode?: number } | null;
  pages: PageSignals[];
  pageFailures: { url: string; kind: FetchFailureKind; statusCode?: number }[];
  robotsTxt: { found: boolean; sitemaps: string[] } | null;
  /** Internal URLs not fetched because robots.txt disallows them. */
  robotsSkipped: number;
  /** Why robots.txt could not be read, when it could not (for operator logs; never shown). */
  robotsError: string | null;
  sitemapFound: boolean | null;
  /** Page addresses listed in the sitemap (capped). Addresses only; these pages are not fetched. */
  sitemapUrls?: string[];
  /** Every listed sitemap file was read, so sitemapUrls is the site's full own list of pages. */
  sitemapComplete?: boolean;
  /** /favicon.ico answers with an image (browsers use it when no icon link is declared). */
  faviconFound: boolean | null;
  compressionSupported?: boolean | null;
  compressionEncoding?: string | null;
  links: { uniqueInternal: number; checked: number; broken: string[]; complete: boolean };
  budgetExhausted: boolean;
  /** Homepage requests made: 2 when the first attempt hit a temporary failure and was retried. */
  homepageAttempts?: number;
}

/** A retry gets a longer time limit than the first try, within the overall crawl budget. */
export const HOMEPAGE_RETRY_TIMEOUT_MS = 15_000;
const HOMEPAGE_RETRY_DELAY_MS = 1_000;
/** Below this much time left, a retry could not finish usefully. */
const MIN_RETRY_BUDGET_MS = 5_000;

/** Failures worth one more try: the site was slow or briefly unavailable, not refusing us. */
const isTemporaryError = (kind: FetchFailureKind) => kind === 'timeout' || kind === 'network';
const isTemporaryStatus = (code: number) => code === 408 || code === 429 || code >= 500;

/** Pages most likely to hold the things the Catch checks look for. */
const PRIORITY = /contact|quote|estimate|book|schedul|service|repair|install|ac-|air-|heating|cooling|furnace|hvac|about|area|location|financ|emergency/i;
const MAX_SITEMAP_FILES = 6;
const MAX_SITEMAP_URLS = 2000;
const locs = (xml: string) => [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)/gi)].map((m) => m[1]!.replace(/&amp;/g, '&'));
const TEXT_TYPES = ['text/plain', 'text/html'] as const;
const XML_TYPES = ['application/xml', 'text/xml', 'text/html'] as const;
const ICON_TYPES = ['image/x-icon', 'image/vnd.microsoft.icon', 'image/ico', 'image/png', 'image/svg+xml', 'image/gif', 'image/jpeg', 'image/webp'] as const;
// /cdn-cgi/ is Cloudflare's own path: /cdn-cgi/l/email-protection answers 404 to a crawler but is
// rewritten into a working mailto: link in the browser, so it is never a broken link.
const SKIP =/\.(pdf|jpe?g|png|gif|webp|svg|zip|docx?|xlsx?|mp4|mp3)(\?|$)|\/(wp-admin|wp-login|cart|checkout|account|login|feed)\b|\/cdn-cgi\//i;

export function classifyError(err: unknown): FetchFailureKind {
  const msg = err instanceof Error ? err.message : String(err);
  if (/timed out|timeout/i.test(msg)) return 'timeout';
  if (/exceeds maximum allowed size/i.test(msg)) return 'too_large';
  if (/origin does not match/i.test(msg)) return 'off_site';
  if (/not allowed|private|reserved|loopback|localhost|link-local|unsafe|credentials|HTTPS to HTTP|Invalid URL|Only http/i.test(msg)) return 'unsafe_url';
  return 'network';
}

function statusFailure(code: number): FetchFailureKind | null {
  if (code === 401 || code === 403 || code === 429 || code === 451) return 'blocked';
  if (code === 404 || code === 410) return 'not_found';
  if (code >= 500) return code === 503 ? 'blocked' : 'server_error';
  if (code >= 400) return 'not_found';
  return null;
}

/** The site's own origins: http and https, with and without "www.", same port. */
export function siteOrigins(url: string): string[] {
  const u = new URL(url);
  const bare = u.hostname.replace(/^www\./i, '');
  const port = u.port ? `:${u.port}` : '';
  return ['https:', 'http:'].flatMap((proto) => [`${proto}//${bare}${port}`, `${proto}//www.${bare}${port}`]);
}

const isHtml = (r: SafeFetchResult) => {
  const ct = String(r.headers['content-type'] ?? '').toLowerCase();
  return ct === '' || ct.includes('html');
};

/**
 * safeFetch throws "Website returned HTTP <code>" for any non-2xx answer that is not a
 * redirect. The crawler needs the status (404 = broken link, 403 = blocked, robots.txt rules
 * per status), so that error becomes a result with the status code and an empty body.
 */
export function withHttpStatus(fetcher: Fetcher): Fetcher {
  return async (url, options) => {
    try {
      return await fetcher(url, options);
    } catch (err) {
      const m = /Website returned HTTP (\d{3})\b/.exec(err instanceof Error ? err.message : '');
      if (!m) throw err;
      return { url, statusCode: Number(m[1]), headers: {}, body: Buffer.alloc(0) };
    }
  };
}

export async function crawlWebsite(website: string, deps: { fetcher?: Fetcher; limits?: Partial<CrawlLimits>; now?: () => number; sleep?: (ms: number) => Promise<void>; skipTechnicalProbes?: boolean } = {}): Promise<CrawlResult> {
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const fetcher = withHttpStatus(deps.fetcher ?? safeFetch);
  const now = deps.now ?? Date.now;
  const deadline = now() + limits.totalBudgetMs;
  const timeLeft = () => deadline - now();
  let origins = siteOrigins(website);
  const opts = (maxBytes = limits.maxBytes, allowedContentTypes?: readonly string[]): SafeFetchOptions => ({
    timeoutMs: Math.max(1, Math.min(limits.perRequestTimeoutMs, timeLeft())),
    maxBytes,
    maxRedirects: 5,
    allowedOrigins: origins,
    ...(allowedContentTypes ? { allowedContentTypes } : {}),
  });
  /** Defence in depth: the final URL must still be on the site (also checked inside safeFetch). */
  const onSite = (u: string) => {
    try {
      return origins.includes(new URL(u).origin);
    } catch {
      return false;
    }
  };

  const result: CrawlResult = {
    startUrl: website,
    homepageUrl: null,
    homepageRedirected: false,
    homepageRedirectCount: 0,
    homepageFailure: null,
    pages: [],
    pageFailures: [],
    robotsTxt: null,
    robotsSkipped: 0,
    robotsError: null,
    sitemapFound: null,
    sitemapUrls: [],
    sitemapComplete: false,
    faviconFound: null,
    compressionSupported: null,
    compressionEncoding: null,
    links: { uniqueInternal: 0, checked: 0, broken: [], complete: false },
    budgetExhausted: false,
  };

  // 1. robots.txt first: its rules decide what we may fetch, including the homepage.
  const robotsCache = new Map<string, RobotsPolicy>();
  const loadRobots = async (origin: string): Promise<RobotsPolicy> => {
    const cached = robotsCache.get(origin);
    if (cached) return cached;
    let policy: RobotsPolicy = DISALLOW_ALL;
    // One retry for a transient failure (timeout, DNS or connection error) before treating
    // robots.txt as unreachable, which (RFC 9309) means "disallow all".
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const r = await fetcher(`${origin}/robots.txt`, opts(200_000, TEXT_TYPES));
        if (r.statusCode >= 200 && r.statusCode < 300) {
          policy = parseRobots(r.body.toString('utf8'));
          result.robotsTxt = { found: true, sitemaps: policy.sitemaps };
        } else if (r.statusCode === 429 || r.statusCode >= 500) {
          policy = DISALLOW_ALL;
          result.robotsError = `http_${r.statusCode}`;
        } else {
          // 4xx (no file, or access refused): RFC 9309 says crawl as if there were no rules.
          policy = ALLOW_ALL;
          if (statusFailure(r.statusCode) === 'not_found') result.robotsTxt = { found: false, sitemaps: [] };
        }
        break;
      } catch (err) {
        const kind = classifyError(err);
        const msg = err instanceof Error ? err.message : '';
        // An unreadable file (wrong content type, oversized, off-site redirect) has no rules we
        // can apply; an unreachable one (timeout, network) means "disallow all".
        const unreachable = kind === 'timeout' || (kind === 'network' && !/Unsupported content type/.test(msg));
        policy = unreachable ? DISALLOW_ALL : ALLOW_ALL;
        result.robotsError = `${kind}: ${msg.slice(0, 120)}`;
        if (!unreachable || attempt === 2 || timeLeft() < 3000) break;
      }
    }
    robotsCache.set(origin, policy);
    return policy;
  };

  let robots = await loadRobots(new URL(website).origin);
  if (!isAllowed(robots, website)) {
    result.homepageFailure = { kind: robots.mode === 'disallow_all' ? 'robots_unreachable' : 'robots_disallowed' };
    return result;
  }

  // 2. Homepage. Everything else depends on it, so one slow answer must not lose the whole
  // website section: a timeout, network error or temporary HTTP error (408, 429, 5xx) is
  // retried once with a longer limit. A refusal (403) or missing page (404) is not retried.
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let home: SafeFetchResult | null = null;
  result.homepageAttempts = 0;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    result.homepageAttempts = attempt;
    const options = attempt === 1 ? opts() : { ...opts(), timeoutMs: Math.max(1, Math.min(HOMEPAGE_RETRY_TIMEOUT_MS, timeLeft())) };
    let temporary = false;
    try {
      home = await fetcher(website, options);
      temporary = isTemporaryStatus(home.statusCode);
    } catch (err) {
      home = null;
      result.homepageFailure = { kind: classifyError(err) };
      temporary = isTemporaryError(result.homepageFailure.kind);
    }
    if (!temporary || attempt === 2 || timeLeft() < MIN_RETRY_BUDGET_MS + HOMEPAGE_RETRY_DELAY_MS) break;
    await sleep(HOMEPAGE_RETRY_DELAY_MS);
  }
  if (!home) return result;
  result.homepageFailure = null;
  if (!onSite(home.url)) {
    result.homepageFailure = { kind: 'off_site', statusCode: home.statusCode };
    return result;
  }
  const homeStatus = statusFailure(home.statusCode);
  if (homeStatus) {
    result.homepageFailure = { kind: homeStatus, statusCode: home.statusCode };
    return result;
  }
  if (!isHtml(home)) {
    result.homepageFailure = { kind: 'not_html', statusCode: home.statusCode };
    return result;
  }
  const origin = new URL(home.url).origin;
  // The homepage may have moved to the www / https variant: use that origin's robots.txt.
  if (origin !== new URL(website).origin) {
    origins = siteOrigins(home.url);
    robots = await loadRobots(origin);
    if (!isAllowed(robots, home.url)) {
      result.homepageFailure = { kind: robots.mode === 'disallow_all' ? 'robots_unreachable' : 'robots_disallowed' };
      return result;
    }
  }
  const homeSignals = analyzePage({ url: home.url, statusCode: home.statusCode, headers: home.headers, body: home.body });
  result.homepageUrl = home.url;
  result.homepageRedirected = new URL(home.url).toString() !== new URL(website).toString();
  result.homepageRedirectCount = typeof home.redirectCount === 'number' ? home.redirectCount : result.homepageRedirected ? 1 : 0;
  result.pages.push(homeSignals);

  // 3. A few more pages, most relevant first (only those robots.txt allows).
  const seen = new Set<string>([home.url, website]);
  const robotsBlocked = new Set<string>();
  const candidates = homeSignals.internalLinks
    .filter((u) => !SKIP.test(u) && !seen.has(u) && onSite(u))
    .filter((u) => {
      if (isAllowed(robots, u)) return true;
      robotsBlocked.add(u);
      return false;
    })
    .sort((a, b) => Number(PRIORITY.test(b)) - Number(PRIORITY.test(a)));
  for (const url of candidates) {
    if (result.pages.length >= limits.maxPages) break;
    if (timeLeft() < 1500) {
      result.budgetExhausted = true;
      break;
    }
    seen.add(url);
    try {
      const r = await fetcher(url, opts());
      const bad = statusFailure(r.statusCode);
      if (!onSite(r.url)) result.pageFailures.push({ url, kind: 'off_site', statusCode: r.statusCode });
      else if (bad) result.pageFailures.push({ url, kind: bad, statusCode: r.statusCode });
      else if (isHtml(r)) result.pages.push(analyzePage({ url: r.url, statusCode: r.statusCode, headers: r.headers, body: r.body }));
    } catch (err) {
      result.pageFailures.push({ url, kind: classifyError(err) });
    }
  }

  if (timeLeft() > 1500) {
    const sitemapUrl = result.robotsTxt?.sitemaps[0] ?? `${origin}/sitemap.xml`;
    try {
      const r = await fetcher(sitemapUrl, opts(500_000, XML_TYPES));
      const xml = r.body.toString('utf8');
      result.sitemapFound = r.statusCode === 200 && /<(urlset|sitemapindex)[\s>]/i.test(xml);
      if (result.sitemapFound) {
        const urls = new Set<string>();
        let complete = (result.robotsTxt?.sitemaps.length ?? 0) <= 1;
        const addAll = (list: string[]) => {
          for (const u of list) {
            if (urls.size >= MAX_SITEMAP_URLS) complete = false;
            else if (onSite(u)) urls.add(u);
          }
        };
        if (/<sitemapindex[\s>]/i.test(xml)) {
          // Page sitemaps first: posts, tags and authors say nothing about services or locations.
          const files = locs(xml).filter(onSite);
          const pageFiles = files.filter((u) => !/(post_tag|category|author|tag|video|image|news)[^/]*\.xml/i.test(u));
          if (pageFiles.length > MAX_SITEMAP_FILES) complete = false;
          for (const file of pageFiles.slice(0, MAX_SITEMAP_FILES)) {
            if (timeLeft() < 1500 || !isAllowed(robots, file)) {
              complete = false;
              break;
            }
            try {
              const child = await fetcher(file, opts(500_000, XML_TYPES));
              const body = child.body.toString('utf8');
              if (child.statusCode === 200 && /<urlset[\s>]/i.test(body)) addAll(locs(body));
              else complete = false;
            } catch {
              complete = false;
            }
          }
        } else {
          addAll(locs(xml));
        }
        result.sitemapUrls = [...urls];
        result.sitemapComplete = complete && urls.size > 0;
      }
      if (!result.sitemapFound && statusFailure(r.statusCode) === 'blocked') result.sitemapFound = null;
    } catch (err) {
      result.sitemapFound = classifyError(err) === 'too_large' ? true : null;
    }
  }

  if (timeLeft() > 1500 && !homeSignals.favicon && !deps.skipTechnicalProbes) {
    try {
      const r = await fetcher(`${origin}/favicon.ico`, opts(200_000, ICON_TYPES));
      result.faviconFound = r.statusCode === 200 && r.body.length > 0;
    } catch (err) {
      // A non-image answer (e.g. an HTML 404 page) means there is no favicon file.
      result.faviconFound = /Unsupported content type/.test(err instanceof Error ? err.message : '') ? false : null;
    }
  }

  if (timeLeft() > 1500 && !deps.skipTechnicalProbes) {
    const parseEncoding = (headers: Record<string, string | string[] | undefined>) => {
      const enc = String(headers['content-encoding'] ?? '').toLowerCase().trim();
      return /\b(br|gzip|deflate|zstd)\b/.test(enc) ? enc : null;
    };
    try {
      let probed = await fetcher(home.url, { ...opts(1024), method: 'HEAD', acceptEncoding: 'gzip, br', headersOnly: true });
      let enc = probed.statusCode >= 200 && probed.statusCode < 300 ? parseEncoding(probed.headers) : null;
      if (!enc && timeLeft() > 1500) {
        probed = await fetcher(home.url, { ...opts(1024), method: 'GET', acceptEncoding: 'gzip, br', headersOnly: true });
        enc = probed.statusCode >= 200 && probed.statusCode < 300 ? parseEncoding(probed.headers) : null;
      }
      if (probed.statusCode >= 200 && probed.statusCode < 300) {
        result.compressionSupported = Boolean(enc);
        result.compressionEncoding = enc;
      }
    } catch {
      result.compressionSupported = null;
    }
  }

  // 4. Broken internal links: every unique internal link from the crawled pages, up to a cap.
  const allLinks = new Set<string>();
  for (const p of result.pages) for (const l of p.internalLinks) if (!SKIP.test(l) && onSite(l)) allLinks.add(l);
  const crawledOk = new Set(result.pages.map((p) => p.url));
  result.links.uniqueInternal = allLinks.size;
  let checkedAll = true;
  for (const url of allLinks) {
    // robots.txt forbids checking this link, so the broken-link count cannot be complete.
    if (!isAllowed(robots, url)) {
      robotsBlocked.add(url);
      checkedAll = false;
      continue;
    }
    if (result.links.checked >= limits.maxLinkChecks || timeLeft() < 1000) {
      checkedAll = false;
      if (timeLeft() < 1000) result.budgetExhausted = true;
      break;
    }
    result.links.checked += 1;
    const known = result.pageFailures.find((f) => f.url === url);
    if (crawledOk.has(url) || (seen.has(url) && !known)) continue;
    if (known) {
      if (known.kind === 'not_found') result.links.broken.push(url);
      // A timeout or network error says nothing about the link, so the count is incomplete.
      else if (known.kind !== 'blocked' && known.kind !== 'too_large') checkedAll = false;
      continue;
    }
    try {
      const r = await fetcher(url, { ...opts(64_000), headersOnly: true });
      if (statusFailure(r.statusCode) === 'not_found') result.links.broken.push(url);
    } catch (err) {
      // An oversized page, a non-HTML file or a redirect to another site all answered, so the
      // link is alive. Timeouts and network errors say nothing: the count is incomplete.
      const kind = classifyError(err);
      const alive = kind === 'too_large' || kind === 'off_site' || /Unsupported content type/.test(err instanceof Error ? err.message : '');
      if (!alive) checkedAll = false;
    }
  }
  result.links.complete = checkedAll;
  result.robotsSkipped = robotsBlocked.size;
  return result;
}
