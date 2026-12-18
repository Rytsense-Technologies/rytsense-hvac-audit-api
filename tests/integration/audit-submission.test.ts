/**
 * POST /api/v1/audits against the real database: validation, transactional creation,
 * rollback, the thank-you response and duplicate handling.
 */
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import { CONSENT_TEXT, CONSENT_VERSION, THANK_YOU } from '../../src/config/content';
import { loadCatalogue } from '../../src/hvac-audit/scoring';
import { createAuditService } from '../../src/services/audit.service';
import { createCrmService } from '../../src/services/crm.service';
import { ServiceUnavailableError } from '../../src/utils/errors';
import { silentLogger } from '../../src/utils/logger';
import { MESSAGES, parseAuditSubmission } from '../../src/validators/audit.validator';
import { clearAuditData, countRows, createTestPool, testAppSettings } from '../helpers/db';
import { uniqueBody, validBody } from '../helpers/fixtures';

let pool: Pool;
let app: Express;

const post = (body: unknown, headers: Record<string, string> = {}) =>
  request(app).post('/api/v1/audits').set('Content-Type', 'application/json').set(headers).send(JSON.stringify(body));

const fieldErrors = (res: request.Response) => (res.body.errors as { field: string; message: string }[]).map((e) => e.field);

beforeAll(() => {
  pool = createTestPool();
  app = createApp({ config: testAppSettings(), pool, logger: silentLogger });
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await clearAuditData(pool);
});

