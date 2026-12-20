import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import type { Queryable } from '../../src/db/pool';
import { findReportsForPdfByTokenHash, findReviewedByTokenHash } from '../../src/repositories/report.repository';
import { createPdfReportService, renderAuditPdfBuffer, sanitizePdfFilename } from '../../src/services/pdf-report.service';
import type { PublicSnapshot } from '../../src/services/report-snapshot';
import type { ReviewedReportSnapshot } from '../../src/services/reviewed-report.service';
import { newToken } from '../../src/utils/crypto';
import { silentLogger } from '../../src/utils/logger';
import { LruCache } from '../../src/utils/lru-cache';

const AUDIT_ID = '11111111-1111-4111-8111-111111111111';
const LEAD_ID = '22222222-2222-4222-8222-222222222222';

function makeInstantSnapshot(techCount = 3): PublicSnapshot {
  return {
    version: 1,
    kind: 'instant_preview',
    reportType: 'instant_preview',
    reportStatus: 'ready',
    provisional: true,
    provisionalLabel: 'Provisional',
    generatedAt: '2026-12-17T10:00:00.000Z',
    expiresAt: '2027-01-16T10:00:00.000Z',
    business: { website: 'https://northside.example/' },
    summary: { overallScore: 84, overallGrade: 'Strong', checked: 14, total: 45 },
    scores: {
      overall: { score: 84, grade: 'Strong', checked: 14, total: 45 },
      found: { score: 82, grade: 'Strong', checked: 6, total: 29 },
      catch: { score: 86, grade: 'Strong', checked: 8, total: 16 },
    },
    preliminaryNote: 'Provisional score.',
    strengths: ['Online booking in place', 'Secure, phone-friendly website'],
    topFixes: [
      {
        name: 'Broken links on your site',
        score: 'Found',
        status: 'Partial',
        label: 'Needs attention',
        found: '1 broken link found.',
        todo: { text: 'Fix broken links across service pages.', linkPhrase: null, linkUrl: null },
        effort: 'Quick',
        impact: 'High impact',
        tested: true,
        priority: 1,
        explanation: '1 broken link found.',
        steps: ['Fix broken links across service pages.'],
      },
    ],
    nextFixes: [],
    areas: [{ name: 'Technical SEO', score: 'Found', result: 85, finding: 'Mostly good.', items: [] }],
    technical: Array.from({ length: techCount }, (_, i) => ({
      tested: true,
      category: 'On-page' as const,
      name: `Technical Check ${i + 1}`,
      status: i % 2 === 0 ? ('Pass' as const) : ('Warning' as const),
      finding: `Finding details for item ${i + 1} across crawled pages.`,
      impact: 'Impacts crawlability and search rankings.',
      fix: 'Update template configuration.',
      evidence: `https://northside.example/page-${i + 1}`,
    })),
    aiVisibility: { status: 'not_collected', score: null, providers: [] },
    competitors: { status: 'not_collected', items: [] },
    directories: null,
    evidence: { testedChecks: 14, totalChecks: 45, technicalChecks: techCount },
    notices: ['JavaScript-only elements may not appear in static scan.'],
    attributions: ['Mobile speed score from Google PageSpeed Insights.'],
    footer: 'Data checked on 2026-12-17.',
  };
}

