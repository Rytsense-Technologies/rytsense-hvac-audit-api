/**
 * Audit runs: the visitor picks a business, the audit runs, and the contact form comes last.
 *
 *   create   -> read the Google listing, store the audit without a lead, queue the collectors.
 *   progress -> real step states and counts. Never a score: those are shown after the form.
 *   unlock   -> save the lead with its consent, add the two answers only the owner knows
 *               (after-hours calls, reply speed), rescore, and hand out the report token.
 *
 * A run nobody unlocks is deleted a day later (jobs/maintenance.ts).
 */
import type { Pool, PoolClient } from 'pg';

import { LEAD_SOURCE, RUN_CONSENT_TEXT, RUN_CONSENT_VERSION } from '../config/content';
import { withTransaction, type Queryable } from '../db/pool';
import { loadCatalogue, loadReportRules, scoreAudit, scoreCheck, type AuditScore, type CheckInput } from '../hvac-audit/scoring';
import { RUN_COLLECT_PRIORITY } from '../jobs/audit-run-collect';
import { JOB_TYPES, enqueueJob } from '../jobs/queue';
import * as runs from '../repositories/audit-run.repository';
import { updateAuditEnrichment } from '../repositories/audit.repository';
import { findCheckResultsByAuditId, upsertCheckResults, type StoredCheckResultRow } from '../repositories/check-results.repository';
import { insertLead, updateLeadEnrichment } from '../repositories/lead.repository';
import { extendPreview, findPreviewByAuditId, insertPendingPreview, markPreviewReady, rotatePreviewToken, type PreviewRow } from '../repositories/report.repository';
import { advisoryLockKey, hashReportToken, hashToken, newToken, sha256Hex } from '../utils/crypto';
import { AppError, ConflictError, NotFoundError, PG, ServiceUnavailableError, isPgError } from '../utils/errors';
import type { Logger } from '../utils/logger';
import type { AfterHours, AuditRunRequest, AuditRunUnlock, ReplySpeed } from '../validators/audit-run.validator';
import { normalizeWebsite } from '../validators/normalize';
import { MAX_REPORT_TTL_DAYS, idempotencyKeyHash } from './audit.service';
import type { CrmService } from './crm.service';
import type { RequestMeta } from './lead.service';
import { noWebsiteCheckResults } from './no-website';
import type { Lookup, PlaceRecord, PlacesLookupService } from './places-lookup.service';
import { pollDelaySeconds } from './report.service';
import { buildSnapshot, type PublicSnapshot } from './report-snapshot';

/** How long a run waits for its visitor before it is deleted. */
const RUN_TTL_MS = 24 * 60 * 60_000;

export type StepKey = 'listing' | 'grid' | 'rivals' | 'website' | 'ai' | 'scoring';
export type StepState = 'waiting' | 'running' | 'done' | 'skipped';
export interface RunProgress {
  state: 'running' | 'ready' | 'unlocked' | 'failed';
  steps: { key: StepKey; state: StepState }[];
  counts: { checks: number; spots: number; assistants: number; fixes: number };
  /** Seconds until the next poll; 0 when nothing will change any more. */
  retryAfterSeconds: number;
}

export interface AuditRunService {
  create(request: AuditRunRequest, opts: { idempotencyKey: string | null }): Promise<{ runToken: string }>;
  progress(runToken: string): Promise<RunProgress>;
  unlock(runToken: string, answers: AuditRunUnlock, meta: RequestMeta): Promise<{ reportToken: string }>;
}

export interface AuditRunServiceDeps {
  pool: Pool;
  logger: Logger;
  crm: CrmService;
  places: PlacesLookupService;
  gridKeywords: number;
  catalogueVersion: string;
  reportTtlDays?: number;
  sheetConfigured?: boolean;
  now?: () => Date;
}

const AFTER_HOURS: Record<AfterHours, { input: CheckInput; note: string }> = {
  voicemail: { input: 'Fail', note: 'After-hours calls go to voicemail, so night and weekend emergencies call the next company.' },
  answering_service: { input: 'Partial', note: 'An answering service takes your after-hours calls.' },
  on_call: { input: 'Pass', note: 'An on-call person answers your after-hours calls.' },
  ai_receptionist: { input: 'Pass', note: 'An AI receptionist answers your after-hours calls.' },
};
const REPLY_SPEED: Record<ReplySpeed, { input: number; note: string }> = {
  '5m': { input: 5, note: 'You reply to web enquiries within 5 minutes.' },
  '1h': { input: 60, note: 'You reply to web enquiries within an hour.' },
  same_day: { input: 240, note: 'You reply to web enquiries later the same day.' },
  next_day: { input: 1440, note: 'You reply to web enquiries the next day or later.' },
};

