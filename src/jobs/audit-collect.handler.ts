/**
 * `audit.collect` job handler (M3.1: Google Business Profile Enrichment).
 *
 * Resolves the submitted GBP URL safely, extracts a reliable Google Place ID,
 * retrieves verified business details from Google Places API (New) when configured,
 * and persists verified fields into `leads` and `audits`.
 *
 * Terminal / already-processed audits (`in_review`, `approved`, `sent`) are skipped
 * without calling external services or mutating data. All status transitions use
 * compare-and-set updates inside a transaction, checking the boolean result and
 * re-reading status on conflict to prevent partial updates.
 */
import type { Pool } from 'pg';

import { withTransaction } from '../db/pool';
import { aggregateAiAnswers, computeAiScore, loadCatalogue, loadReportRules, scoreCheck, type AuditInputs } from '../hvac-audit/scoring';
import { findForCollectionById, updateAuditEnrichment, updateStatus, type AuditEnrichmentUpdate } from '../repositories/audit.repository';
import { upsertAiAnswers, type AiAnswerInput } from '../repositories/ai-answers.repository';
import { upsertCheckResults, type PersistableCheckResult } from '../repositories/check-results.repository';
import { updateLeadEnrichment } from '../repositories/lead.repository';
import { upsertRivals, type RivalInput } from '../repositories/rivals.repository';
import { findReusableAiAnswers, reserveDailyAiVisibilityRun } from '../repositories/ai-visibility-runs.repository';
import type { AiRunContext, AiVisibilityService } from '../services/ai-visibility.service';
import type { GbpResolver } from '../services/gbp-resolver.service';
import type { PlacesService, VerifiedPlaceDetails } from '../services/places.service';
import type { AuditStatus } from '../types/audit';
import type { Logger } from '../utils/logger';
import type { Job } from './queue';
import { PermanentJobError, type JobHandler } from './worker';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SKIPPABLE_STATUSES = new Set<AuditStatus>(['in_review', 'approved', 'sent']);
const HUMAN_SOURCES = ['reviewer', 'owner'];

export interface AuditCollectDeps {
  gbpResolver: GbpResolver;
  placesService: PlacesService;
  aiVisibilityService?: AiVisibilityService;
  /** Spend controls for AI visibility. Defaults to DEFAULT_AI_SPEND_LIMITS. */
  aiSpend?: AiSpendLimits;
}

export interface AiSpendLimits {
  /** Audits per UTC day allowed to make paid AI visibility calls (AI_VISIBILITY_DAILY_LIMIT). */
  dailyLimit: number;
  /** Stored answers for the same audit or Google place younger than this are reused (AI_VISIBILITY_REUSE_DAYS). */
  reuseDays: number;
}

export const DEFAULT_AI_SPEND_LIMITS: AiSpendLimits = { dailyLimit: 200, reuseDays: 7 };

type AiProvider = 'openai' | 'gemini' | 'perplexity';
type AiRunStatus = 'completed' | 'partial' | 'failed' | 'not_configured' | 'not_collected';

interface AiVisibilityOutcome {
  answers: AiAnswerInput[];
  status: AiRunStatus;
  engines: Array<{
    provider: AiProvider;
    status: 'completed' | 'partial' | 'failed' | 'not_configured';
    promptsAttempted: number;
    answersCollected: number;
    error?: string;
  }>;
  /** Set when the daily budget stopped new paid calls; shown to the reviewer in diagnostics. */
  budget?: { status: 'daily_limit_reached'; limit: number; reusedAnswers: number };
}

const NO_AI_VISIBILITY: AiVisibilityOutcome = { answers: [], status: 'not_collected', engines: [] };

const toProvider = (e: string): AiProvider => (e === 'ChatGPT' ? 'openai' : e === 'Gemini' ? 'gemini' : 'perplexity');

