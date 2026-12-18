/**
 * Safe Google Business Profile (GBP) URL resolver with SSRF protections.
 *
 * Resolves supported Google Maps / short links using manually controlled redirects,
 * transport-level pinned DNS lookup (preventing DNS rebinding / TOCTOU while preserving
 * TLS SNI and Host headers), private/special-purpose IPv4 & IPv6 blocking, strict port
 * and Google-domain allowlisting, timeouts, and response-size caps.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

import { normalizeGbpLink } from '../validators/normalize';

export type GbpManualReviewReason =
  | 'missing_gbp_link'
  | 'invalid_gbp_url'
  | 'ssrf_blocked'
  | 'unexpected_redirect_host'
  | 'too_many_redirects'
  | 'redirect_loop'
  | 'response_too_large'
  | 'http_error'
  | 'place_id_not_found';

export type GbpTransientReason = 'timeout' | 'network_error' | 'rate_limited' | 'upstream_5xx';

export interface MapsPlaceHints {
  businessName: string;
  latitude: number | null;
  longitude: number | null;
  cidHex: string | null;
  kgId: string | null;
}

export type GbpResolutionResult =
  | {
      status: 'resolved';
      resolvedUrl: string;
      placeId: string;
      source: 'url' | 'html';
    }
  | {
      status: 'needs_places_lookup';
      resolvedUrl: string;
      hints: MapsPlaceHints;
    }
  | {
      status: 'manual_review';
      reason: GbpManualReviewReason;
      resolvedUrl: string | null;
      detail: string;
    }
  | {
      status: 'transient_error';
      reason: GbpTransientReason;
      detail: string;
    };

export interface TransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  bodyText: string;
  remoteIp?: string;
}

export type TransportRequestFn = (params: {
  url: URL;
  timeoutMs: number;
  maxResponseBytes: number;
  lookupHost: (hostname: string) => Promise<string[]>;
}) => Promise<TransportResponse>;

export interface GbpResolverOptions {
  requestImpl?: TransportRequestFn;
  lookupHost?: (hostname: string) => Promise<string[]>;
  timeoutMs?: number;
  maxRedirects?: number;
  maxResponseBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024; // 256 KB
const PLACE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
const HTML_PLACE_ID_RE = /(?:query_place_id|place_id|placeId|data-pid)["']?\s*[:=]\s*["']?(ChIJ[A-Za-z0-9_-]{10,196})/;
const GOOGLE_HOST_RE = /^(?:www\.|maps\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?$/;

/**
 * Validates redirect destinations during GBP short-link resolution.
 * More permissive than `normalizeGbpLink()` (which validates initial user input)
 * so legitimate Google redirects such as `share.google` -> `www.google.com/search?kgmid=...`
 * or `maps.google.com/?cid=...` succeed while unrelated Google paths (`/accounts/`, `/drive/`)
 * and all non-Google hosts remain strictly rejected.
 */
export function isApprovedGbpRedirectUrl(url: URL): boolean {
  if (normalizeGbpLink(url.toString()) !== null) return true;
  const host = url.hostname.toLowerCase();
  if (!GOOGLE_HOST_RE.test(host)) return false;

  const path = url.pathname;
  if (path === '/search' && url.search.length > 1) return true;
  if (path === '/viewer/place' && url.search.length > 1) return true;
  if (path === '/localservices' || path.startsWith('/localservices/')) return true;
  if (host.startsWith('maps.google.') && path === '/' && (url.searchParams.has('cid') || url.searchParams.has('place_id') || url.searchParams.has('q'))) {
    return true;
  }
  return false;
}

class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

class ResponseTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResponseTooLargeError';
  }
}

class RequestTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestTimeoutError';
  }
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = (value << 8) | n;
  }
  return value >>> 0;
}

