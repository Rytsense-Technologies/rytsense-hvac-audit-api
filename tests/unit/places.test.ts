import { describe, expect, it } from 'vitest';

import { PLACES_FIELD_MASK, createPlacesService, parseAddressComponents } from '../../src/services/places.service';

describe('parseAddressComponents', () => {
  it('extracts city, neighborhood, and US ZIP regardless of component order', () => {
    const parsed = parseAddressComponents([
      { longText: 'United States', shortText: 'US', types: ['country', 'political'] },
      { longText: '1234', shortText: '1234', types: ['postal_code_suffix'] },
      { longText: '43215', shortText: '43215', types: ['postal_code'] },
      { longText: 'Short North', shortText: 'Short North', types: ['neighborhood', 'political'] },
      { longText: 'Columbus', shortText: 'Columbus', types: ['locality', 'political'] },
    ]);

    expect(parsed).toEqual({
      city: 'Columbus',
      zip: '43215-1234',
      neighborhood: 'Short North',
    });
  });

  it('never returns a non-US postal code as zip', () => {
    const ca = parseAddressComponents([
      { longText: 'Canada', shortText: 'CA', types: ['country'] },
      { longText: 'Toronto', shortText: 'Toronto', types: ['locality'] },
      { longText: 'M5V 2T6', shortText: 'M5V 2T6', types: ['postal_code'] },
    ]);
    expect(ca.zip).toBeNull();
    expect(ca.city).toBe('Toronto');

    const fr = parseAddressComponents([
      { longText: 'France', shortText: 'FR', types: ['country'] },
      { longText: 'Paris', shortText: 'Paris', types: ['locality'] },
      { longText: '75001', shortText: '75001', types: ['postal_code'] },
    ]);
    expect(fr.zip).toBeNull();
  });
});

