/**
 * Images for the growth report PDF: each business's own logo (from its website) and, when a
 * Maps Static API key is configured, a map of the business and its competitors.
 *
 * Everything is optional. Any failure (timeout, blocked site, unsupported format, API refused)
 * gives null and the PDF falls back to a letter tile or leaves the map out. Website requests go
 * through safeFetch (public addresses only, size and time limits). The Maps API key is only sent
 * to Google and is never logged or printed: the PDF gets the image bytes, not the URL.
 */
import { parse } from 'node-html-parser';

import { safeFetch } from '../safe-fetch.service';
import type { GrowthReport } from './types';

export interface PdfAssets {
  /** The audited business's logo, or null. */
  selfLogo: Buffer | null;
  /** One entry per competitor in report order, null when no usable logo was found. */
  competitorLogos: (Buffer | null)[];
  /** Map of the business and its competitors (PNG), or null. */
  map: Buffer | null;
}

export type PdfAssetFetcher = (report: GrowthReport) => Promise<PdfAssets>;

export const NO_ASSETS: PdfAssets = { selfLogo: null, competitorLogos: [], map: null };

type Fetcher = typeof safeFetch;

const HTML_TYPES = ['text/html', 'application/xhtml+xml'] as const;
const IMAGE_TYPES = ['image/png', 'image/x-png', 'image/jpeg', 'image/jpg', 'image/pjpeg', 'application/octet-stream'] as const;
const PAGE_TIMEOUT_MS = 6_000;
const IMAGE_TIMEOUT_MS = 5_000;
const MAX_IMAGE_BYTES = 1_500_000;
const MAX_CANDIDATES = 4;

/** PNG and JPEG are the formats the PDF library can draw. */
export function imageKind(b: Buffer | null | undefined): 'png' | 'jpeg' | null {
  if (!b || b.length < 8) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  return null;
}

const UNSUPPORTED_EXT = /\.(svg|ico|webp|gif|avif|bmp)(\?|#|$)/i;

/** Logo candidates named in a homepage, best first: touch icons, large PNG icons, then the share image. */
export function logoCandidates(html: string, pageUrl: string): string[] {
  const root = parse(html);
  const abs = (href: string | undefined) => {
    if (!href) return null;
    try {
      const u = new URL(href.trim(), pageUrl);
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
    } catch {
      return null;
    }
  };
  const touch: string[] = [];
  const icons: { url: string; size: number }[] = [];
  for (const link of root.querySelectorAll('link[rel][href]')) {
    const rel = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
    const url = abs(link.getAttribute('href'));
    if (!url || UNSUPPORTED_EXT.test(url)) continue;
    if (rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed')) touch.push(url);
    else if (rel.includes('icon')) {
      const size = Math.max(0, ...(link.getAttribute('sizes') ?? '').split(/\s+/).map((s) => Number.parseInt(s, 10) || 0));
      const png = /png/i.test(link.getAttribute('type') ?? '') || /\.png(\?|#|$)/i.test(url);
      if (png && (size === 0 || size >= 64)) icons.push({ url, size });
    }
  }
  icons.sort((a, z) => z.size - a.size);
  const share = ['meta[property="og:image"]', 'meta[name="og:image"]', 'meta[name="twitter:image"]']
    .map((sel) => abs(root.querySelector(sel)?.getAttribute('content')))
    .filter((u): u is string => Boolean(u) && !UNSUPPORTED_EXT.test(u!));
  let rootTouch: string | null = null;
  try {
    rootTouch = new URL('/apple-touch-icon.png', pageUrl).toString();
  } catch {
    rootTouch = null;
  }
  const all = [...touch, ...icons.map((i) => i.url), ...(rootTouch ? [rootTouch] : []), ...share];
  return [...new Set(all)].slice(0, MAX_CANDIDATES);
}

async function fetchImage(url: string, fetcher: Fetcher): Promise<Buffer | null> {
  try {
    const res = await fetcher(url, { timeoutMs: IMAGE_TIMEOUT_MS, maxBytes: MAX_IMAGE_BYTES, allowedContentTypes: IMAGE_TYPES });
    if (res.statusCode < 200 || res.statusCode >= 300) return null;
    return imageKind(res.body) ? res.body : null;
  } catch {
    return null;
  }
}

/** The business's own logo from its homepage, or null. */
export async function fetchLogo(website: string | null, fetcher: Fetcher = safeFetch): Promise<Buffer | null> {
  if (!website) return null;
  let page: { url: string; body: Buffer; statusCode: number };
  try {
    page = await fetcher(website, { timeoutMs: PAGE_TIMEOUT_MS, maxBytes: 1_000_000, allowedContentTypes: HTML_TYPES });
  } catch {
    return null;
  }
  if (page.statusCode < 200 || page.statusCode >= 300) return null;
  for (const url of logoCandidates(page.body.toString('utf8'), page.url || website)) {
    const img = await fetchImage(url, fetcher);
    if (img) return img;
  }
  return null;
}

/** Maps Static API URL: the business in brand blue, competitors numbered in red. Null without addresses. */
export function staticMapUrl(report: GrowthReport, apiKey: string): string | null {
  const clean = (s: string | null | undefined) => (s ?? '').replace(/[|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  const params = new URLSearchParams({ size: '640x400', scale: '2', maptype: 'roadmap', language: 'en' });
  let count = 0;
  const self = clean(report.business.address);
  if (self) {
    params.append('markers', `color:0x2748C9|label:Y|${self}`);
    count += 1;
  }
  report.competitors.competitors.slice(0, 9).forEach((c, i) => {
    const addr = clean(c.address);
    if (!addr) return;
    params.append('markers', `color:0xE5484D|label:${i + 1}|${addr}`);
    count += 1;
  });
  if (count < 2) return null;
  params.set('key', apiKey);
  return `https://maps.googleapis.com/maps/api/staticmap?${params.toString()}`;
}

export async function fetchStaticMap(report: GrowthReport, apiKey: string | undefined, fetchImpl: typeof fetch = fetch): Promise<Buffer | null> {
  if (!apiKey) return null;
  const url = staticMapUrl(report, apiKey);
  if (!url) return null;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return imageKind(buf) === 'png' ? buf : null;
  } catch {
    return null;
  }
}

export function createPdfAssetFetcher(opts: { staticMapsApiKey?: string | undefined; fetcher?: Fetcher; fetchImpl?: typeof fetch } = {}): PdfAssetFetcher {
  const fetcher = opts.fetcher ?? safeFetch;
  return async (report) => {
    const [selfLogo, competitorLogos, map] = await Promise.all([
      fetchLogo(report.business.website, fetcher),
      Promise.all(report.competitors.competitors.map((c) => fetchLogo(c.website, fetcher))),
      fetchStaticMap(report, opts.staticMapsApiKey, opts.fetchImpl),
    ]);
    return { selfLogo, competitorLogos, map };
  };
}