export function runFingerprint(r: AuditRunRequest): string {
  return sha256Hex(JSON.stringify(['run:v1', r.placeId, r.gbpLink, r.businessName?.toLowerCase() ?? null, r.city?.toLowerCase() ?? null, r.website, r.keywords, r.center, r.areaMiles]));
}

/** The audit's score from its stored results, whoever measured them. */
export function scoreStoredResults(rows: StoredCheckResultRow[]): AuditScore {
  const catalogue = loadCatalogue();
  const kinds = new Map(catalogue.checks.map((c) => [c.id, c.kind]));
  const values: Record<string, CheckInput> = {};
  for (const r of rows) {
    if (r.status === 'Not checked' || !kinds.has(r.check_id)) continue;
    if (kinds.get(r.check_id) === 'pick') values[r.check_id] = r.status;
    else if (typeof r.raw_value === 'number') values[r.check_id] = r.raw_value;
  }
  return scoreAudit({ values }, catalogue, loadReportRules());
}

const ACTIVE = new Set(['queued', 'running']);

/** Exported for tests. Pure: step states from what is stored. */
export function deriveProgress(p: {
  run: Pick<runs.AuditRunRow, 'lead_id' | 'place_id' | 'business_name' | 'created_at'>;
  jobs: runs.RunJobRow[];
  counts: runs.RunCounts;
  now: Date;
}): RunProgress {
  const { run, counts } = p;
  const job = (type: string) => p.jobs.find((j) => j.type === type);
  const active = (type: string) => ACTIVE.has(job(type)?.status ?? '');
  const jobState = (type: string, hasResult: boolean): StepState => {
    const j = job(type);
    if (!j) return 'skipped';
    if (j.status === 'running' || (j.status === 'queued' && j.attempts > 0)) return 'running';
    if (j.status === 'queued') return 'waiting';
    return hasResult ? 'done' : 'skipped';
  };

  const gridActive = active(JOB_TYPES.auditGrid);
  const collectActive = active(JOB_TYPES.auditCollect);
  const collecting: StepState = gridActive || job(JOB_TYPES.auditCollect)?.status !== 'running' ? 'waiting' : 'running';
  const finished = p.jobs.length > 0 && !p.jobs.some((j) => ACTIVE.has(j.status));
  const steps: RunProgress['steps'] = [
    { key: 'listing', state: run.place_id && run.business_name ? 'done' : 'skipped' },
    { key: 'grid', state: jobState(JOB_TYPES.auditGrid, counts.spots > 0) },
    { key: 'rivals', state: counts.rivals > 0 ? 'done' : !run.place_id || !(gridActive || collectActive) ? 'skipped' : collecting },
    { key: 'website', state: jobState(JOB_TYPES.auditWebsite, job(JOB_TYPES.auditWebsite)?.status === 'succeeded') },
    { key: 'ai', state: counts.assistants > 0 ? 'done' : collectActive ? collecting : 'skipped' },
    { key: 'scoring', state: !finished ? 'waiting' : counts.checks > 0 ? 'done' : 'skipped' },
  ];
  const state = run.lead_id ? 'unlocked' : !finished ? 'running' : counts.checks > 0 ? 'ready' : 'failed';
  return {
    state,
    steps,
    counts: { checks: counts.checks, spots: counts.spots, assistants: counts.assistants, fixes: Math.min(5, counts.to_fix) },
    retryAfterSeconds: state === 'running' ? pollDelaySeconds(p.now.getTime() - run.created_at.getTime()) : 0,
  };
}