/**
 * Run AI visibility with its spend controls:
 *   - answers stored in the last `reuseDays` for this audit or the same Google place are scored
 *     again instead of asking the engines (so a retry does not repeat calls that succeeded);
 *   - the first new paid call takes a slot of the daily budget; past the limit, only reused
 *     answers count and the audit still goes on to manual review, with the reason recorded;
 *   - answers are stored as soon as the run ends, before the rest of the job can fail.
 */
async function collectAiVisibility(
  pool: Pool,
  service: AiVisibilityService,
  limits: AiSpendLimits,
  params: { auditId: string; placeId: string; ctx: AiRunContext; logger: Logger },
): Promise<AiVisibilityOutcome> {
  const { auditId, logger } = params;
  const reusableAnswers = await findReusableAiAnswers(pool, { auditId, placeId: params.placeId, withinDays: limits.reuseDays });
  const aiRes = await service.runVisibilityChecks(params.ctx, {
    reusableAnswers,
    reservePaidCalls: async () => {
      const decision = await reserveDailyAiVisibilityRun(pool, auditId, limits.dailyLimit);
      if (!decision.allowed) logger.warn('AI visibility daily budget reached; skipping new paid calls', { auditId, used: decision.used, limit: decision.limit });
      return decision.allowed;
    },
  });

  if (aiRes.answers.length > 0) {
    await withTransaction(pool, (client) => upsertAiAnswers(client, auditId, aiRes.answers));
  }
  const budget = aiRes.paidCallsSkipped ? { status: 'daily_limit_reached' as const, limit: limits.dailyLimit, reusedAnswers: aiRes.reusedAnswers } : undefined;
  if (budget && aiRes.answers.length === 0) {
    return { ...NO_AI_VISIBILITY, budget };
  }

  const engines: AiVisibilityOutcome['engines'] = aiRes.engineStatuses.map((es) => ({
    provider: toProvider(es.engine),
    status:
      es.status === 'not_configured'
        ? 'not_configured'
        : es.status === 'error'
          ? 'failed'
          : es.answersCollected < es.promptsAttempted
            ? 'partial'
            : 'completed',
    promptsAttempted: es.promptsAttempted,
    answersCollected: es.answersCollected,
    ...(es.error ? { error: es.error } : {}),
  }));

  const configured = engines.filter((e) => e.status !== 'not_configured');
  const status: AiRunStatus =
    configured.length === 0
      ? 'not_configured'
      : configured.every((e) => e.status === 'completed')
        ? 'completed'
        : configured.some((e) => e.answersCollected > 0)
          ? 'partial'
          : 'failed';

  logger.info('ai visibility run finished', {
    auditId,
    aiStatus: status,
    answersCollected: aiRes.answers.length,
    reusedAnswers: aiRes.reusedAnswers,
    paidCallsSkipped: aiRes.paidCallsSkipped,
    engines: engines.map((e) => ({ provider: e.provider, status: e.status, collected: e.answersCollected })),
  });
  return { answers: aiRes.answers, status, engines, ...(budget ? { budget } : {}) };
}

function extractAuditId(job: { audit_id: string | null; payload: Record<string, unknown> }): string | null {
  const candidate = job.audit_id ?? (typeof job.payload.auditId === 'string' ? job.payload.auditId : null);
  if (!candidate || !UUID_RE.test(candidate)) return null;
  return candidate;
}

/** An HVAC category as Google reports it ("air_conditioning_contractor", "HVAC contractor", ...). */
const HVAC_GOOGLE_TYPE = /hvac|heating|cooling|air[ _-]?condition|furnace/i;

/**
 * This is an HVAC audit: competitors are always searched as HVAC contractors. The query is never
 * guessed from the business name, Google category or web address: names such as "Thermo Pros" or
 * "AirTech Services" led to searches for general contractors or software companies.
 */
export const RIVAL_CATEGORY_QUERY = 'HVAC contractor';

/**
 * Prompt set for the AI visibility check. Only Google's own category can mark a business as a
 * software company; words in the name such as "Tech" or "Cloud" never do.
 */
