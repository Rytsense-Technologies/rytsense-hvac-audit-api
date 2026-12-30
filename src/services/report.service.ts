/**
 * Public instant-report retrieval by report token (the only key the lead's browser holds).
 * Returns the frozen public snapshot only: no lead contact details, no internal fields.
 *
 * The token is sent as `Authorization: Bearer <token>` (never in a URL path or query string),
 * so it does not reach request logs, proxies or browser history. The website keeps it in the
 * page URL's #fragment, which browsers never send to any server.
 *
 * Status:
 *   ready   - the snapshot exists.
 *   failed  - the preview was marked failed, or its audit.website job is failed/cancelled
 *             (all attempts used, a permanent error, or a crashed worker's job given up by
 *             releaseStaleJobs). Never decided by elapsed time alone.
 *   pending - otherwise, with a backoff hint that grows with the preview's age.
 */
import type { Pool } from 'pg';

import { findPreviewByTokenHash } from '../repositories/report.repository';
import { hashReportToken } from '../utils/crypto';
import { AppError, NotFoundError } from '../utils/errors';
import type { GrowthReportService, PublicGrowthState } from './growth/growth-report.service';
import type { LocalReportService, PublicLocalReport } from './local-report.service';
import type { PublicSnapshot } from './report-snapshot';

export type PublicReport =
  | { status: 'pending'; retryAfterSeconds: number }
  | { status: 'failed' }
  /** `growth` is the HVAC Growth Audit Report; absent for audits created before it existed. */
  | { status: 'ready'; report: PublicSnapshot; growth?: PublicGrowthState; /** Audit runs only: everything the /hvac/free-hvac-audit/ report shows. */ local?: PublicLocalReport };

export interface ReportService {
  getCurrent(token: string): Promise<PublicReport>;
}

/**
 * Suggested wait before the next poll: 3s for the first 20s, then 5s to one minute, 10s to
 * three minutes, then 15s. A page polling for 15 minutes makes about 75 requests.
 */
export function pollDelaySeconds(ageMs: number): number {
  if (ageMs < 20_000) return 3;
  if (ageMs < 60_000) return 5;
  if (ageMs < 180_000) return 10;
  return 15;
}

export function createReportService(deps: { pool: Pool; growth?: Pick<GrowthReportService, 'getPublic'>; local?: LocalReportService; now?: () => Date }): ReportService {
  const now = deps.now ?? (() => new Date());
  return {
    async getCurrent(token) {
      const row = await findPreviewByTokenHash(deps.pool, hashReportToken(token));
      // Unknown tokens and tokens of another kind look identical.
      if (!row) throw new NotFoundError('Report not found.');
      const t = now().getTime();
      if (row.preview_status === 'expired' || (row.expires_at && row.expires_at.getTime() <= t)) {
        throw new AppError(410, 'This report has expired.', 'report_expired');
      }
      if (row.preview_status === 'ready' && row.snapshot) {
        // The instant report must stay readable whatever happens to the growth report.
        const growth = await deps.growth?.getPublic(row.audit_id).catch(() => null);
        const local = await deps.local?.getPublic(row.audit_id, growth?.status === 'ready' && growth.pdfReady);
        return { status: 'ready', report: row.snapshot, ...(growth ? { growth } : {}), ...(local ? { local } : {}) };
      }
      if (row.preview_status === 'failed') return { status: 'failed' };
      // No job, or a job that ended without producing the snapshot: nothing will fill it.
      if (row.job_status === null || row.job_status === 'failed' || row.job_status === 'cancelled' || row.job_status === 'succeeded') return { status: 'failed' };
      return { status: 'pending', retryAfterSeconds: pollDelaySeconds(t - row.created_at.getTime()) };
    },
  };
}
