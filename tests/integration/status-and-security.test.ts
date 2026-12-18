/** Health, readiness, public status privacy, CORS, rate limits, headers and error hygiene. */
import type { Express } from 'express';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import { readMigrationFiles } from '../../src/db/migrator';
import type { AuditService } from '../../src/services/audit.service';
import { silentLogger } from '../../src/utils/logger';
import { clearAuditData, createTestPool, testAppSettings } from '../helpers/db';
import { validBody } from '../helpers/fixtures';

let pool: Pool;
let app: Express;

const submit = async (body: Record<string, unknown> = validBody()) => {
  const res = await request(app).post('/api/v1/audits').set('Content-Type', 'application/json').send(JSON.stringify(body));
  expect(res.status).toBe(201);
  return res.body.data as { auditId: string; statusToken: string };
};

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

describe('health and readiness', () => {
  it('GET /healthz reports the process is up', async () => {
    const res = await request(app).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: { status: 'ok' } });
  });

  it('GET /readyz checks the database, migrations and catalogue', async () => {
    const res = await request(app).get('/readyz');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'Ready.', data: { checks: { database: 'ok', migrations: 'ok', catalogue: 'ok' } } });
  });

  it('GET /readyz is 503 when the database is unreachable (and /healthz stays 200)', async () => {
    const deadPool = new Pool({ connectionString: 'postgresql://postgres@127.0.0.1:1/unreachable_test', connectionTimeoutMillis: 2000 });
    const deadApp = createApp({ config: testAppSettings(), pool: deadPool, logger: silentLogger });
    try {
      const res = await request(deadApp).get('/readyz');
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ success: false, message: 'Not ready.', data: { checks: { database: 'failed', migrations: 'skipped', catalogue: 'skipped' } } });
      expect(JSON.stringify(res.body)).not.toMatch(/postgres(ql)?:\/\//);
      expect((await request(deadApp).get('/healthz')).status).toBe(200);
    } finally {
      await deadPool.end();
    }
  });

  it('GET /readyz is 503 with pending migrations or a missing catalogue', async () => {
    const files = readMigrationFiles();
    const pending = createApp({
      config: testAppSettings(),
      pool,
      logger: silentLogger,
      migrationFiles: [...files, { version: '9998', name: 'not_applied', file: '9998_not_applied.sql', sql: '', checksum: 'x' }],
    });
    expect((await request(pending).get('/readyz')).body.data.checks).toEqual({ database: 'ok', migrations: 'failed', catalogue: 'ok' });

    const noCatalogue = createApp({ config: testAppSettings(), pool, logger: silentLogger, catalogueVersion: 'missing-version' });
    const res = await request(noCatalogue).get('/readyz');
    expect(res.status).toBe(503);
    expect(res.body.data.checks).toEqual({ database: 'ok', migrations: 'ok', catalogue: 'failed' });
  });
});