export function aiBusinessCategory(details: Pick<VerifiedPlaceDetails, 'primaryType' | 'types'>): 'hvac' | 'software_it' {
  const google = [details.primaryType ?? '', ...(details.types ?? [])].join(' ');
  if (HVAC_GOOGLE_TYPE.test(google)) return 'hvac';
  return /software|it_service|computer_support|web_design/i.test(google) ? 'software_it' : 'hvac';
}

async function setAuditActor(client: { query: Pool['query'] }, actor: string): Promise<void> {
  await client.query("SELECT set_config('app.actor', $1, true)", [actor]);
}

async function claimCollectingStatus(pool: Pool, auditId: string): Promise<'proceed' | 'skip'> {
  return withTransaction(pool, async (client) => {
    await setAuditActor(client, 'worker:audit.collect:started');
    const transitioned = await updateStatus(client, auditId, 'new', 'collecting');
    if (transitioned) return 'proceed';

    const latest = await findForCollectionById(client, auditId);
    if (!latest) {
      throw new PermanentJobError('audit_not_found', `Audit ${auditId} no longer exists`);
    }
    if (SKIPPABLE_STATUSES.has(latest.status)) {
      return 'skip';
    }
    throw new Error(`Concurrent status transition while starting collection (current status: ${latest.status})`);
  });
}

/** Exported for unit tests. */
export function buildGbpAndAiCheckResults(params: {
  details: VerifiedPlaceDetails;
  rivals: RivalInput[];
  aiAnswers: AiAnswerInput[];
  catalogueVersion: string;
}): PersistableCheckResult[] {
  const catalogue = loadCatalogue();
  if (catalogue.version !== params.catalogueVersion) return [];
  const rules = loadReportRules();
  const byId = new Map(catalogue.checks.map((c) => [c.id, c]));

  const inputs: AuditInputs = {
    values: {},
    ...(params.details.reviewCount !== undefined ? { own_review_count: params.details.reviewCount } : {}),
    ...(params.details.rating !== undefined ? { own_rating: params.details.rating } : {}),
    ...(params.rivals.length ? { rival_review_counts: params.rivals.map((r) => r.reviewCount).filter((n): n is number => typeof n === 'number') } : {}),
  };

  const out: PersistableCheckResult[] = [];
  const pushScored = (
    id: string,
    source: PersistableCheckResult['source'],
    note: string,
    evidence: Record<string, unknown>,
  ) => {
    const check = byId.get(id);
    if (!check) return;
    const result = scoreCheck(check, inputs, rules);
    if (result.status === 'Not checked') return;
    out.push({ result, source, evidence: { note, ...evidence }, updatedBy: 'worker:audit.collect' });
  };

  if (params.details.rating !== undefined && params.details.rating !== null) {
    pushScored('F09', 'api', `Google rating: ${params.details.rating}/5`, { rating: params.details.rating });
  }

  if (params.details.primaryType || (params.details.types && params.details.types.length)) {
    const types = params.details.types ?? [];
    const primary = params.details.primaryType ?? types[0] ?? '';
    const joined = [primary, ...types].join(' ');
    const isSoftwareOrPro = /software|technology|it_service|consultant|agency|corporate_office/i.test(joined);
    const related = types.filter((t) => t.replace(/_/g, ' ').toLowerCase() !== primary.replace(/_/g, ' ').toLowerCase() && /contractor|plumber|electrician|repair|heating|cooling|air_condition|hvac/i.test(t));
    let note = `Main Google category: ${primary || 'unknown'}.`;
    if (HVAC_GOOGLE_TYPE.test(primary)) {
      // "Pass = primary 'HVAC contractor' + relevant secondaries." Google's API does not list
      // every secondary category, so "right primary only" is never claimed: it stays Not checked.
      if (related.length) inputs.values.F02 = 'Pass';
      note = `Your main Google category is "${primary}".`;
    } else if (isSoftwareOrPro && Boolean(params.details.primaryType) && types.length > 1) {
      // Not an HVAC business (the API also accepts other industries): unchanged behaviour.
      inputs.values.F02 = 'Pass';
    }
    // Otherwise F02 stays Not checked. Google's Places API has no HVAC place type: HVAC companies
    // come back as "General Contractor", "Plumber" or "Service", whatever category the owner chose
    // in the Business Profile. The API cannot show the profile's real category, so it is never
    // marked wrong or partial; a reviewer with access to the profile can record it.
    pushScored('F02', 'api', note, {
      primaryType: params.details.primaryType ?? null,
      types,
    });
  }

  // F04 needs the profile description, holiday hours and attributes. Google's API returns only
  // the opening hours, which is not enough to score the check, so it stays Not checked. The
  // hours themselves are stored on the audit and shown as an unscored observation.

  if (params.rivals.length && params.details.reviewCount !== undefined && params.details.reviewCount !== null) {
    pushScored('F08', 'api', `Own reviews (${params.details.reviewCount}) vs ${params.rivals.length} local rivals.`, {
      ownReviews: params.details.reviewCount,
      rivalReviews: params.rivals.map((r) => r.reviewCount),
    });
  }

  if (params.aiAnswers.length) {
    const agg = aggregateAiAnswers(
      params.aiAnswers.map((a) => ({
        named: a.named,
        position: a.position,
        accurate: Boolean(a.accurate),
        rival1_named: a.rival1Named,
        rival2_named: a.rival2Named,
        rival3_named: a.rival3Named,
      })),
    );
    const aiScore = computeAiScore(agg);
    if (aiScore) {
      inputs.values.F29 = aiScore.ai_score;
      pushScored('F29', 'ai_run', `AI visibility score: ${aiScore.ai_score}/100 (${agg.named}/${agg.answers} answers named business).`, {
        aiScore,
        answers: agg.answers,
        named: agg.named,
      });
    }
  }

  return out;
}

