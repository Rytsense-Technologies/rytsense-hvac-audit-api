/** End-to-end integration test for Manual Claude Independent Audit Review (TEST_DATABASE_URL). */
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { loadCatalogue } from '../../src/hvac-audit/scoring';
import { createApp } from '../../src/app';
import { loadConfig } from '../../src/config/env';
import { createAuditWebsiteHandler } from '../../src/jobs/audit-website.handler';
import { JOB_TYPES, enqueueJob } from '../../src/jobs/queue';
import { createWorker } from '../../src/jobs/worker';
import { insertAudit } from '../../src/repositories/audit.repository';
import { insertLead } from '../../src/repositories/lead.repository';
import { createReviewedReportService } from '../../src/services/reviewed-report.service';
import { createPdfReportService } from '../../src/services/pdf-report.service';
import { createAnthropicReviewClient } from '../../src/services/claude-review.service';
import { crawlWebsite } from '../../src/services/website-audit/crawler';
import { hashReportToken, newToken } from '../../src/utils/crypto';
import { silentLogger } from '../../src/utils/logger';
import { clearAuditData, createTestPool } from '../helpers/db';
import { fakeFetcher, healthySiteRoutes, SITE } from '../helpers/website-fixtures';

let pool: Pool;

beforeAll(() => {
  pool = createTestPool(5);
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await clearAuditData(pool);
});

