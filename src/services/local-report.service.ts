/**
 * `data.local`: the report of an audit run, in the exact shape the /hvac/free-hvac-audit/ page
 * draws. Every sentence is put together from stored measurements. What was not measured is null
 * or left out, never guessed; a tile or phrase is only "good" when it really is.
 *
 * No check IDs, points, weights or coverage leave the server here.
 */
import type { Pool } from 'pg';

import directoriesJson from '../hvac-audit/config/directories.json';
import { loadCatalogue, type AuditScore } from '../hvac-audit/scoring';
import { findAiAnswersByAuditId, type AiAnswerDbRow } from '../repositories/ai-answers.repository';
import { findRunById, type AuditRunRow } from '../repositories/audit-run.repository';
import { findCheckResultsByAuditId, type StoredCheckResultRow } from '../repositories/check-results.repository';
import { findGridPoints } from '../repositories/grid.repository';
import { findRivalsByAuditId, type RivalRow } from '../repositories/rivals.repository';
import { scoreStoredResults } from './audit-run.service';
import { NOT_IN_TOP_20, keywordStats, type GridPoint } from './local-grid';
import { NO_WEBSITE_FIX } from './no-website';

type LatLng = { lat: number; lng: number };
type Tone = 'good' | 'bad';
export interface SummaryPart {
  t: string;
  tone: Tone | null;
}

export interface PublicLocalReport {
  business: {
    name: string | null;
    address: string | null;
    city: string | null;
    rating: number | null;
    reviewCount: number | null;
    phone: string | null;
    website: string | null;
    mapsUrl: string | null;
    location: LatLng | null;
    serviceArea: boolean;
  };
  checkedOn: string;
  checksDone: number;
  scores: { found: { score: number; grade: string } | null; catch: { score: number; grade: string } | null };
  summary: { verdict: { lead: string; rest: string }; parts: SummaryPart[] };
  tiles: { label: string; value: string; note: string; tone: Tone }[];
  rivals: {
    keyword: string;
    ownAvgRank: number | null;
    items: { rank: number; name: string; rating: number | null; reviewCount: number | null; location: LatLng | null }[];
    gap: string | null;
  } | null;
  grid: {
    areaMiles: number;
    center: LatLng;
    keywords: {
      keyword: string;
      avgRank: number;
      top3: number;
      centerRank: number | null;
      points: { row: number; col: number; lat: number; lng: number; rank: number; top: { name: string; rating: number | null; reviewCount: number | null; you: boolean }[] }[];
    }[];
    pins: { name: string; location: LatLng }[];
  } | null;
  ai: { question: string; engines: { name: string; found: boolean }[]; line: string | null } | null;
  health: { title: string; good: number; total: number; items: { name: string; status: 'Pass' | 'Partial' | 'Fail' }[] }[];
  fixes: { title: string; found: string; text: string; linkPhrase: string | null; linkUrl: string | null }[];
  directories: { name: string; url: string; listed: boolean | null }[];
  bookingUrl: string;
  pdfReady: boolean;
}

export interface LocalReportInputs {
  run: AuditRunRow;
  checks: StoredCheckResultRow[];
  rivals: RivalRow[];
  points: GridPoint[];
  answers: AiAnswerDbRow[];
  directories: { directory_name: string; status: string }[];
  bookingUrl: string;
  pdfReady: boolean;
}

const HEALTH_GROUPS: [string, string[]][] = [
  ['Google Business Profile', ['F01', 'F02', 'F03', 'F05', 'F06', 'F07', 'F11']],
  ['Website', ['F13', 'F14', 'F15', 'F16', 'F21', 'F24']],
  ['Calls and booking', ['C01', 'C02', 'C03', 'C05', 'C06', 'C07', 'C08']],
];
const AFTER_HOURS_TILE: Record<string, { value: string; note: string }> = {
  voicemail: { value: 'Voicemail', note: 'no one answers at night' },
  answering_service: { value: 'Answering service', note: 'takes a message, your team calls back' },
  on_call: { value: 'On-call person', note: 'someone answers at night' },
  ai_receptionist: { value: 'AI receptionist', note: 'answers at night' },
};
const MAX_PINS = 12;
/** Below this, "more reviews" is not worth a claim. */
const CLEAR_LEAD = 1.1;