describe('public status endpoint', () => {
  it('returns status with the token, and nothing personal', async () => {
    const { auditId, statusToken } = await submit();
    const res = await request(app).get(`/api/v1/audits/${auditId}/status`).set('Authorization', `Bearer ${statusToken}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Object.keys(res.body.data).sort()).toEqual(['auditId', 'status', 'statusChangedAt', 'submittedAt']);
    expect(res.body.data).toMatchObject({ auditId, status: 'new' });
    const text = JSON.stringify(res.body).toLowerCase();
    for (const secret of ['dana', 'rivera', 'northside', '555', '0142', '@', 'maps.app.goo.gl', 'consent', 'lead']) expect(text).not.toContain(secret);
  });

  it('requires a token (401) and hides whether an audit exists behind a wrong token (404)', async () => {
    const { auditId } = await submit();
    const none = await request(app).get(`/api/v1/audits/${auditId}/status`);
    expect(none.status).toBe(401);
    expect(none.headers['www-authenticate']).toBe('Bearer');

    const wrongToken = 'A'.repeat(43);
    const wrong = await request(app).get(`/api/v1/audits/${auditId}/status`).set('Authorization', `Bearer ${wrongToken}`);
    const missing = await request(app).get('/api/v1/audits/00000000-0000-4000-8000-000000000000/status').set('Authorization', `Bearer ${wrongToken}`);
    expect(wrong.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(wrong.body.message).toBe(missing.body.message);

    const malformed = await request(app).get(`/api/v1/audits/${auditId}/status`).set('Authorization', 'Bearer not-a-real-token');
    expect(malformed.status).toBe(401);
  });

  it('a token for one audit does not open another', async () => {
    const a = await submit();
    const b = await submit(validBody({ email: 'second.owner@hvac.example' }));
    expect(b.auditId).not.toBe(a.auditId);
    const res = await request(app).get(`/api/v1/audits/${b.auditId}/status`).set('Authorization', `Bearer ${a.statusToken}`);
    expect(res.status).toBe(404);
  });

  it('rejects an invalid audit id with 400', async () => {
    const res = await request(app).get('/api/v1/audits/not-a-uuid/status').set('Authorization', `Bearer ${'A'.repeat(43)}`);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, message: 'Invalid audit id.', errors: [{ field: 'id', message: 'Audit id must be a valid UUID.' }] });
  });

  it('offers no public way to change an audit status', async () => {
    const { auditId, statusToken } = await submit();
    for (const method of ['put', 'patch', 'delete'] as const) {
      const res = await request(app)[method](`/api/v1/audits/${auditId}/status`).set('Authorization', `Bearer ${statusToken}`).set('Content-Type', 'application/json').send('{"status":"approved"}');
      expect(res.status).toBe(404);
    }
    const posted = await request(app).post(`/api/v1/audits/${auditId}/status`).set('Content-Type', 'application/json').send('{"status":"approved"}');
    expect(posted.status).toBe(404);
    const { rows } = await pool.query('SELECT status FROM audits WHERE id = $1', [auditId]);
    expect(rows[0].status).toBe('new');
  });
});

describe('CORS', () => {
  it('allows listed origins, including the preflight', async () => {
    const pre = await request(app)
      .options('/api/v1/audits')
      .set('Origin', 'https://rytsensetech.com')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,idempotency-key');
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('https://rytsensetech.com');
    expect(pre.headers['access-control-allow-headers']).toMatch(/Idempotency-Key/i);
  });

  it('rejects unlisted origins with 403 and no CORS headers, before anything is stored', async () => {
    for (const origin of ['https://evil.example', 'https://rytsensetech.com.evil.example', 'http://rytsensetech.com', 'null']) {
      const res = await request(app).post('/api/v1/audits').set('Origin', origin).set('Content-Type', 'application/json').send(JSON.stringify(validBody()));
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ success: false, message: 'Origin not allowed.' });
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
    const pre = await request(app).options('/api/v1/audits').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
    expect(pre.status).toBe(403);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM leads');
    expect(rows[0].n).toBe(0);
  });
});

describe('rate limiting', () => {
  it('limits audit submissions per IP', async () => {
    const limited = createApp({ config: testAppSettings({ rateLimit: { windowMinutes: 15, apiMax: 100, submitMax: 2 } }), pool, logger: silentLogger });
    const send = (email: string) => request(limited).post('/api/v1/audits').set('Content-Type', 'application/json').send(JSON.stringify(validBody({ email })));
    expect((await send('a1@hvac.example')).status).toBe(201);
    expect((await send('a2@hvac.example')).status).toBe(201);
    const third = await send('a3@hvac.example');
    expect(third.status).toBe(429);
    expect(third.body).toMatchObject({ success: false, message: 'Too many audit requests from this network. Please try again later.' });
    expect(third.headers['ratelimit-policy']).toBeDefined();
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM audits');
    expect(rows[0].n).toBe(2);
  });

  it('limits all API requests per IP', async () => {
    const limited = createApp({ config: testAppSettings({ rateLimit: { windowMinutes: 15, apiMax: 3, submitMax: 100 } }), pool, logger: silentLogger });
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await request(limited).get('/api/v1/audits/00000000-0000-4000-8000-000000000000/status')).status);
    expect(codes).toEqual([401, 401, 401, 429]);
  });
});

describe('headers and errors', () => {
  it('sets security headers and a request id, and hides the framework', async () => {
    const res = await request(app).get('/healthz');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeDefined();
    expect(res.headers['content-security-policy']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('unknown routes return the standard 404 shape', async () => {
    const res = await request(app).get('/api/v1/nothing-here');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, message: 'Not found.' });
    expect(res.body.requestId).toBeDefined();
  });

  it('in production, unexpected errors return a generic message without stack or details', async () => {
    const failing: AuditService = {
      submit: () => Promise.reject(new Error('relation "secret_table" does not exist at postgres://user:pw@host/db')),
      getPublicStatus: () => Promise.reject(new Error('boom')),
      transitionStatus: () => Promise.reject(new Error('boom')),
    };
    const prod = createApp({ config: testAppSettings({ nodeEnv: 'production' }), pool, logger: silentLogger, auditService: failing });
    const res = await request(prod).post('/api/v1/audits').set('Content-Type', 'application/json').send(JSON.stringify(validBody()));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      success: false,
      message: 'Something went wrong on our side. Please try again.',
      error: { code: 'internal_error', message: 'Something went wrong on our side. Please try again.' },
      requestId: expect.any(String),
    });
    expect(JSON.stringify(res.body)).not.toMatch(/secret_table|postgres|stack/);
  });
});