describe('valid submission', () => {
  it('returns 201 with the thank-you message and creates exactly one lead, one audit and one queued job', async () => {
    const res = await post(validBody(), { Origin: 'https://www.rytsensetech.com' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      success: true,
      message: 'Your audit request has been submitted.',
      data: { status: 'new', duplicate: false, thankYou: THANK_YOU },
    });
    expect(res.body.data.thankYou.message).toBe("We're running 45 checks on your business now. We'll email your report as soon as it's ready.");
    expect(res.body.data.auditId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.data.statusToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.headers['access-control-allow-origin']).toBe('https://www.rytsensetech.com');

    expect(await countRows(pool, 'leads')).toBe(1);
    expect(await countRows(pool, 'audits')).toBe(1);
    // audit.collect (Google profile) + audit.website (instant preview); no sheet job unless configured.
    expect(await countRows(pool, 'jobs')).toBe(2);
    expect(await countRows(pool, 'reports')).toBe(1);
  });

  it('stores the lead and audit exactly as specified', async () => {
    const res = await post(validBody(), { 'User-Agent': 'vitest-agent' });
    const { rows } = await pool.query(
      `SELECT l.*, a.id AS audit_id, a.status, a.website AS audit_website, a.gbp_link AS audit_gbp_link, a.catalogue_version,
              a.status_token_hash, a.created_at AS audit_created_at, j.type AS job_type, j.status AS job_status, j.payload AS job_payload
       FROM leads l JOIN audits a ON a.lead_id = l.id JOIN jobs j ON j.audit_id = a.id`,
    );
    const r = rows[0];
    expect(r).toMatchObject({
      audit_id: res.body.data.auditId,
      gbp_link: 'https://maps.app.goo.gl/Xy12AbCdEf34',
      no_gbp: false,
      website: 'https://northsideheatingandair.com/',
      name: 'Dana Rivera',
      email: 'dana@northsideheating.example',
      phone: '(614) 555-0142',
      phone_e164: '+16145550142',
      company: null,
      place_id: null,
      consent: true,
      consent_text: CONSENT_TEXT,
      consent_version: CONSENT_VERSION,
      consent_user_agent: 'vitest-agent',
      source: 'free audit',
      crm_sync_status: 'not_configured',
      crm_id: null,
      status: 'new',
      audit_website: 'https://northsideheatingandair.com/',
      audit_gbp_link: 'https://maps.app.goo.gl/Xy12AbCdEf34',
      catalogue_version: loadCatalogue().version,
      job_type: 'audit.collect',
      job_status: 'queued',
      job_payload: { auditId: res.body.data.auditId },
    });
    expect(r.consent_ip).toBeTruthy();
    expect(r.consent_at).toBeInstanceOf(Date);
    expect(r.audit_created_at).toBeInstanceOf(Date);
    // Only the hash of the status token is stored.
    expect(r.status_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toContain(res.body.data.statusToken);
  });

  it('the response exposes no check ids, weights, scores or timings', async () => {
    const res = await post(validBody());
    const { auditId, statusToken, ...rest } = res.body.data;
    expect(auditId).toBeTruthy();
    expect(statusToken).toBeTruthy();
    const text = JSON.stringify({ ...res.body, data: rest });
    expect(text).not.toMatch(/\b[FC][0-9]{2}\b/);
    expect(text).not.toMatch(/weight|score|due|hour|day|minute/i);
  });

  it('accepts no_gbp = true without a GBP link and stores the link as empty', async () => {
    const res = await post(validBody({ no_gbp: true, gbp_link: undefined }));
    expect(res.status).toBe(201);
    const { rows } = await pool.query('SELECT gbp_link, no_gbp FROM leads');
    expect(rows[0]).toEqual({ gbp_link: null, no_gbp: true });
  });

  it('accepts HTML-form checkbox values ("on") and the hidden source/company fields', async () => {
    const res = await post(validBody({ no_gbp: 'on', gbp_link: '', consent: 'on', source: 'free audit', company: '' }));
    expect(res.status).toBe(201);
  });
});

describe('validation', () => {
  const cases: [string, Record<string, unknown>, string, string][] = [
    ['missing name', { name: undefined }, 'name', MESSAGES.nameRequired],
    ['blank name', { name: '   ' }, 'name', MESSAGES.nameRequired],
    ['missing email', { email: undefined }, 'email', MESSAGES.emailRequired],
    ['invalid email', { email: 'dana@' }, 'email', MESSAGES.emailInvalid],
    ['missing phone', { phone: undefined }, 'phone', MESSAGES.phoneRequired],
    ['invalid phone', { phone: '555-01' }, 'phone', MESSAGES.phoneInvalid],
    ['non-US phone', { phone: '+44 20 7946 0958' }, 'phone', MESSAGES.phoneInvalid],
    ['missing website', { website: undefined }, 'website', MESSAGES.websiteRequired],
    ['invalid website', { website: 'not a website' }, 'website', MESSAGES.websiteInvalid],
    ['website pointing at an IP address', { website: 'http://10.0.0.5/admin' }, 'website', MESSAGES.websiteInvalid],
    ['missing GBP link when no_gbp is false', { gbp_link: undefined, no_gbp: false }, 'gbp_link', MESSAGES.gbpRequired],
    ['non-Google GBP link', { gbp_link: 'https://evil.example/?q=google.com/maps' }, 'gbp_link', MESSAGES.gbpInvalid],
    ['GBP link while no_gbp is true', { no_gbp: true }, 'gbp_link', MESSAGES.gbpWithNoGbp],
    ['missing consent', { consent: undefined }, 'consent', MESSAGES.consentRequired],
    ['false consent', { consent: false }, 'consent', MESSAGES.consentRequired],
    ['consent as a non-boolean string', { consent: 'yes please' }, 'consent', MESSAGES.checkboxInvalid],
    ['company name over 200 characters', { company: 'x'.repeat(201) }, 'company', MESSAGES.companyInvalid],
    ['qualifier that is not text', { business_type: 42 }, 'business_type', MESSAGES.qualifierInvalid],
    ['stale consent version', { consent_version: 'hvac-free-audit-landing-2026-12' }, 'consent_version', MESSAGES.consentVersionMismatch],
    ['consent time that is not ISO', { consent_at: 'yesterday' }, 'consent_at', MESSAGES.consentAtInvalid],
    ['consent time far in the future', { consent_at: '2099-01-01T00:00:00.000Z' }, 'consent_at', MESSAGES.consentAtInvalid],
    ['wrong source', { source: 'newsletter' }, 'source', MESSAGES.sourceInvalid],
  ];

  it.each(cases)('rejects %s with 400 and a field error', async (_label, overrides, field, message) => {
    const res = await post(validBody(overrides));
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe('Validation failed.');
    expect(res.body.errors).toContainEqual({ field, message });
    expect(await countRows(pool, 'leads')).toBe(0);
  });

  it('rejects unknown fields', async () => {
    const res = await post(validBody({ businessType: 'Residential' }));
    expect(res.status).toBe(400);
    expect(res.body.errors).toContainEqual({ field: 'businessType', message: 'This field is not accepted.' });
  });

  it('lists every problem at once', async () => {
    const res = await post({ consent: false });
    expect(res.status).toBe(400);
    expect(fieldErrors(res).sort()).toEqual(['consent', 'email', 'gbp_link', 'name', 'phone', 'website']);
  });

  it('rejects malformed JSON, a non-object body, a wrong content type and an oversized body', async () => {
    const bad = await request(app).post('/api/v1/audits').set('Content-Type', 'application/json').send('{"name": ');
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ success: false, message: 'Request body is not valid JSON.' });

    const arr = await post([validBody()]);
    expect(arr.status).toBe(400);
    expect(arr.body.errors).toEqual([{ field: 'body', message: 'Request body must be a JSON object.' }]);

    const form = await request(app).post('/api/v1/audits').type('form').send(validBody());
    expect(form.status).toBe(415);

    const huge = await post(validBody({ name: 'x'.repeat(20_000) }));
    expect(huge.status).toBe(413);
    expect(await countRows(pool, 'leads')).toBe(0);
  });

  it('rejects an invalid Idempotency-Key header', async () => {
    const res = await post(validBody(), { 'Idempotency-Key': 'short' });
    expect(res.status).toBe(400);
    expect(fieldErrors(res)).toEqual(['Idempotency-Key']);
  });
});

