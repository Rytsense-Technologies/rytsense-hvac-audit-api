/**
 * Normalisers for the landing page inputs. Each returns the cleaned value, or null when the
 * input is not acceptable. They mirror the landing page checks
 * (reference/rytsense-hvac-free-seo-audit.html) and are stricter where the server must be:
 *
 *   GBP link   page: /(google\.[a-z.]+\/maps|maps\.app\.goo\.gl|goo\.gl\/maps|g\.page|share\.google)/i
 *              server: the same hosts, but matched on the parsed URL's host and path, so
 *              "evil.example/?q=google.com/maps" is rejected.
 *   Website    page: /^[^\s]+\.[a-z]{2,}/i after removing http(s)://
 *              server: a real domain name with an alphabetic TLD. IP addresses, localhost,
 *              credentials in the URL and non-http(s) schemes are rejected (the website is
 *              crawled in Milestone 3, so this also keeps internal addresses out).
 *   Phone      page: any non-empty value
 *              server: a US/NANP number (10 digits, or 11 starting with 1). The audit is for
 *              US HVAC companies.
 */

const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const MAX_URL_LENGTH = 2048;

function parseHttpUrl(input: string): URL | null {
  const s = input.trim();
  if (!s || s.length > MAX_URL_LENGTH || /[\s\\\u0000-\u001f\u007f]/.test(s)) return null;
  let u: URL;
  try {
    u = new URL(HAS_SCHEME.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  return u;
}

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/** A public domain name: at least two labels, alphabetic (or punycode) TLD. */
export function isDomainName(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host.length > 253) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  return TLD.test(labels[labels.length - 1] as string) && labels.every((l) => LABEL.test(l));
}

/** "yourcompany.com" -> "https://yourcompany.com/". */
export function normalizeWebsite(input: string): string | null {
  const u = parseHttpUrl(input);
  if (!u || !isDomainName(u.hostname)) return null;
  u.hash = '';
  return u.toString();
}

const GOOGLE_HOST = /^(?:www\.|maps\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?$/;
const isMapsPath = (p: string) => p === '/maps' || p.startsWith('/maps/');
const SHORT_LINK_HOSTS = new Set(['maps.app.goo.gl', 'g.page', 'share.google']);

function isDefaultHttpPort(u: URL): boolean {
  if (!u.port) return true;
  return (u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80');
}

function hasPathTraversalSegment(pathname: string): boolean {
  return pathname.split('/').some((seg) => {
    try {
      const decoded = decodeURIComponent(seg);
      return decoded === '.' || decoded === '..';
    } catch {
      return true;
    }
  });
}

/** Accepts the Google Maps / Business Profile share-link forms the landing page accepts. */
export function normalizeGbpLink(input: string): string | null {
  const u = parseHttpUrl(input);
  if (!u || !isDefaultHttpPort(u)) return null;
  const host = u.hostname.toLowerCase();
  if (!host || host.endsWith('.')) return null;
  const path = u.pathname;
  if (hasPathTraversalSegment(path)) return null;
  const ok =
    (GOOGLE_HOST.test(host) && isMapsPath(path)) ||
    (host === 'goo.gl' && isMapsPath(path)) ||
    (SHORT_LINK_HOSTS.has(host) && path.length > 1);
  if (!ok) return null;
  u.hash = '';
  return u.toString();
}

/** US phone number -> E.164 (+1XXXXXXXXXX). */
export function normalizeUsPhone(input: string): string | null {
  const s = input.trim();
  if (!s || s.length > 40 || !/^\+?[0-9\s().-]+$/.test(s)) return null;
  let digits = s.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  if (!/^[2-9][0-9]{2}[2-9][0-9]{6}$/.test(digits)) return null;
  return `+1${digits}`;
}
