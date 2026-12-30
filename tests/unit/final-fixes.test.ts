import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import { createAuditCollectHandler } from '../../src/jobs/audit-collect.handler';
import { JOB_TYPES, type Job } from '../../src/jobs/queue';
import { createAiVisibilityService } from '../../src/services/ai-visibility.service';
import { createPlacesService } from '../../src/services/places.service';
import { createReviewedReportService } from '../../src/services/reviewed-report.service';
import { silentLogger } from '../../src/utils/logger';
import { buildWorkerHandlers } from '../../src/worker';

const AUDIT_ID = '11111111-1111-4111-8111-111111111111';
const LEAD_ID = '22222222-2222-4222-8222-222222222222';

describe('FIX 1: Reviewed report POST without body and error contract', () => {
  const stubPool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Pool;
  const mockReviewedService = {
    generate: async () => ({
      auditId: AUDIT_ID,
      reportToken: 'a'.repeat(43),
      report: { version: 1, reportType: 'reviewed' } as never,
    }),
    getByToken: async () => ({ status: 'ready' as const, report: { version: 1, reportType: 'reviewed' } as never }),
  };

  const app = createApp({
    config: {
      nodeEnv: 'test',
      frontendOrigins: ['http://localhost:3000'],
      trustProxy: 0,
      rateLimit: { windowMinutes: 15, apiMax: 100, submitMax: 5 },
      duplicateWindowMinutes: 10,
      adminApiKey: 'admin-secret',
    },
    pool: stubPool,
    logger: silentLogger,
    migrationFiles: [],
    reviewedReportService: mockReviewedService,
  });

  it('accepts POST without a body or Content-Type header', async () => {
    const res = await request(app)
      .post(`/api/v1/admin/audits/${AUDIT_ID}/reviewed-report`)
      .set('Authorization', 'Bearer admin-secret');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('accepts POST with valid optional JSON body', async () => {
    const res = await request(app)
      .post(`/api/v1/admin/audits/${AUDIT_ID}/reviewed-report`)
      .set('Authorization', 'Bearer admin-secret')
      .send({ approve: true, actor: 'reviewer@rytsense' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('rejects non-empty body without application/json (415) and invalid JSON (400) with error.code', async () => {
    const r415 = await request(app)
      .post(`/api/v1/admin/audits/${AUDIT_ID}/reviewed-report`)
      .set('Authorization', 'Bearer admin-secret')
      .set('Content-Type', 'text/plain')
      .send('hello');
    expect(r415.status).toBe(415);
    expect(r415.body.error).toMatchObject({ code: 'unsupported_media_type' });

    const r400 = await request(app)
      .post(`/api/v1/admin/audits/${AUDIT_ID}/reviewed-report`)
      .set('Authorization', 'Bearer admin-secret')
      .set('Content-Type', 'application/json')
      .send('{bad json');
    expect(r400.status).toBe(400);
    expect(r400.body.error).toMatchObject({ code: 'invalid_json' });
  });
});

describe('FIX 2 & FIX 3 & FIX 6: Reviewed report preserves instant preview, T01-T24, strengths, phone & website', () => {
  it('preserves technical findings, strengths, business phone & website without overwriting instant_preview', async () => {
    let upsertedOnConflict = '';
    const instantSnapshot = {
      version: 1,
      kind: 'instant_preview',
      technical: [{ category: 'Crawl and indexing', name: 'Homepage loads', status: 'Pass', finding: '200 OK', impact: 'Reachable', fix: 'None', evidence: 'https://acme.example/', tested: true }],
      strengths: ['Secure, phone-friendly website'],
      notices: [],
    };

    const query = async (sql: string, _values: unknown[] = []) => {
      if (sql.startsWith('BEGIN') || sql.startsWith('COMMIT') || sql.startsWith('ROLLBACK') || sql.includes("set_config('app.actor'")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM audits')) {
        return {
          rows: [
            {
              id: AUDIT_ID,
              lead_id: LEAD_ID,
              website: 'https://acme.example/',
              catalogue_version: 'final-2026-12-11',
              gbp_link: 'https://maps.app.goo.gl/Xy12AbCd',
              status: 'in_review',
              place_id: 'ChIJAcme123456',
              business_name: 'Acme HVAC',
              city: 'Columbus',
              zip: '43215',
              neighborhood: 'Short North',
              gbp_address: '123 Main St, Columbus, OH 43215',
              gbp_phone: '(614) 555-0199',
              gbp_website: 'https://acme.example/',
              gbp_rating: '4.8',
              gbp_review_count: 140,
              gbp_primary_type: 'hvac_contractor',
              gbp_types: ['hvac_contractor'],
              gbp_opening_hours: { openNow: true },
              gbp_location: { latitude: 39.96, longitude: -83.0 },
              collection_diagnostics: { rivalsStatus: 'completed', aiStatus: 'partial', aiEngines: [{ provider: 'openai', status: 'completed', promptsAttempted: 1, answersCollected: 1 }, { provider: 'gemini', status: 'failed', promptsAttempted: 1, answersCollected: 0, error: 'HTTP 503' }, { provider: 'perplexity', status: 'not_configured', promptsAttempted: 0, answersCollected: 0 }] },
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM check_results')) {
        return {
          rows: [
            { check_id: 'F22', raw_value: null, status: 'Pass', factor: '1', earned: '2', assessed: '2', lost: '0', source: 'crawler', evidence: { note: 'HTTPS + viewport' }, updated_by: 'worker' },
            { check_id: 'F25', raw_value: 2, status: 'Partial', factor: '0.5', earned: '0.5', assessed: '1', lost: '0.5', source: 'crawler', evidence: { note: '2 broken links' }, updated_by: 'worker' },
          ],
          rowCount: 2,
        };
      }
      if (sql.includes('FROM rivals')) {
        return {
          rows: [{ audit_id: AUDIT_ID, rank: 1, name: 'Rival HVAC', place_id: 'ChIJRival1', review_count: 90, rating: '4.5', map_position: 2 }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM ai_answers')) {
        return {
          rows: [{ audit_id: AUDIT_ID, prompt_no: 1, intent: 'Discovery', prompt_text: 'Best HVAC', engine: 'ChatGPT', model_shown: 'gpt-4o-mini', named: true, position: 1, accurate: true, rival1_named: false, rival2_named: false, rival3_named: false, other_businesses: null, sentiment: 'Positive', facts_wrong: null, sources_cited: [], answer_text: 'Acme HVAC', run_at: new Date() }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM directory_status')) return { rows: [], rowCount: 0 };
      if (sql.includes("kind = 'instant_preview'")) {
        return { rows: [{ audit_id: AUDIT_ID, kind: 'instant_preview', preview_status: 'ready', snapshot: instantSnapshot, expires_at: null, created_at: new Date() }], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE audits SET status')) return { rows: [], rowCount: 1 };
      if (sql.includes('INSERT INTO reports')) {
        upsertedOnConflict = sql;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };

    const pool = { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool;
    const svc = createReviewedReportService({ pool });
    const res = await svc.generate({ auditId: AUDIT_ID, actor: 'qa', approve: true });

    expect(upsertedOnConflict).toContain('ON CONFLICT (audit_id, kind) DO UPDATE');
    expect(res.report.technicalFindings).toHaveLength(1);
    expect(res.report.strengths).toContain('Secure, phone-friendly website');
    expect(res.report.business).toMatchObject({
      name: 'Acme HVAC',
      phone: '(614) 555-0199',
      website: 'https://acme.example/',
      rating: 4.8,
      reviewCount: 140,
      primaryType: 'hvac_contractor',
      placeId: 'ChIJAcme123456',
    });
    expect(res.report.aiVisibility.status).toBe('partial');
    expect(res.report.reportStatus).toBe('partial');
    expect(res.report.competitors.status).toBe('completed');
    expect(res.report.topFixes[0]).toMatchObject({ checkId: 'F25', priority: 1 });
  });
});

describe('FIX 4: AI & Competitor failure handling', () => {
  it('handles partial AI provider success (one succeeds, one errors, one not configured)', async () => {
    const svc = createAiVisibilityService({
      openAiApiKey: 'sk-test',
      geminiApiKey: 'gm-test',
      sleepImpl: async () => {},
      fetchImpl: async (input) => {
        if (String(input).includes('openai.com')) {
          return new Response(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: '1. Acme HVAC in Columbus' } }] }), { status: 200 });
        }
        return new Response('server error', { status: 503 });
      },
    });

    const res = await svc.runVisibilityChecks({ businessName: 'Acme HVAC', city: 'Columbus' });
    expect(res.answers.length).toBeGreaterThan(0);
    expect(res.engineStatuses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ engine: 'ChatGPT', status: 'checked' }),
        expect.objectContaining({ engine: 'Gemini', status: 'error', error: 'HTTP 503' }),
        expect.objectContaining({ engine: 'Perplexity', status: 'not_configured' }),
      ]),
    );
  });

  it('retries transient competitor discovery failure when attempts remain', async () => {
    const state = { status: 'new' };
    const query = async (sql: string, values: unknown[] = []) => {
      if (sql.startsWith('BEGIN') || sql.startsWith('COMMIT') || sql.startsWith('ROLLBACK') || sql.includes("set_config('app.actor'")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM audits')) {
        return { rows: [{ id: AUDIT_ID, lead_id: LEAD_ID, website: 'https://acme.example/', catalogue_version: 'final-2026-12-11', gbp_link: 'https://www.google.com/maps/place/?q=place_id:ChIJAcme123456', status: state.status, place_id: null, business_name: null, city: null, zip: null, neighborhood: null }], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE audits SET status')) {
        state.status = String(values[2]);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };
    const pool = { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool;

    const handler = createAuditCollectHandler({
      gbpResolver: { resolve: async () => ({ status: 'resolved', resolvedUrl: 'https://www.google.com/maps/place/?q=place_id:ChIJAcme123456', placeId: 'ChIJAcme123456', source: 'url' }) },
      placesService: createPlacesService({
        apiKey: 'places-key',
        fetchImpl: async (input) => {
          if (String(input).includes('searchText')) return new Response('rate limit', { status: 429 });
          return new Response(JSON.stringify({ id: 'ChIJAcme123456', displayName: { text: 'Acme HVAC' }, addressComponents: [{ longText: 'Columbus', shortText: 'Columbus', types: ['locality'] }, { longText: 'US', shortText: 'US', types: ['country'] }] }), { status: 200 });
        },
      }),
    });

    const job: Job = { id: '33333333-3333-4333-8333-333333333333', type: 'audit.collect', audit_id: AUDIT_ID, payload: { auditId: AUDIT_ID }, status: 'running', attempts: 1, max_attempts: 5, run_at: new Date(), locked_by: 'w1', last_error: null, created_at: new Date(), started_at: new Date(), completed_at: null };
    await expect(handler(job, { pool, logger: silentLogger })).rejects.toThrow(/Rival discovery transient error/);
  });
});

describe('FIX 5: Standalone worker registration', () => {
  it('registers audit.collect, audit.grid, audit.website, report.growth and lead.sheet_sync', () => {
    const handlers = buildWorkerHandlers({
      nodeEnv: 'test',
      databaseUrl: 'postgresql://u:p@localhost:5432/test',
      migrationDatabaseUrl: 'postgresql://u:p@localhost:5432/test',
      databaseSsl: 'disable',
      dbPoolMax: 2,
      logLevel: 'silent',
      googlePlacesApiKey: undefined,
      pagespeedApiKey: undefined,
      leadSheetWebhookUrl: undefined,
      openAiApiKey: undefined,
      geminiApiKey: undefined,
      perplexityApiKey: undefined,
    });

    expect(Object.keys(handlers).sort()).toEqual([JOB_TYPES.auditCollect, JOB_TYPES.auditGrid, JOB_TYPES.auditWebsite, JOB_TYPES.growthReport, JOB_TYPES.leadSheetSync].sort());
  });
});
