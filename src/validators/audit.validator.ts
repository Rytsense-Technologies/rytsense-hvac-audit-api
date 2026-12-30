/**
 * Request validation for the audit endpoints (Zod).
 *
 * Field names are exactly those of the supplied landing page form
 * (reference/rytsense-hvac-free-seo-audit.html):
 *   step 1: gbp_link, no_gbp, website
 *   step 2: name, email, phone, consent
 *   hidden: source ("free audit")
 * The live page (rytsensetech.com/hvac/free-seo-audit/, Dec 2026) also sends, all optional:
 *   company (typed by the visitor; stored as submitted_company, never as the verified name),
 *   business_type, monthly_calls, start_with, software (qualifiers),
 *   consent_version (must equal the server's CONSENT_VERSION), consent_at (ISO time of the tick).
 * Any other field is rejected. No new mandatory fields are introduced.
 *
 * Checkboxes accept JSON booleans and the values an HTML form would send ("on", "true").
 */
import { z } from 'zod';

import { CONSENT_VERSION, LEAD_SOURCE } from '../config/content';
import type { FieldError } from '../utils/errors';
import { normalizeGbpLink, normalizeUsPhone, normalizeWebsite } from './normalize';

export const MESSAGES = {
  gbpRequired: 'Please add your Google Business Profile link, or tick "I don\'t have a Google Business Profile yet".',
  gbpInvalid: 'Please paste a Google Maps or Google Business Profile share link.',
  gbpWithNoGbp: 'Leave the Google Business Profile link empty when "I don\'t have a Google Business Profile yet" is ticked.',
  websiteRequired: 'Please add your website.',
  websiteInvalid: 'Please enter a valid website address, like yourcompany.com.',
  nameRequired: 'Please enter your full name.',
  nameInvalid: 'Please enter your full name using letters.',
  emailRequired: 'Please enter your email address.',
  emailInvalid: 'Please enter a valid email address.',
  phoneRequired: 'Please enter your phone number.',
  phoneInvalid: 'Please enter a valid US phone number.',
  consentRequired: 'Please tick the consent box so we can email and call you about your audit.',
  checkboxInvalid: 'Must be true or false.',
  companyInvalid: 'Please enter your company name (up to 200 characters).',
  qualifierInvalid: 'Must be text of up to 200 characters.',
  consentVersionMismatch: 'This page is out of date. Please reload it and submit again.',
  consentAtInvalid: 'Please reload the page and submit again.',
  sourceInvalid: `Source must be "${LEAD_SOURCE}".`,
  textInvalid: 'Must be text.',
} as const;

