/**
 * Generates, stores and serves the growth report of an audit.
 *
 * generate(): load evidence -> (nothing changed? reuse the stored version) -> read competitor
 * websites -> build -> store content -> render and store the PDF. Content is saved before the
 * PDF, so a failed render is retried without collecting anything again.
 */
import type { Pool } from 'pg';

import type { BrandingConfig } from '../../config/env';
import { loadCatalogue, type CheckInput } from '../../hvac-audit/scoring';
import {
  findGrowthAudit, findGrowthCheckRows, findGrowthPdf, findLatestGrowthReport, isGrowthJobActive, isMissingGrowthTable, markGrowthFailed,
  saveGrowthContent, saveGrowthPdf, startGrowthReport, type GrowthAuditRow, type GrowthReportRow,
} from '../../repositories/growth-report.repository';
import { findRivalsByAuditId } from '../../repositories/rivals.repository';
import { sha256Bytes } from '../../utils/crypto';
import type { Logger } from '../../utils/logger';
import { crawlWebsite } from '../website-audit/crawler';
import { buildWebsiteProfile, type WebsiteProfile } from '../website-audit/profile';
import { buildGrowthReport, inputsHash, toPublicGrowth, type GrowthInputs, type PublicGrowthReport } from './build';
import type { RivalFacts } from './competitors';
import type { AppliedCorrection } from './findings';
import type { PdfAssetFetcher, PdfAssets } from './pdf-assets';
import { renderGrowthPdf } from './pdf';
import type { GrowthReport } from './types';

/** Reads one competitor website. Null when it cannot be read; it must not throw. */
export type RivalProfiler = (website: string) => Promise<WebsiteProfile | null>;

/** A light visit: homepage, a few key pages and the sitemap. robots.txt is obeyed. */
export const crawlRivalProfile: RivalProfiler = async (website) => {
  try {
    const crawl = await crawlWebsite(website, { skipTechnicalProbes: true, limits: { maxPages: 6, maxLinkChecks: 0, perRequestTimeoutMs: 6_000, totalBudgetMs: 18_000 } });
    const profile = buildWebsiteProfile(crawl, { collectedAt: new Date() });
    return profile.readable ? profile : null;
  } catch {
    return null;
  }
};

export function growthPdfFilename(name: string): string {
  const slug = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '');
  return `hvac-growth-audit-${slug || 'report'}.pdf`;
}

/** Corrections a person approved in the reviewed report. Unapproved suggestions are ignored. */
export function approvedCorrections(audit: Pick<GrowthAuditRow, 'reviewed_snapshot' | 'reviewed_approved_at'>): AppliedCorrection[] {
  if (!audit.reviewed_approved_at) return [];
  const list = (audit.reviewed_snapshot?.claudeReview as { appliedCorrections?: unknown } | null | undefined)?.appliedCorrections;
  if (!Array.isArray(list)) return [];
  const kinds = new Map(loadCatalogue().checks.map((c) => [c.id, c.kind]));
  return (list as { checkId: string; reviewedStatus: string; reason?: string }[]).flatMap((c) => {
    const kind = kinds.get(c.checkId);
    if (!kind) return [];
    // The stored correction has no measured number, so a corrected numeric check cannot be
    // re-scored here. It becomes Not Checked instead of keeping the value a reviewer rejected.
    const input: CheckInput = kind === 'pick' && ['Pass', 'Partial', 'Fail'].includes(c.reviewedStatus) ? (c.reviewedStatus as CheckInput) : 'Not checked';
    return [{ checkId: c.checkId, input, notApplicable: c.reviewedStatus === 'Not applicable', note: c.reason?.trim() || 'Confirmed during review.' }];
  });
}

const asProfile = (v: unknown): WebsiteProfile | null => (v && typeof v === 'object' && (v as { version?: unknown }).version === 1 ? (v as WebsiteProfile) : null);

export interface GrowthReportServiceDeps {
  pool: Pool;
  branding: BrandingConfig;
  logger?: Logger;
  profileRival?: RivalProfiler;
  render?: (report: GrowthReport, branding: BrandingConfig, assets?: PdfAssets) => Promise<Buffer>;
  /** Logos and map for the PDF. Optional: without it the PDF uses letter tiles and no map. */
  pdfAssets?: PdfAssetFetcher;
  now?: () => Date;
}

export type PublicGrowthState = { status: 'preparing' } | { status: 'ready'; pdfReady: boolean; bookingUrl: string; report: PublicGrowthReport };

export interface GrowthReportService {
  generate(auditId: string, opts?: { force?: boolean; /** A later attempt of the same job: finish a failed PDF first. */ retry?: boolean; requestedBy?: string }): Promise<{ outcome: 'created' | 'unchanged' | 'pdf_retried' | 'not_found' | 'expired'; version: number | null }>;
  /** Null when this audit has no growth report (created before this feature, or not migrated). */
  getPublic(auditId: string): Promise<PublicGrowthState | null>;
  getPdf(auditId: string): Promise<{ state: 'ready'; filename: string; buffer: Buffer } | { state: 'preparing' } | { state: 'none' }>;
}