const point = (p: { latitude: number; longitude: number } | null | undefined): LatLng | null => (p ? { lat: p.latitude, lng: p.longitude } : null);
const oneDecimal = (n: number) => Math.round(n * 10) / 10;
const rankText = (avg: number) => (avg > NOT_IN_TOP_20 - 1 ? '20+' : `#${avg}`);
const times = (n: number) => (n === 1 ? 'once' : `${n} times`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const mean = (list: number[]) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
const isNumber = (n: number | null | undefined): n is number => typeof n === 'number';

export function buildLocalReport(i: LocalReportInputs): PublicLocalReport {
  const { run } = i;
  const catalogue = loadCatalogue();
  const byId = new Map(i.checks.filter((c) => c.status !== 'Not checked').map((c) => [c.check_id, c]));
  const status = (id: string) => byId.get(id)?.status ?? null;
  const score: AuditScore = scoreStoredResults(i.checks);

  const rating = run.gbp_rating === null ? null : Number(run.gbp_rating);
  const reviews = run.gbp_review_count;
  const city = run.city ?? run.submitted_city;
  const stats = keywordStats(i.points);
  const main = stats[0] ?? null;
  const rivals = [...i.rivals].sort((a, b) => a.rank - b.rank);
  const rivalReviews = mean(rivals.map((r) => r.review_count).filter(isNumber));
  const rivalRating = mean(rivals.map((r) => (r.rating === null ? null : Number(r.rating))).filter(isNumber));
  const reviewLead = rivalReviews !== null && reviews ? rivalReviews / reviews : null;

  // ---- AI: the first question is shown per assistant, the others are summed up in one line.
  const first = i.answers.filter((a) => a.prompt_no === 1);
  const others = i.answers.filter((a) => a.prompt_no !== 1);
  const engines = first.map((a) => ({ name: a.engine, found: a.named }));
  const engineHits = engines.filter((e) => e.found).length;
  let aiLine: string | null = null;
  if (others.length) {
    const questions = new Set(others.map((a) => a.prompt_no)).size;
    aiLine = `Across ${plural(questions, 'more question')} homeowners ask, you were named ${times(others.filter((a) => a.named).length)}.`;
    const top = ([['rival1_named', 1], ['rival2_named', 2], ['rival3_named', 3]] as const)
      .map(([key, rank]) => ({ name: rivals.find((r) => r.rank === rank)?.name, hits: others.filter((a) => a[key]).length }))
      .filter((r) => r.name && r.hits > 0)
      .sort((a, b) => b.hits - a.hits)[0];
    if (top) aiLine += ` ${top.name} was named ${times(top.hits)}.`;
  }

  // ---- summary
  const health = HEALTH_GROUPS.map(([title, ids]) => {
    const items = ids.flatMap((id) => {
      const s = status(id);
      return s && s !== 'Not checked' ? [{ name: catalogue.checks.find((c) => c.id === id)!.client_name, status: s }] : [];
    });
    return { title, good: items.filter((x) => x.status === 'Pass').length, total: items.length, items };
  });
  const profile = health[0]!;
  const trusted = rating === null ? null : status('F09') === 'Pass';
  const share = main ? main.top3 / main.points : null;
  const seen = share === null ? null : share >= 0.5;

  const verdict =
    trusted && seen === false
      ? { lead: 'Homeowners who find you trust you.', rest: 'Most of them never find you.' }
      : trusted && seen
        ? { lead: 'Homeowners who find you trust you.', rest: 'And most of your area can find you.' }
        : trusted
          ? { lead: 'Homeowners who find you trust you.', rest: 'Here is what to fix next.' }
          : seen === false
            ? { lead: 'Homeowners struggle to find you.', rest: trusted === false ? 'Those who do see a rating that could be higher.' : 'Here is what to fix first.' }
            : seen
              ? { lead: 'Homeowners can find you.', rest: trusted === false ? 'A higher rating would win more of them.' : 'Here is what to fix next.' }
              : { lead: 'Your audit is done.', rest: 'Here is what to fix first.' };

  const parts: SummaryPart[] = [];
  const say = (t: string, tone: Tone | null = null) => parts.push({ t, tone });
  if (rating !== null) {
    say('Customers who find you rate you ');
    say(`${rating} stars`, trusted ? 'good' : 'bad');
    if (profile.total >= 2) {
      say(', with ');
      say(`${profile.good} of ${profile.total} profile checks passing`, profile.good === profile.total ? 'good' : 'bad');
    }
    say('. ');
  }
  if (main) {
    if (seen === false) say('The problem is reach. ');
    say('You average ');
    say(`${rankText(main.avgRank)} on Google Maps`, status('F18') === 'Pass' ? 'good' : 'bad');
    say(` for “${main.keyword}”. `);
  }
  if (rivalReviews !== null && reviews !== null) {
    const versus = ` (${Math.round(rivalReviews)} on average vs your ${reviews})`;
    if (reviewLead === null) {
      say('Your rivals average ');
      say(`${Math.round(rivalReviews)} reviews and you have none yet`, 'bad');
      say('. ');
    } else if (reviewLead >= CLEAR_LEAD) {
      say('Your rivals have ');
      say(`${oneDecimal(reviewLead)}x as many reviews`, 'bad');
      say(`${versus}. `);
    } else if (reviewLead < 1) {
      say('You have ');
      say('more reviews than your rivals', 'good');
      say(`${versus}. `);
    }
  }
  if (engines.length) {
    const where = city ? ` in ${city}` : '';
    if (engineHits === 0) say('No AI assistant we asked named you', 'bad');
    else say(`${engineHits} of ${engines.length} AI assistants named you`, engineHits === engines.length ? 'good' : 'bad');
    say(` as a top HVAC company${where}. `);
  }
  const afterHours = byId.get('C03');
  if (afterHours?.source === 'owner') {
    if (afterHours.status === 'Fail') {
      say('When a call comes in at night or on a weekend, ');
      say('it goes to voicemail', 'bad');
      say('.');
    } else if (afterHours.status === 'Pass') {
      say('Calls at night and on weekends ');
      say('get answered', 'good');
      say('.');
    }
  }
  if (parts.length) parts[parts.length - 1]!.t = parts[parts.length - 1]!.t.trimEnd();

  // ---- tiles
  const tiles: PublicLocalReport['tiles'] = [];
  if (main) tiles.push({ label: 'Google Maps', value: rankText(main.avgRank), note: `average rank, top 3 at ${main.top3} of ${main.points} spots`, tone: status('F18') === 'Pass' ? 'good' : 'bad' });
  if (reviews !== null && rivalReviews !== null) tiles.push({ label: 'Google reviews', value: String(reviews), note: `your rivals average ${Math.round(rivalReviews)}`, tone: status('F08') === 'Pass' ? 'good' : 'bad' });
  if (engines.length) tiles.push({ label: 'AI assistants', value: `${engineHits} of ${engines.length}`, note: 'named you when asked for the best HVAC company', tone: engineHits === engines.length ? 'good' : 'bad' });
  const answer = typeof afterHours?.evidence.answer === 'string' ? AFTER_HOURS_TILE[afterHours.evidence.answer] : undefined;
  if (afterHours && answer) tiles.push({ label: 'After-hours calls', ...answer, tone: afterHours.status === 'Pass' ? 'good' : 'bad' });

  // ---- rivals
  let gap: string | null = null;
  if (rivalReviews !== null && reviews !== null) {
    const more = reviewLead === null ? `they average ${Math.round(rivalReviews)} reviews and you have none yet` : reviewLead >= CLEAR_LEAD ? `they have ${oneDecimal(reviewLead)}x as many reviews` : null;
    const stars = rating === null || rivalRating === null ? null : oneDecimal(rivalRating) - rating;
    if (!more) gap = reviewLead !== null && reviewLead < 1 ? 'you have more reviews than they average.' : 'you have about as many reviews as they do.';
    else if (stars === null) gap = `${more}.`;
    else if (Math.abs(stars) < 0.15) gap = `same star rating, but ${more}.`;
    else gap = stars < 0 ? `your star rating is higher, but ${more}.` : `their star rating is higher, and ${more}.`;
  }

  // ---- fixes
  const foundText = (id: string): string => {
    const row = byId.get(id)!;
    if (id === 'F18' && main) return `You average ${rankText(main.avgRank)} on Google Maps for “${main.keyword}” across your area.`;
    if (id === 'F08' && reviews !== null && rivalReviews !== null) return `You have ${plural(reviews, 'Google review')}. The top ${rivals.length} near you average ${Math.round(rivalReviews)}.`;
    if (id === 'F29' && i.answers.length) return `AI assistants named you in ${i.answers.filter((a) => a.named).length} of ${i.answers.length} answers to questions homeowners ask.`;
    return typeof row.evidence.note === 'string' ? row.evidence.note : '';
  };
  const fixes: PublicLocalReport['fixes'] = [];
  let websiteFix = false;
  for (const f of score.fixes) {
    if (fixes.length === 5) break;
    if (byId.get(f.id)?.evidence.noWebsite) {
      if (!websiteFix) fixes.push({ ...NO_WEBSITE_FIX, linkPhrase: null, linkUrl: null });
      websiteFix = true;
      continue;
    }
    const c = catalogue.checks.find((x) => x.id === f.id)!;
    const phrase = c.link_url ? (c.client_fix.match(/\[([^\]]+)\]/)?.[1] ?? null) : null;
    fixes.push({ title: c.client_name, found: foundText(f.id), text: c.client_fix.replace(/\[([^\]]+)\]/g, '$1'), linkPhrase: phrase, linkUrl: phrase ? c.link_url! : null });
  }

  // ---- map
  const center = point(run.scan_center ?? run.gbp_location);
  const pins = new Map<string, { name: string; location: LatLng }>();
  for (const p of i.points) {
    if (p.keywordNo !== 1) continue;
    for (const t of p.top3) if (t.location && t.name && t.placeId !== run.place_id && !pins.has(t.placeId) && pins.size < MAX_PINS) pins.set(t.placeId, { name: t.name, location: point(t.location)! });
  }

  const listed = new Map(i.directories.map((d) => [d.directory_name, d.status === 'Listed']));
  const summaryScore = (s: AuditScore['found']) => (s.score === null || s.grade === null ? null : { score: s.score, grade: s.grade });
  return {
    business: {
      name: run.business_name ?? run.submitted_name,
      address: run.gbp_address,
      city,
      rating,
      reviewCount: reviews,
      phone: run.gbp_phone,
      website: run.website ?? run.gbp_website,
      mapsUrl: run.gbp_maps_url,
      location: point(run.gbp_location),
      serviceArea: run.service_area_business === true,
    },
    checkedOn: (run.unlocked_at ?? run.created_at).toISOString(),
    checksDone: byId.size,
    scores: { found: summaryScore(score.found), catch: summaryScore(score.catch) },
    summary: { verdict, parts },
    tiles,
    rivals: rivals.length
      ? {
          // Without a grid the rivals come from one search for HVAC contractors in the city.
          keyword: main?.keyword ?? 'hvac contractor',
          ownAvgRank: main?.avgRank ?? null,
          items: rivals.map((r) => ({ rank: r.rank, name: r.name, rating: r.rating === null ? null : Number(r.rating), reviewCount: r.review_count, location: point(r.location) })),
          gap,
        }
      : null,
    grid:
      main && center
        ? {
            areaMiles: Number(run.area_miles),
            center,
            keywords: stats.map((s) => ({
              keyword: s.keyword,
              avgRank: s.avgRank,
              top3: s.top3,
              centerRank: s.centerRank,
              points: i.points
                .filter((p) => p.keywordNo === s.keywordNo)
                .map((p) => ({
                  row: p.row,
                  col: p.col,
                  lat: p.lat,
                  lng: p.lng,
                  rank: p.rank,
                  top: p.top3.map((t) => ({ name: t.name, rating: t.rating, reviewCount: t.reviewCount, you: t.placeId === run.place_id })),
                })),
            })),
            pins: [...pins.values()],
          }
        : null,
    ai: engines.length ? { question: first[0]!.prompt_text, engines, line: aiLine } : null,
    health: health.filter((g) => g.total > 0),
    fixes,
    directories: directoriesJson.directories.map((d) =>
      d.name === 'Google Business Profile' && run.place_id && run.business_name
        ? { name: d.name, url: run.gbp_maps_url ?? d.url, listed: true }
        : { name: d.name, url: d.url, listed: listed.get(d.name) ?? null },
    ),
    bookingUrl: i.bookingUrl,
    pdfReady: i.pdfReady,
  };
}

export interface LocalReportService {
  /** Null for audits that did not come from the audit page. */
  getPublic(auditId: string, pdfReady: boolean): Promise<PublicLocalReport | null>;
}

export function createLocalReportService(deps: { pool: Pool; bookingUrl: string }): LocalReportService {
  const { pool } = deps;
  return {
    async getPublic(auditId, pdfReady) {
      const run = await findRunById(pool, auditId);
      if (!run) return null;
      const [checks, rivals, points, answers, directories] = await Promise.all([
        findCheckResultsByAuditId(pool, auditId),
        findRivalsByAuditId(pool, auditId),
        findGridPoints(pool, auditId),
        findAiAnswersByAuditId(pool, auditId),
        pool.query<{ directory_name: string; status: string }>('SELECT directory_name, status FROM directory_status WHERE audit_id = $1', [auditId]),
      ]);
      return buildLocalReport({ run, checks, rivals, points, answers, directories: directories.rows, bookingUrl: deps.bookingUrl, pdfReady });
    },
  };
}