async function completeEnrichmentTransaction(
  pool: Pool,
  params: {
    auditId: string;
    leadId: string;
    catalogueVersion?: string;
    actor: string;
    allowInReview?: boolean;
    enrichment?: AuditEnrichmentUpdate;
    rivals?: RivalInput[];
    aiAnswers?: AiAnswerInput[];
    checkResults?: PersistableCheckResult[];
  },
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await setAuditActor(client, params.actor);
    if (params.allowInReview) {
      const latest = await findForCollectionById(client, params.auditId);
      if (!latest || latest.status !== 'in_review') {
        throw new PermanentJobError(
          'concurrent_status_change',
          `Audit ${params.auditId} status is ${latest?.status ?? 'missing'}; cannot re-enrich`,
        );
      }
    } else {
      const transitioned = await updateStatus(client, params.auditId, 'collecting', 'in_review');
      if (!transitioned) {
        const latest = await findForCollectionById(client, params.auditId);
        throw new PermanentJobError(
          'concurrent_status_change',
          `Audit ${params.auditId} status changed concurrently to ${latest?.status ?? 'missing'}; aborting enrichment update`,
        );
      }
    }

    if (params.enrichment) {
      await updateAuditEnrichment(client, params.auditId, params.enrichment);
      await updateLeadEnrichment(client, params.leadId, {
        placeId: params.enrichment.placeId ?? null,
        company: params.enrichment.businessName ?? null,
      });
    }

    if (params.rivals && params.rivals.length > 0) {
      await upsertRivals(client, params.auditId, params.rivals);
    }

    if (params.aiAnswers && params.aiAnswers.length > 0) {
      await upsertAiAnswers(client, params.auditId, params.aiAnswers);
    }

    if (params.checkResults && params.checkResults.length > 0 && params.catalogueVersion) {
      const { rows } = await client.query<{ check_id: string }>(
        'SELECT check_id FROM check_results WHERE audit_id = $1 AND source = ANY($2::text[])',
        [params.auditId, HUMAN_SOURCES],
      );
      const humanEdited = new Set(rows.map((r) => r.check_id));
      const filtered = params.checkResults.filter((item) => !humanEdited.has(item.result.id));
      if (filtered.length > 0) {
        await upsertCheckResults(client, params.auditId, params.catalogueVersion, filtered);
      }
    }
  });
}