describe('transactions', () => {
  it('rolls back the lead when audit creation fails', async () => {
    const parsed = parseAuditSubmission(validBody());
    if (!parsed.ok) throw new Error('fixture invalid');
    // An unseeded catalogue version makes the audit INSERT fail after the lead INSERT.
    const service = createAuditService({ pool, logger: silentLogger, crm: createCrmService(), catalogueVersion: 'not-seeded', duplicateWindowMinutes: 10 });
    await expect(service.submit(parsed.value, { idempotencyKey: null, ip: null, userAgent: null })).rejects.toThrow(ServiceUnavailableError);
    expect(await countRows(pool, 'leads')).toBe(0);
    expect(await countRows(pool, 'audits')).toBe(0);
    expect(await countRows(pool, 'jobs')).toBe(0);
  });

  it('answers 503 (not a stack trace) when the catalogue is not seeded', async () => {
    const unready = createApp({ config: testAppSettings(), pool, logger: silentLogger, catalogueVersion: 'not-seeded' });
    const res = await request(unready).post('/api/v1/audits').set('Content-Type', 'application/json').send(JSON.stringify(validBody()));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, message: 'The audit service is not ready yet. Please try again later.' });
    expect(await countRows(pool, 'leads')).toBe(0);
  });
});

describe('duplicate requests', () => {
  it('the same Idempotency-Key returns the original audit without creating another, with fresh tokens', async () => {
    const key = 'b4c1d2e3-0000-4000-8000-000000000001';
    const body = validBody();
    const first = await post(body, { 'Idempotency-Key': key });
    const second = await post(body, { 'Idempotency-Key': key });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.data).toMatchObject({ auditId: first.body.data.auditId, duplicate: true, status: 'new' });
    // Token recovery: a replay is how a browser that lost the first response gets back in.
    expect(second.body.data.statusToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second.body.data.statusToken).not.toBe(first.body.data.statusToken);
    const status = (t: string) => request(app).get(`/api/v1/audits/${first.body.data.auditId}/status`).set('Authorization', `Bearer ${t}`);
    expect((await status(second.body.data.statusToken)).status).toBe(200);
    expect((await status(first.body.data.statusToken)).status).toBe(404); // replaced
    expect(await countRows(pool, 'leads')).toBe(1);
    expect(await countRows(pool, 'audits')).toBe(1);
  });

  it('the same Idempotency-Key with a different body is a 409 conflict', async () => {
    const key = 'b4c1d2e3-0000-4000-8000-000000000002';
    await post(validBody(), { 'Idempotency-Key': key });
    const res = await post(validBody({ email: 'someone.else@hvac.example' }), { 'Idempotency-Key': key });
    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
    expect(await countRows(pool, 'audits')).toBe(1);
  });

  it('an identical submission without a key inside the duplicate window returns the original audit', async () => {
    const first = await post(validBody());
    const second = await post(validBody({ email: 'DANA@northsideheating.example', name: ' dana rivera ' }));
    expect(second.status).toBe(200);
    expect(second.body.data.auditId).toBe(first.body.data.auditId);
    expect(await countRows(pool, 'audits')).toBe(1);
  });

  it('a genuinely different submission creates a new audit', async () => {
    await post(validBody());
    const other = await post(validBody({ website: 'another-hvac.example' }));
    expect(other.status).toBe(201);
    expect(await countRows(pool, 'audits')).toBe(2);
  });

  it('concurrent identical requests (double-click) create exactly one lead and audit', async () => {
    const body = uniqueBody();
    const results = await Promise.all(Array.from({ length: 6 }, () => post(body)));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 200, 201]);
    expect(new Set(results.map((r) => r.body.data.auditId)).size).toBe(1);
    expect(await countRows(pool, 'leads')).toBe(1);
    expect(await countRows(pool, 'audits')).toBe(1);
  });

  it('concurrent requests reusing one key for different bodies: one wins, the rest get 409', async () => {
    const key = 'b4c1d2e3-0000-4000-8000-000000000003';
    const results = await Promise.all([1, 2, 3, 4].map((i) => post(uniqueBody({ website: `site${i}.example` }), { 'Idempotency-Key': key })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(await countRows(pool, 'audits')).toBe(1);
  });
});
