/**
 * `audit.website` job handler: the instant preview report.
 *
 *   crawl the submitted website (safe fetch, small page budget, robots.txt obeyed)
 *   and, in parallel, the PageSpeed mobile score for F21 (optional; Not checked on failure)
 *   -> measure the catalogue checks the page HTML can show (website-audit/checks.ts)
 *   -> score with the Milestone 1 engine (unmeasured checks stay Not checked)
 *   -> save check_results + the frozen public snapshot in one transaction.
 *
 * Does not change the audit status (audit.collect and reviewers own that flow) and never
 * overwrites a check a reviewer, the owner or an AI run has already filled in.
 *
 * The snapshot carries no business name: Google Places data (audits.business_name) and the
 * company the lead typed are never copied into the public report.
 *
 * Failure: when the last attempt fails (or a permanent error occurs) the preview is marked
 * failed here; report.service also derives "failed" from the job row, which covers a worker
 * that died mid-job (releaseStaleJobs marks the exhausted job failed).
 */
import { withTransaction } from '../db/pool';
import { loadCatalogue, loadReportRules, scoreAudit, type Catalogue, type CheckInput, type ReportRules } from '../hvac-audit/scoring';
import { upsertCheckResults, type PersistableCheckResult } from '../repositories/check-results.repository';
import { findForCollectionById, saveWebsiteProfile } from '../repositories/audit.repository';
import { findPreviewByAuditId, markPreviewFailed, markPreviewReady } from '../repositories/report.repository';
import {
  buildDefaultPlatformVisibility,
  type AiReadinessReport,
  type AiReadinessService,
} from '../services/ai-readiness.service';
import type { FullPageSpeedReport, PageSpeedResult, PageSpeedService } from '../services/pagespeed.service';
import { buildSnapshot } from '../services/report-snapshot';
import { measureWebsite, type MeasuredCheck } from '../services/website-audit/checks';
import { crawlWebsite } from '../services/website-audit/crawler';
import { isMobileViewport } from '../services/website-audit/analyze';
import { buildWebsiteProfile, coverageChecks } from '../services/website-audit/profile';
import { PermanentJobError, type JobHandler } from './worker';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HUMAN_SOURCES = ['reviewer', 'owner', 'ai_run'];

export interface AuditWebsiteDeps {
  pageSpeed: PageSpeedService;
  aiReadiness?: AiReadinessService;
  crawl?: typeof crawlWebsite;
  catalogue?: Catalogue;
  rules?: ReportRules;
  now?: () => Date;
}

