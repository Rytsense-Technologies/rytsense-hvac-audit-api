/**
 * `audit.grid` job handler: where an audit run's business ranks on Google Maps across its area.
 *
 * For each scanned keyword it searches Google from 49 points, stores the rank and the top 3 of
 * every point, scores F18, F19 and F20, and keeps the three businesses seen most often as the
 * audit's rivals.
 *
 * Every search is paid for, so points are stored as they arrive and a retry only asks for the
 * missing ones, a complete grid of the last 24 hours is reused, and GRID_DAILY_SCAN_CAP limits
 * the grids of a day. Without a grid the audit still finishes: the Maps checks stay Not checked.
 */
import type { Pool } from 'pg';

import type { GridConfig } from '../config/env';
import { withTransaction } from '../db/pool';
import { loadCatalogue, loadReportRules, scoreCheck } from '../hvac-audit/scoring';
import { findRunById } from '../repositories/audit-run.repository';
import { upsertCheckResults, type PersistableCheckResult } from '../repositories/check-results.repository';
import { findGridPoints, reserveGridScan, reuseGrid, saveGridPoints } from '../repositories/grid.repository';
import { upsertRivals, type RivalInput } from '../repositories/rivals.repository';
import { GRID_POINTS, biasRadiusMetres, gridCheckValues, gridRivals, gridSpots, rankOf, type GridPoint, type GridSpot } from '../services/local-grid';
import type { PlacesLookupService } from '../services/places-lookup.service';
import { PermanentJobError, type JobHandler } from './worker';

const CONCURRENCY = 6;
const TRIES_PER_POINT = 3;

export interface AuditGridDeps {
  places: PlacesLookupService;
  grid: GridConfig;
  sleep?: (ms: number) => Promise<void>;
}

class RefusedByGoogle extends Error {}

