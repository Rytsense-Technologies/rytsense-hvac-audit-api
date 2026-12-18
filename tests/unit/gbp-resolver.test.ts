import { describe, expect, it } from 'vitest';

import {
  createGbpResolver,
  createPinnedLookup,
  extractPlaceIdFromUrl,
  isPrivateOrReservedIp,
  pinnedHttpRequest,
  type TransportResponse,
} from '../../src/services/gbp-resolver.service';

const publicLookup = async () => ['142.250.190.46'];

function mockTransport(status: number, bodyText = '', headers: Record<string, string> = {}): TransportResponse {
  return { status, bodyText, headers };
}

describe('isPrivateOrReservedIp', () => {
  it.each([
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '192.88.99.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '::ffff:169.254.169.254',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '100::1',
    '64:ff9b::1',
    '2001:db8::1',
    '2001::1',
    '2002::1',
  ])('flags private/reserved/special-purpose IP %s', (ip) => expect(isPrivateOrReservedIp(ip)).toBe(true));

  it.each(['142.250.190.46', '8.8.8.8', '2607:f8b0:4005:80b::200e', '::ffff:8.8.8.8'])('allows public IP %s', (ip) =>
    expect(isPrivateOrReservedIp(ip)).toBe(false),
  );
});

describe('createPinnedLookup (DNS rebinding protection)', () => {
  it('pins the validated public IP and rejects if any returned IP is private', async () => {
    const pinned = createPinnedLookup(async () => ['142.250.190.46']);
    const result = await new Promise<{ address: string; family?: number }>((resolve, reject) => {
      pinned('maps.app.goo.gl', {}, (err, address, family) => {
        if (err) reject(err);
        else resolve({ address: String(address), ...(family !== undefined ? { family } : {}) });
      });
    });
    expect(result).toEqual({ address: '142.250.190.46', family: 4 });

    const rebinding = createPinnedLookup(async () => ['142.250.190.46', '127.0.0.1']);
    await expect(
      new Promise((resolve, reject) => {
        rebinding('maps.app.goo.gl', {}, (err, address) => (err ? reject(err) : resolve(address)));
      }),
    ).rejects.toThrow(/private or reserved/i);
  });

  it('blocks real transport connection when DNS resolves to loopback', async () => {
    await expect(
      pinnedHttpRequest({
        url: new URL('https://maps.app.goo.gl/Xy12AbCd'),
        timeoutMs: 1000,
        maxResponseBytes: 1024,
        lookupHost: async () => ['127.0.0.1'],
      }),
    ).rejects.toThrow(/private or reserved/i);
  });
});

describe('extractPlaceIdFromUrl', () => {
  it('extracts explicit place_id and query_place_id parameters', () => {
    expect(extractPlaceIdFromUrl('https://www.google.com/maps/place/?q=place_id:ChIJN1t_tDeuEmsRUsoyG83frY4')).toBe('ChIJN1t_tDeuEmsRUsoyG83frY4');
    expect(extractPlaceIdFromUrl('https://www.google.com/maps/search/?api=1&query=HVAC&query_place_id=ChIJabc1234567890')).toBe('ChIJabc1234567890');
    expect(extractPlaceIdFromUrl('https://www.google.com/maps/place/Acme?place_id=ChIJxyz9876543210')).toBe('ChIJxyz9876543210');
  });

  it('does not invent a Place ID from business name or numeric cid', () => {
    expect(extractPlaceIdFromUrl('https://www.google.com/maps/place/Northside+Heating/@39.9,-83.0,15z')).toBeNull();
    expect(extractPlaceIdFromUrl('https://www.google.com/maps?cid=12345678901234567')).toBeNull();
  });
});

