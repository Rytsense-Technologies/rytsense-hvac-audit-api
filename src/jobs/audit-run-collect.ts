/**
 * `audit.collect` for an audit run. The Google listing was read when the run was created, so this
 * job works from the stored listing: it waits for the Maps grid (its top businesses are the
 * rivals), falls back to a local rival search when there is no grid, asks the AI assistants, and
 * scores the Google and AI checks.
 */
import { computeAiScore, aggregateAiAnswers } from '../hvac-audit/scoring';
import { findRunJobs } from '../repositories/audit-run.repository';
import type { AuditCollectRow } from '../repositories/audit.repository';
import { findRivalsByAuditId, type RivalInput } from '../repositories/rivals.repository';
import type { VerifiedPlaceDetails } from '../services/places.service';
import { RIVAL_CATEGORY_QUERY, buildGbpAndAiCheckResults, completeEnrichmentTransaction, runAiChecks, type AuditCollectDeps } from './audit-collect.handler';
import { JOB_TYPES, enqueueJob, type Job } from './queue';
import type { JobContext } from './worker';

const WAIT_SECONDS = 5;
/** About five minutes: longer than the grid's own retries. */
export const MAX_GRID_WAITS = 60;

export function storedListing(audit: AuditCollectRow): VerifiedPlaceDetails {
  return {
    placeId: audit.place_id ?? '',
    businessName: audit.business_name ?? audit.submitted_name ?? null,
    formattedAddress: audit.gbp_address ?? null,
    city: audit.city ?? audit.submitted_city ?? null,
    zip: audit.zip,
    neighborhood: audit.neighborhood,
    rating: audit.gbp_rating == null ? null : Number(audit.gbp_rating),
    reviewCount: audit.gbp_review_count ?? null,
    websiteUri: audit.gbp_website ?? null,
    phone: audit.gbp_phone ?? null,
    ...(audit.gbp_primary_type ? { primaryType: audit.gbp_primary_type } : {}),
    types: audit.gbp_types ?? [],
    location: audit.gbp_location ?? null,
  };
}

export async function collectAuditRun(job: Job, { pool, logger }: JobContext, deps: AuditCollectDeps, audit: AuditCollectRow): Promise<void> {
  const auditId = audit.id;
  const waits = typeof job.payload.waits === 'number' ? job.payload.waits : 0;
  const grid = (await findRunJobs(pool, auditId)).find((j) => j.type === JOB_TYPES.auditGrid);
  if (waits < MAX_GRID_WAITS && (grid?.status === 'queued' || grid?.status === 'running')) {
    await enqueueJob(pool, {
      type: JOB_TYPES.auditCollect,
      auditId,
      payload: { ...job.payload, auditId, waits: waits + 1 },
      dedupeKey: `${JOB_TYPES.auditCollect}:${auditId}:wait:${waits + 1}`,
      runAt: new Date(Date.now() + WAIT_SECONDS * 1000),
      maxAttempts: job.max_attempts,
      priority: RUN_COLLECT_PRIORITY,
    });
    return;
  }

  const details = storedListing(audit);
  let rivals: RivalInput[] = (await findRivalsByAuditId(pool, auditId)).map((r) => ({
    rank: r.rank as 1 | 2 | 3,
    name: r.name,
    placeId: r.place_id,
    reviewCount: r.review_count,
    rating: r.rating === null ? null : Number(r.rating),
    website: r.website,
    address: r.address,
    primaryType: r.primary_type,
    location: r.location ?? null,
  }));
  let rivalsStatus = rivals.length ? 'completed' : 'not_configured';
  let searched: RivalInput[] | undefined;

  if (!rivals.length && details.placeId && details.city && deps.placesService.searchLocalRivals) {
    const res = await deps.placesService.searchLocalRivals({
      city: details.city,
      zip: details.zip,
      excludePlaceId: details.placeId,
      location: details.location ?? null,
      categoryQuery: RIVAL_CATEGORY_QUERY,
      ownName: details.businessName,
      ownAddress: details.formattedAddress,
      ownWebsite: details.websiteUri ?? audit.website,
    });
    // A visitor is watching this run, so it gets one quick retry, and none when Google's quota is used up.
    // The report then says the rivals were not checked.
    if (res.status === 'transient_error' && res.reason !== 'rate_limited' && job.attempts < Math.min(2, job.max_attempts)) throw new Error(`Rival discovery transient error (${res.reason}): ${res.detail}`);
    if (res.status === 'ok') {
      searched = res.rivals.map((r) => ({ rank: r.rank, name: r.name, placeId: r.placeId, reviewCount: r.reviewCount, rating: r.rating, mapPosition: r.mapPosition, website: r.websiteUri, address: r.formattedAddress, primaryType: r.primaryType ?? null }));
      rivals = searched;
      rivalsStatus = rivals.length ? 'completed' : 'no_results_found';
    } else if (res.status !== 'api_key_missing') {
      rivalsStatus = 'failed';
      logger.warn('rival search failed; the audit goes on without rivals', { auditId, reason: 'reason' in res ? res.reason : res.status });
    }
  }

  const { aiAnswers, aiStatus, aiEngines } = await runAiChecks(deps.aiVisibilityService, { auditId, details, rivals, logger });
  const checkResults = buildGbpAndAiCheckResults({ details, rivals, aiAnswers, catalogueVersion: audit.catalogue_version });

  await completeEnrichmentTransaction(pool, {
    auditId,
    leadId: audit.lead_id,
    catalogueVersion: audit.catalogue_version,
    actor: 'worker:audit.collect:run',
    enrichment: {
      collectionDiagnostics: {
        ...(audit.collection_diagnostics ?? {}),
        rivalsStatus,
        aiStatus,
        aiEngines,
        aiScore: aiAnswers.length
          ? (computeAiScore(
              aggregateAiAnswers(aiAnswers.map((a) => ({ named: a.named, position: a.position, accurate: Boolean(a.accurate), rival1_named: a.rival1Named, rival2_named: a.rival2Named, rival3_named: a.rival3Named }))),
            )?.ai_score ?? null)
          : null,
      },
    },
    ...(searched ? { rivals: searched } : {}),
    aiAnswers,
    checkResults,
  });
  logger.info('audit.collect finished an audit run', { auditId, rivals: rivals.length, aiAnswers: aiAnswers.length, checks: checkResults.length });
}

/** Above the sheet mirror, below the grid and the website check. */
export const RUN_COLLECT_PRIORITY = 8;
