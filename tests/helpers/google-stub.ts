/** A stand-in for the Google Places API: answers from fixtures and counts what was asked. */
export const LEAD_ID = 'ChIJleadNorthside0001';
export const RIVALS = [
  { id: 'ChIJrival000000001', name: 'Polar Air', rating: 4.8, reviews: 400 },
  { id: 'ChIJrival000000002', name: 'Metro Heating', rating: 4.7, reviews: 300 },
  { id: 'ChIJrival000000003', name: 'City Comfort', rating: 4.9, reviews: 200 },
];

export interface StubListing {
  website?: string | null;
  businessStatus?: string;
  reviews?: number;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const at = (latitude: number, longitude: number) => ({ latitude, longitude });

export function googleStub(opts: { listing?: StubListing; rankAt?: (lat: number, lng: number) => number; gridStatus?: (n: number) => number; gridError?: unknown } = {}) {
  const calls = { grid: 0, details: 0, search: 0, suggest: 0, bodies: [] as Record<string, unknown>[], urls: [] as string[], masks: [] as string[] };
  const listing = { website: 'https://northside.example/', businessStatus: 'OPERATIONAL', reviews: 100, ...opts.listing };
  const lead = {
    id: LEAD_ID,
    displayName: { text: 'Northside HVAC' },
    formattedAddress: '12 Main St, Austin, TX 78701, USA',
    addressComponents: [{ longText: 'Austin', shortText: 'Austin', types: ['locality'] }, { longText: '78701', shortText: '78701', types: ['postal_code'] }],
    location: at(30.27, -97.74),
    rating: 4.8,
    userRatingCount: listing.reviews,
    primaryType: 'general_contractor',
    primaryTypeDisplayName: { text: 'HVAC contractor' },
    types: ['general_contractor', 'point_of_interest'],
    ...(listing.website ? { websiteUri: listing.website } : {}),
    nationalPhoneNumber: '(512) 555-0142',
    regularOpeningHours: { weekdayDescriptions: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((d) => `${d}: Open 24 hours`) },
    googleMapsUri: 'https://maps.google.com/?cid=1',
    businessStatus: listing.businessStatus,
  };
  const rival = (r: (typeof RIVALS)[number], i: number) => ({ id: r.id, displayName: { text: r.name }, rating: r.rating, userRatingCount: r.reviews, location: at(30.3 + i / 100, -97.7) });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.urls.push(url);
    calls.masks.push(new Headers(init?.headers).get('x-goog-fieldmask') ?? '');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, any>) : null;
    if (body) calls.bodies.push(body);
    if (url.endsWith('places:autocomplete')) {
      calls.suggest += 1;
      return json({
        suggestions: [
          { placePrediction: { placeId: RIVALS[0]!.id, structuredFormat: { mainText: { text: 'Northside HVAC Supply' }, secondaryText: { text: 'Dallas, TX' } } } },
          { placePrediction: { placeId: LEAD_ID, structuredFormat: { mainText: { text: 'Northside HVAC' } } } },
        ],
      });
    }
    if (url.endsWith('places:searchText') && body) {
      if (body.pageSize === 20) {
        calls.grid += 1;
        const status = opts.gridStatus?.(calls.grid) ?? 200;
        if (status !== 200) return json(opts.gridError ?? {}, status);
        const c = body.locationBias.circle.center;
        const rank = opts.rankAt?.(c.latitude, c.longitude) ?? 5;
        const places: unknown[] = [...RIVALS.map(rival), ...Array.from({ length: 16 }, (_, i) => ({ id: `ChIJother0000000${i}`, displayName: { text: `Other ${i}` } }))];
        if (rank <= 20) places.splice(rank - 1, 0, lead);
        return json({ places: places.slice(0, 20) });
      }
      calls.search += 1;
      return json(body.textQuery === 'nowhere at all' ? {} : { places: [lead] });
    }
    calls.details += 1;
    const id = decodeURIComponent(url.split('/places/')[1]!.split('?')[0]!);
    if (id === LEAD_ID) return json(lead);
    const i = RIVALS.findIndex((r) => r.id === id);
    return i === -1 ? json({}, 404) : json({ ...rival(RIVALS[i]!, i), websiteUri: `https://rival${i + 1}.example/`, formattedAddress: `${i + 1} Rival Rd, Austin, TX` });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