export function createAuditRunService(deps: AuditRunServiceDeps): AuditRunService {
  const log = deps.logger.child({ component: 'audit-run.service' });
  const now = deps.now ?? (() => new Date());
  const ttlMs = Math.min(deps.reportTtlDays ?? MAX_REPORT_TTL_DAYS, MAX_REPORT_TTL_DAYS) * 86_400_000;

  /** Null when there is no listing to read (typed by hand, or no Google key on this server). */
  async function readListing(r: AuditRunRequest): Promise<PlaceRecord | null> {
    const found: Lookup<PlaceRecord> | null = r.placeId ? await deps.places.details(r.placeId) : r.gbpLink ? await deps.places.link(r.gbpLink) : null;
    if (!found || found.status === 'no_key') return null;
    if (found.status === 'ok') {
      if (found.value.place.closed === 'permanent') throw new AppError(422, 'Google shows this business as permanently closed, so there is nothing to audit.', 'business_closed');
      return found.value;
    }
    if (found.status === 'unavailable') {
      log.warn('listing lookup failed', { detail: found.detail });
      throw new ServiceUnavailableError('We could not read the Google listing. Please try again in a moment.');
    }
    // A link that leads nowhere is no reason to stop when the visitor also typed the name.
    if (!r.placeId && r.businessName) return null;
    throw new NotFoundError('We could not find this business on Google.');
  }

  async function replay(client: PoolClient, keyHash: string, fingerprint: string): Promise<{ runToken: string } | null> {
    const existing = await runs.findRunByIdempotencyKeyHash(client, keyHash);
    if (!existing) return null;
    if (existing.flow !== 'run' || existing.submission_fingerprint !== fingerprint) {
      throw new ConflictError('This Idempotency-Key was already used for a different submission.', 'idempotency_key_reused');
    }
    const runToken = newToken();
    await runs.rotateRunToken(client, existing.id, hashToken(runToken));
    log.info('audit run replayed; token rotated', { auditId: existing.id });
    return { runToken };
  }

  async function create(r: AuditRunRequest, opts: { idempotencyKey: string | null }): Promise<{ runToken: string }> {
    const fingerprint = runFingerprint(r);
    const keyHash = opts.idempotencyKey ? idempotencyKeyHash(opts.idempotencyKey) : null;
    if (keyHash) {
      const replayed = await withTransaction(deps.pool, (client) => replay(client, keyHash, fingerprint));
      if (replayed) return replayed;
    }

    const listing = await readListing(r);
    const place = listing?.place ?? null;
    const placeId = place?.placeId ?? r.placeId;
    const website = r.website ?? (place?.website ? normalizeWebsite(place.website) : null);
    const center = r.center ?? place?.location ?? null;
    const withGrid = deps.places.configured && deps.gridKeywords > 0 && placeId !== null && center !== null;

    try {
      return await withTransaction(deps.pool, async (client) => {
        if (keyHash) {
          await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [advisoryLockKey(keyHash)]);
          const replayed = await replay(client, keyHash, fingerprint);
          if (replayed) return replayed;
        }
        const runToken = newToken();
        const auditId = await runs.insertAuditRun(client, {
          runTokenHash: hashToken(runToken),
          idempotencyKeyHash: keyHash,
          submissionFingerprint: fingerprint,
          catalogueVersion: deps.catalogueVersion,
          placeId,
          gbpLink: r.gbpLink,
          website,
          submittedName: r.businessName,
          submittedCity: r.city,
          keywords: r.keywords,
          center: center ? { latitude: center.lat, longitude: center.lng } : null,
          areaMiles: r.areaMiles,
        });
        if (listing && place) {
          await updateAuditEnrichment(client, auditId, {
            placeId: place.placeId,
            businessName: place.name,
            city: place.city ?? r.city,
            zip: listing.zip,
            neighborhood: listing.neighborhood,
            gbpAddress: place.address,
            gbpPhone: place.phone,
            gbpWebsite: place.website,
            gbpRating: place.rating,
            gbpReviewCount: place.reviewCount,
            gbpPrimaryType: place.category,
            gbpTypes: listing.types,
            ...(listing.openingHours ? { gbpOpeningHours: listing.openingHours } : {}),
            gbpLocation: place.location ? { latitude: place.location.lat, longitude: place.location.lng } : null,
            collectionDiagnostics: { placesStatus: 'completed', collectedAt: now().toISOString() },
          });
          await runs.setRunListing(client, auditId, { mapsUrl: place.mapsUrl, serviceArea: place.serviceArea });
          if (!place.website && !website) await upsertCheckResults(client, auditId, deps.catalogueVersion, noWebsiteCheckResults());
        }
        // The report row exists from the start because the website check fills it. Its token is
        // thrown away: a usable one is only made on unlock.
        await insertPendingPreview(client, { auditId, tokenHash: hashReportToken(newToken()), expiresAt: new Date(now().getTime() + RUN_TTL_MS) });

        const queue = (type: string, priority: number, maxAttempts?: number) =>
          enqueueJob(client, { type, auditId, payload: { auditId }, dedupeKey: `${type}:${auditId}`, priority, ...(maxAttempts ? { maxAttempts } : {}) });
        if (withGrid) await queue(JOB_TYPES.auditGrid, 12, 3);
        if (website) await queue(JOB_TYPES.auditWebsite, 10, 2);
        await queue(JOB_TYPES.auditCollect, RUN_COLLECT_PRIORITY);
        log.info('audit run created', { auditId, listing: place ? 'google' : 'typed', grid: withGrid, website: website !== null });
        return { runToken };
      });
    } catch (err) {
      if (isPgError(err, PG.foreignKeyViolation) && err.constraint === 'audits_catalogue_version_fkey') {
        log.error('catalogue version is not seeded; run npm run db:seed', { catalogueVersion: deps.catalogueVersion });
        throw new ServiceUnavailableError('The audit service is not ready yet. Please try again later.');
      }
      throw err;
    }
  }

  async function load(db: Queryable, runToken: string, lock = false): Promise<{ run: runs.AuditRunRow; preview: PreviewRow }> {
    const run = await runs.findRunByTokenHash(db, hashToken(runToken), { lock });
    const preview = run ? await findPreviewByAuditId(db, run.id) : null;
    if (!run || !preview) throw new NotFoundError('Audit not found.');
    if (preview.preview_status === 'expired' || (preview.expires_at && preview.expires_at.getTime() <= now().getTime())) {
      throw new AppError(410, 'This audit has expired. Please run it again.', 'audit_run_expired');
    }
    return { run, preview };
  }

  async function progressOf(db: Queryable, run: runs.AuditRunRow): Promise<RunProgress> {
    const jobs = await runs.findRunJobs(db, run.id);
    const counts = await runs.countRunResults(db, run.id);
    return deriveProgress({ run, jobs, counts, now: now() });
  }

  /** The two checks only the owner can answer. A reviewer's own finding is never replaced. */
  async function saveOwnerAnswers(client: PoolClient, run: runs.AuditRunRow, a: AuditRunUnlock): Promise<void> {
    const catalogue = loadCatalogue();
    if (run.catalogue_version !== catalogue.version) return;
    const reviewed = new Set((await findCheckResultsByAuditId(client, run.id)).filter((r) => r.source === 'reviewer').map((r) => r.check_id));
    const answers: Record<string, { input: CheckInput; note: string; answer: string }> = {
      ...(a.afterHours ? { C03: { ...AFTER_HOURS[a.afterHours], answer: a.afterHours } } : {}),
      ...(a.replySpeed ? { C08: { ...REPLY_SPEED[a.replySpeed], answer: a.replySpeed } } : {}),
    };
    await upsertCheckResults(
      client,
      run.id,
      catalogue.version,
      Object.entries(answers)
        .filter(([id]) => !reviewed.has(id))
        .map(([id, x]) => ({
          result: scoreCheck(catalogue.checks.find((c) => c.id === id)!, { values: { [id]: x.input } }, loadReportRules()),
          source: 'owner',
          evidence: { note: x.note, answer: x.answer },
          updatedBy: 'owner:audit-run',
        })),
    );
  }

  /** Scores everything that is stored now and freezes it, keeping what the website check found. */
  async function freezeReport(client: PoolClient, run: runs.AuditRunRow, before: PublicSnapshot | null, expiresAt: Date): Promise<void> {
    const rows = await findCheckResultsByAuditId(client, run.id);
    const score = scoreStoredResults(rows);
    const website = before?.business.website ?? run.website ?? run.gbp_website ?? '';
    const fresh = buildSnapshot({
      score,
      catalogue: loadCatalogue(),
      measured: Object.fromEntries(rows.map((r) => [r.check_id, { input: r.status, finding: r.evidence.note ?? '', evidence: r.evidence }])),
      technical: [],
      notices: before?.notices ?? [],
      website,
      business: before?.business ?? {
        website,
        name: run.business_name ?? run.submitted_name,
        address: run.gbp_address,
        phone: run.gbp_phone,
        rating: run.gbp_rating === null ? null : Number(run.gbp_rating),
        reviewCount: run.gbp_review_count,
        placeId: run.place_id,
      },
      generatedAt: now(),
      expiresAt,
    });
    await markPreviewReady(
      client,
      run.id,
      score,
      before
        ? {
            ...fresh,
            technical: before.technical,
            evidence: { ...fresh.evidence, technicalChecks: before.evidence.technicalChecks },
            attributions: before.attributions,
            aiVisibility: before.aiVisibility,
            ...(before.pageSpeed ? { pageSpeed: before.pageSpeed } : {}),
            ...(before.aiReadiness ? { aiReadiness: before.aiReadiness } : {}),
          }
        : fresh,
    );
  }

  async function unlock(runToken: string, a: AuditRunUnlock, meta: RequestMeta): Promise<{ reportToken: string }> {
    return withTransaction(deps.pool, async (client) => {
      const { run, preview } = await load(client, runToken, true);
      const reportToken = newToken();
      if (run.lead_id) {
        await rotatePreviewToken(client, run.id, hashReportToken(reportToken));
        log.info('audit run unlocked again; report token rotated', { auditId: run.id });
        return { reportToken };
      }
      const { state } = await progressOf(client, run);
      if (state === 'running') throw new ConflictError('The audit is still running.', 'audit_running');
      if (state === 'failed') throw new ConflictError('This audit could not be completed. Please run it again.', 'audit_failed');

      const gbpLink = run.place_id ? `https://www.google.com/maps/place/?q=place_id:${run.place_id}` : run.gbp_link;
      const lead = await insertLead(client, {
        gbpLink,
        noGbp: gbpLink === null,
        website: run.website,
        name: a.name,
        email: a.email,
        phone: a.phone,
        phoneE164: a.phoneE164,
        // The server's copy of the wording is stored, not text supplied by the browser.
        consentText: RUN_CONSENT_TEXT,
        consentVersion: RUN_CONSENT_VERSION,
        consentIp: meta.ip,
        consentUserAgent: meta.userAgent ? meta.userAgent.slice(0, 512) : null,
        source: LEAD_SOURCE,
        crmSyncStatus: deps.crm.initialSyncStatus,
        submittedCompany: a.company,
        qualifiers: {
          keywords: run.keywords.join(', '),
          area: `${Number(run.area_miles)} miles`,
          ...(a.afterHours ? { afterHours: a.afterHours } : {}),
          ...(a.replySpeed ? { replySpeed: a.replySpeed } : {}),
        },
        consentClientAt: a.consentClientAt,
        sheetSyncStatus: deps.sheetConfigured ? 'pending' : 'not_configured',
      });
      await updateLeadEnrichment(client, lead.id, { placeId: run.place_id, company: run.business_name });
      await runs.attachLead(client, run.id, lead.id);

      const expiresAt = new Date(now().getTime() + ttlMs);
      await saveOwnerAnswers(client, run, a);
      await extendPreview(client, run.id, hashReportToken(reportToken), expiresAt);
      await freezeReport(client, run, preview.preview_status === 'ready' ? preview.snapshot : null, expiresAt);

      if (deps.sheetConfigured) {
        await enqueueJob(client, { type: JOB_TYPES.leadSheetSync, auditId: run.id, payload: { auditId: run.id }, dedupeKey: `${JOB_TYPES.leadSheetSync}:${run.id}`, priority: 5, maxAttempts: 6 });
      }
      await enqueueJob(client, { type: JOB_TYPES.growthReport, auditId: run.id, payload: { auditId: run.id }, dedupeKey: `${JOB_TYPES.growthReport}:${run.id}:unlock`, maxAttempts: 4 });
      log.info('audit run unlocked', { auditId: run.id, leadId: lead.id });
      return { reportToken };
    });
  }

  return {
    create,
    unlock,
    async progress(runToken) {
      return progressOf(deps.pool, (await load(deps.pool, runToken)).run);
    },
  };
}
