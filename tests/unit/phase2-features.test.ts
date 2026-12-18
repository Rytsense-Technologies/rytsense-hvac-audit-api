import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import { loadCatalogue, loadReportRules, scoreAudit } from '../../src/hvac-audit/scoring';
import { createAiVisibilityService, evaluateAiAnswer, interpolatePrompt } from '../../src/services/ai-visibility.service';
import { computeOverallScore } from '../../src/services/overall-score';
import { createPlacesService } from '../../src/services/places.service';
import { buildDynamicRecommendationSteps, computeEstimatedScoreGain, extractActionSteps } from '../../src/services/recommendations';
import { classifyBusinessCategory } from '../../src/services/website-audit/checks';
import type { ReviewedReportService, ReviewedReportSnapshot } from '../../src/services/reviewed-report.service';
import { newToken } from '../../src/utils/crypto';
import { NotFoundError } from '../../src/utils/errors';
import { silentLogger } from '../../src/utils/logger';

describe('Overall SEO Score', () => {
  const catalogue = loadCatalogue();
  const rules = loadReportRules();

  it('returns null score and 0 coverage when all checks are Not checked', () => {
    const score = scoreAudit({ values: {} }, catalogue, rules);
    expect(computeOverallScore(score, rules)).toEqual({
      score: null,
      grade: null,
      earned: 0,
      assessed: 0,
      coverage: 0,
      checked: 0,
      total: 45,
    });
  });

  it('combines Found and Catch without double-counting', () => {
    const score = scoreAudit({ values: { F13: 1, C01: 'Partial' } }, catalogue, rules);
    const overall = computeOverallScore(score, rules);
    expect(overall.checked).toBe(2);
    expect(overall.total).toBe(45);
    expect(overall.assessed).toBeCloseTo(score.found.assessed + score.catch.assessed);
    expect(overall.earned).toBeCloseTo(score.found.earned + score.catch.earned);
    expect(overall.coverage).toBeCloseTo(overall.assessed / 200);
    expect(overall.score).toBe(Math.round((overall.earned / overall.assessed) * 100));
  });
});

describe('Recommendation Engine', () => {
  it('extracts action steps and computes reliable estimated score gain', () => {
    expect(extractActionSteps('Add a [booking widget]. Put it above the fold.')).toEqual([
      'Add a booking widget.',
      'Put it above the fold.',
    ]);
    expect(computeEstimatedScoreGain(10, 50)).toBe(20);
    expect(computeEstimatedScoreGain(10, 0)).toBeNull();
    expect(computeEstimatedScoreGain(0, 50)).toBeNull();
  });
});

describe('Places extended details & local rival discovery', () => {
  it('discovers up to 3 local rivals excluding own placeId', async () => {
    const svc = createPlacesService({
      apiKey: 'test-key',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            places: [
              { id: 'ChIJOwnPlace12345', displayName: { text: 'Own HVAC' }, rating: 4.8, userRatingCount: 120 },
              { id: 'ChIJRivalOne12345', displayName: { text: 'Rival 1 HVAC' }, rating: 4.6, userRatingCount: 200 },
              { id: 'ChIJRivalTwo12345', displayName: { text: 'Rival 2 HVAC' }, rating: 4.5, userRatingCount: 95 },
              { id: 'ChIJRivalThree123', displayName: { text: 'Rival 3 HVAC' }, rating: 4.2, userRatingCount: 60 },
              { id: 'ChIJRivalFour1234', displayName: { text: 'Rival 4 HVAC' }, rating: 4.0, userRatingCount: 40 },
            ],
          }),
          { status: 200 },
        ),
    });

    const res = await svc.searchLocalRivals!({ city: 'Columbus', zip: '43215', excludePlaceId: 'ChIJOwnPlace12345' });
    expect(res.status).toBe('ok');
    if (res.status === 'ok') {
      expect(res.rivals).toHaveLength(3);
      expect(res.rivals.map((r) => r.placeId)).toEqual(['ChIJRivalOne12345', 'ChIJRivalTwo12345', 'ChIJRivalThree123']);
      expect(res.rivals[0]).toMatchObject({ rank: 1, name: 'Rival 1 HVAC', rating: 4.6, reviewCount: 200, mapPosition: 2 });
    }
  });
});

