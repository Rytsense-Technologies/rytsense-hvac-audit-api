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
  'places.id,places.displayName,places.rating,places.userRatingCount,places.websiteUri,places.formattedAddress,places.primaryType,places.primaryTypeDisplayName,places.types,places.location,places.businessStatus' as const;
export const PLACES_RESOLVE_FIELD_MASK =
  'places.id,places.displayName,places.location,places.formattedAddress' as const;
const PLACES_BASE_URL = 'https://places.googleapis.com/v1/places';
const PLACES_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024; // 256 KB
export const PLACE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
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
  businessStatus: z.string().optional(),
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
  primaryType?: string | null;
  /** Position in the Places text-search response. Not a Google Maps ranking: never report it as one. */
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
    /** The prospect's website: another listing of the same business is not a competitor. */
    ownWebsite?: string | null;
    /** The prospect's name on Google: a second listing with the same name is not a competitor. */
    ownName?: string | null;
    /** The prospect's address on Google: another listing at the same address is not a competitor. */
    ownAddress?: string | null;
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

export async function readBoundedText(response: Response, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false }> {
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

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Words that show an HVAC business in a Google category, a business name or a web address.
 * Google's Places API has no HVAC place type (HVAC companies are usually "General Contractor"),
 * so the category alone rarely proves it. "Air" or "Tech" on their own prove nothing.
 */
const HVAC_PLACE = /hvac|heating|cooling|air[\s_&-]*(?:and[\s_-]*)?condition|furnace|heat[\s_-]?pump|refrigeration|\ba\/c\b|ductless|mini[\s_-]?split/i;
const HVAC_DOMAIN = /hvac|heating|cooling|aircondition|furnace|heatpump/i;
/** Beyond this distance a business is not competing for the same local customers. */
const MAX_RIVAL_DISTANCE_M = 50_000;
/** Within this distance a business counts as serving the same area, and is preferred. */
const SAME_AREA_DISTANCE_M = 25_000;

const LEGAL_SUFFIX = /\b(?:llc|l\.l\.c|inc|incorporated|co|company|corp|corporation|ltd)\b\.?/g;
/** Lower-case letters and digits only, without "LLC", "Inc" and the like. */
export function businessNameKey(name: string | null | undefined): string {
  return (name ?? '').toLowerCase().replace(/&/g, ' and ').replace(LEGAL_SUFFIX, ' ').replace(/[^a-z0-9]/g, '');
}

/** HVAC evidence for a search result: its Google category, its name or its web address. */
export function hasHvacEvidence(place: { name: string; websiteUri?: string | undefined; primaryType?: string | undefined; primaryTypeDisplayName?: { text?: string | undefined } | undefined; types?: string[] | undefined }): boolean {
  const type = [place.primaryType, place.primaryTypeDisplayName?.text, ...(place.types ?? [])].filter(Boolean).join(' ');
  if (HVAC_PLACE.test(type) || HVAC_PLACE.test(place.name)) return true;
  const domain = siteDomain(place.websiteUri);
  return Boolean(domain && HVAC_DOMAIN.test(domain.split('.')[0] ?? ''));
}

/** Registrable-looking host without "www."; null for missing, invalid or shared hosts (Facebook, etc.). */
export function siteDomain(url: string | null | undefined): string | null {
  try {
    const host = new URL(url ?? '').hostname.toLowerCase().replace(/^www\./, '');
    return /(?:^|\.)(?:facebook|instagram|yelp|google|linktr|business\.site|wixsite|angi)\b/.test(host) ? null : host;
  } catch {
    return null;
  }
}

type RivalCandidate = { name: string; formattedAddress?: string | undefined; userRatingCount?: number | undefined; businessStatus?: string | undefined; websiteUri?: string | undefined; primaryType?: string | undefined; primaryTypeDisplayName?: { text?: string | undefined } | undefined; types?: string[] | undefined; location?: { latitude: number; longitude: number } | undefined };
type RivalAudit = { category: string; location: { latitude: number; longitude: number } | null; ownWebsite: string | null; ownName?: string | null; ownAddress?: string | null };

/** "20 S 3rd St Suite 210, Columbus" and "20 S 3rd St Ste 210, Columbus" are the same address. */
export function addressKey(address: string | null | undefined): string {
  return (address ?? '').toLowerCase().replace(/\bsuite\b/g, 'ste').replace(/\b(?:usa|united states)\b/g, '').replace(/[^a-z0-9]/g, '');
}
/** Below this many Google reviews a listing is a weak comparison (a rating from 2 reviews says little). */
const ESTABLISHED_REVIEWS = 10;

/**
 * A real competitor: open, close enough to serve the same customers, not the prospect itself,
 * and (for HVAC audits) shown to be an HVAC business by its Google category, name or web
 * address. A result whose relevance cannot be established is left out: no competitor is
 * better than a construction or software company presented as one.
 */
export function isRelevantRival(place: RivalCandidate, audit: RivalAudit): boolean {
  if (place.businessStatus && place.businessStatus !== 'OPERATIONAL') return false;
  const own = siteDomain(audit.ownWebsite);
  if (own && siteDomain(place.websiteUri) === own) return false;
  const ownName = businessNameKey(audit.ownName);
  if (ownName && businessNameKey(place.name) === ownName) return false;
  // Another listing at the prospect's own street address and suite is the same office.
  const ownAddress = addressKey(audit.ownAddress);
  if (ownAddress.length >= 8 && addressKey(place.formattedAddress) === ownAddress) return false;
  if (audit.location && place.location && haversineMeters(audit.location.latitude, audit.location.longitude, place.location.latitude, place.location.longitude) > MAX_RIVAL_DISTANCE_M) return false;
  if (/hvac/i.test(audit.category) && !hasHvacEvidence(place)) return false;
  return true;
}

/** 0 = within the same area (or distance unknown without our own location), 1 = farther or unknown. */
function areaTier(place: RivalCandidate, audit: RivalAudit): 0 | 1 {
  if (!audit.location) return 0;
  if (!place.location) return 1;
  return haversineMeters(audit.location.latitude, audit.location.longitude, place.location.latitude, place.location.longitude) <= SAME_AREA_DISTANCE_M ? 0 : 1;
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
    ownWebsite?: string | null;
    ownName?: string | null;
    ownAddress?: string | null;
  }): Promise<RivalsSearchResult> {
    if (!apiKey) return { status: 'api_key_missing' };
    const city = cleanNonEmpty(params.city);
    if (!city) return { status: 'ok', rivals: [] };

    const category = cleanNonEmpty(params.categoryQuery) ?? 'HVAC contractor';
    const textQuery = `${category} in ${city}${params.zip ? ` ${params.zip}` : ''}`;
    const body: Record<string, unknown> = { textQuery, maxResultCount: 20 };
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

      const rivalAudit: RivalAudit = { category, location: params.location ?? null, ownWebsite: params.ownWebsite ?? null, ownName: params.ownName ?? null, ownAddress: params.ownAddress ?? null };
      const candidates = parsed.data.places
        .map((p, idx) => ({ p, idx, name: cleanNonEmpty(p.displayName?.text) }))
        .flatMap((c) => (c.name && PLACE_ID_RE.test(c.p.id) && c.p.id !== params.excludePlaceId ? [{ ...c, name: c.name }] : []))
        .filter((c) => isRelevantRival({ ...c.p, name: c.name }, rivalAudit))
        // Businesses in the same service area first, then established ones (10+ reviews);
        // Google's search order within each group.
        .map((c) => ({ ...c, tier: areaTier({ ...c.p, name: c.name }, rivalAudit), weak: (c.p.userRatingCount ?? 0) < ESTABLISHED_REVIEWS ? 1 : 0 }))
        .sort((a, b) => a.tier - b.tier || a.weak - b.weak || a.idx - b.idx);
      const rivals: DiscoveredRival[] = [];
      candidates.forEach(({ p, idx, name }) => {
        if (rivals.length >= 3) return;
        const domain = siteDomain(p.websiteUri);
        if (domain && rivals.some((r) => siteDomain(r.websiteUri) === domain)) return; // second branch of the same company
        rivals.push({
          rank: (rivals.length + 1) as 1 | 2 | 3,
          placeId: p.id,
          name,
          rating: p.rating !== undefined ? Math.round(p.rating * 10) / 10 : null,
          reviewCount: p.userRatingCount ?? null,
          websiteUri: cleanNonEmpty(p.websiteUri),
          formattedAddress: cleanNonEmpty(p.formattedAddress),
          primaryType: cleanNonEmpty(p.primaryTypeDisplayName?.text) ?? cleanNonEmpty(p.primaryType),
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
