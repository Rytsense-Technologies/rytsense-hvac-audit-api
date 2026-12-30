/**
 * Finding a business for an audit run: live suggestions, full search, pasted Google Maps links,
 * listing details and the "change center" address box. Also the single search one grid point needs.
 *
 * Every business Google knows can be found, in any country and including businesses without a
 * public address (includePureServiceAreaBusinesses). Searches are never limited by region or
 * type: the visitor's own location, when the CDN supplies it, only moves nearby matches up.
 *
 * The API key and the visitor's location are never logged. Results are cached in memory for a day,
 * except live suggestions, which Google bills per session.
 */
import { z } from 'zod';

import type { GbpResolver } from './gbp-resolver.service';
import { PLACE_ID_RE, businessNameKey, parseAddressComponents, readBoundedText } from './places.service';

const BASE = 'https://places.googleapis.com/v1';
export const SUGGEST_FIELD_MASK = 'suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat,suggestions.placePrediction.text';
export const SEARCH_FIELD_MASK = 'places.id,places.displayName,places.formattedAddress,places.shortFormattedAddress,places.pureServiceAreaBusiness';
export const DETAILS_FIELD_MASK =
  'id,displayName,formattedAddress,shortFormattedAddress,addressComponents,location,rating,userRatingCount,primaryType,primaryTypeDisplayName,types,websiteUri,nationalPhoneNumber,internationalPhoneNumber,regularOpeningHours,googleMapsUri,businessStatus,pureServiceAreaBusiness';
export const AREA_FIELD_MASK = 'places.formattedAddress,places.location';
export const GRID_FIELD_MASK = 'places.id,places.displayName,places.rating,places.userRatingCount,places.location';

const TIMEOUT_MS = 4_000;
const MAX_BYTES = 256 * 1024;
const CACHE_MS = 24 * 60 * 60_000;
const CACHE_ENTRIES = 500;
const BIAS_RADIUS_M = 50_000;
const HVAC = /hvac|heating|air condition|furnace|cooling|heat pump/i;

export interface LatLng {
  lat: number;
  lng: number;
}

export interface PlaceItem {
  placeId: string;
  name: string;
  address: string | null;
  serviceArea: boolean;
}

/** The business card of the page. Missing values are null. */
export interface PublicPlace {
  placeId: string;
  name: string;
  address: string | null;
  city: string | null;
  rating: number | null;
  reviewCount: number | null;
  category: string | null;
  website: string | null;
  phone: string | null;
  hours: string | null;
  location: LatLng | null;
  serviceArea: boolean;
  mapsUrl: string | null;
  closed: 'permanent' | 'temporary' | null;
  hvac: boolean;
}

/** What an audit stores in addition to the card. */
export interface PlaceRecord {
  place: PublicPlace;
  zip: string | null;
  neighborhood: string | null;
  types: string[];
  openingHours: unknown;
}

export interface VisitorHints {
  country?: string | null;
  location?: LatLng | null;
  language?: string | null;
}

/** Which Google quota a 429 is about, such as "SearchTextRequestPerDayPerProject = 100". '' when Google does not say. */
async function quotaName(res: Response): Promise<string> {
  try {
    const read = await readBoundedText(res, 20_000);
    if (!read.ok) return '';
    const body = JSON.parse(read.text) as { error?: { details?: { metadata?: { quota_limit?: unknown; quota_limit_value?: unknown } }[] } };
    const meta = body.error?.details?.find((d) => typeof d.metadata?.quota_limit === 'string')?.metadata;
    const word = (v: unknown) => String(v ?? '').replace(/[^\w.-]/g, '').slice(0, 80);
    return meta ? `${word(meta.quota_limit)}${meta.quota_limit_value ? ` = ${word(meta.quota_limit_value)}` : ''}` : '';
  } catch {
    return '';
  }
}

export type LookupFailure = { status: 'no_key' } | { status: 'not_found' } | { status: 'unavailable'; detail: string; permanent: boolean };
export type Lookup<T> = { status: 'ok'; value: T } | LookupFailure;

export interface GridResult {
  placeId: string;
  name: string;
  rating: number | null;
  reviewCount: number | null;
  location: { latitude: number; longitude: number } | null;
}

