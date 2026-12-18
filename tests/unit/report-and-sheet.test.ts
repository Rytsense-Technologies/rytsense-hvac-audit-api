import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { createLeadSheetService, sheetCell, sheetParams, type SheetLead } from '../../src/services/lead-sheet.service';
import { createReportService, pollDelaySeconds } from '../../src/services/report.service';
import { hashReportToken, hashToken, newToken } from '../../src/utils/crypto';

function poolReturning(row: Record<string, unknown> | null, seen: { hash?: string } = {}) {
  return {
    query: async (_sql: string, params: unknown[]) => {
      seen.hash = params[0] as string;
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    },
  } as unknown as Pool;
}

const NOW = new Date('2026-12-17T12:00:00Z');
const base = { audit_id: 'a', kind: 'instant_preview', snapshot: null, expires_at: new Date('2027-01-16T00:00:00Z'), created_at: new Date(NOW.getTime() - 5000), job_status: 'queued' };
const svcFor = (row: Record<string, unknown> | null, seen?: { hash?: string }) => createReportService({ pool: poolReturning(row, seen), now: () => NOW });

describe('report service', () => {
  it('unknown token -> 404; looked up by the report-token hash only (not the status-token hash)', async () => {
    const seen: { hash?: string } = {};
    const t = newToken();
    await expect(svcFor(null, seen).getCurrent(t)).rejects.toMatchObject({ status: 404 });
    expect(seen.hash).toBe(hashReportToken(t));
    expect(seen.hash).not.toBe(hashToken(t));
  });

  it('report and status tokens use different hash prefixes', () => {
    const t = newToken();
    expect(hashReportToken(t)).not.toBe(hashToken(t));
    expect(hashReportToken(t)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('expired by time or purged -> 410', async () => {
    await expect(svcFor({ ...base, preview_status: 'ready', snapshot: {}, expires_at: new Date(NOW.getTime() - 1) }).getCurrent(newToken())).rejects.toMatchObject({ status: 410, code: 'report_expired' });
    await expect(svcFor({ ...base, preview_status: 'expired' }).getCurrent(newToken())).rejects.toMatchObject({ status: 410 });
  });

  it('ready -> snapshot; preview marked failed -> failed', async () => {
    const snap = { version: 1, kind: 'instant_preview' };
    expect(await svcFor({ ...base, preview_status: 'ready', snapshot: snap, job_status: 'succeeded' }).getCurrent(newToken())).toEqual({ status: 'ready', report: snap });
    expect(await svcFor({ ...base, preview_status: 'failed' }).getCurrent(newToken())).toEqual({ status: 'failed' });
  });

  it('failed is decided by the job, not by elapsed time', async () => {
    // An hour old but the job is still queued (busy worker / restart): still pending.
    const old = { ...base, preview_status: 'pending', created_at: new Date(NOW.getTime() - 3_600_000) };
    expect(await svcFor({ ...old, job_status: 'queued' }).getCurrent(newToken())).toEqual({ status: 'pending', retryAfterSeconds: 15 });
    expect(await svcFor({ ...old, job_status: 'running' }).getCurrent(newToken())).toMatchObject({ status: 'pending' });
    // Exhausted / permanent / cancelled / missing job, or a job that ended without a snapshot: failed.
    for (const job_status of ['failed', 'cancelled', 'succeeded', null]) {
      expect(await svcFor({ ...base, preview_status: 'pending', job_status }).getCurrent(newToken()), String(job_status)).toEqual({ status: 'failed' });
    }
  });

  it('pending carries a growing backoff hint', () => {
    expect([0, 19_999, 20_000, 59_999, 60_000, 179_999, 180_000, 3_600_000].map(pollDelaySeconds)).toEqual([3, 3, 5, 5, 10, 10, 15, 15]);
  });
});

const LEAD: SheetLead = {
  auditId: '7d9c2c1e-6f2b-4c1a-9d1e-2b3c4d5e6f70',
  name: 'Dana Rivera',
  email: 'dana@northsideheating.example',
  phone: '(614) 555-0142',
  company: 'Northside HVAC',
  website: 'https://northside.example/',
  gbpLink: 'https://maps.app.goo.gl/Xy12AbCdEf34',
  qualifiers: { businessType: 'Residential HVAC service' },
  consentVersion: 'hvac-audit-v1-2026-12-17',
  consentText: 'I agree that Rytsense may contact me by email and phone about my free HVAC audit request.',
  consentAt: new Date('2026-12-17T11:18:25.516Z'),
  createdAt: new Date('2026-12-17T11:18:26.000Z'),
};
const URL_ = 'https://script.google.com/macros/s/TEST/exec';
const respond = (status: number, body: string) => (async () => new Response(body, { status })) as unknown as typeof fetch;

describe('Google Sheet mirror', () => {
  it('sends the same field names the website sends, plus consent fields and auditId', () => {
    const p = Object.fromEntries(sheetParams(LEAD));
    expect(p).toMatchObject({
      name: 'Dana Rivera',
      firstName: 'Dana',
      lastName: 'Rivera',
      email: LEAD.email,
      company: 'Northside HVAC',
      contactnumber: LEAD.phone,
      Source: 'hvac-seo-audit',
      Page: 'Free HVAC Lead Audit - /hvac/free-seo-audit/',
      consent: 'true',
      consentAt: '2026-12-17T11:18:25.516Z',
      consentText: `hvac-audit-v1-2026-12-17: ${LEAD.consentText}`,
      auditId: LEAD.auditId,
    });
    expect(p.messages).toContain('Business type: Residential HVAC service');
    expect(p.messages).toContain(`Audit ID: ${LEAD.auditId}`);
  });

  it('stores user values that look like formulas as text', () => {
    expect(sheetCell('=HYPERLINK("https://x.example","y")')).toBe(`'=HYPERLINK("https://x.example","y")`);
    expect(sheetCell('+1 512-555-0199')).toBe(`'+1 512-555-0199`);
    expect(sheetCell('-2+3')).toBe(`'-2+3`);
    expect(sheetCell('@SUM(A1)')).toBe(`'@SUM(A1)`);
    expect(sheetCell('Dana Rivera')).toBe('Dana Rivera');
    const p = Object.fromEntries(sheetParams({ ...LEAD, name: '=cmd Rivera', company: '@evil' }));
    expect(p.name).toBe(`'=cmd Rivera`);
    expect(p.firstName).toBe(`'=cmd`);
    expect(p.company).toBe(`'@evil`);
  });

  it('not configured -> not sent', async () => {
    const s = createLeadSheetService({});
    expect(s.configured).toBe(false);
    expect(await s.push(LEAD)).toEqual({ ok: false, retryable: false, reason: 'not_configured' });
  });

  it('200 -> ok; Apps Script rejection body -> permanent failure; 5xx/429 -> retry; timeout -> retry', async () => {
    expect(await createLeadSheetService({ url: URL_, fetchImpl: respond(200, 'Success') }).push(LEAD)).toEqual({ ok: true, duplicate: false });
    // Apps Script dedupe (docs/apps-script/hvacAuditDedupe.gs): the row already exists -> synced.
    expect(await createLeadSheetService({ url: URL_, fetchImpl: respond(200, '{"result":"duplicate"}') }).push(LEAD)).toEqual({ ok: true, duplicate: true });
    expect(await createLeadSheetService({ url: URL_, fetchImpl: respond(200, '{"result":"rejected","reason":"consent required"}') }).push(LEAD)).toEqual({ ok: false, retryable: false, reason: 'script_rejected' });
    expect(await createLeadSheetService({ url: URL_, fetchImpl: respond(503, 'busy') }).push(LEAD)).toEqual({ ok: false, retryable: true, reason: 'http_503' });
    expect(await createLeadSheetService({ url: URL_, fetchImpl: respond(429, 'slow down') }).push(LEAD)).toMatchObject({ retryable: true });
    const timeout = (async () => {
      const e = new Error('timed out');
      e.name = 'TimeoutError';
      throw e;
    }) as unknown as typeof fetch;
    expect(await createLeadSheetService({ url: URL_, fetchImpl: timeout }).push(LEAD)).toEqual({ ok: false, retryable: true, reason: 'timeout' });
  });
});
