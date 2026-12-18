import { describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Pool } from 'pg';

import { createApp } from '../../src/app';
import { loadConfig } from '../../src/config/env';
import { createAnthropicReviewClient, validateClaudeReviewPayload } from '../../src/services/claude-review.service';
import { renderAuditPdfBuffer } from '../../src/services/pdf-report.service';
import type { ReviewedReportSnapshot } from '../../src/services/reviewed-report.service';
import type { ReviewedReportService } from '../../src/services/reviewed-report.service';
import { ValidationError } from '../../src/utils/errors';
import { silentLogger } from '../../src/utils/logger';

function validPayload() {
  return {
    reviewerModel: 'claude-sonnet-4-20250514',
    reviewedAt: '2026-12-18T10:00:00.000Z',
    businessCategory: 'software_it' as const,
    executiveSummary: 'Independent review of Rytsense Technologies website and GBP evidence.',
    checkCorrections: [
      {
        checkId: 'F16',
        status: 'Not applicable' as const,
        rawValue: null,
        reason: 'Global software/AI company does not target local city pages.',
        evidence: 'Homepage and service pages target enterprise AI development globally.',
      },
      {
        checkId: 'C05',
        status: 'Pass' as const,
        reason: 'Verified self-serve consultation booking link in navigation.',
        evidence: 'Calendly link found in header CTA',
        evidenceUrl: 'https://rytsensetech.com/book-demo/',
      },
    ],
    verifiedFindings: [
      {
        title: 'Strong HTTPS and compression',
        severity: 'low' as const,
        finding: 'HTTPS and Brotli compression are active on the homepage.',
        evidence: 'Strict-Transport-Security and Content-Encoding: br observed.',
      },
    ],
    recommendations: [
      {
        priority: 1,
        checkId: 'C01',
        title: 'Add direct phone link in mobile header',
        impact: 'High impact',
        steps: ['Add a tel: link in the top navigation bar.'],
      },
    ],
    untestedVerificationNotes: [
      {
        checkId: 'F01',
        reason: 'Requires Google Business Profile owner verification.',
      },
    ],
  };
}

