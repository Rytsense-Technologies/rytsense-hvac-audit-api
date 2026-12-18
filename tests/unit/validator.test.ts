import { describe, expect, it } from 'vitest';

import { MESSAGES, parseAuditId, parseAuditSubmission, parseBearerToken, parseIdempotencyKey } from '../../src/validators/audit.validator';
import { validBody } from '../helpers/fixtures';

const errorsOf = (body: unknown) => {
  const r = parseAuditSubmission(body);
  return r.ok ? [] : r.errors;
};

describe('parseAuditSubmission', () => {
  it('normalises a valid submission', () => {
    const r = parseAuditSubmission(validBody({ name: '  Dana Rivera ', email: ' dana@northsideheating.example ' }));
    expect(r).toEqual({
      ok: true,
      value: {
        gbpLink: 'https://maps.app.goo.gl/Xy12AbCdEf34',
        noGbp: false,
        website: 'https://northsideheatingandair.com/',
        name: 'Dana Rivera',
        email: 'dana@northsideheating.example',
        phone: '(614) 555-0142',
        phoneE164: '+16145550142',
        consent: true,
        company: null,
        qualifiers: {},
        consentClientAt: null,
      },
    });
  });

  it('accepts the live page fields: company, qualifiers, consent version and time', () => {
    const at = new Date(Date.now() - 60_000).toISOString();
    const r = parseAuditSubmission(
      validBody({ company: ' Northside HVAC ', business_type: 'Residential HVAC service', monthly_calls: '300 to 1,000', start_with: 'Answering calls', software: '', consent_version: 'hvac-audit-v1-2026-12-17', consent_at: at }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.company).toBe('Northside HVAC');
    expect(r.value.qualifiers).toEqual({ businessType: 'Residential HVAC service', monthlyCalls: '300 to 1,000', startWith: 'Answering calls' });
    expect(r.value.consentClientAt?.toISOString()).toBe(at);
  });

  it('still rejects unknown fields', () => {
    const r = parseAuditSubmission(validBody({ intent: 'seo-audit' }));
    expect(r.ok).toBe(false);
  });

  it('no_gbp without a link is valid; the link is stored as null', () => {
    const r = parseAuditSubmission(validBody({ no_gbp: true, gbp_link: '' }));
    expect(r.ok && r.value.gbpLink).toBeNull();
  });

  it('consent must be true, not just present', () => {
    for (const consent of [false, 'false', '', 0, null, undefined]) {
      expect(errorsOf(validBody({ consent }))).toContainEqual({ field: 'consent', message: MESSAGES.consentRequired });
    }
  });

  it('returns one message per field', () => {
    const errors = errorsOf({ phone: 'abc', consent: false, website: '' });
    const fields = errors.map((e) => e.field);
    expect(new Set(fields).size).toBe(fields.length);
  });

  it('rejects non-object bodies and non-string values', () => {
    expect(errorsOf(null)).toEqual([{ field: 'body', message: 'Request body must be a JSON object.' }]);
    expect(errorsOf('text')).toEqual([{ field: 'body', message: 'Request body must be a JSON object.' }]);
    expect(errorsOf(validBody({ name: 42 }))).toContainEqual({ field: 'name', message: MESSAGES.textInvalid });
    expect(errorsOf(validBody({ name: 'Bad\u0000Name' }))).toContainEqual({ field: 'name', message: MESSAGES.nameInvalid });
    expect(errorsOf(validBody({ name: '12345' }))).toContainEqual({ field: 'name', message: MESSAGES.nameInvalid });
  });
});

describe('header and parameter parsing', () => {
  it('Idempotency-Key is optional and restricted', () => {
    expect(parseIdempotencyKey(undefined)).toEqual({ ok: true, value: null });
    expect(parseIdempotencyKey('7d0f5b0e-9a7c-4a39-9b2c-111111111111').ok).toBe(true);
    expect(parseIdempotencyKey('short').ok).toBe(false);
    expect(parseIdempotencyKey('has spaces in it').ok).toBe(false);
  });

  it('audit ids must be UUIDs', () => {
    expect(parseAuditId('5646774d-5964-44a8-97d5-5d93d5a38539').ok).toBe(true);
    expect(parseAuditId('1 OR 1=1').ok).toBe(false);
  });

  it('bearer tokens must have the issued shape', () => {
    expect(parseBearerToken(`Bearer ${'a'.repeat(43)}`)).toBe('a'.repeat(43));
    expect(parseBearerToken(`bearer ${'a'.repeat(43)}`)).toBeNull();
    expect(parseBearerToken('Bearer short')).toBeNull();
    expect(parseBearerToken(undefined)).toBeNull();
  });
});