function inCidr4(ipInt: number, base: string, prefixLen: number): boolean {
  const baseInt = ipv4ToInt(base);
  if (baseInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function isBlockedIpv4Int(n: number): boolean {
  return (
    inCidr4(n, '0.0.0.0', 8) ||
    inCidr4(n, '10.0.0.0', 8) ||
    inCidr4(n, '100.64.0.0', 10) ||
    inCidr4(n, '127.0.0.0', 8) ||
    inCidr4(n, '169.254.0.0', 16) ||
    inCidr4(n, '172.16.0.0', 12) ||
    inCidr4(n, '192.0.0.0', 24) ||
    inCidr4(n, '192.0.2.0', 24) ||
    inCidr4(n, '192.88.99.0', 24) ||
    inCidr4(n, '192.168.0.0', 16) ||
    inCidr4(n, '198.18.0.0', 15) ||
    inCidr4(n, '198.51.100.0', 24) ||
    inCidr4(n, '203.0.113.0', 24) ||
    inCidr4(n, '224.0.0.0', 4) ||
    inCidr4(n, '240.0.0.0', 4)
  );
}

function parseIpv6Groups(rawIp: string): Uint16Array | null {
  const ip = rawIp.toLowerCase();
  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = ipv4ToInt(tok);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(doubleColonParts[0] ?? '');
  if (!left) return null;

  if (doubleColonParts.length === 1) {
    if (left.length !== 8) return null;
    return Uint16Array.from(left);
  }

  const right = parseSide(doubleColonParts[1] ?? '');
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return Uint16Array.from([...left, ...new Array<number>(missing).fill(0), ...right]);
}

function inCidr6(groups: Uint16Array, prefix: number[], prefixBits: number): boolean {
  const fullGroups = Math.floor(prefixBits / 16);
  for (let i = 0; i < fullGroups; i++) {
    if (groups[i] !== (prefix[i] ?? 0)) return false;
  }
  const rem = prefixBits % 16;
  if (rem > 0) {
    const mask = (0xffff << (16 - rem)) & 0xffff;
    if ((groups[fullGroups]! & mask) !== ((prefix[fullGroups] ?? 0) & mask)) return false;
  }
  return true;
}

/** Returns true if an IPv4 or IPv6 literal is loopback, private, link-local, multicast, or special-purpose. */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = stripIpv6Brackets(rawIp.trim().toLowerCase()).split('%')[0] ?? '';
  const family = isIP(ip);
  if (family === 4) {
    const n = ipv4ToInt(ip);
    return n === null ? true : isBlockedIpv4Int(n);
  }
  if (family === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;

    // ::/128 (unspecified) and ::1/128 (loopback)
    if (inCidr6(g, [0, 0, 0, 0, 0, 0, 0, 0], 128) || inCidr6(g, [0, 0, 0, 0, 0, 0, 0, 1], 128)) return true;

    // ::ffff:0:0/96 (IPv4-mapped IPv6, both dotted and hex) and ::/96 (IPv4-compatible)
    if (inCidr6(g, [0, 0, 0, 0, 0, 0xffff], 96) || inCidr6(g, [0, 0, 0, 0, 0, 0], 96)) {
      const v4 = ((g[6]! << 16) | g[7]!) >>> 0;
      return isBlockedIpv4Int(v4);
    }

    // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
    if (inCidr6(g, [0x0064, 0xff9b, 0, 0, 0, 0], 96) || inCidr6(g, [0x0064, 0xff9b, 1], 48)) return true;
    // 100::/64 (Discard-Only)
    if (inCidr6(g, [0x0100, 0, 0, 0], 64)) return true;
    // 2001::/32 (Teredo), 2001:2::/48 (Benchmarking), 2001:db8::/32 (Documentation)
    if (inCidr6(g, [0x2001, 0], 32) || inCidr6(g, [0x2001, 2], 48) || inCidr6(g, [0x2001, 0x0db8], 32)) return true;
    // 2002::/16 (6to4)
    if (inCidr6(g, [0x2002], 16)) return true;
    // fc00::/7 (Unique Local), fe80::/10 (Link-local), ff00::/8 (Multicast)
    if (inCidr6(g, [0xfc00], 7) || inCidr6(g, [0xfe80], 10) || inCidr6(g, [0xff00], 8)) return true;

    return false;
  }
  return true;
}

export function isBlockedHostname(hostname: string): boolean {
  const host = stripIpv6Brackets(hostname.trim().toLowerCase());
  if (!host || host.endsWith('.')) return true;
  if (isIP(host) !== 0) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain') ||
    host === 'ip6-localhost'
  ) {
    return true;
  }
  return false;
}

async function defaultLookupHost(hostname: string): Promise<string[]> {
  const results = await dnsLookup(hostname, { all: true });
  return results.map((r) => r.address);
}

/**
 * Create a Node `net.LookupFunction` that resolves DNS once, validates every returned IP
 * against `isPrivateOrReservedIp()`, and pins the connection to the validated public IP.
 */
