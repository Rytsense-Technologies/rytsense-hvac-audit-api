/**
 * The 7 x 7 Google Maps rank grid: where the points are, what their ranks add up to, and who
 * shows up instead of the audited business. Pure functions; rules from the audit handover
 * (config/geogrid.json).
 */
import { businessNameKey } from './places.service';

export const GRID_SIZE = 7;
export const GRID_POINTS = GRID_SIZE * GRID_SIZE;
/** Not among the first 20 results. Shown as "20+". */
export const NOT_IN_TOP_20 = 21;
/** A grid with fewer measured points than this says too little about the area to be scored. */
export const MIN_POINTS = 25;
const METRES_PER_MILE = 1609.344;
const CENTER = (GRID_SIZE + 1) / 2;

export interface GridTopEntry {
  placeId: string;
  name: string;
  rating: number | null;
  reviewCount: number | null;
  location: { latitude: number; longitude: number } | null;
}

export interface GridPoint {
  keywordNo: number;
  keyword: string;
  row: number;
  col: number;
  lat: number;
  lng: number;
  rank: number;
  top3: GridTopEntry[];
}

export interface GridSpot {
  row: number;
  col: number;
  lat: number;
  lng: number;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Row 1 is the northern edge, column 1 the western edge; row 4, column 4 is the center. */
export function gridSpots(center: { lat: number; lng: number }, areaMiles: number): GridSpot[] {
  const spacing = areaMiles / (GRID_SIZE - 1);
  const latStep = spacing / 69;
  const lngStep = spacing / (69 * Math.cos((center.lat * Math.PI) / 180));
  const spots: GridSpot[] = [];
  for (let row = 1; row <= GRID_SIZE; row += 1) {
    for (let col = 1; col <= GRID_SIZE; col += 1) {
      const lng = center.lng + (col - CENTER) * lngStep;
      spots.push({ row, col, lat: round6(center.lat + (CENTER - row) * latStep), lng: round6(((lng + 540) % 360) - 180) });
    }
  }
  return spots;
}

/** Half the distance between two points, so each search looks at its own spot. */
export const biasRadiusMetres = (areaMiles: number) => Math.round((areaMiles / (GRID_SIZE - 1) / 2) * METRES_PER_MILE);

export function rankOf(results: { placeId: string }[], placeId: string): number {
  const i = results.slice(0, 20).findIndex((r) => r.placeId === placeId);
  return i === -1 ? NOT_IN_TOP_20 : i + 1;
}

export interface KeywordStats {
  keywordNo: number;
  keyword: string;
  points: number;
  /** One decimal. A spot outside the top 20 counts as 21. */
  avgRank: number;
  top3: number;
  centerRank: number | null;
}

export function keywordStats(points: GridPoint[]): KeywordStats[] {
  const numbers = [...new Set(points.map((p) => p.keywordNo))].sort((a, b) => a - b);
  return numbers.map((keywordNo) => {
    const own = points.filter((p) => p.keywordNo === keywordNo);
    return {
      keywordNo,
      keyword: own[0]!.keyword,
      points: own.length,
      avgRank: Math.round((own.reduce((n, p) => n + p.rank, 0) / own.length) * 10) / 10,
      top3: own.filter((p) => p.rank <= 3).length,
      centerRank: own.find((p) => p.row === CENTER && p.col === CENTER)?.rank ?? null,
    };
  });
}

/**
 * Inputs of the three Maps checks. F18 needs the main keyword. F19 and F20 divide by the points
 * that were measured, so scanning one keyword instead of three changes neither meaning.
 */
export function gridCheckValues(points: GridPoint[]): { F18: number; F19: number; F20: number; points: number; top3: number } | null {
  const main = points.filter((p) => p.keywordNo === 1);
  if (main.length < MIN_POINTS) return null;
  const top3 = points.filter((p) => p.rank <= 3).length;
  return {
    F18: main.reduce((n, p) => n + p.rank, 0) / main.length,
    F19: top3 / points.length,
    F20: top3 / (points.length * 3),
    points: points.length,
    top3,
  };
}

/**
 * The businesses seen most often in the top 3 for the main keyword, best first: "who shows up
 * instead of you". A second listing with the audited business's own name is not a competitor.
 */
export function gridRivals(points: GridPoint[], own: { placeId: string; name: string | null }, max = 3): (GridTopEntry & { appearances: number })[] {
  const ownKey = businessNameKey(own.name);
  const seen = new Map<string, { entry: GridTopEntry; appearances: number; positions: number }>();
  for (const p of points.filter((x) => x.keywordNo === 1)) {
    p.top3.forEach((entry, i) => {
      if (!entry.name || entry.placeId === own.placeId || (ownKey && businessNameKey(entry.name) === ownKey)) return;
      const s = seen.get(entry.placeId) ?? { entry, appearances: 0, positions: 0 };
      s.appearances += 1;
      s.positions += i + 1;
      seen.set(entry.placeId, s);
    });
  }
  return [...seen.values()]
    .sort((a, b) => b.appearances - a.appearances || a.positions / a.appearances - b.positions / b.appearances || a.entry.name.localeCompare(b.entry.name))
    .slice(0, max)
    .map((s) => ({ ...s.entry, appearances: s.appearances }));
}