export interface PlacesLookupService {
  readonly configured: boolean;
  suggest(q: string, session: string | null, hints?: VisitorHints): Promise<Lookup<PlaceItem[]>>;
  search(q: string, hints?: VisitorHints): Promise<Lookup<PlaceItem[]>>;
  link(url: string): Promise<Lookup<PlaceRecord>>;
  details(placeId: string, session?: string | null): Promise<Lookup<PlaceRecord>>;
  area(q: string, hints?: VisitorHints): Promise<Lookup<{ address: string; location: LatLng }>>;
  /** The first 20 Google Maps results for a keyword, seen from one point. */
  gridPoint(keyword: string, at: LatLng, radiusMetres: number): Promise<Lookup<GridResult[]>>;
}

const text = z.object({ text: z.string().optional() }).optional();
const latLng = z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) });

const suggestSchema = z.object({
  suggestions: z
    .array(z.object({ placePrediction: z.object({ placeId: z.string(), text, structuredFormat: z.object({ mainText: text, secondaryText: text }).optional() }).optional() }))
    .default([]),
});

const placeSchema = z.object({
  id: z.string(),
  displayName: text,
  formattedAddress: z.string().optional(),
  shortFormattedAddress: z.string().optional(),
  addressComponents: z.array(z.object({ longText: z.string().optional(), shortText: z.string().optional(), types: z.array(z.string()).default([]) })).optional(),
  location: latLng.optional(),
  rating: z.number().optional(),
  userRatingCount: z.number().int().min(0).optional(),
  primaryType: z.string().optional(),
  primaryTypeDisplayName: text,
  types: z.array(z.string()).optional(),
  websiteUri: z.string().optional(),
  nationalPhoneNumber: z.string().optional(),
  internationalPhoneNumber: z.string().optional(),
  regularOpeningHours: z
    .looseObject({ periods: z.array(z.looseObject({ open: z.looseObject({ day: z.number().optional(), hour: z.number().optional() }).optional(), close: z.unknown().optional() })).optional(), weekdayDescriptions: z.array(z.string()).optional() })
    .optional(),
  googleMapsUri: z.string().optional(),
  businessStatus: z.string().optional(),
  pureServiceAreaBusiness: z.boolean().optional(),
});
type RawPlace = z.infer<typeof placeSchema>;
const searchSchema = z.object({ places: z.array(placeSchema).default([]) });
const areaSchema = z.object({ places: z.array(z.object({ formattedAddress: z.string().optional(), location: latLng.optional() })).default([]) });

const clean = (v: string | undefined | null) => v?.trim() || null;
const oneDecimal = (n: number) => Math.round(n * 10) / 10;
const validRating = (n: number | undefined) => (n !== undefined && n >= 1 && n <= 5 ? oneDecimal(n) : null);

/**
 * Today's line of the listing's hours, or "Open 24 hours" when every day is. `now` is the server's
 * time: near midnight the business may already be on another weekday, which only picks a
 * neighbouring line of the same list.
 */
export function hoursLine(hours: RawPlace['regularOpeningHours'], now: Date): string | null {
  const days = hours?.weekdayDescriptions ?? [];
  if (days.length === 7 && days.every((d) => /open 24 hours/i.test(d))) return 'Open 24 hours';
  // Google lists Monday first; getUTCDay() starts on Sunday.
  return days.length === 7 ? clean(days[(now.getUTCDay() + 6) % 7]) : null;
}

function toRecord(p: RawPlace, now: Date): PlaceRecord | null {
  const name = clean(p.displayName?.text);
  if (!name || !PLACE_ID_RE.test(p.id)) return null;
  const { city, zip, neighborhood } = parseAddressComponents(p.addressComponents);
  const category = clean(p.primaryTypeDisplayName?.text) ?? clean(p.primaryType?.replace(/_/g, ' '));
  const types = p.types ?? [];
  return {
    place: {
      placeId: p.id,
      name,
      address: clean(p.formattedAddress) ?? clean(p.shortFormattedAddress),
      city,
      rating: validRating(p.rating),
      reviewCount: p.userRatingCount ?? null,
      category,
      website: clean(p.websiteUri),
      phone: clean(p.nationalPhoneNumber) ?? clean(p.internationalPhoneNumber),
      hours: hoursLine(p.regularOpeningHours, now),
      location: p.location ? { lat: p.location.latitude, lng: p.location.longitude } : null,
      serviceArea: p.pureServiceAreaBusiness === true,
      mapsUrl: clean(p.googleMapsUri),
      closed: p.businessStatus === 'CLOSED_PERMANENTLY' ? 'permanent' : p.businessStatus === 'CLOSED_TEMPORARILY' ? 'temporary' : null,
      hvac: HVAC.test([category ?? '', ...types].join(' ').replace(/_/g, ' ')),
    },
    zip,
    neighborhood,
    types,
    openingHours: p.regularOpeningHours ?? null,
  };
}