export function createAuditCollectHandler(deps: AuditCollectDeps): JobHandler {
  const collect: JobHandler = async (job, { pool, logger }) => {
    const auditId = extractAuditId(job);
    if (!auditId) {
      logger.warn('audit.collect rejected invalid job payload', { jobId: job.id });
      throw new PermanentJobError('invalid_job_payload', 'Job is missing a valid auditId');
    }

    const audit = await findForCollectionById(pool, auditId);
    if (!audit) {
      logger.warn('audit.collect audit not found', { auditId });
      throw new PermanentJobError('audit_not_found', `Audit ${auditId} does not exist`);
    }

    const forceReenrich = job.payload.force === true;
    if (audit.status === 'approved' || audit.status === 'sent') {
      logger.info('audit.collect skipped terminal audit', {
        auditId,
        status: audit.status,
        outcome: 'skipped',
      });
      return;
    }
    if (audit.status === 'in_review' && !forceReenrich) {
      logger.info('audit.collect skipped already-processed audit', {
        auditId,
        status: audit.status,
        outcome: 'skipped',
      });
      return;
    }
    const allowInReview = audit.status === 'in_review' && forceReenrich;

    if (audit.status === 'new') {
      const decision = await claimCollectingStatus(pool, auditId);
      if (decision === 'skip') {
        logger.info('audit.collect skipped after concurrent status change', { auditId, outcome: 'skipped' });
        return;
      }
    }

    const resolution = await deps.gbpResolver.resolve(audit.gbp_link);
    if (resolution.status === 'transient_error') {
      logger.warn('GBP resolution hit transient error; will retry', { auditId, reason: resolution.reason });
      throw new Error(`GBP resolution transient error (${resolution.reason}): ${resolution.detail}`);
    }

    if (resolution.status === 'manual_review') {
      await completeEnrichmentTransaction(pool, {
        auditId,
        leadId: audit.lead_id,
        allowInReview,
        actor: `worker:audit.collect:manual_review:${resolution.reason}`,
      });
      logger.info('audit.collect routed to manual review after GBP resolution', {
        auditId,
        outcome: 'manual_review',
        reason: resolution.reason,
      });
      throw new PermanentJobError(`manual_review:${resolution.reason}`, resolution.detail);
    }

    let resolvedPlaceId: string;
    if (resolution.status === 'needs_places_lookup') {
      if (!deps.placesService.resolvePlaceIdFromHints) {
        await completeEnrichmentTransaction(pool, {
          auditId,
          leadId: audit.lead_id,
          allowInReview,
          actor: 'worker:audit.collect:manual_review:place_id_not_found',
        });
        throw new PermanentJobError('manual_review:place_id_not_found', 'Places hint lookup is unavailable');
      }
      const lookup = await deps.placesService.resolvePlaceIdFromHints(resolution.hints);
      if (lookup.status === 'transient_error') {
        logger.warn('Places hint lookup hit transient error; will retry', { auditId, reason: lookup.reason });
        throw new Error(`Places lookup transient error (${lookup.reason}): ${lookup.detail}`);
      }
      if (lookup.status !== 'ok') {
        await completeEnrichmentTransaction(pool, {
          auditId,
          leadId: audit.lead_id,
          allowInReview,
          actor: `worker:audit.collect:manual_review:${lookup.status}`,
        });
        logger.info('audit.collect routed to manual review after Places hint lookup', {
          auditId,
          outcome: 'manual_review',
          reason: lookup.status,
        });
        throw new PermanentJobError(
          `manual_review:${lookup.status}`,
          lookup.status === 'api_key_missing'
            ? 'GOOGLE_PLACES_API_KEY is not configured; cannot resolve Place ID from Maps hints'
            : lookup.detail,
        );
      }
      resolvedPlaceId = lookup.placeId;
    } else {
      resolvedPlaceId = resolution.placeId;
    }

    const placeResult = await deps.placesService.getPlaceDetails(resolvedPlaceId);
    if (placeResult.status === 'transient_error') {
      logger.warn('Places API hit transient error; will retry', {
        auditId,
        placeId: resolvedPlaceId,
        reason: placeResult.reason,
      });
      throw new Error(`Places API transient error (${placeResult.reason}): ${placeResult.detail}`);
    }

    if (placeResult.status === 'api_key_missing') {
      await completeEnrichmentTransaction(pool, {
        auditId,
        leadId: audit.lead_id,
        allowInReview,
        actor: 'worker:audit.collect:manual_review:api_key_missing',
        enrichment: { placeId: resolvedPlaceId },
      });
      logger.info('audit.collect retained Place ID for manual verification (API key missing)', {
        auditId,
        outcome: 'manual_review',
        reason: 'api_key_missing',
        placeId: resolvedPlaceId,
      });
      throw new PermanentJobError('manual_review:api_key_missing', 'GOOGLE_PLACES_API_KEY is not configured; retained Place ID for manual verification');
    }

    if (placeResult.status !== 'ok') {
      const enrichment = placeResult.status !== 'invalid_place_id' ? { placeId: resolvedPlaceId } : undefined;
      await completeEnrichmentTransaction(pool, {
        auditId,
        leadId: audit.lead_id,
        allowInReview,
        actor: `worker:audit.collect:manual_review:${placeResult.status}`,
        ...(enrichment ? { enrichment } : {}),
      });
      logger.info('audit.collect routed to manual review after Places API lookup', {
        auditId,
        outcome: 'manual_review',
        reason: placeResult.status,
      });
      throw new PermanentJobError(`manual_review:${placeResult.status}`, placeResult.detail);
    }

    const { details } = placeResult;
    const rivals: RivalInput[] = [];
    let rivalsStatus: 'completed' | 'no_results_found' | 'not_configured' | 'failed' = 'not_configured';
    let rivalsError: string | undefined;

    if (details.city && deps.placesService.searchLocalRivals) {
      const rivalRes = await deps.placesService.searchLocalRivals({
        city: details.city,
        zip: details.zip,
        excludePlaceId: details.placeId,
        location: details.location ?? null,
        categoryQuery: RIVAL_CATEGORY_QUERY,
        ownName: details.businessName ?? null,
        ownAddress: details.formattedAddress ?? null,
        ownWebsite: details.websiteUri ?? audit.website,
      });
      if (rivalRes.status === 'ok') {
        for (const r of rivalRes.rivals) {
          rivals.push({
            rank: r.rank,
            name: r.name,
            placeId: r.placeId,
            reviewCount: r.reviewCount,
            rating: r.rating,
            mapPosition: r.mapPosition,
            website: r.websiteUri,
            address: r.formattedAddress,
            primaryType: r.primaryType ?? null,
          });
        }
        rivalsStatus = rivals.length > 0 ? 'completed' : 'no_results_found';
      } else if (rivalRes.status === 'api_key_missing') {
        rivalsStatus = 'not_configured';
      } else if (rivalRes.status === 'transient_error' && job.attempts < job.max_attempts) {
        logger.warn('rival discovery hit transient error; will retry', { auditId, reason: rivalRes.reason });
        throw new Error(`Rival discovery transient error (${rivalRes.reason}): ${rivalRes.detail}`);
      } else {
        rivalsStatus = 'failed';
        rivalsError = rivalRes.status === 'transient_error' ? rivalRes.detail : `Rival discovery failed (${rivalRes.status})`;
        logger.warn('rival discovery did not complete', { auditId, status: rivalRes.status });
      }
    }

    const ai = deps.aiVisibilityService && details.businessName && details.city
      ? await collectAiVisibility(pool, deps.aiVisibilityService, deps.aiSpend ?? DEFAULT_AI_SPEND_LIMITS, {
          auditId,
          placeId: details.placeId,
          ctx: {
            businessName: details.businessName,
            city: details.city,
            zip: details.zip,
            neighborhood: details.neighborhood,
            rivalNames: rivals.map((r) => r.name),
            businessCategory: aiBusinessCategory(details),
          },
          logger,
        })
      : NO_AI_VISIBILITY;
    const { answers: aiAnswers, status: aiStatus, engines: aiEngines } = ai;

    const checkResults = buildGbpAndAiCheckResults({
      details,
      rivals,
      aiAnswers,
      catalogueVersion: audit.catalogue_version,
    });

    const collectionDiagnostics: Record<string, unknown> = {
      placesStatus: 'completed',
      collectedAt: new Date().toISOString(),
      rivalsStatus,
      ...(rivalsError ? { rivalsError } : {}),
      aiStatus,
      aiEngines,
      ...(ai.budget ? { aiBudget: ai.budget } : {}),
    };

    await completeEnrichmentTransaction(pool, {
      auditId,
      leadId: audit.lead_id,
      catalogueVersion: audit.catalogue_version,
      allowInReview,
      actor: 'worker:audit.collect:verified',
      enrichment: {
        placeId: details.placeId,
        businessName: details.businessName,
        city: details.city,
        zip: details.zip,
        neighborhood: details.neighborhood,
        gbpAddress: details.formattedAddress ?? null,
        gbpPhone: details.phone ?? null,
        gbpWebsite: details.websiteUri ?? null,
        gbpRating: details.rating ?? null,
        gbpReviewCount: details.reviewCount ?? null,
        gbpPrimaryType: details.primaryType ?? null,
        gbpTypes: details.types ?? null,
        gbpOpeningHours: details.openingHours ?? null,
        gbpLocation: details.location ?? null,
        collectionDiagnostics,
      },
      rivals,
      aiAnswers,
      checkResults,
    });

    logger.info('audit.collect enriched business details', {
      auditId,
      outcome: 'verified',
      placeId: details.placeId,
      hasBusinessName: Boolean(details.businessName),
      hasCity: Boolean(details.city),
      hasZip: Boolean(details.zip),
      hasNeighborhood: Boolean(details.neighborhood),
      rivalsCount: rivals.length,
      aiAnswersCount: aiAnswers.length,
      checkResultsCount: checkResults.length,
    });

    // If instant_preview is already ready, enrich its business, AI visibility, and competitors metadata.
    const aiScore = aiAnswers.length
      ? computeAiScore(
          aggregateAiAnswers(
            aiAnswers.map((a) => ({
              named: a.named,
              position: a.position,
              accurate: Boolean(a.accurate),
              rival1_named: a.rival1Named,
              rival2_named: a.rival2Named,
              rival3_named: a.rival3Named,
            })),
          ),
        )?.ai_score ?? null
      : null;

    await pool
      .query(
        `UPDATE reports
         SET snapshot = jsonb_set(
           jsonb_set(
             jsonb_set(
               snapshot,
               '{business}',
               COALESCE(snapshot->'business', '{}'::jsonb) || $2::jsonb,
               true
             ),
             '{aiVisibility}',
             $3::jsonb,
             true
           ),
           '{competitors}',
           $4::jsonb,
           true
         )
         WHERE audit_id = $1 AND kind = 'instant_preview' AND preview_status = 'ready' AND snapshot IS NOT NULL`,
        [
          auditId,
          JSON.stringify({
            ...(details.businessName ? { name: details.businessName } : {}),
            ...(details.formattedAddress ? { address: details.formattedAddress } : {}),
            ...(details.phone ? { phone: details.phone } : {}),
            ...(details.rating !== undefined ? { rating: details.rating } : {}),
            ...(details.reviewCount !== undefined ? { reviewCount: details.reviewCount } : {}),
            ...(details.primaryType ? { primaryType: details.primaryType } : {}),
            ...(details.openingHours !== undefined ? { openingHours: details.openingHours } : {}),
            placeId: details.placeId,
          }),
          JSON.stringify({
            status: aiStatus,
            score: aiScore,
            providers: aiEngines,
          }),
          JSON.stringify({
            status: rivalsStatus,
            items: rivals.map((r) => ({
              rank: r.rank,
              name: r.name,
              placeId: r.placeId,
              rating: r.rating,
              reviewCount: r.reviewCount,
              mapPosition: r.mapPosition,
            })),
            ...(rivalsError ? { error: rivalsError } : {}),
          }),
        ],
      )
      .catch((err: unknown) => {
        // Non-fatal: the audit is already in review. Logged so a stale instant report is traceable.
        logger.warn('could not patch the instant preview with collected data', { auditId, error: err instanceof Error ? err.message : String(err) });
      });
  };

  return async (job, ctx) => {
    try {
      await collect(job, ctx);
    } catch (err) {
      // Retries left, or the outcome was already decided: let the queue handle it as before.
      if (err instanceof PermanentJobError || job.attempts < job.max_attempts) throw err;
      throw await giveUpToManualReview(job, ctx, 'retries_exhausted', err);
    }
  };
}