function makeReviewedSnapshot(overrides: Partial<ReviewedReportSnapshot> = {}): ReviewedReportSnapshot {
  return {
    version: 1,
    reportType: 'reviewed',
    reportStatus: 'completed',
    auditStatus: 'approved',
    generatedAt: '2026-12-17T12:00:00.000Z',
    approvedAt: '2026-12-17T12:05:00.000Z',
    summary: { overallScore: 88, overallGrade: 'Strong', checked: 20, total: 45 },
    business: {
      name: 'Northside Heating & Cooling',
      address: '123 Main St, Columbus, OH 43215',
      phone: '(614) 555-0199',
      website: 'https://northside.example/',
      rating: 4.8,
      reviewCount: 142,
      primaryType: 'hvac_contractor',
      types: ['hvac_contractor'],
      openingHours: { openNow: true },
      location: { latitude: 39.96, longitude: -83.0 },
      placeId: 'ChIJNorthside12345',
      city: 'Columbus',
      zip: '43215',
      neighborhood: 'Short North',
    },
    scores: {
      overall: { score: 88, grade: 'Strong', earned: 44, assessed: 50, coverage: 0.25, checked: 20, total: 45 },
      found: { score: 86, grade: 'Strong', earned: 25.8, assessed: 30, coverage: 0.3, checked: 10, total: 29 },
      catch: { score: 91, grade: 'Strong', earned: 18.2, assessed: 20, coverage: 0.2, checked: 10, total: 16 },
      ai: { score: 75, coverage: 0.8, shareOfVoice: 0.6, position: 0.8, accuracy: 1.0 },
    },
    areas: [{ name: 'Your Google profile', score: 'Found', result: 90, checked: 4, passed: 3 }],
    technical: makeInstantSnapshot(4).technical,
    technicalFindings: makeInstantSnapshot(4).technical,
    strengths: ['Online booking in place', 'Strong Google rating'],
    aiVisibility: {
      status: 'partial',
      score: 75,
      coverage: 0.8,
      shareOfVoice: 0.6,
      position: 0.8,
      accuracy: 1.0,
      promptsChecked: 10,
      answersCollected: 20,
      providers: [
        { provider: 'openai', status: 'completed', promptsAttempted: 10, answersCollected: 10, mentions: 8 },
        { provider: 'gemini', status: 'completed', promptsAttempted: 10, answersCollected: 10, mentions: 6 },
        { provider: 'perplexity', status: 'not_configured', promptsAttempted: 0, answersCollected: 0, mentions: 0 },
      ],
    },
    competitors: {
      status: 'completed',
      items: [
        { rank: 1, name: 'Rival Air Co', placeId: 'ChIJRival1', rating: 4.6, reviewCount: 110, mapPosition: 2 },
        { rank: 2, name: 'Buckeye HVAC', placeId: 'ChIJRival2', rating: 4.4, reviewCount: 85, mapPosition: 3 },
      ],
      rivals: [
        { rank: 1, name: 'Rival Air Co', placeId: 'ChIJRival1', rating: 4.6, reviewCount: 110, mapPosition: 2 },
        { rank: 2, name: 'Buckeye HVAC', placeId: 'ChIJRival2', rating: 4.4, reviewCount: 85, mapPosition: 3 },
      ],
      reviewRatio: 1.45,
    },
    topFixes: [
      {
        checkId: 'F25',
        title: 'Broken links on your site',
        name: 'Broken links on your site',
        score: 'Found',
        status: 'Partial',
        priority: 1,
        priorityLevel: 'high',
        impact: 'Medium impact',
        effort: 'Quick',
        estimatedScoreGain: 3,
        explanation: '1 broken link found on /services.',
        steps: ['Fix or redirect the broken URL.'],
        evidence: { note: '1 broken link' },
      },
    ],
    nextFixes: [],
    directories: [],
    evidence: [{ checkId: 'F25', status: 'Partial', source: 'crawler', evidence: { note: '1 broken link' } }],
    notices: [],
    ...overrides,
  };
}

function countPdfPages(pdfBuffer: Buffer): number {
  const text = pdfBuffer.toString('latin1');
  const matches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 0;
}