export function createAuditGridHandler(deps: AuditGridDeps): JobHandler {
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));

  async function measure(spot: GridSpot, keyword: string, keywordNo: number, placeId: string, radius: number): Promise<GridPoint | null> {
    for (let attempt = 1; attempt <= TRIES_PER_POINT; attempt += 1) {
      const r = await deps.places.gridPoint(keyword, spot, radius);
      if (r.status === 'ok') {
        return { keywordNo, keyword, ...spot, rank: rankOf(r.value, placeId), top3: r.value.slice(0, 3) };
      }
      if (r.status === 'no_key' || (r.status === 'unavailable' && r.permanent)) throw new RefusedByGoogle(r.status === 'unavailable' ? r.detail : r.status);
      if (attempt < TRIES_PER_POINT) await sleep(400 * 3 ** (attempt - 1));
    }
    return null;
  }

  /** Runs a few searches at a time and stores each batch before starting the next. */
  async function scan(pool: Pool, auditId: string, spots: GridSpot[], keyword: string, keywordNo: number, placeId: string, radius: number): Promise<void> {
    for (let i = 0; i < spots.length; i += CONCURRENCY) {
      const results = await Promise.allSettled(spots.slice(i, i + CONCURRENCY).map((s) => measure(s, keyword, keywordNo, placeId, radius)));
      await saveGridPoints(pool, auditId, results.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : [])));
      const refused = results.find((r) => r.status === 'rejected');
      if (refused) throw refused.reason;
    }
  }

  return async (job, { pool, logger }) => {
    const auditId = job.audit_id;
    const audit = auditId ? await findRunById(pool, auditId) : null;
    if (!auditId || !audit) throw new PermanentJobError('audit_not_found', 'The audit run of this job does not exist');
    const at = audit.scan_center ?? audit.gbp_location;
    if (!audit.place_id || !at) throw new PermanentJobError('grid_needs_listing', 'No Google listing or center point to scan from');

    const placeId = audit.place_id;
    const center = { lat: at.latitude, lng: at.longitude };
    const areaMiles = Number(audit.area_miles);
    const spots = gridSpots(center, areaMiles);
    let refused: string | null = null;

    for (const [i, keyword] of audit.keywords.slice(0, deps.grid.keywords).entries()) {
      const keywordNo = i + 1;
      const done = new Set((await findGridPoints(pool, auditId)).filter((p) => p.keywordNo === keywordNo).map((p) => `${p.row}:${p.col}`));
      if (done.size === GRID_POINTS) continue;
      if (done.size === 0) {
        const middle = spots[(GRID_POINTS - 1) / 2]!;
        const reused = await reuseGrid(pool, { auditId, placeId, keyword, keywordNo, areaMiles, center: middle });
        if (reused > 0) {
          logger.info('audit.grid reused a recent grid', { auditId, keywordNo, points: reused });
          continue;
        }
      }
      if (!(await withTransaction(pool, (client) => reserveGridScan(client, { auditId, keywordNo, cap: deps.grid.dailyScanCap })))) {
        logger.warn('audit.grid daily cap reached; keyword not scanned', { auditId, keywordNo, cap: deps.grid.dailyScanCap });
        break;
      }
      try {
        await scan(pool, auditId, spots.filter((s) => !done.has(`${s.row}:${s.col}`)), keyword, keywordNo, placeId, biasRadiusMetres(areaMiles));
      } catch (err) {
        if (!(err instanceof RefusedByGoogle)) throw err;
        refused = err.message;
        break;
      }
    }

    const points = await findGridPoints(pool, auditId);
    const scanned = new Set(points.map((p) => p.keywordNo)).size;
    const missing = scanned * GRID_POINTS - points.length;
    const lastAttempt = refused !== null || job.attempts >= job.max_attempts;
    if (missing > 0 && !lastAttempt) throw new Error(`Google did not answer for ${missing} grid points; will retry them`);

    const values = gridCheckValues(points);
    if (!values) {
      if (refused) throw new PermanentJobError('grid_refused', `Google refused the grid searches (${refused})`);
      if (points.length || lastAttempt) logger.warn('audit.grid has too few points to score', { auditId, points: points.length });
      return;
    }

    const catalogue = loadCatalogue();
    const rules = loadReportRules();
    const results: PersistableCheckResult[] = (['F18', 'F19', 'F20'] as const).map((id) => ({
      result: scoreCheck(catalogue.checks.find((c) => c.id === id)!, { values: { [id]: values[id] } }, rules),
      source: 'api',
      evidence: {
        note:
          id === 'F18'
            ? `Average Google Maps position for "${points[0]!.keyword}": ${values.F18.toFixed(1)} across ${points.filter((p) => p.keywordNo === 1).length} spots.`
            : `In the Google Maps top 3 at ${values.top3} of ${values.points} spots.`,
        points: values.points,
        top3: values.top3,
        keywords: scanned,
      },
      updatedBy: 'worker:audit.grid',
    }));

    // Website and address of the rivals: the grid search does not return them, and "no website"
    // must never be claimed for a business that was not asked about.
    const top = gridRivals(points, { placeId, name: audit.business_name });
    const rivals: RivalInput[] = await Promise.all(
      top.map(async (r, i) => {
        const d = await deps.places.details(r.placeId);
        // The points are stored, so trying again costs nothing but this lookup.
        if (d.status === 'unavailable' && !lastAttempt) throw new Error(`Google did not answer for a rival's listing (${d.detail}); will retry`);
        const place = d.status === 'ok' ? d.value.place : null;
        return {
          rank: (i + 1) as 1 | 2 | 3,
          name: r.name,
          placeId: r.placeId,
          rating: r.rating,
          reviewCount: r.reviewCount,
          website: place?.website ?? null,
          address: place?.address ?? null,
          primaryType: place?.category ?? null,
          location: r.location,
        };
      }),
    );

    await withTransaction(pool, async (client) => {
      const { rows } = await client.query<{ check_id: string }>(`SELECT check_id FROM check_results WHERE audit_id = $1 AND source = 'reviewer'`, [auditId]);
      const reviewed = new Set(rows.map((r) => r.check_id));
      if (audit.catalogue_version === catalogue.version) {
        await upsertCheckResults(client, auditId, catalogue.version, results.filter((r) => !reviewed.has(r.result.id)));
      }
      if (rivals.length) await upsertRivals(client, auditId, rivals);
    });
    logger.info('audit.grid finished', { auditId, points: points.length, missing, rivals: rivals.length });
  };
}