describe('AI Visibility Service', () => {
  it('interpolates prompts and skips prompts missing optional neighborhood/zip', () => {
    expect(interpolatePrompt('Best HVAC company in [city]', { businessName: 'Acme', city: 'Columbus' })).toBe(
      'Best HVAC company in Columbus',
    );
    expect(interpolatePrompt('Best in [neighborhood], [city]', { businessName: 'Acme', city: 'Columbus' })).toBeNull();
  });

  it('evaluates brand mention, position, accuracy, and rival mentions', () => {
    const answer = evaluateAiAnswer({
      prompt: { no: 1, intent: 'Discovery', prompt: 'Best HVAC in [city]' },
      promptText: 'Best HVAC in Columbus',
      engine: 'ChatGPT',
      modelShown: 'gpt-4o-mini',
      answerText: '1. Acme Heating & Air in Columbus is top-rated. 2. Rival One HVAC is also popular. https://acme.example/hvac',
      ctx: { businessName: 'Acme Heating & Air', city: 'Columbus', rivalNames: ['Rival One HVAC'] },
    });
    expect(answer.named).toBe(true);
    expect(answer.position).toBe(1);
    expect(answer.accurate).toBe(true);
    expect(answer.rival1Named).toBe(true);
    expect(answer.sourcesCited).toEqual(['acme.example']);
  });

  it('runs configured providers and marks unconfigured providers as not_configured', async () => {
    const svc = createAiVisibilityService({
      openAiApiKey: 'sk-test',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            model: 'gpt-4o-mini',
            choices: [{ message: { content: '1. Acme HVAC in Columbus is recommended.' } }],
          }),
          { status: 200 },
        ),
    });

    const result = await svc.runVisibilityChecks({ businessName: 'Acme HVAC', city: 'Columbus' });
    expect(result.answers.length).toBeGreaterThan(0);
    expect(result.engineStatuses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ engine: 'ChatGPT', status: 'checked' }),
        expect.objectContaining({ engine: 'Gemini', status: 'not_configured', answersCollected: 0 }),
        expect.objectContaining({ engine: 'Perplexity', status: 'not_configured', answersCollected: 0 }),
      ]),
    );
  });
});