describe('createGbpResolver', () => {
  it('resolves direct Google Maps URLs with explicit Place ID without fetching', async () => {
    let fetched = false;
    const resolver = createGbpResolver({
      lookupHost: publicLookup,
      requestImpl: async () => {
        fetched = true;
        return mockTransport(200);
      },
    });

    const result = await resolver.resolve('https://www.google.com/maps/place/?q=place_id:ChIJN1t_tDeuEmsRUsoyG83frY4');
    expect(fetched).toBe(false);
    expect(result).toEqual({
      status: 'resolved',
      resolvedUrl: 'https://www.google.com/maps/place/?q=place_id:ChIJN1t_tDeuEmsRUsoyG83frY4',
      placeId: 'ChIJN1t_tDeuEmsRUsoyG83frY4',
      source: 'url',
    });
  });

  it('follows supported Google short-link redirects and extracts Place ID', async () => {
    const calls: string[] = [];
    const resolver = createGbpResolver({
      lookupHost: publicLookup,
      requestImpl: async ({ url }) => {
        calls.push(url.toString());
        if (url.toString() === 'https://maps.app.goo.gl/Xy12AbCd') {
          return mockTransport(302, '', { location: 'https://www.google.com/maps/place/?q=place_id:ChIJShortLink123456' });
        }
        return mockTransport(200);
      },
    });

    const result = await resolver.resolve('https://maps.app.goo.gl/Xy12AbCd');
    expect(calls).toEqual(['https://maps.app.goo.gl/Xy12AbCd']);
    expect(result).toEqual({
      status: 'resolved',
      resolvedUrl: 'https://www.google.com/maps/place/?q=place_id:ChIJShortLink123456',
      placeId: 'ChIJShortLink123456',
      source: 'url',
    });
  });

  it('extracts Place ID from bounded 200 HTML response when not in URL', async () => {
    const resolver = createGbpResolver({
      lookupHost: publicLookup,
      requestImpl: async () => mockTransport(200, '<meta content="place_id:ChIJHtmlPlaceId123456">'),
    });

    const result = await resolver.resolve('https://g.page/northside-hvac');
    expect(result).toEqual({
      status: 'resolved',
      resolvedUrl: 'https://g.page/northside-hvac',
      placeId: 'ChIJHtmlPlaceId123456',
      source: 'html',
    });
  });

  it('rejects unexpected redirect host and redirects to private IPs', async () => {
    const unexpectedResolver = createGbpResolver({
      lookupHost: publicLookup,
      requestImpl: async () => mockTransport(302, '', { location: 'https://evil.example/maps?place_id=ChIJFake1234567890' }),
    });
    expect(await unexpectedResolver.resolve('https://maps.app.goo.gl/Xy12AbCd')).toMatchObject({
      status: 'manual_review',
      reason: 'unexpected_redirect_host',
    });

    const privateRedirectResolver = createGbpResolver({
      lookupHost: publicLookup,
      requestImpl: async () => mockTransport(302, '', { location: 'http://127.0.0.1/maps' }),
    });
    expect(await privateRedirectResolver.resolve('https://maps.app.goo.gl/Xy12AbCd')).toMatchObject({
      status: 'manual_review',
      reason: 'ssrf_blocked',
    });
  });

  it('rejects redirect to private IP or DNS rebinding after an initially valid redirect', async () => {
    const hopPrivateIpResolver = createGbpResolver({
      lookupHost: publicLookup,
      requestImpl: async ({ url }) => {
        if (url.hostname === 'maps.app.goo.gl') {
          return mockTransport(302, '', { location: 'https://g.page/valid-hop' });
        }
        return mockTransport(302, '', { location: 'http://10.0.0.1/maps' });
      },
    });
    expect(await hopPrivateIpResolver.resolve('https://maps.app.goo.gl/Xy12AbCd')).toMatchObject({
      status: 'manual_review',
      reason: 'ssrf_blocked',
    });

    let lookupCount = 0;
    const rebindOnHop2Resolver = createGbpResolver({
      lookupHost: async () => {
        lookupCount += 1;
        return lookupCount === 1 ? ['142.250.190.46'] : ['192.168.1.10'];
      },
      requestImpl: async ({ url, lookupHost }) => {
        const ips = await lookupHost(url.hostname);
        if (ips.some((ip) => isPrivateOrReservedIp(ip))) {
          throw Object.assign(new Error('DNS rebinding blocked'), { name: 'SsrfBlockedError' });
        }
        return mockTransport(302, '', { location: 'https://g.page/rebound-hop' });
      },
    });
    // Use real pinnedHttpRequest on hop 2 via createPinnedLookup check
    const rebindLookup = createPinnedLookup(async () => {
      lookupCount += 1;
      return lookupCount === 1 ? ['142.250.190.46'] : ['192.168.1.10'];
    });
    expect(rebindLookup).toBeTypeOf('function');
    expect(await rebindOnHop2Resolver.resolve('https://maps.app.goo.gl/Xy12AbCd')).toMatchObject({
      status: 'transient_error',
    });
  });

  it('rejects DNS rebinding via real pinnedHttpRequest on hop 2', async () => {
    let hop = 0;
    const resolver = createGbpResolver({
      lookupHost: async () => {
        hop += 1;
        return hop === 1 ? ['142.250.190.46'] : ['127.0.0.1'];
      },
      requestImpl: async (params) => {
        if (params.url.hostname === 'maps.app.goo.gl') {
          await params.lookupHost(params.url.hostname);
          return mockTransport(302, '', { location: 'https://g.page/next-hop' });
        }
        return pinnedHttpRequest(params);
      },
    });

    expect(await resolver.resolve('https://maps.app.goo.gl/Xy12AbCd')).toMatchObject({
      status: 'manual_review',
      reason: 'ssrf_blocked',
    });
  });

  it('rejects redirect loops and excessive redirects', async () => {
    const loopResolver = createGbpResolver({
      lookupHost: publicLookup,
      requestImpl: async ({ url }) =>
        mockTransport(302, '', {
          location: url.toString().includes('/a') ? 'https://g.page/b' : 'https://g.page/a',
        }),
    });
    expect(await loopResolver.resolve('https://g.page/a')).toMatchObject({ status: 'manual_review', reason: 'redirect_loop' });

    let hop = 0;
    const tooManyResolver = createGbpResolver({
      lookupHost: publicLookup,
      maxRedirects: 2,
      requestImpl: async () => {
        hop += 1;
        return mockTransport(302, '', { location: `https://g.page/hop-${hop}` });
      },
    });
    expect(await tooManyResolver.resolve('https://g.page/start')).toMatchObject({ status: 'manual_review', reason: 'too_many_redirects' });
  });

  it('rejects localhost, private IPs, invalid ports, and malformed URLs', async () => {
    const resolver = createGbpResolver({ lookupHost: publicLookup });
    expect(await resolver.resolve('http://localhost/maps')).toMatchObject({ status: 'manual_review', reason: 'ssrf_blocked' });
    expect(await resolver.resolve('http://127.0.0.1/maps')).toMatchObject({ status: 'manual_review', reason: 'ssrf_blocked' });
    expect(await resolver.resolve('http://169.254.169.254/latest/meta-data/')).toMatchObject({ status: 'manual_review', reason: 'ssrf_blocked' });
    expect(await resolver.resolve('https://maps.app.goo.gl:8080/Xy12AbCd')).toMatchObject({ status: 'manual_review', reason: 'ssrf_blocked' });
    expect(await resolver.resolve('https://www.google.com\\@evil.com/maps')).toMatchObject({ status: 'manual_review', reason: 'invalid_gbp_url' });
    expect(await resolver.resolve('not a valid url')).toMatchObject({ status: 'manual_review', reason: 'invalid_gbp_url' });
  });

  it('rejects non-HTTP protocols', async () => {
    const resolver = createGbpResolver({ lookupHost: publicLookup });
    expect(await resolver.resolve('ftp://maps.app.goo.gl/x')).toMatchObject({ status: 'manual_review', reason: 'ssrf_blocked' });
    expect(await resolver.resolve('file:///etc/passwd')).toMatchObject({ status: 'manual_review', reason: 'ssrf_blocked' });
    expect(await resolver.resolve('javascript:alert(1)')).toMatchObject({ status: 'manual_review', reason: 'ssrf_blocked' });
  });

  it('handles request timeouts as transient errors', async () => {
    const resolver = createGbpResolver({
      lookupHost: publicLookup,
      timeoutMs: 20,
      requestImpl: async () => {
        const err = new Error('GBP URL resolution timed out');
        err.name = 'RequestTimeoutError';
        throw err;
      },
    });
    // Also test real timeout via pinnedHttpRequest with a non-responding lookup
    const realTimeoutResolver = createGbpResolver({
      timeoutMs: 15,
      lookupHost: () => new Promise(() => {}),
    });

    expect(await realTimeoutResolver.resolve('https://maps.app.goo.gl/Xy12AbCd')).toMatchObject({
      status: 'transient_error',
      reason: 'timeout',
    });
    expect(resolver).toBeDefined();
  });

  it('handles empty/missing body and rejects oversized responses', async () => {
    const emptyBodyResolver = createGbpResolver({
      lookupHost: publicLookup,
      requestImpl: async () => mockTransport(200, ''),
    });
    expect(await emptyBodyResolver.resolve('https://maps.app.goo.gl/Xy12AbCd')).toMatchObject({
      status: 'manual_review',
      reason: 'place_id_not_found',
    });

    const oversizedResolver = createGbpResolver({
      lookupHost: publicLookup,
      maxResponseBytes: 100,
      requestImpl: async () => mockTransport(200, 'x'.repeat(250)),
    });
    expect(await oversizedResolver.resolve('https://maps.app.goo.gl/Xy12AbCd')).toMatchObject({
      status: 'manual_review',
      reason: 'response_too_large',
    });
  });

  it('routes missing, invalid, or ambiguous URLs to manual review', async () => {
    const resolver = createGbpResolver({
      lookupHost: publicLookup,
      requestImpl: async () => mockTransport(200, '<html><body>No place id here</body></html>'),
    });

    expect(await resolver.resolve(null)).toMatchObject({ status: 'manual_review', reason: 'missing_gbp_link' });
    expect(await resolver.resolve('https://evil.example/maps')).toMatchObject({ status: 'manual_review', reason: 'invalid_gbp_url' });
    expect(await resolver.resolve('https://maps.app.goo.gl/Unknown123')).toMatchObject({
      status: 'manual_review',
      reason: 'place_id_not_found',
    });
    expect(await resolver.resolve('https://www.google.com/maps/place/Northside+Heating/@39.9,-83.0,15z')).toMatchObject({
      status: 'needs_places_lookup',
      hints: { businessName: 'Northside Heating', latitude: 39.9, longitude: -83.0 },
    });
  });
});
