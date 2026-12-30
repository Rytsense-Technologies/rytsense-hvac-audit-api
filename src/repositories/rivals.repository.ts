/** SQL for the `rivals` table (top 3 local competitors per audit). */
import type { Queryable } from '../db/pool';

export interface RivalInput {
  rank: 1 | 2 | 3;
  name: string;
  placeId?: string | null;
  reviewCount?: number | null;
  rating?: number | null;
  mapPosition?: number | null;
  website?: string | null;
  address?: string | null;
  primaryType?: string | null;
  location?: { latitude: number; longitude: number } | null;
}

export interface RivalRow {
  audit_id: string;
  rank: number;
  name: string;
  place_id: string | null;
  review_count: number | null;
  rating: string | null;
  map_position: number | null;
  website: string | null;
  address: string | null;
  primary_type: string | null;
  location?: { latitude: number; longitude: number } | null;
}

/**
 * Idempotently store up to 3 rivals for an audit inside the caller's transaction.
 */
export async function upsertRivals(db: Queryable, auditId: string, rivals: RivalInput[]): Promise<number> {
  if (!auditId.trim()) throw new Error('auditId is required');
  await db.query('DELETE FROM rivals WHERE audit_id = $1', [auditId]);
  let count = 0;
  for (const r of rivals.slice(0, 3)) {
    await db.query(
      `INSERT INTO rivals (audit_id, rank, name, place_id, review_count, rating, map_position, website, address, primary_type, location)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (audit_id, rank) DO UPDATE SET
         name = EXCLUDED.name,
         place_id = EXCLUDED.place_id,
         review_count = EXCLUDED.review_count,
         rating = EXCLUDED.rating,
         map_position = EXCLUDED.map_position,
         website = EXCLUDED.website,
         address = EXCLUDED.address,
         primary_type = EXCLUDED.primary_type,
         location = EXCLUDED.location`,
      [auditId, r.rank, r.name, r.placeId ?? null, r.reviewCount ?? null, r.rating ?? null, r.mapPosition ?? null, r.website && r.website.length <= 2048 ? r.website : null, r.address ?? null, r.primaryType ?? null, r.location ? JSON.stringify(r.location) : null],
    );
    count += 1;
  }
  return count;
}

export async function findRivalsByAuditId(db: Queryable, auditId: string): Promise<RivalRow[]> {
  const { rows } = await db.query<RivalRow>(
    'SELECT audit_id, rank, name, place_id, review_count, rating, map_position, website, address, primary_type, location FROM rivals WHERE audit_id = $1 ORDER BY rank ASC',
    [auditId],
  );
  return rows;
}