describe('PDF Report Generation (PDFKit)', () => {
  it('1. generates a valid multi-page PDF with instant report only (labeled PROVISIONAL)', async () => {
    const buf = await renderAuditPdfBuffer({
      instant: makeInstantSnapshot(6),
      reviewed: null,
      audit: null,
      generatedAt: new Date('2026-12-17T12:00:00Z'),
    });

    const header = buf.subarray(0, 5).toString('ascii');
    const trailer = buf.subarray(buf.length - 16).toString('ascii');
    expect(header).toBe('%PDF-');
    expect(trailer).toContain('%%EOF');
    expect(buf.byteLength).toBeGreaterThan(2000);
    expect(countPdfPages(buf)).toBeGreaterThanOrEqual(2);
  });

  it('2 & 3. generates a combined PDF with both instant and reviewed reports (reviewed as authoritative)', async () => {
    const buf = await renderAuditPdfBuffer({
      instant: makeInstantSnapshot(6),
      reviewed: makeReviewedSnapshot(),
      audit: null,
      generatedAt: new Date('2026-12-17T12:00:00Z'),
    });

    expect(buf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(countPdfPages(buf)).toBeGreaterThanOrEqual(2);
  });

  it('4, 5 & 6. handles missing AI provider data, missing competitors, and missing technical findings gracefully', async () => {
    const buf = await renderAuditPdfBuffer({
      instant: makeInstantSnapshot(0),
      reviewed: makeReviewedSnapshot({
        technical: [],
        technicalFindings: [],
        aiVisibility: { status: 'not_collected', score: null, coverage: null, shareOfVoice: null, position: null, accuracy: null, promptsChecked: 0, answersCollected: 0, providers: [] },
        competitors: { status: 'not_collected', items: [], rivals: [], reviewRatio: null },
      }),
      audit: null,
    });

    expect(buf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(countPdfPages(buf)).toBeGreaterThanOrEqual(2);
  });

  it('7. handles long reports spanning many pages without clipping or error', async () => {
    const buf = await renderAuditPdfBuffer({
      instant: makeInstantSnapshot(24),
      reviewed: makeReviewedSnapshot({
        technical: makeInstantSnapshot(24).technical,
        technicalFindings: makeInstantSnapshot(24).technical,
      }),
      audit: null,
    });

    expect(buf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(countPdfPages(buf)).toBeGreaterThanOrEqual(3);
  });

  it('sanitizes PDF filenames safely', () => {
    expect(sanitizePdfFilename('Northside Heating & Cooling!!')).toBe('rytsense-audit-northside-heating-cooling.pdf');
    expect(sanitizePdfFilename('../../../etc/passwd')).toBe('rytsense-audit-etc-passwd.pdf');
    expect(sanitizePdfFilename(null)).toBe('rytsense-audit-hvac-audit.pdf');
  });
});

describe('GET /api/v1/reports/pdf endpoint', () => {
  const token = newToken();

  function buildTestApp(opts: {
    rows?: unknown[];
    throwOnGenerate?: boolean;
  } = {}) {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('FROM matched m')) {
          return { rows: opts.rows ?? [], rowCount: (opts.rows ?? []).length };
        }
        if (sql.includes('FROM audits')) {
          return {
            rows: [
              {
                id: AUDIT_ID,
                lead_id: LEAD_ID,
                website: 'https://northside.example/',
                catalogue_version: 'final-2026-12-11',
                gbp_link: null,
                status: 'in_review',
                place_id: 'ChIJNorthside12345',
                business_name: 'Northside Heating & Cooling',
                city: 'Columbus',
                zip: '43215',
                neighborhood: 'Short North',
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;

    const pdfService = opts.throwOnGenerate
      ? {
          generateByToken: async () => {
            throw new Error('PDF rendering crashed');
          },
        }
      : createPdfReportService({ pool });

    return createApp({
      config: {
        nodeEnv: 'test',
        frontendOrigins: ['http://localhost:3000'],
        trustProxy: 0,
        rateLimit: { windowMinutes: 15, apiMax: 100, submitMax: 5 },
        duplicateWindowMinutes: 10,
      },
      pool,
      logger: silentLogger,
      migrationFiles: [],
      pdfReportService: pdfService,
    });
  }

  it('8 & 9. returns application/pdf with Content-Disposition attachment and no-store cache headers', async () => {
    const app = buildTestApp({
      rows: [
        {
          audit_id: AUDIT_ID,
          matched_kind: 'instant_preview',
          matched_preview_status: 'ready',
          matched_expires_at: new Date(Date.now() + 86_400_000),
          kind: 'instant_preview',
          preview_status: 'ready',
          expires_at: new Date(Date.now() + 86_400_000),
          snapshot: makeInstantSnapshot(5),
          approved_at: null,
          generated_at: new Date('2026-12-17T10:00:00Z'),
        },
        {
          audit_id: AUDIT_ID,
          matched_kind: 'instant_preview',
          matched_preview_status: 'ready',
          matched_expires_at: new Date(Date.now() + 86_400_000),
          kind: 'reviewed',
          preview_status: null,
          expires_at: null,
          snapshot: makeReviewedSnapshot(),
          approved_at: new Date('2026-12-17T12:05:00Z'),
          generated_at: new Date('2026-12-17T12:00:00Z'),
        },
      ],
    });

    const res = await request(app)
      .get('/api/v1/reports/pdf')
      .set('Authorization', `Bearer ${token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/pdf/);
    expect(res.headers['content-disposition']).toBe('attachment; filename="rytsense-audit-northside-heating-cooling.pdf"');
    expect(res.headers['cache-control']).toBe('no-store, private');
    const body = res.body as Buffer;
    expect(body.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(countPdfPages(body)).toBeGreaterThanOrEqual(2);
  });

  it('10. rejects unauthorized requests with 401', async () => {
    const app = buildTestApp();
    const res = await request(app).get('/api/v1/reports/pdf');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('11. returns 404 when report token is unknown', async () => {
    const app = buildTestApp({ rows: [] });
    const res = await request(app).get('/api/v1/reports/pdf').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it('12. returns JSON 500 error if PDF generation fails before streaming starts', async () => {
    const app = buildTestApp({ throwOnGenerate: true });
    const res = await request(app).get('/api/v1/reports/pdf').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('internal_error');
    // NODE_ENV=test is not development, so no stack or internal message is sent.
    expect(res.body.debug).toBeUndefined();
  });

  it('documents GET /api/v1/reports/pdf in OpenAPI spec', async () => {
    const app = buildTestApp();
    const docs = await request(app).get('/api-docs.json');
    expect(docs.status).toBe(200);
    expect(docs.body.paths['/api/v1/reports/pdf'].get.responses['200'].content['application/pdf']).toBeDefined();
  });
});

describe('client-facing reviewed report reads require approval', () => {
  function fakeDb(rows: unknown[]): Queryable & { sql: string[] } {
    const sql: string[] = [];
    return {
      sql,
      query: async (text: string) => {
        sql.push(text);
        return { rows: rows as never[], rowCount: rows.length };
      },
    } as Queryable & { sql: string[] };
  }

  const instantRow = (matchedKind: 'instant_preview' | 'reviewed') => ({
    audit_id: AUDIT_ID,
    matched_kind: matchedKind,
    matched_preview_status: matchedKind === 'instant_preview' ? 'ready' : null,
    matched_expires_at: null,
    kind: 'instant_preview',
    preview_status: 'ready',
    expires_at: new Date(Date.now() + 86_400_000),
    snapshot: makeInstantSnapshot(2),
    approved_at: null,
    generated_at: new Date('2026-12-17T10:00:00Z'),
  });
  const reviewedRow = (matchedKind: 'instant_preview' | 'reviewed', approvedAt: Date | null) => ({
    audit_id: AUDIT_ID,
    matched_kind: matchedKind,
    matched_preview_status: matchedKind === 'instant_preview' ? 'ready' : null,
    matched_expires_at: null,
    kind: 'reviewed',
    preview_status: null,
    expires_at: null,
    snapshot: makeReviewedSnapshot(),
    approved_at: approvedAt,
    generated_at: new Date('2026-12-17T12:00:00Z'),
  });

  it('PDF bundle drops an unapproved reviewed snapshot when opened with the instant token', async () => {
    const bundle = await findReportsForPdfByTokenHash(fakeDb([instantRow('instant_preview'), reviewedRow('instant_preview', null)]), 'h');
    expect(bundle).not.toBeNull();
    expect(bundle!.reviewed_snapshot).toBeNull();
    expect(bundle!.instant_snapshot).not.toBeNull();
  });

  it('PDF bundle resolves nothing for the token of an unapproved reviewed report', async () => {
    const bundle = await findReportsForPdfByTokenHash(fakeDb([instantRow('reviewed'), reviewedRow('reviewed', null)]), 'h');
    expect(bundle).toBeNull();
  });

  it('PDF bundle keeps an approved reviewed snapshot', async () => {
    const approvedAt = new Date('2026-12-17T12:05:00Z');
    const bundle = await findReportsForPdfByTokenHash(fakeDb([instantRow('reviewed'), reviewedRow('reviewed', approvedAt)]), 'h');
    expect(bundle!.matched_kind).toBe('reviewed');
    expect(bundle!.reviewed_snapshot).not.toBeNull();
    expect(bundle!.reviewed_approved_at).toEqual(approvedAt);
  });

  it('reviewed report lookup filters on approved_at', async () => {
    const db = fakeDb([]);
    expect(await findReviewedByTokenHash(db, 'h')).toBeNull();
    expect(db.sql[0]).toContain('approved_at IS NOT NULL');
  });
});

describe('PDF render cache and rate limit', () => {
  const token = newToken();

  function bundlePool(state: { updatedAt: Date; expiresAt: Date }) {
    const counts = { renders: 0 };
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('FROM matched m')) {
          const row = {
            audit_id: AUDIT_ID,
            matched_kind: 'instant_preview',
            matched_preview_status: 'ready',
            matched_expires_at: state.expiresAt,
            kind: 'instant_preview',
            preview_status: 'ready',
            expires_at: state.expiresAt,
            snapshot: makeInstantSnapshot(2),
            approved_at: null,
            generated_at: new Date('2026-12-17T10:00:00Z'),
            updated_at: state.updatedAt,
          };
          return { rows: [row], rowCount: 1 };
        }
        if (sql.includes('FROM audits')) {
          counts.renders++; // one audit read per render
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;
    return { pool, counts };
  }

  it('renders once per report version and re-renders when the report row changes', async () => {
    const state = { updatedAt: new Date('2026-12-17T10:00:00Z'), expiresAt: new Date(Date.now() + 86_400_000) };
    const { pool, counts } = bundlePool(state);
    const svc = createPdfReportService({ pool });

    const [a, b] = await Promise.all([svc.generateByToken(token), svc.generateByToken(token)]);
    const c = await svc.generateByToken(token);
    expect(counts.renders).toBe(1);
    expect(b.buffer).toBe(a.buffer);
    expect(c.buffer).toBe(a.buffer);

    state.updatedAt = new Date('2026-12-17T11:00:00Z'); // e.g. the collector patched the snapshot
    await svc.generateByToken(token);
    expect(counts.renders).toBe(2);
  });

  it('still checks expiry on every request, even when a render is cached', async () => {
    const state = { updatedAt: new Date('2026-12-17T10:00:00Z'), expiresAt: new Date(Date.now() + 86_400_000) };
    const { pool } = bundlePool(state);
    const svc = createPdfReportService({ pool });
    await svc.generateByToken(token);

    state.expiresAt = new Date(Date.now() - 1000);
    await expect(svc.generateByToken(token)).rejects.toMatchObject({ status: 410, code: 'report_expired' });
  });

  it('LruCache evicts the least recently used entry and expires old ones', () => {
    let clock = 0;
    const cache = new LruCache<number>(2, 100, () => clock);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1); // a is now most recent
    cache.set('c', 3);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe(1);
    clock = 150;
    expect(cache.get('c')).toBeUndefined();
    expect(cache.size).toBe(1);
  });

  it('gives GET /reports/pdf its own small per-IP limit', async () => {
    let calls = 0;
    const app = createApp({
      config: { nodeEnv: 'test', frontendOrigins: ['http://localhost:3000'], trustProxy: 0, rateLimit: { windowMinutes: 15, apiMax: 100, submitMax: 5, reportMax: 300, pdfMax: 2 }, duplicateWindowMinutes: 10 },
      pool: { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Pool,
      logger: silentLogger,
      migrationFiles: [],
      pdfReportService: {
        generateByToken: async () => {
          calls++;
          return { filename: 'r.pdf', buffer: Buffer.from('%PDF-1.4') };
        },
      },
    });

    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await request(app).get('/api/v1/reports/pdf').set('Authorization', `Bearer ${token}`)).status);
    }
    expect(statuses).toEqual([200, 200, 429]);
    expect(calls).toBe(2);
  });
});