describe('Reviewed Report & Admin Routes', () => {
  const AUDIT_ID = '11111111-1111-4111-8111-111111111111';
  const stubPool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Pool;
  const fakeSnapshot: ReviewedReportSnapshot = {
    version: 1,
    reportType: 'reviewed',
    reportStatus: 'completed',
    auditStatus: 'approved',
    generatedAt: '2026-12-17T12:00:00.000Z',
    approvedAt: '2026-12-17T12:00:00.000Z',
    summary: { overallScore: 80, overallGrade: 'Strong', checked: 10, total: 45 },
    business: {
      name: 'Acme HVAC',
      address: '123 Main St, Columbus, OH 43215',
      phone: '(614) 555-0199',
      website: 'https://acme.example/',
      rating: 4.8,
      reviewCount: 120,
      primaryType: 'hvac_contractor',
      types: ['hvac_contractor'],
      openingHours: null,
      location: null,
      placeId: 'ChIJ1234567890',
      city: 'Columbus',
      zip: '43215',
      neighborhood: null,
    },
    scores: {
      overall: { score: 80, grade: 'Strong', earned: 40, assessed: 50, coverage: 0.25, checked: 10, total: 45 },
      found: { score: 85, grade: 'Strong', earned: 25.5, assessed: 30, coverage: 0.3, checked: 6, total: 29 },
      catch: { score: 75, grade: 'Fair', earned: 15, assessed: 20, coverage: 0.2, checked: 4, total: 16 },
      ai: null,
    },
    areas: [],
    technical: [],
    technicalFindings: [],
    strengths: [],
    aiVisibility: { status: 'not_configured', score: null, coverage: null, shareOfVoice: null, position: null, accuracy: null, promptsChecked: 0, answersCollected: 0, providers: [] },
    competitors: { status: 'not_configured', items: [], rivals: [], reviewRatio: null },
    topFixes: [],
    nextFixes: [],
    directories: [],
    evidence: [],
    notices: [],
  };

  const makeService = (validToken: string): ReviewedReportService => ({
    generate: async () => ({ auditId: AUDIT_ID, reportToken: validToken, report: fakeSnapshot }),
    getByToken: async (token) => {
      if (token !== validToken) throw new NotFoundError('Reviewed report not found.');
      return { status: 'ready', report: fakeSnapshot };
    },
  });

  it('returns 503 on admin route when ADMIN_API_KEY is not configured', async () => {
    const app = createApp({
      config: { nodeEnv: 'test', frontendOrigins: ['http://localhost:3000'], trustProxy: 0, rateLimit: { windowMinutes: 15, apiMax: 100, submitMax: 5 }, duplicateWindowMinutes: 10 },
      pool: stubPool,
      logger: silentLogger,
      migrationFiles: [],
      reviewedReportService: makeService(newToken()),
    });

    const res = await request(app).post(`/api/v1/admin/audits/${AUDIT_ID}/reviewed-report`).send({});
    expect(res.status).toBe(503);
  });

  it('enforces ADMIN_API_KEY auth and serves reviewed report with valid reportToken', async () => {
    const reportToken = newToken();
    const app = createApp({
      config: {
        nodeEnv: 'test',
        frontendOrigins: ['http://localhost:3000'],
        trustProxy: 0,
        rateLimit: { windowMinutes: 15, apiMax: 100, submitMax: 5 },
        duplicateWindowMinutes: 10,
        adminApiKey: 'super-admin-secret',
      },
      pool: stubPool,
      logger: silentLogger,
      migrationFiles: [],
      reviewedReportService: makeService(reportToken),
    });

    const unauth = await request(app).post(`/api/v1/admin/audits/${AUDIT_ID}/reviewed-report`).send({});
    expect(unauth.status).toBe(401);

    const forbidden = await request(app)
      .post(`/api/v1/admin/audits/${AUDIT_ID}/reviewed-report`)
      .set('Authorization', 'Bearer wrong-secret')
      .send({});
    expect(forbidden.status).toBe(403);

    const generated = await request(app)
      .post(`/api/v1/admin/audits/${AUDIT_ID}/reviewed-report`)
      .set('Authorization', 'Bearer super-admin-secret')
      .send({ approve: true, actor: 'qa-reviewer' });
    expect(generated.status).toBe(200);
    expect(generated.body.data.reportToken).toBe(reportToken);

    const fetched = await request(app).get('/api/v1/reports/reviewed').set('Authorization', `Bearer ${reportToken}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.data.report.reportType).toBe('reviewed');
    expect(fetched.body.data.report.business.name).toBe('Acme HVAC');

    const docs = await request(app).get('/api-docs.json');
    expect(Object.keys(docs.body.paths)).toEqual(
      expect.arrayContaining(['/api/v1/reports/reviewed', '/api/v1/admin/audits/{id}/reviewed-report']),
    );
  });
});

describe('Dynamic Recommendations & Category Classification', () => {
  const catalogue = loadCatalogue();
  const byId = new Map(catalogue.checks.map((c) => [c.id, c]));

  it('classifies software_it from title/h1 even when body text mentions HVAC case studies', () => {
    const category = classifyBusinessCategory([
      {
        url: 'https://rytsensetech.com/',
        title: 'Rytsense Technologies — AI Development & Software Company',
        h1s: ['Make AI Work for Your Business.'],
        h2s: ['Our Software Services'],
        text: 'We build enterprise AI software and also showcase an HVAC SEO audit case study.',
      } as unknown as Parameters<typeof classifyBusinessCategory>[0][number],
    ]);
    expect(category).toBe('software_it');
  });

  it('builds evidence-specific recommendation steps instead of only static template text', () => {
    const c10Steps = buildDynamicRecommendationSteps({
      check: byId.get('C10')!,
      result: { id: 'C10', score: 'Catch', status: 'Partial', weight: 2, earned: 1, lost: 1 } as never,
      finding: 'Shown on your site: reviews, guarantee.',
      evidence: { licence: false, insurance: false, reviews: true, guarantee: true },
      businessCategory: 'software_it',
    });
    expect(c10Steps[0]).toContain('security or compliance certifications');
    expect(c10Steps[0]).not.toContain('guarantees');

    const c01Steps = buildDynamicRecommendationSteps({
      check: byId.get('C01')!,
      result: { id: 'C01', score: 'Catch', status: 'Partial', weight: 2, earned: 1, lost: 1 } as never,
      finding: 'A tap-to-call link is at the top of 0 of 2 pages we checked.',
      evidence: {
        pages: [
          { url: 'https://rytsensetech.com/', top: 0 },
          { url: 'https://rytsensetech.com/contact', top: 0 },
        ],
      },
      businessCategory: 'software_it',
    });
    expect(c01Steps[0]).toContain('2 of 2 checked pages');
    expect(c01Steps[0]).toContain('/contact');
  });
});