export function createPinnedLookup(lookupHost: (hostname: string) => Promise<string[]>) {
  return (
    hostname: string,
    options: { family?: number; all?: boolean },
    callback: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void,
  ): void => {
    if (isIP(stripIpv6Brackets(hostname)) !== 0) {
      callback(new SsrfBlockedError('Direct IP connections are not allowed'), '');
      return;
    }

    lookupHost(hostname)
      .then((ips) => {
        if (!ips.length) {
          callback(new Error(`DNS lookup returned no addresses for ${hostname}`), '');
          return;
        }
        for (const ip of ips) {
          if (isPrivateOrReservedIp(ip)) {
            callback(new SsrfBlockedError(`Hostname resolved to a private or reserved IP: ${ip}`), '');
            return;
          }
        }
        const candidates = ips
          .map((ip) => ({ address: ip, family: isIP(ip) }))
          .filter((entry) => entry.family === 4 || entry.family === 6)
          .filter((entry) => !options.family || options.family === entry.family);

        if (!candidates.length) {
          callback(new Error(`No matching public IP family for ${hostname}`), '');
          return;
        }

        if (options.all) {
          callback(null, [candidates[0]!]);
          return;
        }
        callback(null, candidates[0]!.address, candidates[0]!.family);
      })
      .catch((err: unknown) => {
        callback(err instanceof Error ? err : new Error(String(err)), '');
      });
  };
}

/**
 * Perform a single HTTP/HTTPS request with transport-level pinned DNS lookup,
 * preserving TLS SNI (`servername`) and `Host` header, with strict timeout and byte limit.
 */
export async function pinnedHttpRequest(params: {
  url: URL;
  timeoutMs: number;
  maxResponseBytes: number;
  lookupHost: (hostname: string) => Promise<string[]>;
}): Promise<TransportResponse> {
  const { url, timeoutMs, maxResponseBytes, lookupHost } = params;
  const isHttps = url.protocol === 'https:';
  const transport = isHttps ? https : http;
  const pinnedLookup = createPinnedLookup(lookupHost);

  return new Promise<TransportResponse>((resolve, reject) => {
    let settled = false;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const req = transport.request(
      url,
      {
        method: 'GET',
        lookup: pinnedLookup as unknown as http.RequestOptions['lookup'],
        ...(isHttps ? { servername: url.hostname } : {}),
        headers: {
          Host: url.host,
          'User-Agent': 'RytsenseAuditBot/1.0',
        },
      },
      (res) => {
        const remoteIp = res.socket?.remoteAddress;
        if (remoteIp && isPrivateOrReservedIp(remoteIp)) {
          req.destroy();
          finishError(new SsrfBlockedError(`Connected socket IP is private or reserved: ${remoteIp}`));
          return;
        }

        const contentLengthRaw = res.headers['content-length'];
        if (typeof contentLengthRaw === 'string') {
          const len = Number(contentLengthRaw);
          if (Number.isFinite(len) && len > maxResponseBytes) {
            req.destroy();
            finishError(new ResponseTooLargeError(`Response Content-Length exceeded ${maxResponseBytes} bytes`));
            return;
          }
        }

        const chunks: Buffer[] = [];
        let total = 0;

        res.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
          total += buf.byteLength;
          if (total > maxResponseBytes) {
            req.destroy();
            finishError(new ResponseTooLargeError(`Response exceeded ${maxResponseBytes} bytes`));
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString('utf8'),
            ...(remoteIp ? { remoteIp } : {}),
          });
        });

        res.on('error', (err) => finishError(err));
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finishError(new RequestTimeoutError('GBP URL resolution timed out'));
    }, timeoutMs);

    req.on('error', (err) => finishError(err));
    req.end();
  });
}

/** Extract a Place ID from a Google Maps URL only when explicitly and reliably present. */
export function extractPlaceIdFromUrl(rawUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }

  for (const key of ['place_id', 'query_place_id']) {
    const val = u.searchParams.get(key)?.trim();
    if (val && PLACE_ID_RE.test(val)) return val;
  }

  const q = u.searchParams.get('q')?.trim();
  if (q && /^place_id:/i.test(q)) {
    const val = q.slice('place_id:'.length).trim();
    if (PLACE_ID_RE.test(val)) return val;
  }

  const match = rawUrl.match(/place_id:([A-Za-z0-9_-]{10,200})/i);
  if (match?.[1] && PLACE_ID_RE.test(match[1])) return match[1];

  return null;
}

/**
 * Extract structured business hints (name, coordinates, CID, `/g/...` identifier)
 * from a Google Maps `/maps/place/...` URL. Never treats CID or `/g/...` as a Place ID.
 */
