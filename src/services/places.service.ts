/**
 * Google Places API (New) client for retrieving verified business details.
 *
 * Uses GET https://places.googleapis.com/v1/places/{placeId} with an explicit
 * field mask (id, displayName, formattedAddress, addressComponents).
 * Never logs the API key or sensitive request headers.
 */
import { z } from 'zod';

export const PLACES_FIELD_MASK =
  'id,displayName,formattedAddress,addressComponents,rating,userRatingCount,websiteUri,nationalPhoneNumber,primaryType,primaryTypeDisplayName,types,regularOpeningHours,location' as const;
export const PLACES_SEARCH_FIELD_MASK =
  'places.id,places.displayName,places.rating,places.userRatingCount,places.websiteUri,places.formattedAddress' as const;
export const PLACES_RESOLVE_FIELD_MASK =
  'places.id,places.displayName,places.location,places.formattedAddress' as const;
const PLACES_BASE_URL = 'https://places.googleapis.com/v1/places';
const PLACES_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024; // 256 KB
const PLACE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
const US_ZIP_RE = /^[0-9]{5}(-[0-9]{4})?$/;

const addressComponentSchema = z.object({
  longText: z.string().optional(),
  shortText: z.string().optional(),
  types: z.array(z.string()).default([]),
});

const placeDetailsSchema = z.object({
  id: z.string().min(1),
  displayName: z
    .object({
      text: z.string().optional(),
      languageCode: z.string().optional(),
    })
    .optional(),
  formattedAddress: z.string().optional(),
  addressComponents: z.array(addressComponentSchema).optional(),
  rating: z.number().min(1).max(5).optional(),
  userRatingCount: z.number().int().min(0).optional(),
  websiteUri: z.string().optional(),
  nationalPhoneNumber: z.string().optional(),
  primaryType: z.string().optional(),
  primaryTypeDisplayName: z
    .object({
      text: z.string().optional(),
      languageCode: z.string().optional(),
    })
    .optional(),
  types: z.array(z.string()).optional(),
  regularOpeningHours: z.unknown().optional(),
  location: z
    .object({
      latitude: z.number(),
      longitude: z.number(),
    })
    .optional(),
});

const searchTextResponseSchema = z.object({
  places: z.array(placeDetailsSchema).default([]),
});

export interface VerifiedPlaceDetails {
  placeId: string;
  businessName: string | null;
  formattedAddress: string | null;
  city: string | null;
  zip: string | null;
  neighborhood: string | null;
  rating?: number | null;
  reviewCount?: number | null;
  websiteUri?: string | null;
  phone?: string | null;
  primaryType?: string | null;
  types?: string[];
  hasOpeningHours?: boolean;
  openingHours?: unknown;
  location?: { latitude: number; longitude: number } | null;
}

export interface DiscoveredRival {
  rank: 1 | 2 | 3;
  placeId: string;
  name: string;
  rating: number | null;
  reviewCount: number | null;
  websiteUri: string | null;
  formattedAddress: string | null;
  mapPosition: number;
}

export type RivalsSearchResult =
  | { status: 'ok'; rivals: DiscoveredRival[] }
  | { status: 'api_key_missing' }
  | { status: 'response_too_large'; detail: string }
  | { status: 'malformed_response'; detail: string }
  | { status: 'api_error'; httpStatus: number; detail: string }
  | { status: 'transient_error'; reason: 'rate_limited' | 'upstream_5xx' | 'timeout' | 'network_error'; detail: string };

export type PlacesLookupResult =
  | { status: 'ok'; details: VerifiedPlaceDetails }
  | { status: 'api_key_missing' }
  | { status: 'not_found'; detail: string }
  | { status: 'invalid_place_id'; detail: string }
  | { status: 'response_too_large'; detail: string }
  | { status: 'malformed_response'; detail: string }
  | { status: 'api_error'; httpStatus: number; detail: string }
  | { status: 'transient_error'; reason: 'rate_limited' | 'upstream_5xx' | 'timeout' | 'network_error'; detail: string };