describe('Claude Independent Audit Review integration', () => {
  it('exports review input without secrets, applies validated Claude review without mutating instant baseline, and renders PDF', async () => {
    const lead = await insertLead(pool, {
      gbpLink: 'https://www.google.com/maps/place/?q=place_id:ChIJClaudeTest1234',
      noGbp: false,
      website: SITE,
      name: 'Jane Owner',
      email: 'jane@example.com',
      phone: '+1 512-555-0199',
      phoneE164: '+15125550199',
      consentText: 'I agree',
      consentVersion: 'hvac-audit-v1-2026-12-17',
      consentIp: null,
      consentUserAgent: null,
      crmSyncStatus: 'pending',
      source: 'free audit',
    });

    const audit = await insertAudit(pool, {
      leadId: lead.id,
      gbpLink: 'https://www.google.com/maps/place/?q=place_id:ChIJClaudeTest1234',
      website: SITE,
      catalogueVersion: loadCatalogue().version,
      idempotencyKeyHash: hashReportToken(newToken()),
      submissionFingerprint: hashReportToken(newToken()),
      statusTokenHash: hashReportToken(newToken()),
    });

    const instantToken = newToken();
    await pool.query(
      `INSERT INTO reports (
         audit_id, kind, preview_status, report_url_token_hash, expires_at,
         found_earned, found_assessed, found_coverage, catch_earned, catch_assessed, catch_coverage
       )
       VALUES ($1, 'instant_preview', 'pending', $2, now() + interval '30 days', 0, 0, 0, 0, 0, 0)`,
      [audit.id, hashReportToken(instantToken)],
    );

    await enqueueJob(pool, {
      type: JOB_TYPES.auditWebsite,
      auditId: audit.id,
      payload: { auditId: audit.id },
      dedupeKey: `audit.website:${audit.id}`,
    });

    const worker = createWorker({
      pool,
      logger: silentLogger,
      workerId: 'claude-int-worker',
      handlers: {
        [JOB_TYPES.auditWebsite]: createAuditWebsiteHandler({
          crawl: async (url) => crawlWebsite(url, { fetcher: fakeFetcher(healthySiteRoutes()).fetcher }),
          pageSpeed: { mobilePerformance: async () => null },
        }),
      },
    });
    expect(await worker.tick()).toBe(1);
    await pool.query("UPDATE audits SET status = 'collecting' WHERE id = $1", [audit.id]);
    await pool.query("UPDATE audits SET status = 'in_review' WHERE id = $1", [audit.id]);

    const instantBefore = (await pool.query("SELECT snapshot FROM reports WHERE audit_id = $1 AND kind = 'instant_preview'", [audit.id])).rows[0]!.snapshot;
    const checksBefore = (await pool.query('SELECT check_id, status, source FROM check_results WHERE audit_id = $1 ORDER BY check_id', [audit.id])).rows;

    const app = createApp({
      config: loadConfig({
        NODE_ENV: 'test',
        PORT: '4311',
        FRONTEND_ORIGINS: 'http://localhost:3000',
        DATABASE_URL: 'postgres://localhost/test',
        LOG_LEVEL: 'silent',
        ADMIN_API_KEY: 'test-admin-secret',
      }),
      pool,
      logger: silentLogger,
      reviewedReportService: createReviewedReportService({ pool }),
      pdfReportService: createPdfReportService({ pool }),
    });

    const exportRes = await request(app)
      .get(`/api/v1/admin/audits/${audit.id}/review-input`)
      .set('Authorization', 'Bearer test-admin-secret');
    expect(exportRes.status).toBe(200);
    expect(exportRes.body.data.auditId).toBe(audit.id);
    expect(exportRes.body.data.checks.length).toBe(45);
    expect(JSON.stringify(exportRes.body)).not.toContain('jane@example.com');
    expect(JSON.stringify(exportRes.body)).not.toContain('test-admin-secret');

    const reviewRes = await request(app)
      .post(`/api/v1/admin/audits/${audit.id}/reviewed-report`)
      .set('Authorization', 'Bearer test-admin-secret')
      .send({
        approve: true,
        actor: 'admin:claude-review',
        review: {
          reviewerModel: 'claude-sonnet-4-20250514',
          reviewedAt: '2026-12-18T10:05:00.000Z',
          businessCategory: 'software_it',
          executiveSummary: 'Independent review verified automated checks and excluded F16 as Not applicable.',
          checkCorrections: [
            {
              checkId: 'F16',
              status: 'Not applicable',
              rawValue: null,
              reason: 'Business operates nationally without local city landing pages.',
              evidence: 'No city pages needed for national model.',
            },
          ],
          verifiedFindings: [
            {
              title: 'HTTPS active',
              severity: 'low',
              finding: 'Homepage loads over HTTPS.',
              evidence: 'https://northside.example/',
            },
          ],
          recommendations: [
            {
              priority: 1,
              checkId: 'C05',
              title: 'Add online scheduling',
              impact: 'High impact',
              steps: ['Embed self-serve booking link'],
            },
          ],
          untestedVerificationNotes: [
            { checkId: 'F01', reason: 'Requires GBP owner verification' },
          ],
        },
      });
    expect(reviewRes.status).toBe(200);
    expect(reviewRes.body.data.report.summary.total).toBe(44);
    expect(reviewRes.body.data.report.claudeReview.reviewerModel).toBe('claude-sonnet-4-20250514');
    expect(reviewRes.body.data.report.claudeReview.appliedCorrections[0]).toMatchObject({
      checkId: 'F16',
      automatedStatus: 'Not checked',
      reviewedStatus: 'Not applicable',
    });

    const instantAfter = (await pool.query("SELECT snapshot FROM reports WHERE audit_id = $1 AND kind = 'instant_preview'", [audit.id])).rows[0]!.snapshot;
    const checksAfter = (await pool.query('SELECT check_id, status, source FROM check_results WHERE audit_id = $1 ORDER BY check_id', [audit.id])).rows;
    expect(instantAfter).toEqual(instantBefore);
    expect(checksAfter).toEqual(checksBefore);

    const reviewedToken = reviewRes.body.data.reportToken as string;
    const pdfRes = await request(app)
      .get('/api/v1/reports/pdf')
      .set('Authorization', `Bearer ${reviewedToken}`);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
    expect(Buffer.from(pdfRes.body).subarray(0, 5).toString('utf8')).toBe('%PDF-');
  });

  it('triggers automated Claude review via POST /api/v1/admin/audits/:id/claude-review and prevents duplicate calls without force', async () => {
    const lead = await insertLead(pool, {
      gbpLink: 'https://www.google.com/maps/place/?q=place_id:ChIJAutoClaude1234',
      noGbp: false,
      website: SITE,
      name: 'Jane Owner',
      email: 'auto@example.com',
      phone: '+1 512-555-0199',
      phoneE164: '+15125550199',
      consentText: 'I agree',
      consentVersion: 'hvac-audit-v1-2026-12-17',
      consentIp: null,
      consentUserAgent: null,
      crmSyncStatus: 'pending',
      source: 'free audit',
    });
    const audit = await insertAudit(pool, {
      leadId: lead.id,
      gbpLink: 'https://www.google.com/maps/place/?q=place_id:ChIJAutoClaude1234',
      website: SITE,
      catalogueVersion: loadCatalogue().version,
      idempotencyKeyHash: hashReportToken(newToken()),
      submissionFingerprint: hashReportToken(newToken()),
      statusTokenHash: hashReportToken(newToken()),
    });
    await pool.query("UPDATE audits SET status = 'collecting' WHERE id = $1", [audit.id]);
    await pool.query("UPDATE audits SET status = 'in_review' WHERE id = $1", [audit.id]);

    let apiCalls = 0;
    const app = createApp({
      config: loadConfig({
        NODE_ENV: 'test',
        PORT: '4311',
        FRONTEND_ORIGINS: 'http://localhost:3000',
        DATABASE_URL: 'postgres://localhost/test',
        LOG_LEVEL: 'silent',
        ADMIN_API_KEY: 'test-admin-secret',
      }),
      pool,
      logger: silentLogger,
      reviewedReportService: createReviewedReportService({ pool }),
      pdfReportService: createPdfReportService({ pool }),
      anthropicReviewClient: createAnthropicReviewClient({
        apiKey: 'sk-ant-test-secret',
        fetchImpl: async () => {
          apiCalls += 1;
          return new Response(
            JSON.stringify({
              model: 'claude-sonnet-4-20250514',
              usage: { input_tokens: 1000, output_tokens: 250 },
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    reviewerModel: 'claude-sonnet-4-20250514',
                    reviewedAt: '2026-12-18T10:20:00.000Z',
                    businessCategory: 'hvac',
                    executiveSummary: 'Automated Claude API review completed successfully.',
                    checkCorrections: [],
                    verifiedFindings: [{ title: 'Website checked', severity: 'low', finding: 'Baseline verified.', evidence: SITE }],
                    recommendations: [{ priority: 1, title: 'Add phone link', impact: 'High impact', steps: ['Add tel: link'] }],
                    untestedVerificationNotes: [],
                  }),
                },
              ],
            }),
            { status: 200 },
          );
        },
      }),
    });

    const stRes = await request(app)
      .get('/api/v1/admin/claude-review/status')
      .set('Authorization', 'Bearer test-admin-secret');
    expect(stRes.status).toBe(200);
    expect(stRes.body.data.configured).toBe(true);
    expect(JSON.stringify(stRes.body)).not.toContain('sk-ant-test-secret');

    const runRes = await request(app)
      .post(`/api/v1/admin/audits/${audit.id}/claude-review`)
      .set('Authorization', 'Bearer test-admin-secret')
      .send({ approve: true });
    expect(runRes.status).toBe(200);
    expect(apiCalls).toBe(1);
    expect(runRes.body.data.tokenUsage.inputTokens).toBe(1000);
    expect(runRes.body.data.report.claudeReview.tokenUsage.outputTokens).toBe(250);

    const dupRes = await request(app)
      .post(`/api/v1/admin/audits/${audit.id}/claude-review`)
      .set('Authorization', 'Bearer test-admin-secret')
      .send({ approve: true });
    expect(dupRes.status).toBe(409);
    expect(apiCalls).toBe(1);
  });
});
