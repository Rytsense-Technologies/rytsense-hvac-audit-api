import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import { createAuditCollectHandler } from '../../src/jobs/audit-collect.handler';
import type { Job } from '../../src/jobs/queue';
import { createAiVisibilityService } from '../../src/services/ai-visibility.service';
import { createGbpResolver, isApprovedGbpRedirectUrl } from '../../src/services/gbp-resolver.service';
import { safeFetch } from '../../src/services/safe-fetch.service';
import { silentLogger } from '../../src/utils/logger';
import { normalizeGbpLink } from '../../src/validators/normalize';

const AUDIT_ID = '11111111-1111-4111-8111-111111111111';
const LEAD_ID = '22222222-2222-4222-8222-222222222222';
const publicLookup = async () => ['142.250.190.46'];

describe('P0: GBP redirect resolution (share.google -> www.google.com/search & cid)', () => {
  it('resolves share.google redirecting to www.google.com/search?kgmid=... with data-pid in HTML', async () => {
    const resolver = createGbpResolver({
      lookupHost: publicLookup,
      requestImpl: async ({ url }) => {
        if (url.hostname === 'share.google') {
          return {
            status: 302,
            headers: { location: 'https://www.google.com/search?kgmid=/g/11abc123&hl=en-US' },
            bodyText: '',
          };
        }
        return {
          status: 200,
          headers: {},
          bodyText: '<div data-pid="ChIJShareGoogle12345">Northside HVAC</div>',
        };
      },
    });

    const res = await resolver.resolve('https://share.google/Xy12AbCd');
    expect(res).toEqual({
      status: 'resolved',
      resolvedUrl: 'https://www.google.com/search?kgmid=/g/11abc123&hl=en-US',
      placeId: 'ChIJShareGoogle12345',
      source: 'html',
    });
  });

  it('allows maps.google.com/?cid=... on redirect while rejecting unrelated Google paths and evil hosts', () => {
    expect(isApprovedGbpRedirectUrl(new URL('https://maps.google.com/?cid=1234567890'))).toBe(true);
    expect(isApprovedGbpRedirectUrl(new URL('https://www.google.com/search?kgmid=/g/11abc'))).toBe(true);
    expect(isApprovedGbpRedirectUrl(new URL('https://www.google.com/accounts/ServiceLogin'))).toBe(false);
    expect(isApprovedGbpRedirectUrl(new URL('https://drive.google.com/file/d/123'))).toBe(false);
    expect(isApprovedGbpRedirectUrl(new URL('https://evil.example/search?kgmid=/g/11abc'))).toBe(false);
    expect(normalizeGbpLink('https://www.google.com/search?q=hvac')).toBeNull();
  });
});

