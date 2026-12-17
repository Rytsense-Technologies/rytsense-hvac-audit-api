/**
 * Google Places API (New) client for retrieving verified business details.
 *
 * Uses GET https://places.googleapis.com/v1/places/{placeId} with an explicit
 * field mask (id, displayName, formattedAddress, addressComponents).
 * Never logs the API key or sensitive request headers.
 */
import { z } from 'zod';

export const PLACES_FIELD_MASK = 'id,displayName,formattedAddress,addressComponents' as const;
const PLACES_BASE_URL = 'https://places.googleapis.com/v1/places';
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
});

export interface VerifiedPlaceDetails {
  placeId: string;
  businessName: string | null;
  formattedAddress: string | null;
  city: string | null;
  zip: string | null;
  neighborhood: string | null;
}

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

export interface PlacesService {
  getPlaceDetails(placeId: string): Promise<PlacesLookupResult>;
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

      return {
        status: 'ok',
        details: {
          placeId: data.id,
          businessName: cleanNonEmpty(data.displayName?.text),
          formattedAddress: cleanNonEmpty(data.formattedAddress),
          city,
          zip,
          neighborhood,
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return { getPlaceDetails };
}