export function createGrowthReportService(deps: GrowthReportServiceDeps): GrowthReportService {
  const { pool } = deps;
  const now = deps.now ?? (() => new Date());
  const render = deps.render ?? renderGrowthPdf;
  const profileRival = deps.profileRival ?? crawlRivalProfile;

  async function loadInputs(audit: GrowthAuditRow): Promise<GrowthInputs> {
    const [rows, rivals] = await Promise.all([findGrowthCheckRows(pool, audit.id), findRivalsByAuditId(pool, audit.id)]);
    const diag = audit.collection_diagnostics ?? {};
    return {
      audit: {
        website: audit.website ?? '',
        submittedAt: audit.created_at,
        noGbp: audit.no_gbp,
        submittedCompany: audit.company,
        businessName: audit.business_name,
        placeId: audit.place_id,
        city: audit.city,
        address: audit.gbp_address,
        phone: audit.gbp_phone,
        googleWebsite: audit.gbp_website,
        rating: audit.gbp_rating === null ? null : Number(audit.gbp_rating),
        reviewCount: audit.gbp_review_count,
        // Kept only when Google itself names an HVAC category. "General Contractor" and the like
        // are Google's API labels, not the category chosen in the Business Profile.
        googleCategory: audit.gbp_primary_type && /hvac|heating|cooling|air[ _-]?condition|furnace/i.test(audit.gbp_primary_type) ? audit.gbp_primary_type : null,
        hasHours: Boolean(audit.gbp_opening_hours),
        rivalsStatus: typeof diag.rivalsStatus === 'string' ? diag.rivalsStatus : null,
        googleCollectedAt: typeof diag.collectedAt === 'string' ? diag.collectedAt : null,
      },
      profile: asProfile(audit.website_profile),
      rows,
      corrections: approvedCorrections(audit),
      rivals: rivals.map((r): RivalFacts => ({ name: r.name, website: r.website ?? null, address: r.address ?? null, rating: r.rating === null ? null : Number(r.rating), reviewCount: r.review_count, profile: null })),
    };
  }

  async function renderAndStore(row: { id: string }, report: GrowthReport): Promise<{ filename: string; buffer: Buffer }> {
    try {
      const assets = deps.pdfAssets ? await deps.pdfAssets(report).catch(() => undefined) : undefined;
      const buffer = await render(report, deps.branding, assets);
      const filename = growthPdfFilename(report.business.name);
      await saveGrowthPdf(pool, row.id, { pdf: buffer, filename, sha256: sha256Bytes(buffer) });
      return { filename, buffer };
    } catch (err) {
      await markGrowthFailed(pool, row.id, 'pdf', err);
      throw err;
    }
  }

  const latestReady = async (auditId: string): Promise<GrowthReportRow | null> => {
    try {
      return await findLatestGrowthReport(pool, auditId, true);
    } catch (err) {
      if (isMissingGrowthTable(err)) return null;
      throw err;
    }
  };

  return {
    async generate(auditId, opts = {}) {
      const audit = await findGrowthAudit(pool, auditId);
      if (!audit) return { outcome: 'not_found', version: null };
      if (!audit.reviewed_snapshot && audit.preview_expires_at && audit.preview_expires_at.getTime() <= now().getTime()) return { outcome: 'expired', version: null };
      const inputs = await loadInputs(audit);
      const hash = inputsHash(inputs);

      const latest = await findLatestGrowthReport(pool, auditId, true);
      const reusable = latest?.report && latest.inputs_hash === hash && (!opts.force || (opts.retry && latest.pdf_status !== 'ready'));
      if (latest?.report && reusable) {
        if (latest.pdf_status === 'ready') return { outcome: 'unchanged', version: latest.version };
        await renderAndStore(latest, latest.report);
        return { outcome: 'pdf_retried', version: latest.version };
      }

      const row = await startGrowthReport(pool, { auditId, inputsHash: hash, requestedBy: opts.requestedBy ?? 'system', force: opts.force === true });
      // Failing this attempt makes the job check again later: if the other worker finished, it
      // finds an unchanged report; if that worker died, it generates the report itself.
      if (!row) throw new Error('Another worker is generating this growth report');
      let report: GrowthReport;
      try {
        const rivals = await Promise.all(
          inputs.rivals.map(async (r) => ({ ...r, profile: r.website ? await profileRival(r.website).catch(() => null) : null })),
        );
        report = buildGrowthReport({ ...inputs, rivals }, now());
        await saveGrowthContent(pool, row.id, report);
      } catch (err) {
        await markGrowthFailed(pool, row.id, 'content', err);
        throw err;
      }
      await renderAndStore(row, report);
      deps.logger?.info('growth report ready', { auditId, version: row.version, completed: report.scores.overall.completed, applicable: report.scores.overall.applicable, competitors: report.competitors.competitors.length });
      return { outcome: 'created', version: row.version };
    },

    async getPublic(auditId) {
      const row = await latestReady(auditId);
      if (row?.report) return { status: 'ready', pdfReady: row.pdf_status === 'ready', bookingUrl: deps.branding.bookingUrl, report: toPublicGrowth(row.report) };
      return (await isGrowthJobActive(pool, auditId)) ? { status: 'preparing' } : null;
    },

    async getPdf(auditId) {
      const row = await latestReady(auditId);
      if (row?.report) {
        const stored = row.pdf_status === 'ready' ? await findGrowthPdf(pool, row.id) : null;
        if (stored) return { state: 'ready', filename: stored.filename, buffer: stored.pdf };
        return { state: 'ready', ...(await renderAndStore(row, row.report)) };
      }
      return (await isGrowthJobActive(pool, auditId)) ? { state: 'preparing' } : { state: 'none' };
    },
  };
}