export function extractMapsHintsFromUrl(rawUrl: string): MapsPlaceHints | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }

  if (!GOOGLE_HOST_RE.test(u.hostname.toLowerCase())) return null;
  const placeMatch = /\/maps\/place\/([^/@]+)/.exec(u.pathname);
  if (!placeMatch?.[1]) return null;

  let decodedName: string;
  try {
    decodedName = decodeURIComponent(placeMatch[1].replace(/\+/g, ' ')).trim();
  } catch {
    return null;
  }
  if (!decodedName) return null;

  let latitude: number | null = null;
  let longitude: number | null = null;

  const pinMatch = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/.exec(rawUrl);
  const atMatch = /\/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/.exec(u.pathname);
  const coordSource = pinMatch ?? atMatch;
  if (coordSource?.[1] && coordSource[2]) {
    const lat = Number(coordSource[1]);
    const lng = Number(coordSource[2]);
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      latitude = lat;
      longitude = lng;
    }
  }

  const cidMatch = /!1s0x[0-9a-f]+:(0x[0-9a-f]+)/i.exec(rawUrl);
  const cidHex = cidMatch?.[1]?.toLowerCase() ?? null;

  const kgMatch = /(?:!16s%2Fg%2F|!16s\/g\/|\/g\/)([A-Za-z0-9_-]+)/i.exec(rawUrl);
  const kgId = kgMatch?.[1] ? `/g/${kgMatch[1]}` : null;

  return {
    businessName: decodedName,
    latitude,
    longitude,
    cidHex,
    kgId,
  };
}

function extractPlaceIdFromHtml(html: string): string | null {
  const match = html.match(HTML_PLACE_ID_RE);
  if (match?.[1] && PLACE_ID_RE.test(match[1])) return match[1];
  return null;
}

function isAllowedPort(url: URL): boolean {
  if (!url.port) return true;
  if (url.protocol === 'https:') return url.port === '443';
  if (url.protocol === 'http:') return url.port === '80';
  return false;
}