const TRUE_VALUES = new Set<unknown>([true, 'true', 'on', '1', 1]);
const FALSE_VALUES = new Set<unknown>([false, 'false', 'off', '0', 0, '', null, undefined]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const isBlank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/** z.unknown() that stays optional as an object key (Zod 4 makes a bare transformed unknown required). */
const anyValue = () => z.unknown().optional();

const checkbox = anyValue().transform((v, ctx) => {
  if (TRUE_VALUES.has(v)) return true;
  if (FALSE_VALUES.has(v)) return false;
  ctx.addIssue({ code: 'custom', message: MESSAGES.checkboxInvalid });
  return z.NEVER;
});

/** Trimmed required text with a maximum length; then an optional normaliser. */
export function requiredText(opts: { required: string; invalid: string; max: number; normalize?: (s: string) => string | null }) {
  return anyValue().transform((v, ctx) => {
    if (isBlank(v)) {
      ctx.addIssue({ code: 'custom', message: opts.required });
      return z.NEVER;
    }
    if (typeof v !== 'string') {
      ctx.addIssue({ code: 'custom', message: MESSAGES.textInvalid });
      return z.NEVER;
    }
    const t = v.trim();
    const out = t.length > opts.max || CONTROL_CHARS.test(t) ? null : opts.normalize ? opts.normalize(t) : t;
    if (out === null) {
      ctx.addIssue({ code: 'custom', message: opts.invalid });
      return z.NEVER;
    }
    return out;
  });
}

const emailFormat = z.email();
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** Optional single-line text up to max characters; blank becomes null. */
export function optionalText(max: number, invalid: string) {
  return anyValue().transform((v, ctx) => {
    if (isBlank(v)) return null;
    if (typeof v !== 'string' || v.trim().length > max || CONTROL_CHARS.test(v.trim())) {
      ctx.addIssue({ code: 'custom', message: invalid });
      return z.NEVER;
    }
    return v.trim();
  });
}

/** Browser time of the consent tick; blank becomes null. */
export const consentAt = anyValue().transform((v, ctx) => {
  if (isBlank(v)) return null;
  const t = typeof v === 'string' && ISO_UTC.test(v) ? Date.parse(v) : NaN;
  // The browser clock may be off; accept 2 days back and 1 day ahead of the server clock.
  if (!Number.isFinite(t) || t < Date.now() - 2 * 86_400_000 || t > Date.now() + 86_400_000) {
    ctx.addIssue({ code: 'custom', message: MESSAGES.consentAtInvalid });
    return z.NEVER;
  }
  return new Date(t);
});

const submissionSchema = z.strictObject({
    gbp_link: anyValue().transform((v, ctx) => {
      if (isBlank(v)) return null;
      if (typeof v !== 'string') {
        ctx.addIssue({ code: 'custom', message: MESSAGES.textInvalid });
        return z.NEVER;
      }
      const link = normalizeGbpLink(v);
      if (link === null) {
        ctx.addIssue({ code: 'custom', message: MESSAGES.gbpInvalid });
        return z.NEVER;
      }
      return link;
    }),
    no_gbp: checkbox,
    website: requiredText({ required: MESSAGES.websiteRequired, invalid: MESSAGES.websiteInvalid, max: 2048, normalize: normalizeWebsite }),
    name: requiredText({ required: MESSAGES.nameRequired, invalid: MESSAGES.nameInvalid, max: 200, normalize: (s) => (/\p{L}/u.test(s) ? s : null) }),
    email: requiredText({ required: MESSAGES.emailRequired, invalid: MESSAGES.emailInvalid, max: 254, normalize: (s) => (emailFormat.safeParse(s).success ? s : null) }),
    phone: requiredText({ required: MESSAGES.phoneRequired, invalid: MESSAGES.phoneInvalid, max: 40 }),
    consent: checkbox,
    company: optionalText(200, MESSAGES.companyInvalid),
    business_type: optionalText(200, MESSAGES.qualifierInvalid),
    monthly_calls: optionalText(200, MESSAGES.qualifierInvalid),
    start_with: optionalText(200, MESSAGES.qualifierInvalid),
    software: optionalText(200, MESSAGES.qualifierInvalid),
    consent_version: anyValue().refine((v) => isBlank(v) || v === CONSENT_VERSION, MESSAGES.consentVersionMismatch),
    consent_at: consentAt,
    source: anyValue().refine((v) => v === undefined || v === LEAD_SOURCE, MESSAGES.sourceInvalid),
  });

/**
 * Rules that depend on more than one field. Run on the raw body, alongside the Zod field
 * schemas, so a single response lists every problem.
 */
function crossFieldErrors(v: Record<string, unknown>): FieldError[] {
  const errors: FieldError[] = [];
  const noGbp = TRUE_VALUES.has(v.no_gbp);
  const hasLink = !isBlank(v.gbp_link);
  if (!noGbp && !hasLink) errors.push({ field: 'gbp_link', message: MESSAGES.gbpRequired });
  if (noGbp && hasLink) errors.push({ field: 'gbp_link', message: MESSAGES.gbpWithNoGbp });
  if (!TRUE_VALUES.has(v.consent)) errors.push({ field: 'consent', message: MESSAGES.consentRequired });
  if (typeof v.phone === 'string' && v.phone.trim() !== '' && normalizeUsPhone(v.phone) === null) {
    errors.push({ field: 'phone', message: MESSAGES.phoneInvalid });
  }
  return errors;
}

export interface AuditSubmission {
  gbpLink: string | null;
  noGbp: boolean;
  website: string;
  name: string;
  email: string;
  phone: string;
  phoneE164: string;
  consent: true;
  /** Company name as typed on the live form (null when not sent). */
  company: string | null;
  qualifiers: { businessType?: string; monthlyCalls?: string; startWith?: string; software?: string };
  /** When the visitor ticked consent, from the browser (null when not sent). */
  consentClientAt: Date | null;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; errors: FieldError[] };

export function toFieldErrors(error: z.ZodError): FieldError[] {
  const out: FieldError[] = [];
  const seen = new Set<string>();
  const add = (field: string, message: string) => {
    const key = `${field}|${message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ field, message });
    }
  };
  for (const issue of error.issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const k of issue.keys) add(k, 'This field is not accepted.');
    } else if (issue.path.length === 0) {
      add('body', 'Request body must be a JSON object.');
    } else {
      add(String(issue.path[0]), issue.message);
    }
  }
  return out;
}

/** Keep one message per field: the most specific one (field-level Zod errors come first). */
function mergeErrors(fieldErrors: FieldError[], cross: FieldError[]): FieldError[] {
  const out = [...fieldErrors];
  for (const e of cross) if (!out.some((x) => x.field === e.field)) out.push(e);
  return out;
}

export function parseAuditSubmission(body: unknown): ParseResult<AuditSubmission> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, errors: [{ field: 'body', message: 'Request body must be a JSON object.' }] };
  }
  const r = submissionSchema.safeParse(body);
  const errors = mergeErrors(r.success ? [] : toFieldErrors(r.error), crossFieldErrors(body as Record<string, unknown>));
  if (!r.success || errors.length) return { ok: false, errors };
  const d = r.data;
  return {
    ok: true,
    value: {
      gbpLink: d.no_gbp ? null : d.gbp_link,
      noGbp: d.no_gbp,
      website: d.website,
      name: d.name,
      email: d.email,
      phone: d.phone,
      phoneE164: normalizeUsPhone(d.phone) as string, // non-null: crossFieldErrors rejected it otherwise
      consent: true,
      company: d.company,
      qualifiers: Object.fromEntries(
        (
          [
            ['businessType', d.business_type],
            ['monthlyCalls', d.monthly_calls],
            ['startWith', d.start_with],
            ['software', d.software],
          ] as const
        ).filter(([, v]) => v),
      ),
      consentClientAt: d.consent_at,
    },
  };
}

/** Idempotency-Key header: optional; 8-200 visible characters (UUIDs recommended). */
const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9_\-:.]{8,200}$/);

export function parseIdempotencyKey(header: string | string[] | undefined): ParseResult<string | null> {
  if (header === undefined) return { ok: true, value: null };
  const value = Array.isArray(header) ? header[0] : header;
  if (value !== undefined && idempotencyKeySchema.safeParse(value).success) return { ok: true, value };
  return { ok: false, errors: [{ field: 'Idempotency-Key', message: 'Idempotency-Key must be 8 to 200 letters, digits, or the characters - _ : .' }] };
}

const uuidSchema = z.uuid();

export function parseAuditId(id: unknown): ParseResult<string> {
  const r = uuidSchema.safeParse(id);
  return r.success ? { ok: true, value: r.data.toLowerCase() } : { ok: false, errors: [{ field: 'id', message: 'Audit id must be a valid UUID.' }] };
}

/** `Authorization: Bearer <token>` with a base64url token of the length newToken() issues. */
export function parseBearerToken(header: string | undefined): string | null {
  const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header ?? '');
  return m ? (m[1] as string) : null;
}
