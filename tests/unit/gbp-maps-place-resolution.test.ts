import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { createAuditCollectHandler } from '../../src/jobs/audit-collect.handler';
import type { Job } from '../../src/jobs/queue';
import { PermanentJobError } from '../../src/jobs/worker';
import { createGbpResolver, extractMapsHintsFromUrl, extractPlaceIdFromUrl } from '../../src/services/gbp-resolver.service';
import { createPlacesService } from '../../src/services/places.service';
import { silentLogger } from '../../src/utils/logger';

const REAL_REDIRECT_URL =
  'https://www.google.com/maps/place/Rytsense+Technologies+%7C+Top+Artificial+Intelligence+(AI)+Development+Company/@12.9561797,80.2451062,17z/data=!3m1!4b1!4m6!3m5!1s0x3a525d032c27f44f:0x242e02b446670d62!8m2!3d12.9561745!4d80.2476811!16s%2Fg%2F11rqjw8pcw';
const SHORT_LINK = 'https://maps.app.goo.gl/GY2sXgmYBnRELxZG6';
const publicLookup = async () => ['142.250.190.46'];

describe('extractMapsHintsFromUrl', () => {
  it('extracts business name, pin coordinates, CID, and /g/ identifier without mistaking CID or /g/ for Place ID', () => {
    expect(extractPlaceIdFromUrl(REAL_REDIRECT_URL)).toBeNull();

    const hints = extractMapsHintsFromUrl(REAL_REDIRECT_URL);
    expect(hints).toEqual({
      businessName: 'Rytsense Technologies | Top Artificial Intelligence (AI) Development Company',
      latitude: 12.9561745,
      longitude: 80.2476811,
      cidHex: '0x242e02b446670d62',
      kgId: '/g/11rqjw8pcw',
    });
  });

  it('rejects non-Google hostnames', () => {
    expect(extractMapsHintsFromUrl('https://evil.example/maps/place/Rytsense/@12.9,80.2,17z')).toBeNull();
  });
});

describe('createGbpResolver with /maps/place/ URLs', () => {
  it('resolves maps.app.goo.gl -> /maps/place/ into needs_places_lookup with extracted hints', async () => {
    const resolver = createGbpResolver({
      lookupHost: publicLookup,
      requestImpl: async ({ url }) => {
        if (url.toString() === SHORT_LINK) {
          return { status: 302, headers: { location: REAL_REDIRECT_URL }, bodyText: '' };
        }
        return { status: 200, headers: {}, bodyText: '<html><title>Google Maps</title></html>' };
      },
    });

    const res = await resolver.resolve(SHORT_LINK);
    expect(res).toEqual({
      status: 'needs_places_lookup',
      resolvedUrl: REAL_REDIRECT_URL,
      hints: {
        businessName: 'Rytsense Technologies | Top Artificial Intelligence (AI) Development Company',
        latitude: 12.9561745,
        longitude: 80.2476811,
        cidHex: '0x242e02b446670d62',
        kgId: '/g/11rqjw8pcw',
      },
    });
  });
});