export interface PlacesServiceOptions {
  apiKey: string | undefined;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export type PlaceIdLookupResult =
  | { status: 'ok'; placeId: string }
  | { status: 'api_key_missing' }
  | { status: 'not_found'; detail: string }
  | { status: 'ambiguous'; detail: string }
  | { status: 'response_too_large'; detail: string }
  | { status: 'malformed_response'; detail: string }
  | { status: 'api_error'; httpStatus: number; detail: string }
  | { status: 'transient_error'; reason: 'rate_limited' | 'upstream_5xx' | 'timeout' | 'network_error'; detail: string };

export interface PlacesService {
  getPlaceDetails(placeId: string): Promise<PlacesLookupResult>;
  resolvePlaceIdFromHints?: (hints: {
    businessName: string;
    latitude: number | null;
    longitude: number | null;
  }) => Promise<PlaceIdLookupResult>;
  searchLocalRivals?: (params: {
    city: string;
    zip?: string | null;
    excludePlaceId: string;
    location?: { latitude: number; longitude: number } | null;
    categoryQuery?: string;
  }) => Promise<RivalsSearchResult>;
}

function cleanNonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function parseAddressComponents(components: z.infer<typeof addressComponentSchema>[] | undefined): {
  city: string | null;
  zip: string | null;
  neighborhood: string | null;
} {
  if (!components || !components.length) {
    return { city: null, zip: null, neighborhood: null };
  }

  const findByType = (type: string) => components.find((c) => c.types.includes(type));

  const country = cleanNonEmpty(findByType('country')?.shortText)?.toUpperCase() ?? null;

  const cityComp = findByType('locality') ?? findByType('postal_town') ?? findByType('sublocality_level_1');
  const city = cleanNonEmpty(cityComp?.longText) ?? cleanNonEmpty(cityComp?.shortText);

  const neighborhoodComp = findByType('neighborhood');
  const neighborhood = cleanNonEmpty(neighborhoodComp?.longText) ?? cleanNonEmpty(neighborhoodComp?.shortText);

  let zip: string | null = null;
  if (country === 'US') {
    const postalCode = cleanNonEmpty(findByType('postal_code')?.shortText) ?? cleanNonEmpty(findByType('postal_code')?.longText);
    const postalSuffix = cleanNonEmpty(findByType('postal_code_suffix')?.shortText) ?? cleanNonEmpty(findByType('postal_code_suffix')?.longText);
    if (postalCode) {
      const combined = postalSuffix && /^[0-9]{5}$/.test(postalCode) && /^[0-9]{4}$/.test(postalSuffix) ? `${postalCode}-${postalSuffix}` : postalCode;
      if (US_ZIP_RE.test(combined)) {
        zip = combined;
      }
    }
  }

  return { city, zip, neighborhood };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false }> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const len = Number(contentLength);
    if (Number.isFinite(len) && len > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return { ok: false };
    }
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false };
    return { ok: true, text };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

function normalizeBusinessName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function primaryNamePart(name: string): string {
  const beforePipe = name.split('|')[0]?.trim() ?? name;
  return beforePipe || name;
}

