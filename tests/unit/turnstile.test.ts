import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import type { AuditService } from '../../src/services/audit.service';
import { silentLogger } from '../../src/utils/logger';
import { validBody } from '../helpers/fixtures';

const AUDIT_ID = '11111111-1111-4111-8111-111111111111';
const stubPool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Pool;

function makeApp(opts: { secret?: string; turnstileFetch?: typeof fetch }) {
  const submitted: unknown[] = [];
  const auditService: AuditService = {
    submit: async (s) => {
      submitted.push(s);
      return { auditId: AUDIT_ID, status: 'new', statusToken: 's'.repeat(43), reportToken: 'r'.repeat(43), duplicate: false };
    },
    getPublicStatus: async () => {
      throw new Error('not used');
    },
    transitionStatus: async () => {},
  };
  const app = createApp({
    config: {
      nodeEnv: 'test',
      frontendOrigins: ['http://localhost:3000'],
      trustProxy: 0,
      rateLimit: { windowMinutes: 15, apiMax: 100, submitMax: 100 },
      duplicateWindowMinutes: 10,
      ...(opts.secret ? { turnstileSecretKey: opts.secret } : {}),
    },
    pool: stubPool,
    logger: silentLogger,
    migrationFiles: [],
    auditService,
    ...(opts.turnstileFetch ? { turnstileFetch: opts.turnstileFetch } : {}),
  });
  return { app, submitted };
}

const siteverify = (body: unknown, calls: URLSearchParams[] = []): typeof fetch =>
  (async (_url: unknown, init?: RequestInit) => {
    calls.push(init?.body as URLSearchParams);
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;

describe('optional Cloudflare Turnstile on POST /api/v1/audits', () => {
  it('is off when TURNSTILE_SECRET_KEY is unset (no header needed)', async () => {
    const { app, submitted } = makeApp({});
    const res = await request(app).post('/api/v1/audits').send(validBody());
    expect(res.status).toBe(201);
    expect(submitted).toHaveLength(1);
  });

  it('refuses a submission without a token before any work is done', async () => {
    const { app, submitted } = makeApp({ secret: 'test-secret', turnstileFetch: siteverify({ success: true }) });
    const res = await request(app).post('/api/v1/audits').send(validBody());
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('turnstile_required');
    expect(submitted).toHaveLength(0);
  });

  it('refuses a token Cloudflare rejects', async () => {
    const { app, submitted } = makeApp({ secret: 'test-secret', turnstileFetch: siteverify({ success: false, 'error-codes': ['invalid-input-response'] }) });
    const res = await request(app).post('/api/v1/audits').set('CF-Turnstile-Response', 'bad-token').send(validBody());
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('turnstile_failed');
    expect(submitted).toHaveLength(0);
  });

  it('accepts a verified token and sends the secret and token to siteverify', async () => {
    const calls: URLSearchParams[] = [];
    const { app, submitted } = makeApp({ secret: 'test-secret', turnstileFetch: siteverify({ success: true }, calls) });
    const res = await request(app).post('/api/v1/audits').set('CF-Turnstile-Response', 'good-token').send(validBody());
    expect(res.status).toBe(201);
    expect(submitted).toHaveLength(1);
    expect(calls[0]?.get('secret')).toBe('test-secret');
    expect(calls[0]?.get('response')).toBe('good-token');
  });

  it('fails closed with 503 when Cloudflare cannot be reached', async () => {
    const failing = (async () => {
      throw new Error('network down');
    }) as typeof fetch;
    const { app, submitted } = makeApp({ secret: 'test-secret', turnstileFetch: failing });
    const res = await request(app).post('/api/v1/audits').set('CF-Turnstile-Response', 'good-token').send(validBody());
    expect(res.status).toBe(503);
    expect(submitted).toHaveLength(0);
  });

  it('allows the Turnstile header in CORS preflight', async () => {
    const { app } = makeApp({});
    const pre = await request(app)
      .options('/api/v1/audits')
      .set('Origin', 'http://localhost:3000')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,cf-turnstile-response');
    expect(pre.headers['access-control-allow-headers']).toMatch(/CF-Turnstile-Response/i);
  });
});