describe('resolvePlaceIdFromHints', () => {
  const hints = {
    businessName: 'Rytsense Technologies | Top Artificial Intelligence (AI) Development Company',
    latitude: 12.9561745,
    longitude: 80.2476811,
  };

  it('returns verified Place ID when exactly one name + location match is returned', async () => {
    const svc = createPlacesService({
      apiKey: 'places-key',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            places: [
              {
                id: 'ChIJRytsenseVerified123',
                displayName: { text: 'Rytsense Technologies' },
                location: { latitude: 12.956174, longitude: 80.247681 },
              },
            ],
          }),
          { status: 200 },
        ),
    });

    expect(await svc.resolvePlaceIdFromHints!(hints)).toEqual({ status: 'ok', placeId: 'ChIJRytsenseVerified123' });
  });

  it('rejects mismatched business name or faraway coordinates as not_found', async () => {
    const wrongName = createPlacesService({
      apiKey: 'places-key',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            places: [
              {
                id: 'ChIJOtherBiz123456',
                displayName: { text: 'Completely Unrelated Plumbing' },
                location: { latitude: 12.956174, longitude: 80.247681 },
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(await wrongName.resolvePlaceIdFromHints!(hints)).toMatchObject({ status: 'not_found' });

    const tooFar = createPlacesService({
      apiKey: 'places-key',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            places: [
              {
                id: 'ChIJFarAway123456',
                displayName: { text: 'Rytsense Technologies' },
                location: { latitude: 13.5, longitude: 80.247681 },
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(await tooFar.resolvePlaceIdFromHints!(hints)).toMatchObject({ status: 'not_found' });
  });

  it('rejects ambiguous multiple matching results', async () => {
    const svc = createPlacesService({
      apiKey: 'places-key',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            places: [
              { id: 'ChIJBranchOne12345', displayName: { text: 'Rytsense Technologies' }, location: { latitude: 12.95617, longitude: 80.24768 } },
              { id: 'ChIJBranchTwo12345', displayName: { text: 'Rytsense Technologies' }, location: { latitude: 12.95717, longitude: 80.24868 } },
            ],
          }),
          { status: 200 },
        ),
    });

    expect(await svc.resolvePlaceIdFromHints!(hints)).toMatchObject({ status: 'ambiguous' });
  });

  it('handles missing API key, 429, and 5xx safely', async () => {
    const noKey = createPlacesService({ apiKey: undefined });
    expect(await noKey.resolvePlaceIdFromHints!(hints)).toEqual({ status: 'api_key_missing' });

    const r429 = createPlacesService({ apiKey: 'k', fetchImpl: async () => new Response('rate limit', { status: 429 }) });
    expect(await r429.resolvePlaceIdFromHints!(hints)).toMatchObject({ status: 'transient_error', reason: 'rate_limited' });

    const r503 = createPlacesService({ apiKey: 'k', fetchImpl: async () => new Response('down', { status: 503 }) });
    expect(await r503.resolvePlaceIdFromHints!(hints)).toMatchObject({ status: 'transient_error', reason: 'upstream_5xx' });
  });
});

describe('audit.collect end-to-end with maps.app.goo.gl /maps/place/ link', () => {
  const AUDIT_ID = '11111111-1111-4111-8111-111111111111';
  const LEAD_ID = '22222222-2222-4222-8222-222222222222';

  function makePool(state: { status: string; business_name: string | null; place_id: string | null }) {
    const query = async (sql: string, values: unknown[] = []) => {
      if (sql.startsWith('BEGIN') || sql.startsWith('COMMIT') || sql.startsWith('ROLLBACK') || sql.includes("set_config('app.actor'")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM audits')) {
        return {
          rows: [{ id: AUDIT_ID, lead_id: LEAD_ID, website: 'https://rytsensetech.com/', catalogue_version: 'final-2026-12-11', gbp_link: SHORT_LINK, status: state.status, place_id: state.place_id, business_name: state.business_name, city: null, zip: null, neighborhood: null }],
          rowCount: 1,
        };
      }
      if (sql.startsWith('UPDATE audits SET status = $3')) {
        state.status = String(values[2]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE audits SET')) {
        state.place_id = (values[1] as string | null) ?? state.place_id;
        state.business_name = (values[2] as string | null) ?? state.business_name;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    };
    return { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool;
  }

  it('resolves short link -> Places Text Search -> Place Details -> persists verified Place ID & business name', async () => {
    const state = { status: 'new', business_name: null as string | null, place_id: null as string | null };
    const handler = createAuditCollectHandler({
      gbpResolver: createGbpResolver({
        lookupHost: publicLookup,
        requestImpl: async ({ url }) => {
          if (url.toString() === SHORT_LINK) return { status: 302, headers: { location: REAL_REDIRECT_URL }, bodyText: '' };
          return { status: 200, headers: {}, bodyText: '<html></html>' };
        },
      }),
      placesService: createPlacesService({
        apiKey: 'places-key',
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes('places:searchText')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { textQuery?: string };
            if (body.textQuery?.includes('Rytsense')) {
              return new Response(JSON.stringify({ places: [{ id: 'ChIJRytsenseVerified123', displayName: { text: 'Rytsense Technologies' }, location: { latitude: 12.956174, longitude: 80.247681 } }] }), { status: 200 });
            }
            return new Response(JSON.stringify({ places: [] }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              id: 'ChIJRytsenseVerified123',
              displayName: { text: 'Rytsense Technologies' },
              formattedAddress: 'Chennai, TN, India',
              addressComponents: [
                { longText: 'Chennai', shortText: 'Chennai', types: ['locality'] },
                { longText: 'India', shortText: 'IN', types: ['country'] },
              ],
            }),
            { status: 200 },
          );
        },
      }),
    });

    const job: Job = { id: '33333333-3333-4333-8333-333333333333', type: 'audit.collect', audit_id: AUDIT_ID, payload: { auditId: AUDIT_ID }, status: 'running', attempts: 1, max_attempts: 5, run_at: new Date(), locked_by: 'w1', last_error: null, created_at: new Date(), started_at: new Date(), completed_at: null };
    await handler(job, { pool: makePool(state), logger: silentLogger });

    expect(state.status).toBe('in_review');
    expect(state.place_id).toBe('ChIJRytsenseVerified123');
    expect(state.business_name).toBe('Rytsense Technologies');
  });

  it('routes missing API key for /maps/place/ lookup to PermanentJobError manual_review', async () => {
    const state = { status: 'new', business_name: null as string | null, place_id: null as string | null };
    const handler = createAuditCollectHandler({
      gbpResolver: createGbpResolver({
        lookupHost: publicLookup,
        requestImpl: async ({ url }) => {
          if (url.toString() === SHORT_LINK) return { status: 302, headers: { location: REAL_REDIRECT_URL }, bodyText: '' };
          return { status: 200, headers: {}, bodyText: '<html></html>' };
        },
      }),
      placesService: createPlacesService({ apiKey: undefined }),
    });

    const job: Job = { id: '33333333-3333-4333-8333-333333333333', type: 'audit.collect', audit_id: AUDIT_ID, payload: { auditId: AUDIT_ID }, status: 'running', attempts: 1, max_attempts: 5, run_at: new Date(), locked_by: 'w1', last_error: null, created_at: new Date(), started_at: new Date(), completed_at: null };
    await expect(handler(job, { pool: makePool(state), logger: silentLogger })).rejects.toBeInstanceOf(PermanentJobError);
    expect(state.status).toBe('in_review');
    expect(state.place_id).toBeNull();
  });
});
