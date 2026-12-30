/** SQL for `grid_points` and `grid_scans` (Google Maps rank grid of an audit run). */
import type { Queryable } from '../db/pool';
import type { GridPoint, GridTopEntry } from '../services/local-grid';

/** Identifies the lock that makes concurrent workers count the daily cap one at a time. */
const GRID_CAP_LOCK = '7342005';

export async function saveGridPoints(db: Queryable, auditId: string, points: GridPoint[]): Promise<void> {
  if (!points.length) return;
  await db.query(
    `INSERT INTO grid_points (audit_id, keyword_no, keyword, row_no, col_no, lat, lng, rank, top3)
     SELECT $1, p."keywordNo", p.keyword, p.row, p.col, p.lat, p.lng, p.rank, p.top3
     FROM jsonb_to_recordset($2::jsonb) AS p("keywordNo" smallint, keyword text, "row" smallint, col smallint, lat double precision, lng double precision, rank smallint, top3 jsonb)
     ON CONFLICT (audit_id, keyword_no, row_no, col_no) DO NOTHING`,
    [auditId, JSON.stringify(points)],
  );
}

export async function findGridPoints(db: Queryable, auditId: string): Promise<GridPoint[]> {
  const { rows } = await db.query<{ keyword_no: number; keyword: string; row_no: number; col_no: number; lat: number; lng: number; rank: number; top3: GridTopEntry[] }>(
    'SELECT keyword_no, keyword, row_no, col_no, lat, lng, rank, top3 FROM grid_points WHERE audit_id = $1 ORDER BY keyword_no, row_no, col_no',
    [auditId],
  );
  return rows.map((r) => ({ keywordNo: r.keyword_no, keyword: r.keyword, row: r.row_no, col: r.col_no, lat: Number(r.lat), lng: Number(r.lng), rank: r.rank, top3: r.top3 }));
}

/**
 * Copies a complete grid of the same business, keyword, center and area searched in the last 24
 * hours. Points keep their original search time, so a reused grid is not reused for ever.
 * Returns the number of points copied (0 or 49).
 */
export async function reuseGrid(db: Queryable, p: { auditId: string; placeId: string; keyword: string; keywordNo: number; areaMiles: number; center: { lat: number; lng: number } }): Promise<number> {
  const { rowCount } = await db.query(
    `WITH source AS (
       SELECT g.audit_id, g.keyword_no
       FROM grid_points g JOIN audits a ON a.id = g.audit_id
       WHERE a.place_id = $2 AND a.id <> $1 AND g.keyword = $3 AND a.area_miles = $5 AND g.scanned_at > now() - interval '24 hours'
       GROUP BY g.audit_id, g.keyword_no
       HAVING count(*) = 49
          AND bool_or(g.row_no = 4 AND g.col_no = 4 AND abs(g.lat - $6) < 0.00001 AND abs(g.lng - $7) < 0.00001)
       ORDER BY max(g.scanned_at) DESC LIMIT 1
     )
     INSERT INTO grid_points (audit_id, keyword_no, keyword, row_no, col_no, lat, lng, rank, top3, scanned_at)
     SELECT $1, $4, g.keyword, g.row_no, g.col_no, g.lat, g.lng, g.rank, g.top3, g.scanned_at
     FROM grid_points g JOIN source s ON s.audit_id = g.audit_id AND s.keyword_no = g.keyword_no
     ON CONFLICT (audit_id, keyword_no, row_no, col_no) DO NOTHING`,
    [p.auditId, p.placeId, p.keyword, p.keywordNo, p.areaMiles, p.center.lat, p.center.lng],
  );
  return rowCount ?? 0;
}

/**
 * Takes one of the day's keyword grids. False when the cap for the last 24 hours is used up.
 * A retry of the same audit and keyword keeps the grid it already holds. Call in a transaction:
 * the lock is held until it ends.
 */
export async function reserveGridScan(db: Queryable, p: { auditId: string; keywordNo: number; cap: number }): Promise<boolean> {
  await db.query('SELECT pg_advisory_xact_lock($1::bigint)', [GRID_CAP_LOCK]);
  const { rows } = await db.query<{ held: boolean; used: number }>(
    `SELECT EXISTS (SELECT 1 FROM grid_scans WHERE audit_id = $1 AND keyword_no = $2) AS held,
            (SELECT count(*)::int FROM grid_scans WHERE started_at > now() - interval '24 hours') AS used`,
    [p.auditId, p.keywordNo],
  );
  if (rows[0]?.held) return true;
  if ((rows[0]?.used ?? 0) >= p.cap) return false;
  await db.query('INSERT INTO grid_scans (audit_id, keyword_no) VALUES ($1, $2)', [p.auditId, p.keywordNo]);
  return true;
}
