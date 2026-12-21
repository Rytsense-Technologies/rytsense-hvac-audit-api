import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import { loadCatalogue } from '../../src/hvac-audit/scoring';
import type { AnthropicReviewClient } from '../../src/services/claude-review.service';
import { createReviewedReportService, type ReviewedReportService } from '../../src/services/reviewed-report.service';
import { ConflictError } from '../../src/utils/errors';
import { silentLogger } from '../../src/utils/logger';

const AUDIT_ID = '11111111-1111-4111-8111-111111111111';
const LEAD_ID = '22222222-2222-4222-8222-222222222222';

/** Minimal store for generate(): one audit, no collected data, records the reviewed upsert. */
function createReviewPool(status: string, upsertResult: { rows: Array<{ token_issued: boolean }>; rowCount: number }) {
  const upserts: Array<{ sql: string; values: unknown[] }> = [];
  const query = async (sql: string, values: unknown[] = []) => {
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql) || sql.includes("set_config('app.actor'")) return { rows: [], rowCount: 0 };
    if (sql.includes('FROM audits') && sql.includes('WHERE id = $1')) {
      return {
        rows: [{ id: AUDIT_ID, lead_id: LEAD_ID, website: 'https://acme.example/', catalogue_version: loadCatalogue().version, gbp_link: null, status, place_id: null, business_name: 'Acme HVAC', city: 'Columbus', zip: null, neighborhood: null, collection_diagnostics: {} }],
        rowCount: 1,
      };
    }
    if (sql.startsWith('UPDATE audits SET status')) return { rows: [], rowCount: 1 };
    if (sql.includes('INSERT INTO reports')) {
      upserts.push({ sql, values });
      return upsertResult;
    }
    return { rows: [], rowCount: 0 };
  };
  return { pool: { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool, upserts };
}

describe('reviewed report regeneration', () => {
  it.each(['approved', 'sent'])('refuses to regenerate a %s audit and writes nothing', async (status) => {
    const { pool, upserts } = createReviewPool(status, { rows: [], rowCount: 0 });
    const svc = createReviewedReportService({ pool });

    const err = await svc.generate({ auditId: AUDIT_ID, actor: 'qa' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).code).toBe('report_already_approved');
    expect(upserts).toHaveLength(0);
  });

  it('keeps the existing token on a regeneration, so a link already sent keeps working', async () => {
    const { pool, upserts } = createReviewPool('in_review', { rows: [{ token_issued: false }], rowCount: 1 });
    const res = await createReviewedReportService({ pool }).generate({ auditId: AUDIT_ID, actor: 'qa' });

    expect(res.reportToken).toBeNull();
    expect(res.reportTokenReused).toBe(true);
    expect(upserts[0]!.sql).toContain('ELSE reports.report_url_token_hash END');
    expect(upserts[0]!.values[22]).toBe(false); // rotateToken
  });

  it('returns the new token on the first generation or when rotateToken is asked for', async () => {
    const { pool, upserts } = createReviewPool('in_review', { rows: [{ token_issued: true }], rowCount: 1 });
    const res = await createReviewedReportService({ pool }).generate({ auditId: AUDIT_ID, actor: 'qa', rotateToken: true });

    expect(res.reportToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.reportTokenReused).toBeUndefined();
    expect(upserts[0]!.values[22]).toBe(true);
  });

  it('never lets a draft replace an approved row (approved concurrently)', async () => {
    const { pool, upserts } = createReviewPool('in_review', { rows: [], rowCount: 0 });
    const err = await createReviewedReportService({ pool }).generate({ auditId: AUDIT_ID, actor: 'qa' }).catch((e: unknown) => e);

    expect(upserts[0]!.sql).toContain('WHERE reports.approved_at IS NULL OR EXCLUDED.approved_at IS NOT NULL');
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).code).toBe('report_already_approved');
  });
});

describe('admin Claude review on an approved audit', () => {
  it('is refused before the paid Claude call', async () => {
    const { pool } = createReviewPool('approved', { rows: [], rowCount: 0 });
    let claudeCalls = 0;
    const anthropicClient = {
      getStatus: () => ({ configured: true, model: 'test-model', maxTokens: 100, timeoutMs: 1000 }),
      runReview: async () => {
        claudeCalls++;
        throw new Error('must not be called');
      },
    } as unknown as AnthropicReviewClient;
    const reviewedReportService: ReviewedReportService = {
      exportReviewInput: async () => {
        throw new Error('must not be called');
      },
      generate: async () => {
        throw new Error('must not be called');
      },
      getByToken: async () => {
        throw new Error('not used');
      },
    };
    const app = createApp({
      config: { nodeEnv: 'test', frontendOrigins: ['http://localhost:3000'], trustProxy: 0, rateLimit: { windowMinutes: 15, apiMax: 100, submitMax: 5 }, duplicateWindowMinutes: 10, adminApiKey: 'admin-secret' },
      pool,
      logger: silentLogger,
      migrationFiles: [],
      reviewedReportService,
      anthropicReviewClient: anthropicClient,
    });

    const res = await request(app).post(`/api/v1/admin/audits/${AUDIT_ID}/claude-review`).set('Authorization', 'Bearer admin-secret').send({ force: true });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('report_already_approved');
    expect(claudeCalls).toBe(0);
  });
});