function validateProtocolAndHost(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: GbpManualReviewReason; detail: string } {
  if (rawUrl.includes('\\')) {
    return { ok: false, reason: 'invalid_gbp_url', detail: 'Malformed URL containing backslash' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'invalid_gbp_url', detail: 'Malformed URL' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: 'ssrf_blocked', detail: `Disallowed protocol: ${parsed.protocol}` };
  }
  if (!isAllowedPort(parsed)) {
    return { ok: false, reason: 'ssrf_blocked', detail: `Disallowed port: ${parsed.port}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'ssrf_blocked', detail: 'Credentials in URL are not allowed' };
  }
  if (isBlockedHostname(parsed.hostname)) {
    return { ok: false, reason: 'ssrf_blocked', detail: `Blocked hostname: ${parsed.hostname}` };
  }
  return { ok: true, url: parsed };
}

function getHeader(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const val = headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0];
  return val;
}

export interface GbpResolver {
  resolve(gbpLink: string | null): Promise<GbpResolutionResult>;
}

export function createGbpResolver(opts: GbpResolverOptions = {}): GbpResolver {
  const requestImpl = opts.requestImpl ?? pinnedHttpRequest;
  const lookupHost = opts.lookupHost ?? defaultLookupHost;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  async function resolve(gbpLink: string | null): Promise<GbpResolutionResult> {
    if (!gbpLink || !gbpLink.trim()) {
      return { status: 'manual_review', reason: 'missing_gbp_link', resolvedUrl: null, detail: 'No GBP link was submitted' };
    }

    const precheck = validateProtocolAndHost(gbpLink.trim());
    if (!precheck.ok) {
      return { status: 'manual_review', reason: precheck.reason, resolvedUrl: null, detail: precheck.detail };
    }

    const normalized = normalizeGbpLink(gbpLink);
    if (!normalized) {
      return { status: 'manual_review', reason: 'invalid_gbp_url', resolvedUrl: null, detail: 'URL is not an accepted Google Business Profile format' };
    }

    // Fast path: if the URL is already a direct Google Maps URL with an explicit Place ID, return without fetching.
    const directPlaceId = extractPlaceIdFromUrl(normalized);
    if (directPlaceId) {
      return { status: 'resolved', resolvedUrl: normalized, placeId: directPlaceId, source: 'url' };
    }

    let currentUrl = normalized;
    const visited = new Set<string>();

    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (visited.has(currentUrl)) {
        return { status: 'manual_review', reason: 'redirect_loop', resolvedUrl: currentUrl, detail: 'Redirect loop detected' };
      }
      visited.add(currentUrl);

      const urlCheck = validateProtocolAndHost(currentUrl);
      if (!urlCheck.ok) {
        return { status: 'manual_review', reason: urlCheck.reason, resolvedUrl: currentUrl, detail: urlCheck.detail };
      }

      let response: TransportResponse;
      try {
        response = await requestImpl({
          url: urlCheck.url,
          timeoutMs,
          maxResponseBytes,
          lookupHost,
        });
      } catch (err) {
        if (err instanceof SsrfBlockedError) {
          return { status: 'manual_review', reason: 'ssrf_blocked', resolvedUrl: currentUrl, detail: err.message };
        }
        if (err instanceof ResponseTooLargeError) {
          return { status: 'manual_review', reason: 'response_too_large', resolvedUrl: currentUrl, detail: err.message };
        }
        if (err instanceof RequestTimeoutError) {
          return { status: 'transient_error', reason: 'timeout', detail: err.message };
        }
        return { status: 'transient_error', reason: 'network_error', detail: err instanceof Error ? err.message : 'Network error' };
      }

      if (response.status >= 300 && response.status < 400) {
        if (hop >= maxRedirects) {
          return { status: 'manual_review', reason: 'too_many_redirects', resolvedUrl: currentUrl, detail: `Exceeded max redirects (${maxRedirects})` };
        }
        const location = getHeader(response.headers, 'location');
        if (!location) {
          return { status: 'manual_review', reason: 'http_error', resolvedUrl: currentUrl, detail: `Redirect ${response.status} missing Location header` };
        }

        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          return { status: 'manual_review', reason: 'invalid_gbp_url', resolvedUrl: currentUrl, detail: 'Malformed redirect Location URL' };
        }

        const nextCheck = validateProtocolAndHost(nextUrl.toString());
        if (!nextCheck.ok) {
          return { status: 'manual_review', reason: nextCheck.reason, resolvedUrl: nextUrl.toString(), detail: nextCheck.detail };
        }

        if (!isApprovedGbpRedirectUrl(nextCheck.url)) {
          return {
            status: 'manual_review',
            reason: 'unexpected_redirect_host',
            resolvedUrl: nextCheck.url.toString(),
            detail: `Redirect target is not an approved Google Business Profile URL: ${nextCheck.url.hostname}${nextCheck.url.pathname}`,
          };
        }

        const approvedNext = nextCheck.url.toString();
        const placeIdFromRedirect = extractPlaceIdFromUrl(approvedNext);
        if (placeIdFromRedirect) {
          return { status: 'resolved', resolvedUrl: approvedNext, placeId: placeIdFromRedirect, source: 'url' };
        }

        currentUrl = approvedNext;
        continue;
      }

      if (response.status === 429 || response.status === 408) {
        return { status: 'transient_error', reason: 'rate_limited', detail: `Google returned HTTP ${response.status}` };
      }
      if (response.status >= 500) {
        return { status: 'transient_error', reason: 'upstream_5xx', detail: `Google returned HTTP ${response.status}` };
      }
      if (response.status < 200 || response.status >= 300) {
        return { status: 'manual_review', reason: 'http_error', resolvedUrl: currentUrl, detail: `Google returned HTTP ${response.status}` };
      }

      if (Buffer.byteLength(response.bodyText, 'utf8') > maxResponseBytes) {
        return { status: 'manual_review', reason: 'response_too_large', resolvedUrl: currentUrl, detail: `Response exceeded ${maxResponseBytes} bytes` };
      }

      const placeIdFromBody = extractPlaceIdFromHtml(response.bodyText);
      if (placeIdFromBody) {
        return { status: 'resolved', resolvedUrl: currentUrl, placeId: placeIdFromBody, source: 'html' };
      }

      const hints = extractMapsHintsFromUrl(currentUrl);
      if (hints) {
        return { status: 'needs_places_lookup', resolvedUrl: currentUrl, hints };
      }

      return {
        status: 'manual_review',
        reason: 'place_id_not_found',
        resolvedUrl: currentUrl,
        detail: 'Could not reliably identify a Google Place ID from the resolved URL',
      };
    }

    return { status: 'manual_review', reason: 'too_many_redirects', resolvedUrl: currentUrl, detail: `Exceeded max redirects (${maxRedirects})` };
  }

  return { resolve };
}