export function createAuditWebsiteHandler(deps: AuditWebsiteDeps): JobHandler {
  const catalogue = deps.catalogue ?? loadCatalogue();
  const rules = deps.rules ?? loadReportRules();
  const crawl = deps.crawl ?? crawlWebsite;
  const now = deps.now ?? (() => new Date());

  const run: JobHandler = async (job, { pool, logger }) => {
    const auditId = job.audit_id ?? (typeof job.payload.auditId === 'string' ? job.payload.auditId : null);
    if (!auditId || !UUID_RE.test(auditId)) throw new PermanentJobError('invalid_job_payload', 'Job is missing a valid auditId');

    const audit = await findForCollectionById(pool, auditId);
    if (!audit) throw new PermanentJobError('audit_not_found', `Audit ${auditId} does not exist`);

    const preview = await findPreviewByAuditId(pool, auditId);
    if (!preview || preview.kind !== 'instant_preview' || preview.preview_status === 'ready') {
      logger.info('audit.website skipped: no pending instant preview', { auditId, outcome: 'skipped' });
      return;
    }
    const website = audit.website;
    if (!website) {
      logger.info('audit.website skipped: the business has no website', { auditId, outcome: 'skipped' });
      return;
    }
    if (audit.catalogue_version !== catalogue.version) {
      await markPreviewFailed(pool, auditId);
      throw new PermanentJobError('catalogue_mismatch', `Audit uses catalogue ${audit.catalogue_version}, worker has ${catalogue.version}`);
    }

    const started = Date.now();
    // PageSpeed (Google fetches the page, not us) runs while we crawl. Its score is used only
    // when our own crawl reached the homepage, so a blocked or off-site address stays unscored.
    const [crawled, psiOutcome] = await Promise.all([
      crawl(website),
      deps.pageSpeed.runFullAudit
        ? deps.pageSpeed.runFullAudit(website)
        : deps.pageSpeed.mobilePerformance(website),
    ]);
    let fullPsi: FullPageSpeedReport | null = null;
    let psi: PageSpeedResult | null = null;
    if (psiOutcome && 'mobile' in psiOutcome) {
      fullPsi = psiOutcome;
      if (psiOutcome.mobile.status === 'ok' && psiOutcome.mobile.scores.performance !== null) {
        psi = { performance: psiOutcome.mobile.scores.performance, fetchedAt: psiOutcome.mobile.fetchedAt };
      }
    } else if (psiOutcome) {
      psi = psiOutcome;
    }
    const measurement = measureWebsite(crawled, {
      gbpPrimaryType: audit.gbp_primary_type,
    });
    let aiReadiness: AiReadinessReport | null = null;
    if (deps.aiReadiness) {
      try {
        aiReadiness = await deps.aiReadiness.analyze(crawled, {
          businessName: audit.business_name,
          city: audit.city,
          businessCategory: measurement.businessCategory,
        });
      } catch (err) {
        logger.warn('aiReadiness analysis failed; continuing primary SEO audit', {
          auditId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const measured: Record<string, MeasuredCheck> = { ...measurement.values };

    // Services and service areas with their own page, as a share (the catalogue's own rule).
    const profile = buildWebsiteProfile(crawled, { collectedAt: now(), gbpPrimaryType: audit.gbp_primary_type ?? null, city: audit.city });
    if (profile.readable && (measurement.businessCategory === 'hvac' || measurement.businessCategory === 'home_services')) {
      for (const [id, check] of Object.entries(coverageChecks(profile))) {
        if (check) measured[id] = check;
        else delete measured[id];
      }
    }

    if (crawled.homepageUrl && psi) {
      measured.F21 = { input: psi.performance, finding: `Mobile speed score: ${psi.performance}/100.`, evidence: { source: 'PageSpeed Insights', fetchedAt: psi.fetchedAt } };
      const home = crawled.pages[0];
      const viewportOk = Boolean(home && isMobileViewport(home.viewport));
      const c12Input = psi.performance >= 75 && viewportOk ? 'Pass' : psi.performance >= 45 && viewportOk ? 'Partial' : 'Fail';
      measured.C12 = {
        input: c12Input,
        finding: `Mobile speed ${psi.performance}/100 with ${viewportOk ? 'responsive viewport configured' : home?.viewport ? 'a viewport setting that does not fit the page to phone screens' : 'no mobile viewport tag'}.`,
        evidence: { source: 'PageSpeed Insights + crawl', mobileSpeed: psi.performance, viewportOk, fetchedAt: psi.fetchedAt },
      };
    }

    const values: Record<string, CheckInput> = {};
    for (const [id, m] of Object.entries(measured)) values[id] = m.input;
    const score = scoreAudit({ values }, catalogue, rules);

    const generatedAt = now();
    const websiteUrl = crawled.homepageUrl ?? website;
    const hasGbpFields = Boolean(audit.place_id || audit.business_name || audit.gbp_address || audit.gbp_phone || audit.gbp_rating != null);
    const snapshot = buildSnapshot({
      score,
      catalogue,
      measured,
      technical: measurement.technical,
      notices: measurement.notices,
      website: websiteUrl,
      businessCategory: measurement.businessCategory,
      ...(crawled.homepageUrl && fullPsi ? { pageSpeed: fullPsi } : {}),
      ...(aiReadiness ? { aiReadiness } : {}),
      aiPlatformVisibility: buildDefaultPlatformVisibility(),
      ...(hasGbpFields
        ? {
            business: {
              website: audit.gbp_website ?? websiteUrl,
              name: audit.business_name ?? null,
              address: audit.gbp_address ?? null,
              phone: audit.gbp_phone ?? null,
              rating: audit.gbp_rating != null ? Number(audit.gbp_rating) : null,
              reviewCount: audit.gbp_review_count ?? null,
              primaryType: audit.gbp_primary_type ?? null,
              openingHours: audit.gbp_opening_hours ?? null,
              placeId: audit.place_id ?? null,
            },
          }
        : {}),
      generatedAt,
      expiresAt: preview.expires_at ?? generatedAt,
    });

    await withTransaction(pool, async (client) => {
      const { rows } = await client.query<{ check_id: string }>(
        'SELECT check_id FROM check_results WHERE audit_id = $1 AND source = ANY($2::text[])',
        [auditId, HUMAN_SOURCES],
      );
      const humanEdited = new Set(rows.map((r) => r.check_id));
      const items: PersistableCheckResult[] = score.checks
        .filter((r) => r.status !== 'Not checked' && !humanEdited.has(r.id))
        .map((r) => ({
          result: r,
          source: r.id === 'F21' || r.id === 'C12' ? 'api' : 'crawler',
          evidence: { note: measured[r.id]?.finding ?? '', ...(measured[r.id]?.evidence ?? {}) },
          updatedBy: 'worker:audit.website',
        }));
      await upsertCheckResults(client, auditId, audit.catalogue_version, items);
      await markPreviewReady(client, auditId, score, snapshot);
    });

    // Kept for the growth report. The instant report does not depend on it.
    await saveWebsiteProfile(pool, auditId, profile).catch((err: unknown) => logger.warn('website profile not saved', { auditId, err }));

    logger.info('audit.website preview ready', {
      auditId,
      outcome: crawled.homepageFailure ? `homepage_${crawled.homepageFailure.kind}` : 'measured',
      pages: crawled.pages.length,
      ...(crawled.robotsError ? { robotsError: crawled.robotsError } : {}),
      measuredChecks: Object.keys(measured).length,
      found: score.found.score,
      catch: score.catch.score,
      ms: Date.now() - started,
    });
  };

  return async (job, ctx) => {
    try {
      await run(job, ctx);
    } catch (err) {
      // Out of attempts (or nothing a retry can fix): the lead's page must stop waiting.
      const lastAttempt = err instanceof PermanentJobError || job.attempts >= job.max_attempts;
      const auditId = job.audit_id ?? (typeof job.payload.auditId === 'string' ? job.payload.auditId : null);
      if (lastAttempt && auditId && UUID_RE.test(auditId)) {
        await markPreviewFailed(ctx.pool, auditId).catch((markErr: unknown) => ctx.logger.error('could not mark preview failed', { auditId, err: markErr }));
      }
      throw err;
    }
  };
}