describe('createPlacesService', () => {
  it('calls Places API (New) with exact endpoint, API key, and non-wildcard field mask', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};

    const service = createPlacesService({
      apiKey: 'secret-places-key',
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        return new Response(
          JSON.stringify({
            id: 'ChIJN1t_tDeuEmsRUsoyG83frY4',
            displayName: { text: 'Northside Heating & Cooling', languageCode: 'en' },
            formattedAddress: '123 Main St, Columbus, OH 43215, USA',
            addressComponents: [
              { longText: 'Columbus', shortText: 'Columbus', types: ['locality'] },
              { longText: '43215', shortText: '43215', types: ['postal_code'] },
              { longText: 'United States', shortText: 'US', types: ['country'] },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const result = await service.getPlaceDetails('ChIJN1t_tDeuEmsRUsoyG83frY4');
    expect(seenUrl).toBe('https://places.googleapis.com/v1/places/ChIJN1t_tDeuEmsRUsoyG83frY4');
    expect(seenHeaders['x-goog-api-key']).toBe('secret-places-key');
    expect(seenHeaders['x-goog-fieldmask']).toBe(PLACES_FIELD_MASK);
    expect(seenHeaders['x-goog-fieldmask']).not.toContain('*');

    expect(result).toEqual({
      status: 'ok',
      details: {
        placeId: 'ChIJN1t_tDeuEmsRUsoyG83frY4',
        businessName: 'Northside Heating & Cooling',
        formattedAddress: '123 Main St, Columbus, OH 43215, USA',
        city: 'Columbus',
        zip: '43215',
        neighborhood: null,
      },
    });
  });

  it('returns api_key_missing without making HTTP calls when key is absent', async () => {
    let called = false;
    const service = createPlacesService({
      apiKey: undefined,
      fetchImpl: async () => {
        called = true;
        return new Response('', { status: 200 });
      },
    });

    expect(await service.getPlaceDetails('ChIJN1t_tDeuEmsRUsoyG83frY4')).toEqual({ status: 'api_key_missing' });
    expect(called).toBe(false);
  });

  it('handles 404, 429, 5xx, timeout, and malformed responses without leaking credentials', async () => {
    const apiKey = 'super-secret-google-key-123';

    const makeSvc = (fetchImpl: typeof fetch) => createPlacesService({ apiKey, timeoutMs: 20, fetchImpl });

    const r404 = await makeSvc(async () => new Response('not found', { status: 404 })).getPlaceDetails('ChIJN1t_tDeuEmsRUsoyG83frY4');
    expect(r404).toMatchObject({ status: 'not_found' });
    expect(JSON.stringify(r404)).not.toContain(apiKey);

    const r408 = await makeSvc(async () => new Response('request timeout', { status: 408 })).getPlaceDetails('ChIJN1t_tDeuEmsRUsoyG83frY4');
    expect(r408).toMatchObject({ status: 'transient_error', reason: 'timeout' });

    const r429 = await makeSvc(async () => new Response('rate limit', { status: 429 })).getPlaceDetails('ChIJN1t_tDeuEmsRUsoyG83frY4');
    expect(r429).toMatchObject({ status: 'transient_error', reason: 'rate_limited' });

    const r503 = await makeSvc(async () => new Response('unavailable', { status: 503 })).getPlaceDetails('ChIJN1t_tDeuEmsRUsoyG83frY4');
    expect(r503).toMatchObject({ status: 'transient_error', reason: 'upstream_5xx' });

    const rTimeout = await makeSvc(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const e = new Error('Timed out');
            e.name = 'AbortError';
            reject(e);
          });
        }),
    ).getPlaceDetails('ChIJN1t_tDeuEmsRUsoyG83frY4');
    expect(rTimeout).toMatchObject({ status: 'transient_error', reason: 'timeout' });

    const rMalformedJson = await makeSvc(async () => new Response('{not json', { status: 200 })).getPlaceDetails('ChIJN1t_tDeuEmsRUsoyG83frY4');
    expect(rMalformedJson).toMatchObject({ status: 'malformed_response' });

    const rMalformedSchema = await makeSvc(async () => new Response(JSON.stringify({ wrong: true }), { status: 200 })).getPlaceDetails('ChIJN1t_tDeuEmsRUsoyG83frY4');
    expect(rMalformedSchema).toMatchObject({ status: 'malformed_response' });

    const rMismatchedId = await makeSvc(async () => new Response(JSON.stringify({ id: 'ChIJDifferent12345' }), { status: 200 })).getPlaceDetails(
      'ChIJN1t_tDeuEmsRUsoyG83frY4',
    );
    expect(rMismatchedId).toMatchObject({ status: 'malformed_response' });

    const rInvalidReturnedId = await makeSvc(async () => new Response(JSON.stringify({ id: 'bad id!' }), { status: 200 })).getPlaceDetails(
      'ChIJN1t_tDeuEmsRUsoyG83frY4',
    );
    expect(rInvalidReturnedId).toMatchObject({ status: 'malformed_response' });

    const oversizedSvc = createPlacesService({
      apiKey,
      maxResponseBytes: 50,
      fetchImpl: async () => new Response(JSON.stringify({ id: 'ChIJN1t_tDeuEmsRUsoyG83frY4', formattedAddress: 'x'.repeat(200) }), { status: 200 }),
    });
    expect(await oversizedSvc.getPlaceDetails('ChIJN1t_tDeuEmsRUsoyG83frY4')).toMatchObject({ status: 'response_too_large' });
  });

  it('uses categoryQuery for searchLocalRivals so non-HVAC businesses do not query HVAC contractors', async () => {
    let seenBody = '';
    const svc = createPlacesService({
      apiKey: 'k-test',
      fetchImpl: async (_url, init) => {
        seenBody = String(init?.body ?? '');
        return new Response(
          JSON.stringify({
            places: [{ id: 'ChIJRival123456', displayName: { text: 'Acme AI Labs' }, rating: 4.7, userRatingCount: 42 }],
          }),
          { status: 200 },
        );
      },
    });
    const res = await svc.searchLocalRivals!({
      city: 'Chennai',
      excludePlaceId: 'ChIJOwn123456',
      categoryQuery: 'software development company',
    });
    expect(res.status).toBe('ok');
    expect(JSON.parse(seenBody).textQuery).toBe('software development company in Chennai');
  });
});