describe('Claude review validation service', () => {
  it('accepts a valid Claude review payload', () => {
    const parsed = validateClaudeReviewPayload(validPayload());
    expect(parsed.reviewerModel).toBe('claude-sonnet-4-20250514');
    expect(parsed.checkCorrections).toHaveLength(2);
  });

  it('rejects malformed payloads, extra keys, and invalid enums', () => {
    expect(() => validateClaudeReviewPayload({ ...validPayload(), extraField: 123 })).toThrow(ValidationError);
    expect(() => validateClaudeReviewPayload({ ...validPayload(), businessCategory: 'invalid_cat' })).toThrow(ValidationError);
    expect(() =>
      validateClaudeReviewPayload({
        ...validPayload(),
        checkCorrections: [{ checkId: 'C05', status: 'Invented', reason: 'Bad status', evidence: 'x' }],
      }),
    ).toThrow(ValidationError);
  });

  it('rejects unknown check IDs, duplicate corrections, and missing evidence', () => {
    expect(() =>
      validateClaudeReviewPayload({
        ...validPayload(),
        checkCorrections: [{ checkId: 'F99', status: 'Pass', reason: 'Unknown check', evidence: 'Some evidence' }],
      }),
    ).toThrow(ValidationError);

    expect(() =>
      validateClaudeReviewPayload({
        ...validPayload(),
        checkCorrections: [
          { checkId: 'C05', status: 'Pass', reason: 'First correction', evidence: 'Evidence A' },
          { checkId: 'C05', status: 'Partial', reason: 'Duplicate correction', evidence: 'Evidence B' },
        ],
      }),
    ).toThrow(ValidationError);

    expect(() =>
      validateClaudeReviewPayload({
        ...validPayload(),
        checkCorrections: [{ checkId: 'C05', status: 'Pass', reason: 'No evidence provided' }],
      }),
    ).toThrow(ValidationError);
  });

  it('rejects upgrading Not checked to Pass without explicit supporting evidence', () => {
    const existing = new Map([['C05', 'Not checked']]);
    expect(() =>
      validateClaudeReviewPayload(
        {
          ...validPayload(),
          checkCorrections: [{ checkId: 'C05', status: 'Pass', reason: 'Assumed present', evidence: 'short' }],
        },
        { existingStatuses: existing },
      ),
    ).toThrow(ValidationError);

    expect(() =>
      validateClaudeReviewPayload(
        {
          ...validPayload(),
          checkCorrections: [
            {
              checkId: 'C05',
              status: 'Pass',
              reason: 'Verified booking link in header',
              evidenceUrl: 'https://rytsensetech.com/book/',
            },
          ],
        },
        { existingStatuses: existing },
      ),
    ).not.toThrow();
  });

  it('requires admin auth for GET /api/v1/admin/audits/:id/review-input', async () => {
    const app = createApp({
      config: loadConfig({
        NODE_ENV: 'test',
        PORT: '4311',
        FRONTEND_ORIGINS: 'http://localhost:3000',
        DATABASE_URL: 'postgres://localhost/test',
        LOG_LEVEL: 'silent',
        ADMIN_API_KEY: 'secret-admin-key',
      }),
      pool: { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Pool,
      logger: silentLogger,
      reviewedReportService: {
        exportReviewInput: async () => {
          throw new Error('should not be called without auth');
        },
        generate: async () => {
          throw new Error('unused');
        },
        getByToken: async () => {
          throw new Error('unused');
        },
      } as ReviewedReportService,
    });

    const unauth = await request(app).get('/api/v1/admin/audits/11111111-1111-4111-8111-111111111111/review-input');
    expect(unauth.status).toBe(401);

    const bad = await request(app)
      .get('/api/v1/admin/audits/11111111-1111-4111-8111-111111111111/review-input')
      .set('Authorization', 'Bearer wrong-key');
    expect(bad.status).toBe(403);
  });

  it('renders Independent Claude Review section in reviewed PDF cleanly', async () => {
    const reviewed: ReviewedReportSnapshot = {
      version: 1,
      reportType: 'reviewed',
      reportStatus: 'completed',
      auditStatus: 'approved',
      generatedAt: '2026-12-18T10:00:00.000Z',
      approvedAt: '2026-12-18T10:00:00.000Z',
      summary: { overallScore: 85, overallGrade: 'Strong', checked: 14, total: 44 },
      business: {
        name: 'Rytsense Technologies',
        address: '100 Tech Park',
        phone: '+1 512-555-0199',
        website: 'https://rytsensetech.com/',
        rating: 5,
        reviewCount: 69,
        primaryType: 'Software company',
        types: ['software_company'],
        openingHours: null,
        location: null,
        placeId: 'ChIJTest123456',
        city: 'Chennai',
        zip: null,
        neighborhood: null,
      },
      scores: {
        overall: { score: 85, grade: 'Strong', earned: 85, assessed: 100, coverage: 0.5, checked: 14, total: 44 },
        found: { score: 84, grade: 'Strong', earned: 42, assessed: 50, coverage: 0.5, checked: 7, total: 28 },
        catch: { score: 86, grade: 'Strong', earned: 43, assessed: 50, coverage: 0.5, checked: 7, total: 16 },
        ai: null,
      },
      areas: [],
      technical: [],
      technicalFindings: [],
      strengths: ['Secure, phone-friendly website'],
      aiVisibility: { status: 'not_configured', score: null, coverage: null, shareOfVoice: null, position: null, accuracy: null, promptsChecked: 0, answersCollected: 0, providers: [] },
      competitors: { status: 'completed', items: [], rivals: [], reviewRatio: null },
      topFixes: [],
      nextFixes: [],
      directories: [],
      evidence: [],
      notices: [],
      claudeReview: {
        reviewerModel: 'claude-sonnet-4-20250514',
        reviewedAt: '2026-12-18T10:00:00.000Z',
        actor: 'admin:manual-claude',
        businessCategory: 'software_it',
        executiveSummary: 'Independent review verified website strengths and marked F16 Not applicable.',
        appliedCorrections: [
          {
            checkId: 'F16',
            automatedStatus: 'Not checked',
            reviewedStatus: 'Not applicable',
            reason: 'Global software company',
            evidence: 'Enterprise AI positioning across site',
            evidenceUrl: null,
          },
        ],
        verifiedFindings: [
          {
            title: 'Brotli compression active',
            severity: 'low',
            finding: 'Homepage serves br encoding.',
            evidence: 'Content-Encoding: br',
          },
        ],
        recommendations: [
          {
            priority: 1,
            checkId: 'C01',
            title: 'Add phone CTA',
            impact: 'High impact',
            steps: ['Add tel: link in header'],
          },
        ],
        untestedVerificationNotes: [{ checkId: 'F01', reason: 'Requires GBP owner verification' }],
      },
    };

    const buf = await renderAuditPdfBuffer({ instant: null, reviewed, audit: null });
    expect(buf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(buf.length).toBeGreaterThan(2000);
  });

  it('Anthropic client handles success, missing key, auth failure, rate limit, billing, timeout, and malformed JSON', async () => {
    const missing = createAnthropicReviewClient({ apiKey: undefined });
    expect(missing.getStatus().configured).toBe(false);
    await expect(missing.runReview({ reviewInput: {} })).rejects.toMatchObject({ status: 503 });

    const okClient = createAnthropicReviewClient({
      apiKey: 'sk-ant-secret-key',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            model: 'claude-sonnet-4-20250514',
            usage: { input_tokens: 1200, output_tokens: 400 },
            content: [{ type: 'text', text: '```json\n' + JSON.stringify(validPayload()) + '\n```' }],
          }),
          { status: 200 },
        ),
    });
    const res = await okClient.runReview({ reviewInput: { auditId: '1' } });
    expect(res.review.reviewerModel).toBe('claude-sonnet-4-20250514');
    expect(res.usage).toEqual({
      model: 'claude-sonnet-4-20250514',
      inputTokens: 1200,
      outputTokens: 400,
      estimatedCostUsd: 0.0096,
    });

    const authErr = createAnthropicReviewClient({
      apiKey: 'sk-ant-secret-key',
      fetchImpl: async () => new Response('invalid x-api-key', { status: 401 }),
    });
    await expect(authErr.runReview({ reviewInput: {} })).rejects.toMatchObject({ status: 502, code: 'anthropic_auth_error' });

    const rateErr = createAnthropicReviewClient({
      apiKey: 'sk-ant-secret-key',
      fetchImpl: async () => new Response('rate limit', { status: 429 }),
    });
    await expect(rateErr.runReview({ reviewInput: {} })).rejects.toMatchObject({ status: 429, code: 'anthropic_rate_limited' });

    const billingErr = createAnthropicReviewClient({
      apiKey: 'sk-ant-secret-key',
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Your credit balance is too low' } }), { status: 400 }),
    });
    await expect(billingErr.runReview({ reviewInput: {} })).rejects.toMatchObject({ status: 502, code: 'anthropic_billing_error' });

    const timeoutClient = createAnthropicReviewClient({
      apiKey: 'sk-ant-secret-key',
      timeoutMs: 15,
      fetchImpl: (_u, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const e = new Error('Timed out');
            e.name = 'AbortError';
            reject(e);
          });
        }),
    });
    await expect(timeoutClient.runReview({ reviewInput: {} })).rejects.toMatchObject({ status: 504, code: 'anthropic_timeout' });

    const badJsonClient = createAnthropicReviewClient({
      apiKey: 'sk-ant-secret-key',
      fetchImpl: async () => new Response(JSON.stringify({ content: [{ type: 'text', text: '{not valid json' }] }), { status: 200 }),
    });
    await expect(badJsonClient.runReview({ reviewInput: {} })).rejects.toMatchObject({ status: 502, code: 'anthropic_malformed_review_json' });
  });
});
