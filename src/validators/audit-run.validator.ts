/** Request validation for business search and audit runs. Unknown fields are always rejected. */
import { z } from 'zod';

import { RUN_CONSENT_VERSION } from '../config/content';
import { PLACE_ID_RE } from '../services/places.service';
import type { FieldError } from '../utils/errors';
import { MESSAGES, consentAt, optionalText, requiredText, toFieldErrors, type ParseResult } from './audit.validator';
import { normalizeGbpLink, normalizeUsPhone, normalizeWebsite } from './normalize';

export const RUN_MESSAGES = {
  query: 'Type at least 2 characters (up to 200).',
  session: 'Session must be 8 to 64 letters, digits, - or _.',
  placeId: 'This is not a valid Google place.',
  business: 'Pick your business, or type its name.',
  businessName: 'Please enter your business name (up to 200 characters).',
  city: 'Please enter your city (up to 120 characters).',
  keywords: 'Pick 1 to 3 different searches, each up to 60 characters.',
  center: 'The center needs a latitude and a longitude.',
  area: 'The area must be 1 to 20 miles, in steps of 0.5.',
  choice: 'Please pick one of the answers shown.',
} as const;

const CONTROL = /[\u0000-\u001f\u007f]/;
export const AFTER_HOURS = ['voicemail', 'answering_service', 'on_call', 'ai_receptionist'] as const;
export const REPLY_SPEED = ['5m', '1h', 'same_day', 'next_day'] as const;
export type AfterHours = (typeof AFTER_HOURS)[number];
export type ReplySpeed = (typeof REPLY_SPEED)[number];

const query = z.string(RUN_MESSAGES.query).trim().min(2, RUN_MESSAGES.query).max(200, RUN_MESSAGES.query).refine((s) => !CONTROL.test(s), RUN_MESSAGES.query);
const session = z.string(RUN_MESSAGES.session).regex(/^[A-Za-z0-9_-]{8,64}$/, RUN_MESSAGES.session);
const placeId = z.string(RUN_MESSAGES.placeId).regex(PLACE_ID_RE, RUN_MESSAGES.placeId);
const gbpLink = z.string(MESSAGES.gbpInvalid).transform((v, ctx) => {
  const link = normalizeGbpLink(v);
  if (link === null) {
    ctx.addIssue({ code: 'custom', message: MESSAGES.gbpInvalid });
    return z.NEVER;
  }
  return link;
});

const suggestSchema = z.strictObject({ q: query, session: session.nullish() });
const searchSchema = z.strictObject({ q: query });
const linkSchema = z.strictObject({ url: gbpLink });
const detailsSchema = z.strictObject({ place_id: placeId, session: session.nullish() });

const blankToNull = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v);

const runSchema = z.strictObject({
  place_id: z.preprocess(blankToNull, placeId.nullish()),
  gbp_link: z.preprocess(blankToNull, gbpLink.nullish()),
  business_name: optionalText(200, RUN_MESSAGES.businessName),
  city: optionalText(120, RUN_MESSAGES.city),
  website: optionalText(2048, MESSAGES.websiteInvalid),
  keywords: z
    .array(z.string(RUN_MESSAGES.keywords), RUN_MESSAGES.keywords)
    .transform((list) => list.map((k) => k.trim().replace(/ +/g, ' ').toLowerCase()))
    .refine((list) => list.length >= 1 && list.length <= 3 && new Set(list).size === list.length && list.every((k) => k.length >= 1 && k.length <= 60 && !CONTROL.test(k)), RUN_MESSAGES.keywords),
  center: z.strictObject({ lat: z.number(RUN_MESSAGES.center).min(-85).max(85), lng: z.number(RUN_MESSAGES.center).min(-180).max(180) }, RUN_MESSAGES.center).nullish(),
  area_miles: z.number(RUN_MESSAGES.area).min(1, RUN_MESSAGES.area).max(20, RUN_MESSAGES.area).refine((n) => Number.isInteger(n * 2), RUN_MESSAGES.area),
});

const unlockSchema = z.strictObject({
  name: requiredText({ required: MESSAGES.nameRequired, invalid: MESSAGES.nameInvalid, max: 200, normalize: (s) => (/\p{L}/u.test(s) ? s : null) }),
  email: requiredText({ required: MESSAGES.emailRequired, invalid: MESSAGES.emailInvalid, max: 254, normalize: (s) => (z.email().safeParse(s).success ? s : null) }),
  phone: requiredText({ required: MESSAGES.phoneRequired, invalid: MESSAGES.phoneInvalid, max: 40, normalize: (s) => (normalizeUsPhone(s) ? s : null) }),
  consent: z.literal(true, MESSAGES.consentRequired),
  consent_version: z.literal(RUN_CONSENT_VERSION, MESSAGES.consentVersionMismatch),
  consent_at: consentAt.refine((v) => v !== null, MESSAGES.consentAtInvalid),
  company: optionalText(200, MESSAGES.companyInvalid),
  after_hours: z.preprocess(blankToNull, z.enum(AFTER_HOURS, RUN_MESSAGES.choice).nullish()),
  reply_speed: z.preprocess(blankToNull, z.enum(REPLY_SPEED, RUN_MESSAGES.choice).nullish()),
});

function parse<S extends z.ZodType>(schema: S, body: unknown): ParseResult<z.output<S>> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { ok: false, errors: [{ field: 'body', message: 'Request body must be a JSON object.' }] };
  const r = schema.safeParse(body);
  return r.success ? { ok: true, value: r.data } : { ok: false, errors: toFieldErrors(r.error) };
}

export const parseSuggest = (body: unknown) => parse(suggestSchema, body);
export const parseSearch = (body: unknown) => parse(searchSchema, body);
export const parseLink = (body: unknown) => parse(linkSchema, body);
export const parseDetails = (body: unknown) => parse(detailsSchema, body);

export interface AuditRunRequest {
  placeId: string | null;
  gbpLink: string | null;
  businessName: string | null;
  city: string | null;
  website: string | null;
  keywords: string[];
  center: { lat: number; lng: number } | null;
  areaMiles: number;
}

export function parseAuditRun(body: unknown): ParseResult<AuditRunRequest> {
  const r = parse(runSchema, body);
  if (!r.ok) return r;
  const d = r.value;
  const errors: FieldError[] = [];
  if (!d.place_id && !d.business_name) errors.push({ field: 'business_name', message: RUN_MESSAGES.business });
  const website = d.website ? normalizeWebsite(d.website) : null;
  if (d.website && !website) errors.push({ field: 'website', message: MESSAGES.websiteInvalid });
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: { placeId: d.place_id ?? null, gbpLink: d.gbp_link ?? null, businessName: d.business_name, city: d.city, website, keywords: d.keywords, center: d.center ?? null, areaMiles: d.area_miles },
  };
}

export interface AuditRunUnlock {
  name: string;
  email: string;
  phone: string;
  phoneE164: string;
  consentClientAt: Date;
  company: string | null;
  afterHours: AfterHours | null;
  replySpeed: ReplySpeed | null;
}

export function parseAuditRunUnlock(body: unknown): ParseResult<AuditRunUnlock> {
  const r = parse(unlockSchema, body);
  if (!r.ok) return r;
  const d = r.value;
  return {
    ok: true,
    value: {
      name: d.name,
      email: d.email,
      phone: d.phone,
      phoneE164: normalizeUsPhone(d.phone) as string, // the schema rejected it otherwise
      consentClientAt: d.consent_at as Date,
      company: d.company,
      afterHours: d.after_hours ?? null,
      replySpeed: d.reply_speed ?? null,
    },
  };
}