/** Exact name matches first; Google's order otherwise. */
function exactFirst(items: PlaceItem[], q: string): PlaceItem[] {
  const key = businessNameKey(q);
  const exact = (i: PlaceItem) => (key !== '' && businessNameKey(i.name) === key ? 0 : 1);
  return [...items].sort((a, b) => exact(a) - exact(b));
}

export function createPlacesLookupService(opts: {
  apiKey: string | undefined;
  gbpResolver?: GbpResolver;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
  resolveHints?: (h: { businessName: string; latitude: number | null; longitude: number | null }) => Promise<{ status: string; placeId?: string }>;
}): PlacesLookupService {
  const key = clean(opts.apiKey);
  const doFetch = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => new Date());
  const cache = new Map<string, { at: number; value: unknown }>();

  /** Successful lookups only, so a temporary failure is not remembered. */
  async function cached<T>(cacheKey: string, load: () => Promise<Lookup<T>>): Promise<Lookup<T>> {
    const hit = cache.get(cacheKey);
    if (hit && now().getTime() - hit.at < CACHE_MS) return { status: 'ok', value: hit.value as T };
    const result = await load();
    if (result.status === 'ok') {
      cache.delete(cacheKey);
      if (cache.size >= CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
      cache.set(cacheKey, { at: now().getTime(), value: result.value });
    }
    return result;
  }

  async function call<S extends z.ZodType>(path: string, mask: string, schema: S, body?: Record<string, unknown>): Promise<Lookup<z.infer<S>>> {
    if (!key) return { status: 'no_key' };
    const unavailable = (detail: string, permanent = false): LookupFailure => ({ status: 'unavailable', detail, permanent });
    try {
      const res = await doFetch(`${BASE}/${path}`, {
        method: body ? 'POST' : 'GET',
        signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS),
        headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': mask, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (res.status === 429) {
        // A used-up daily quota stays used up until midnight Pacific time: asking again is pointless.
        const quota = await quotaName(res);
        return unavailable(quota ? `http_429 ${quota}` : 'http_429', /PerDay/i.test(quota));
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if (res.status === 404 || (res.status === 400 && !body)) return { status: 'not_found' };
        return unavailable(`http_${res.status}`, res.status < 500 && res.status !== 408);
      }
      const read = await readBoundedText(res, MAX_BYTES);
      if (!read.ok) return unavailable('response_too_large', true);
      const parsed = schema.safeParse(JSON.parse(read.text));
      return parsed.success ? { status: 'ok', value: parsed.data } : unavailable('malformed_response', true);
    } catch (err) {
      return unavailable(err instanceof SyntaxError ? 'malformed_response' : err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'network_error');
    }
  }

  const bias = (h: VisitorHints = {}) => ({
    ...(h.location ? { locationBias: { circle: { center: { latitude: h.location.lat, longitude: h.location.lng }, radius: BIAS_RADIUS_M } } } : {}),
    // regionCode decides how Google formats addresses. It does not limit the results.
    ...(h.country ? { regionCode: h.country } : {}),
    ...(h.language ? { languageCode: h.language } : {}),
  });
  const hintKey = (h: VisitorHints = {}) => `${h.country ?? ''}|${h.language ?? ''}|${h.location ? `${h.location.lat.toFixed(1)},${h.location.lng.toFixed(1)}` : ''}`;

  const details: PlacesLookupService['details'] = (placeId, session) =>
    cached(`details:${placeId}`, async () => {
      if (!key) return { status: 'no_key' };
      if (!PLACE_ID_RE.test(placeId)) return { status: 'not_found' };
      const r = await call(`places/${encodeURIComponent(placeId)}${session ? `?sessionToken=${encodeURIComponent(session)}` : ''}`, DETAILS_FIELD_MASK, placeSchema);
      if (r.status !== 'ok') return r;
      const record = toRecord(r.value, now());
      return record ? { status: 'ok', value: record } : { status: 'not_found' };
    });

  return {
    configured: Boolean(key),
    details,

    async suggest(q, session, hints) {
      const r = await call('places:autocomplete', SUGGEST_FIELD_MASK, suggestSchema, {
        input: q,
        includePureServiceAreaBusinesses: true,
        ...(session ? { sessionToken: session } : {}),
        ...bias(hints),
      });
      if (r.status !== 'ok') return r;
      const items = r.value.suggestions.flatMap(({ placePrediction: p }): PlaceItem[] => {
        const name = clean(p?.structuredFormat?.mainText?.text) ?? clean(p?.text?.text);
        if (!p || !name || !PLACE_ID_RE.test(p.placeId)) return [];
        const address = clean(p.structuredFormat?.secondaryText?.text);
        // Suggestions carry no service-area flag. A listing with no address line at all is one.
        return [{ placeId: p.placeId, name, address, serviceArea: address === null }];
      });
      return { status: 'ok', value: exactFirst(items, q) };
    },

    search: (q, hints) =>
      cached(`search:${q.toLowerCase()}|${hintKey(hints)}`, async () => {
        const r = await call('places:searchText', SEARCH_FIELD_MASK, searchSchema, { textQuery: q, pageSize: 10, includePureServiceAreaBusinesses: true, ...bias(hints) });
        if (r.status !== 'ok') return r;
        const items = r.value.places.flatMap((p): PlaceItem[] => {
          const name = clean(p.displayName?.text);
          return name && PLACE_ID_RE.test(p.id) ? [{ placeId: p.id, name, address: clean(p.formattedAddress) ?? clean(p.shortFormattedAddress), serviceArea: p.pureServiceAreaBusiness === true }] : [];
        });
        return { status: 'ok', value: exactFirst(items, q) };
      }),

    link: (url) =>
      cached(`link:${url}`, async () => {
        if (!key) return { status: 'no_key' };
        if (!opts.gbpResolver) return { status: 'not_found' };
        const r = await opts.gbpResolver.resolve(url);
        if (r.status === 'transient_error') return { status: 'unavailable', detail: r.reason, permanent: false };
        if (r.status === 'resolved') return details(r.placeId);
        if (r.status !== 'needs_places_lookup' || !opts.resolveHints) return { status: 'not_found' };
        const found = await opts.resolveHints(r.hints);
        if (found.status === 'ok' && found.placeId) return details(found.placeId);
        return found.status === 'transient_error' || found.status === 'api_error' ? { status: 'unavailable', detail: found.status, permanent: false } : { status: 'not_found' };
      }),

    area: (q, hints) =>
      cached(`area:${q.toLowerCase()}|${hintKey(hints)}`, async () => {
        const r = await call('places:searchText', AREA_FIELD_MASK, areaSchema, { textQuery: q, pageSize: 1, ...bias(hints) });
        if (r.status !== 'ok') return r;
        const first = r.value.places[0];
        const address = clean(first?.formattedAddress);
        return first?.location && address
          ? { status: 'ok', value: { address, location: { lat: first.location.latitude, lng: first.location.longitude } } }
          : { status: 'not_found' };
      }),

    async gridPoint(keyword, at, radiusMetres) {
      const r = await call('places:searchText', GRID_FIELD_MASK, searchSchema, {
        textQuery: keyword,
        pageSize: 20,
        includePureServiceAreaBusinesses: true,
        locationBias: { circle: { center: { latitude: at.lat, longitude: at.lng }, radius: radiusMetres } },
      });
      if (r.status !== 'ok') return r;
      return {
        status: 'ok',
        value: r.value.places.slice(0, 20).map((p) => ({
          placeId: p.id,
          name: clean(p.displayName?.text) ?? '',
          rating: validRating(p.rating),
          reviewCount: p.userRatingCount ?? null,
          location: p.location ?? null,
        })),
      };
    },
  };
}