describe('P1: Safe re-enrichment for in_review audits', () => {
  function makeAppWithAuditStatus(status: 'new' | 'collecting' | 'in_review' | 'approved' | 'sent', onEnqueue?: () => void, opts: { collectJobActive?: boolean } = {}) {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('AS active')) return { rows: [{ active: opts.collectJobActive ?? true }], rowCount: 1 };
        if (sql.includes('FROM audits')) {
          return {
            rows: [{ id: AUDIT_ID, lead_id: LEAD_ID, website: 'https://acme.example/', catalogue_version: 'final-2026-12-11', gbp_link: 'https://share.google/abc', status, place_id: null, business_name: null, city: null, zip: null, neighborhood: null }],
            rowCount: 1,
          };
        }
        if (sql.includes('INSERT INTO jobs')) {
          onEnqueue?.();
          return { rows: [{ id: '44444444-4444-4444-8444-444444444444' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;

    return createApp({
      config: { nodeEnv: 'test', frontendOrigins: ['http://localhost:3000'], trustProxy: 0, rateLimit: { windowMinutes: 15, apiMax: 100, submitMax: 5 }, duplicateWindowMinutes: 10, adminApiKey: 'admin-secret' },
      pool,
      logger: silentLogger,
      migrationFiles: [],
    });
  }

  it('queues re-enrichment for in_review audits and rejects approved/sent audits with 409', async () => {
    const inReviewRes = await request(makeAppWithAuditStatus('in_review'))
      .post(`/api/v1/admin/audits/${AUDIT_ID}/re-enrich`)
      .set('Authorization', 'Bearer admin-secret');
    expect(inReviewRes.status).toBe(202);
    expect(inReviewRes.body.data.queued).toBe(true);

    const approvedRes = await request(makeAppWithAuditStatus('approved'))
      .post(`/api/v1/admin/audits/${AUDIT_ID}/re-enrich`)
      .set('Authorization', 'Bearer admin-secret');
    expect(approvedRes.status).toBe(409);

    const sentRes = await request(makeAppWithAuditStatus('sent'))
      .post(`/api/v1/admin/audits/${AUDIT_ID}/re-enrich`)
      .set('Authorization', 'Bearer admin-secret');
    expect(sentRes.status).toBe(409);

    let enqueuedDuringActive = false;
    const newRes = await request(makeAppWithAuditStatus('new', () => { enqueuedDuringActive = true; }))
      .post(`/api/v1/admin/audits/${AUDIT_ID}/re-enrich`)
      .set('Authorization', 'Bearer admin-secret');
    expect(newRes.status).toBe(409);
    expect(enqueuedDuringActive).toBe(false);

    const collectingRes = await request(makeAppWithAuditStatus('collecting', () => { enqueuedDuringActive = true; }))
      .post(`/api/v1/admin/audits/${AUDIT_ID}/re-enrich`)
      .set('Authorization', 'Bearer admin-secret');
    expect(collectingRes.status).toBe(409);
    expect(enqueuedDuringActive).toBe(false);
  });

  it('re-enriches a collecting audit once no collect job is queued or running (stuck collection)', async () => {
    let enqueued = false;
    const res = await request(makeAppWithAuditStatus('collecting', () => { enqueued = true; }, { collectJobActive: false }))
      .post(`/api/v1/admin/audits/${AUDIT_ID}/re-enrich`)
      .set('Authorization', 'Bearer admin-secret');
    expect(res.status).toBe(202);
    expect(res.body.data.queued).toBe(true);
    expect(enqueued).toBe(true);
  });

  it('re-enriches in_review audit when payload.force is true, but skips approved audits even with force=true', async () => {
    let updatedAudit = false;
    const makePool = (status: 'in_review' | 'approved') => {
      const query = async (sql: string) => {
        if (sql.startsWith('BEGIN') || sql.startsWith('COMMIT') || sql.startsWith('ROLLBACK') || sql.includes("set_config('app.actor'")) return { rows: [], rowCount: 1 };
        if (sql.includes('FROM audits')) {
          return { rows: [{ id: AUDIT_ID, lead_id: LEAD_ID, website: 'https://acme.example/', catalogue_version: 'final-2026-12-11', gbp_link: 'https://share.google/abc', status, place_id: null, business_name: null, city: null, zip: null, neighborhood: null }], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE audits SET')) {
          updatedAudit = true;
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      };
      return { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool;
    };

    const handler = createAuditCollectHandler({
      gbpResolver: { resolve: async () => ({ status: 'resolved', resolvedUrl: 'https://www.google.com/search?kgmid=/g/1', placeId: 'ChIJReEnrich12345', source: 'html' }) },
      placesService: {
        getPlaceDetails: async () => ({
          status: 'ok',
          details: { placeId: 'ChIJReEnrich12345', businessName: 'Acme HVAC', formattedAddress: '123 Main', city: 'Columbus', zip: '43215', neighborhood: null },
        }),
      },
    });

    const job: Job = { id: '55555555-5555-4555-8555-555555555555', type: 'audit.collect', audit_id: AUDIT_ID, payload: { auditId: AUDIT_ID, force: true }, status: 'running', attempts: 1, max_attempts: 5, run_at: new Date(), locked_by: 'w1', last_error: null, created_at: new Date(), started_at: new Date(), completed_at: null };

    await handler(job, { pool: makePool('approved'), logger: silentLogger });
    expect(updatedAudit).toBe(false);

    await handler(job, { pool: makePool('in_review'), logger: silentLogger });
    expect(updatedAudit).toBe(true);
  });
});

describe('P2: AI provider bounded retries & safeFetch IPv6 SSRF blocking', () => {
  it('retries transient 429/503 responses and does not retry permanent 401 responses', async () => {
    let openaiCalls = 0;
    let geminiCalls = 0;
    const sleeps: number[] = [];

    const svc = createAiVisibilityService({
      openAiApiKey: 'sk-test',
      geminiApiKey: 'gm-test',
      maxRetries: 2,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('openai.com')) {
          openaiCalls += 1;
          if (openaiCalls === 1) return new Response('rate limit', { status: 429, headers: { 'retry-after': '1' } });
          return new Response(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: '1. Acme HVAC in Columbus' } }] }), { status: 200 });
        }
        geminiCalls += 1;
        return new Response('unauthorized', { status: 401 });
      },
    });

    const res = await svc.runVisibilityChecks({ businessName: 'Acme HVAC', city: 'Columbus' });
    expect(res.engineStatuses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ engine: 'ChatGPT', status: 'checked' }),
        expect.objectContaining({ engine: 'Gemini', status: 'error', error: 'HTTP 401' }),
      ]),
    );
    expect(openaiCalls).toBe(9); // 8 runnable prompts * 1 + 1 retried prompt * 2 calls
    expect(geminiCalls).toBe(8); // 8 runnable prompts * 1 call each (no retries on 401)
    expect(sleeps).toEqual([1000]);
  });

  it('safeFetch blocks IPv6 SSRF literals', async () => {
    for (const url of ['http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fe80::1]/', 'http://[fc00::1]/']) {
      await expect(safeFetch(url)).rejects.toThrow(/IPv6 addresses are not supported/);
    }
  });
});

describe('API rate limiter counts /api/v1/audits requests exactly once', () => {
  it('consumes 1 apiMax token per /api/v1/audits/:id/status request while keeping admin auth protected', async () => {
    const pool = {
      query: async () => ({ rows: [], rowCount: 0 }),
    } as unknown as Pool;

    const app = createApp({
      config: {
        nodeEnv: 'test',
        frontendOrigins: ['http://localhost:3000'],
        trustProxy: 0,
        rateLimit: { windowMinutes: 15, apiMax: 3, submitMax: 5 },
        duplicateWindowMinutes: 10,
        adminApiKey: 'admin-secret',
      },
      pool,
      logger: silentLogger,
      migrationFiles: [],
    });

    const statusToken = 'a'.repeat(43);
    const r1 = await request(app).get(`/api/v1/audits/${AUDIT_ID}/status`).set('Authorization', `Bearer ${statusToken}`);
    const r2 = await request(app).get(`/api/v1/audits/${AUDIT_ID}/status`).set('Authorization', `Bearer ${statusToken}`);
    const r3 = await request(app).get(`/api/v1/audits/${AUDIT_ID}/status`).set('Authorization', `Bearer ${statusToken}`);
    const r4 = await request(app).get(`/api/v1/audits/${AUDIT_ID}/status`).set('Authorization', `Bearer ${statusToken}`);

    expect(r1.status).toBe(404);
    expect(r2.status).toBe(404);
    expect(r3.status).toBe(404);
    expect(r4.status).toBe(429);

    const unauthAdmin = await request(app).get('/api/v1/admin/audits');
    expect(unauthAdmin.status).toBe(429);
  });
});