/**
 * Called by the worker when releaseStaleJobs gives up an audit.collect job whose worker died
 * on its last attempt. Without this the audit would stay `collecting` with no job left.
 */
export const auditCollectGiveUpHandler: JobHandler = async (job, ctx) => {
  await giveUpToManualReview(job, ctx, 'worker_stopped', new Error(job.last_error ?? 'Worker stopped responding'));
};

/**
 * Last attempt failed: move the audit on to manual review (like the other manual-review
 * paths) with the reason in collection_diagnostics, instead of leaving it `collecting`.
 * Returns the error that marks the job permanently failed.
 */
async function giveUpToManualReview(
  job: Job,
  ctx: { pool: Pool; logger: Logger },
  reason: 'retries_exhausted' | 'worker_stopped',
  err: unknown,
): Promise<unknown> {
  const auditId = extractAuditId(job);
  if (!auditId) return err;
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
  const moved = await moveCollectingAuditToReview(ctx.pool, auditId, `worker:audit.collect:manual_review:${reason}`, {
    collectStatus: reason,
    collectError: message,
    collectAttempts: job.attempts,
  });
  ctx.logger.warn('audit.collect gave up; audit routed to manual review', { auditId, outcome: moved ? 'manual_review' : 'unchanged', reason, attempts: job.attempts });
  return new PermanentJobError(`manual_review:${reason}`, message);
}

/**
 * `new`/`collecting` -> `in_review`, merging `diagnostics` into collection_diagnostics.
 * Returns false (and changes nothing) when the audit has already moved on or is gone.
 */
export async function moveCollectingAuditToReview(pool: Pool, auditId: string, actor: string, diagnostics: Record<string, unknown>): Promise<boolean> {
  return withTransaction(pool, async (client) => {
    await setAuditActor(client, actor);
    const audit = await findForCollectionById(client, auditId);
    if (!audit) return false;
    if (audit.status === 'new' && !(await updateStatus(client, auditId, 'new', 'collecting'))) return false;
    if (audit.status !== 'new' && audit.status !== 'collecting') return false;
    if (!(await updateStatus(client, auditId, 'collecting', 'in_review'))) return false;
    await updateAuditEnrichment(client, auditId, { collectionDiagnostics: { ...(audit.collection_diagnostics ?? {}), ...diagnostics } });
    return true;
  });
}
