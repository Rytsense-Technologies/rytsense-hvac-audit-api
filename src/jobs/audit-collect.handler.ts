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
import { findForCollectionById, updateAuditEnrichment, updateStatus, type AuditEnrichmentUpdate } from '../repositories/audit.repository';
import { updateLeadEnrichment } from '../repositories/lead.repository';
import type { GbpResolver } from '../services/gbp-resolver.service';
import type { PlacesService } from '../services/places.service';
import type { AuditStatus } from '../types/audit';
import { PermanentJobError, type JobHandler } from './worker';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SKIPPABLE_STATUSES = new Set<AuditStatus>(['in_review', 'approved', 'sent']);

export interface AuditCollectDeps {
  gbpResolver: GbpResolver;
  placesService: PlacesService;
}

function extractAuditId(job: { audit_id: string | null; payload: Record<string, unknown> }): string | null {
  const candidate = job.audit_id ?? (typeof job.payload.auditId === 'string' ? job.payload.auditId : null);
  if (!candidate || !UUID_RE.test(candidate)) return null;
  return candidate;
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

async function completeEnrichmentTransaction(
  pool: Pool,
  params: {
    auditId: string;
    leadId: string;
    actor: string;
    enrichment?: AuditEnrichmentUpdate;
  },
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await setAuditActor(client, params.actor);
    const transitioned = await updateStatus(client, params.auditId, 'collecting', 'in_review');
    if (!transitioned) {
      const latest = await findForCollectionById(client, params.auditId);
      throw new PermanentJobError(
        'concurrent_status_change',
        `Audit ${params.auditId} status changed concurrently to ${latest?.status ?? 'missing'}; aborting enrichment update`,
      );
    }

    if (params.enrichment) {
      await updateAuditEnrichment(client, params.auditId, params.enrichment);
      await updateLeadEnrichment(client, params.leadId, {
        placeId: params.enrichment.placeId ?? null,
        company: params.enrichment.businessName ?? null,
      });
    }
  });
}

export function createAuditCollectHandler(deps: AuditCollectDeps): JobHandler {
  return async (job, { pool, logger }) => {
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

    if (SKIPPABLE_STATUSES.has(audit.status)) {
      logger.info('audit.collect skipped already-processed or terminal audit', {
        auditId,
        status: audit.status,
        outcome: 'skipped',
      });
      return;
    }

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
        actor: `worker:audit.collect:manual_review:${resolution.reason}`,
      });
      logger.info('audit.collect routed to manual review after GBP resolution', {
        auditId,
        outcome: 'manual_review',
        reason: resolution.reason,
      });
      throw new PermanentJobError(`manual_review:${resolution.reason}`, resolution.detail);
    }

    const placeResult = await deps.placesService.getPlaceDetails(resolution.placeId);
    if (placeResult.status === 'transient_error') {
      logger.warn('Places API hit transient error; will retry', {
        auditId,
        placeId: resolution.placeId,
        reason: placeResult.reason,
      });
      throw new Error(`Places API transient error (${placeResult.reason}): ${placeResult.detail}`);
    }

    if (placeResult.status === 'api_key_missing') {
      await completeEnrichmentTransaction(pool, {
        auditId,
        leadId: audit.lead_id,
        actor: 'worker:audit.collect:manual_review:api_key_missing',
        enrichment: { placeId: resolution.placeId },
      });
      logger.info('audit.collect retained Place ID for manual verification (API key missing)', {
        auditId,
        outcome: 'manual_review',
        reason: 'api_key_missing',
        placeId: resolution.placeId,
      });
      throw new PermanentJobError('manual_review:api_key_missing', 'GOOGLE_PLACES_API_KEY is not configured; retained Place ID for manual verification');
    }

    if (placeResult.status !== 'ok') {
      const enrichment = placeResult.status !== 'invalid_place_id' ? { placeId: resolution.placeId } : undefined;
      await completeEnrichmentTransaction(pool, {
        auditId,
        leadId: audit.lead_id,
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
    await completeEnrichmentTransaction(pool, {
      auditId,
      leadId: audit.lead_id,
      actor: 'worker:audit.collect:verified',
      enrichment: {
        placeId: details.placeId,
        businessName: details.businessName,
        city: details.city,
        zip: details.zip,
        neighborhood: details.neighborhood,
      },
    });

    logger.info('audit.collect enriched business details', {
      auditId,
      outcome: 'verified',
      placeId: details.placeId,
      hasBusinessName: Boolean(details.businessName),
      hasCity: Boolean(details.city),
      hasZip: Boolean(details.zip),
      hasNeighborhood: Boolean(details.neighborhood),
    });
  };
}