function namesMatch(extracted: string, candidate: string): boolean {
  const normCandidate = normalizeBusinessName(candidate);
  const normPrimary = normalizeBusinessName(primaryNamePart(extracted));
  const normFull = normalizeBusinessName(extracted);
  if (!normCandidate || !normPrimary) return false;
  if (normCandidate === normPrimary || normCandidate === normFull) return true;
  if (normCandidate.includes(normPrimary) || normPrimary.includes(normCandidate)) return true;
  const primaryTokens = normPrimary.split(' ').filter((t) => t.length >= 3);
  if (!primaryTokens.length) return false;
  const candidateTokens = new Set(normCandidate.split(' '));
  const overlap = primaryTokens.filter((t) => candidateTokens.has(t)).length;
  return overlap === primaryTokens.length;
}

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function createPlacesService(opts: PlacesServiceOptions): PlacesService {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const apiKey = cleanNonEmpty(opts.apiKey);

  async function getPlaceDetails(placeId: string): Promise<PlacesLookupResult> {
    if (!PLACE_ID_RE.test(placeId)) {
      return { status: 'invalid_place_id', detail: 'Place ID format is invalid' };
    }

    if (!apiKey) {
      return { status: 'api_key_missing' };
    }

    const url = `${PLACES_BASE_URL}/${encodeURIComponent(placeId)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Places API request timed out')), timeoutMs);

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        signal: controller.signal,
        headers: {
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': PLACES_FIELD_MASK,
        },
      });
    } catch (err) {
      clearTimeout(timer);
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return { status: 'transient_error', reason: 'timeout', detail: 'Google Places API request timed out' };
      }
      return { status: 'transient_error', reason: 'network_error', detail: err instanceof Error ? err.message : 'Network error' };
    }

    try {
      if (response.status === 404) {
        return { status: 'not_found', detail: 'Place ID not found in Google Places API' };
      }
      if (response.status === 400) {
        return { status: 'invalid_place_id', detail: 'Google Places API rejected the Place ID (HTTP 400)' };
      }
      if (response.status === 408) {
        return { status: 'transient_error', reason: 'timeout', detail: 'Google Places API request timed out (HTTP 408)' };
      }
      if (response.status === 429) {
        return { status: 'transient_error', reason: 'rate_limited', detail: 'Google Places API rate limit exceeded (HTTP 429)' };
      }
      if (response.status >= 500) {
        return { status: 'transient_error', reason: 'upstream_5xx', detail: `Google Places API server error (HTTP ${response.status})` };
      }
      if (!response.ok) {
        return { status: 'api_error', httpStatus: response.status, detail: `Google Places API error (HTTP ${response.status})` };
      }

      const bodyResult = await readBoundedText(response, maxResponseBytes);
      if (!bodyResult.ok) {
        return { status: 'response_too_large', detail: `Google Places API response exceeded ${maxResponseBytes} bytes` };
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(bodyResult.text);
      } catch {
        return { status: 'malformed_response', detail: 'Google Places API returned invalid JSON' };
      }

      const parsed = placeDetailsSchema.safeParse(rawJson);
      if (!parsed.success) {
        return { status: 'malformed_response', detail: 'Google Places API response did not match expected schema' };
      }

      const data = parsed.data;
      if (!PLACE_ID_RE.test(data.id)) {
        return { status: 'malformed_response', detail: 'Google Places API returned an invalid Place ID format' };
      }
      if (data.id !== placeId) {
        return { status: 'malformed_response', detail: 'Google Places API returned a mismatched Place ID' };
      }
      const { city, zip, neighborhood } = parseAddressComponents(data.addressComponents);

      const genericTypes = new Set(['point_of_interest', 'establishment']);
      const resolvedPrimaryType =
        cleanNonEmpty(data.primaryTypeDisplayName?.text) ??
        cleanNonEmpty(data.primaryType) ??
        cleanNonEmpty(data.types?.find((t) => !genericTypes.has(t)));

      return {
        status: 'ok',
        details: {
          placeId: data.id,
          businessName: cleanNonEmpty(data.displayName?.text),
          formattedAddress: cleanNonEmpty(data.formattedAddress),
          city,
          zip,
          neighborhood,
          ...(data.rating !== undefined ? { rating: Math.round(data.rating * 10) / 10 } : {}),
          ...(data.userRatingCount !== undefined ? { reviewCount: data.userRatingCount } : {}),
          ...(data.websiteUri !== undefined ? { websiteUri: cleanNonEmpty(data.websiteUri) } : {}),
          ...(data.nationalPhoneNumber !== undefined ? { phone: cleanNonEmpty(data.nationalPhoneNumber) } : {}),
          ...(resolvedPrimaryType !== null ? { primaryType: resolvedPrimaryType } : {}),
          ...(data.types !== undefined ? { types: data.types } : {}),
          ...(data.regularOpeningHours !== undefined ? { hasOpeningHours: Boolean(data.regularOpeningHours), openingHours: data.regularOpeningHours } : {}),
          ...(data.location !== undefined ? { location: data.location } : {}),
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function searchLocalRivals(params: {
    city: string;
    zip?: string | null;
    excludePlaceId: string;
    location?: { latitude: number; longitude: number } | null;
    categoryQuery?: string;
  }): Promise<RivalsSearchResult> {
    if (!apiKey) return { status: 'api_key_missing' };
    const city = cleanNonEmpty(params.city);
    if (!city) return { status: 'ok', rivals: [] };

    const category = cleanNonEmpty(params.categoryQuery) ?? 'HVAC contractor';
    const textQuery = `${category} in ${city}${params.zip ? ` ${params.zip}` : ''}`;
    const body: Record<string, unknown> = { textQuery, maxResultCount: 10 };
    if (params.location) {
      body.locationBias = {
        circle: {
          center: { latitude: params.location.latitude, longitude: params.location.longitude },
          radius: 25000,
        },
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Places search timed out')), timeoutMs);

    let response: Response;
    try {
      response = await fetchImpl(PLACES_SEARCH_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': PLACES_SEARCH_FIELD_MASK,
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      clearTimeout(timer);
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return { status: 'transient_error', reason: 'timeout', detail: 'Google Places search timed out' };
      }
      return { status: 'transient_error', reason: 'network_error', detail: err instanceof Error ? err.message : 'Network error' };
    }

    try {
      if (response.status === 408) return { status: 'transient_error', reason: 'timeout', detail: 'Places search timed out (HTTP 408)' };
      if (response.status === 429) return { status: 'transient_error', reason: 'rate_limited', detail: 'Places search rate limited (HTTP 429)' };
      if (response.status >= 500) return { status: 'transient_error', reason: 'upstream_5xx', detail: `Places search server error (HTTP ${response.status})` };
      if (!response.ok) return { status: 'api_error', httpStatus: response.status, detail: `Places search error (HTTP ${response.status})` };

      const bounded = await readBoundedText(response, maxResponseBytes);
      if (!bounded.ok) return { status: 'response_too_large', detail: `Places search response exceeded ${maxResponseBytes} bytes` };

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(bounded.text);
      } catch {
        return { status: 'malformed_response', detail: 'Places search returned invalid JSON' };
      }

      const parsed = searchTextResponseSchema.safeParse(rawJson);
      if (!parsed.success) return { status: 'malformed_response', detail: 'Places search response did not match expected schema' };

      const rivals: DiscoveredRival[] = [];
      parsed.data.places.forEach((p, idx) => {
        if (rivals.length >= 3) return;
        if (!PLACE_ID_RE.test(p.id) || p.id === params.excludePlaceId) return;
        const name = cleanNonEmpty(p.displayName?.text);
        if (!name) return;
        rivals.push({
          rank: (rivals.length + 1) as 1 | 2 | 3,
          placeId: p.id,
          name,
          rating: p.rating !== undefined ? Math.round(p.rating * 10) / 10 : null,
          reviewCount: p.userRatingCount ?? null,
          websiteUri: cleanNonEmpty(p.websiteUri),
          formattedAddress: cleanNonEmpty(p.formattedAddress),
          mapPosition: idx + 1,
        });
      });

      return { status: 'ok', rivals };
    } finally {
      clearTimeout(timer);
    }
  }

  async function resolvePlaceIdFromHints(hints: {
    businessName: string;
    latitude: number | null;
    longitude: number | null;
  }): Promise<PlaceIdLookupResult> {
    if (!apiKey) return { status: 'api_key_missing' };
    const query = cleanNonEmpty(primaryNamePart(hints.businessName)) ?? cleanNonEmpty(hints.businessName);
    if (!query) return { status: 'not_found', detail: 'No business name available for Places lookup' };

    const body: Record<string, unknown> = { textQuery: query, maxResultCount: 5 };
    if (hints.latitude !== null && hints.longitude !== null) {
      body.locationBias = {
        circle: {
          center: { latitude: hints.latitude, longitude: hints.longitude },
          radius: 1000,
        },
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Places lookup timed out')), timeoutMs);

    let response: Response;
    try {
      response = await fetchImpl(PLACES_SEARCH_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': PLACES_RESOLVE_FIELD_MASK,
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      clearTimeout(timer);
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return { status: 'transient_error', reason: 'timeout', detail: 'Google Places lookup timed out' };
      }
      return { status: 'transient_error', reason: 'network_error', detail: err instanceof Error ? err.message : 'Network error' };
    }

    try {
      if (response.status === 408) return { status: 'transient_error', reason: 'timeout', detail: 'Places lookup timed out (HTTP 408)' };
      if (response.status === 429) return { status: 'transient_error', reason: 'rate_limited', detail: 'Places lookup rate limited (HTTP 429)' };
      if (response.status >= 500) return { status: 'transient_error', reason: 'upstream_5xx', detail: `Places lookup server error (HTTP ${response.status})` };
      if (!response.ok) return { status: 'api_error', httpStatus: response.status, detail: `Places lookup error (HTTP ${response.status})` };

      const bounded = await readBoundedText(response, maxResponseBytes);
      if (!bounded.ok) return { status: 'response_too_large', detail: `Places lookup response exceeded ${maxResponseBytes} bytes` };

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(bounded.text);
      } catch {
        return { status: 'malformed_response', detail: 'Places lookup returned invalid JSON' };
      }

      const parsed = searchTextResponseSchema.safeParse(rawJson);
      if (!parsed.success) return { status: 'malformed_response', detail: 'Places lookup response did not match expected schema' };

      const verified = parsed.data.places.filter((p) => {
        if (!PLACE_ID_RE.test(p.id)) return false;
        const candidateName = cleanNonEmpty(p.displayName?.text);
        if (!candidateName || !namesMatch(hints.businessName, candidateName)) return false;
        if (hints.latitude !== null && hints.longitude !== null && p.location) {
          const dist = haversineMeters(hints.latitude, hints.longitude, p.location.latitude, p.location.longitude);
          if (dist > 2000) return false;
        }
        return true;
      });

      if (verified.length === 0) {
        return { status: 'not_found', detail: 'No Places result matched extracted business name and location' };
      }
      if (verified.length > 1) {
        return { status: 'ambiguous', detail: `Multiple Places results (${verified.length}) matched business name and location` };
      }
      return { status: 'ok', placeId: verified[0]!.id };
    } finally {
      clearTimeout(timer);
    }
  }

  return { getPlaceDetails, resolvePlaceIdFromHints, searchLocalRivals };
}
