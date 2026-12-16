/**
 * Rytsense Free HVAC Audit: catalogue + scoring engine (build brief milestone 1).
 * Brief: docs/hvac-audit/BUILD-BRIEF.md section 8. Config: lib/hvac-audit/config/*.json.
 *
 * Pure functions only: no I/O, no UI. Thresholds, weights, grades and labels come from the
 * config files; the only constants here are the C06 form_length bands, which checks.json
 * states only in its rule text ("Pass = 1-5 fields. Partial = 6-8. Fail = 9+ or no form").
 * A test asserts that rule text, so a config change cannot silently drift from this code.
 *
 * Rules that must hold (brief section 3):
 * - Anything not measured is "Not checked": left out of the score, never a fail.
 * - Scores are always recalculated from inputs; nothing here accepts a score override.
 */

import checksJson from './config/checks.json';
import reportRulesJson from './config/report_rules.json';

export type Status = 'Pass' | 'Partial' | 'Fail' | 'Not checked';
export type ScoreName = 'Found' | 'Catch';
export type CheckKind = 'pick' | 'higher_is_better' | 'lower_is_better' | 'ratio' | 'form_length' | 'ai_score';

export interface Check {
  id: string;
  score: ScoreName;
  area: string;
  internal_name: string;
  client_name: string;
  weight: number;
  kind: CheckKind;
  pass_at: number | null;
  partial_at: number | null;
  rule: string;
  data_source: string;
  collected_by: string;
  internal_fix: string;
  client_fix: string;
  link_phrase: string | null;
  link_url: string | null;
  effort: string;
}

export interface Catalogue {
  version: string;
  areas_client_names: Record<string, string>;
  checks: Check[];
}

export interface ReportRules {
  grades: { min: number; label: string }[];
  coverage_label: { full_if_coverage_at_least: number; full: string; provisional: string };
  status_factor: Record<Status, number | null>;
}

/** F18: a business that is not in the map pack at all is entered as 99. */
export const NOT_RANKED = 99;

/** C06 form_length bands (from the C06 rule text, see header comment). */
export const FORM_LENGTH = { passMax: 5, partialMax: 8 } as const;

const KINDS: CheckKind[] = ['pick', 'higher_is_better', 'lower_is_better', 'ratio', 'form_length', 'ai_score'];
const STATUSES: Status[] = ['Pass', 'Partial', 'Fail', 'Not checked'];
const EPS = 1e-9;

/** Round away float noise (e.g. 53.900000000000006 -> 53.9). */
const tidy = (n: number) => Math.round(n * 1e6) / 1e6;

// ---------------------------------------------------------------- catalogue

/**
 * Validate and return the catalogue. Throws when the config is not usable, including when
 * Found or Catch weights do not total exactly 100 (brief section 8).
 */
export function loadCatalogue(raw: unknown = checksJson): Catalogue {
  const cat = raw as Catalogue;
  if (!cat || !Array.isArray(cat.checks) || !cat.version) throw new Error('checks.json: missing version or checks');
  const seen = new Set<string>();
  const totals: Record<ScoreName, number> = { Found: 0, Catch: 0 };
  for (const c of cat.checks) {
    if (seen.has(c.id)) throw new Error(`checks.json: duplicate id ${c.id}`);
    seen.add(c.id);
    if (c.score !== 'Found' && c.score !== 'Catch') throw new Error(`${c.id}: unknown score "${c.score}"`);
    if (!KINDS.includes(c.kind)) throw new Error(`${c.id}: unknown kind "${c.kind}"`);
    if (!(typeof c.weight === 'number' && c.weight > 0)) throw new Error(`${c.id}: weight must be a positive number`);
    if (!cat.areas_client_names?.[c.area]) throw new Error(`${c.id}: area "${c.area}" has no client name`);
    const needsThresholds = c.kind === 'higher_is_better' || c.kind === 'lower_is_better' || c.kind === 'ratio' || c.kind === 'ai_score';
    if (needsThresholds && (typeof c.pass_at !== 'number' || typeof c.partial_at !== 'number')) {
      throw new Error(`${c.id}: kind ${c.kind} needs numeric pass_at and partial_at`);
    }
    totals[c.score] += c.weight;
  }
  for (const s of ['Found', 'Catch'] as ScoreName[]) {
    if (Math.abs(totals[s] - 100) > EPS) throw new Error(`checks.json: ${s} weights total ${totals[s]}, expected 100`);
  }
  return cat;
}

export function loadReportRules(raw: unknown = reportRulesJson): ReportRules {
  const r = raw as ReportRules;
  if (!r?.grades?.length || !r.coverage_label || !r.status_factor) throw new Error('report_rules.json: missing grades, coverage_label or status_factor');
  return r;
}

// ---------------------------------------------------------------- AI score

export interface AiAggregate {
  /** Scored answers recorded (normally 30 = 10 prompts x 3 engines). */
  answers: number;
  /** Answers that named the business. */
  named: number;
  /** One position per named answer: 1 = first/top pick, 2 = named 2nd or 3rd, 3 = later or only mentioned. */
  positions: number[];
  /** Named answers that were also accurate. */
  accurate_named: number;
  /** Total times the top 3 rivals were named across all answers. */
  rival_mentions: number;
}

export interface AiScore {
  coverage: number;
  share_of_voice: number;
  position: number;
  accuracy: number;
  ai_score: number;
}

const POSITION_WEIGHT: Record<number, number> = { 1: 1.0, 2: 0.6, 3: 0.3 };

/**
 * ai_prompts.json formula. Returns null when there are no answers (F29 = Not checked).
 */
export function computeAiScore(a: AiAggregate): AiScore | null {
  if (!a || !a.answers) return null;
  if (a.named < 0 || a.named > a.answers) throw new Error('AI score: named must be between 0 and answers');
  if (a.positions.length !== a.named) throw new Error('AI score: need exactly one position per named answer');
  if (a.accurate_named < 0 || a.accurate_named > a.named) throw new Error('AI score: accurate_named must be between 0 and named');
  const coverage = a.named / a.answers;
  const sovDen = a.named + a.rival_mentions;
  const share_of_voice = sovDen > 0 ? a.named / sovDen : 0;
  let position = 0;
  if (a.named > 0) {
    let sum = 0;
    for (const p of a.positions) {
      if (!(p in POSITION_WEIGHT)) throw new Error(`AI score: position must be 1, 2 or 3 (got ${p})`);
      sum += POSITION_WEIGHT[p];
    }
    position = sum / a.named;
  }
  const accuracy = a.named > 0 ? a.accurate_named / a.named : 0;
  const ai_score = Math.round(tidy(40 * coverage + 25 * share_of_voice + 20 * position + 15 * accuracy));
  return { coverage, share_of_voice, position, accuracy, ai_score };
}

/** One recorded scored answer (ai_answers table), as far as the score needs it. */
export interface AiAnswerRow {
  named: boolean;
  position?: number | null;
  accurate?: boolean;
  rival1_named?: boolean;
  rival2_named?: boolean;
  rival3_named?: boolean;
}

/** Build the aggregate from recorded answers. "Named" only counts answers that name the business. */
export function aggregateAiAnswers(rows: AiAnswerRow[]): AiAggregate {
  const named = rows.filter((r) => r.named);
  return {
    answers: rows.length,
    named: named.length,
    positions: named.map((r) => {
      if (r.position == null) throw new Error('AI answers: a named answer needs a position');
      return r.position;
    }),
    accurate_named: named.filter((r) => r.accurate).length,
    rival_mentions: rows.reduce((n, r) => n + (r.rival1_named ? 1 : 0) + (r.rival2_named ? 1 : 0) + (r.rival3_named ? 1 : 0), 0),
  };
}

// ---------------------------------------------------------------- per-check status

/** A check's input: a status for pick checks, a measured number for the others, or nothing. */
export type CheckInput = Status | number | null | undefined;

export interface AuditInputs {
  /** Check id -> input. Missing ids are Not checked. F08 may be given directly as the ratio. */
  values: Record<string, CheckInput>;
  /** F08 ratio inputs, used when values.F08 is not given. */
  own_review_count?: number | null;
  /** Google rating from Place Details; the F09 input when values.F09 is not given. */
  own_rating?: number | null;
  rival_review_counts?: number[] | null;
}

export interface CheckResult {
  id: string;
  score: ScoreName;
  area: string;
  status: Status;
  /** The measured number used (ratio for F08, AI score for F29), or null. */
  value: number | null;
  factor: number | null;
  earned: number;
  assessed: number;
  lost: number;
}

const isNotChecked = (v: CheckInput) => v === null || v === undefined || v === 'Not checked';

function num(check: Check, v: CheckInput): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new Error(`${check.id} (${check.kind}) needs a number, got ${JSON.stringify(v)}`);
  }
  return v;
}

function band(value: number, passAt: number, partialAt: number, lowerIsBetter: boolean): Status {
  if (lowerIsBetter) {
    if (value <= passAt + EPS) return 'Pass';
    if (value <= partialAt + EPS) return 'Partial';
    return 'Fail';
  }
  if (value >= passAt - EPS) return 'Pass';
  if (value >= partialAt - EPS) return 'Partial';
  return 'Fail';
}

/** Resolve the F08 ratio: given directly, or own / rival average. Null = Not checked. */
export function reviewRatio(inputs: AuditInputs): number | null {
  const direct = inputs.values?.F08;
  if (!isNotChecked(direct)) return typeof direct === 'number' ? direct : NaN;
  const own = inputs.own_review_count;
  const rivals = (inputs.rival_review_counts || []).filter((n) => typeof n === 'number' && Number.isFinite(n));
  if (typeof own !== 'number' || !rivals.length) return null;
  const avg = rivals.reduce((a, b) => a + b, 0) / rivals.length;
  if (avg <= 0) return null;
  return own / avg;
}

/** Turn one check's input into status + numbers (brief section 8 table). */
export function scoreCheck(check: Check, inputs: AuditInputs, rules: ReportRules = loadReportRules()): CheckResult {
  let raw = inputs.values?.[check.id];
  if (check.id === 'F09' && isNotChecked(raw) && typeof inputs.own_rating === 'number') raw = inputs.own_rating;
  let status: Status;
  let value: number | null = null;
  let factor: number | null;

  switch (check.kind) {
    case 'pick': {
      if (isNotChecked(raw)) { status = 'Not checked'; break; }
      if (typeof raw !== 'string' || !STATUSES.includes(raw as Status)) {
        throw new Error(`${check.id} (pick) needs Pass, Partial, Fail or Not checked, got ${JSON.stringify(raw)}`);
      }
      status = raw as Status;
      break;
    }
    case 'higher_is_better':
    case 'lower_is_better': {
      if (isNotChecked(raw)) { status = 'Not checked'; break; }
      value = num(check, raw);
      status = band(value, check.pass_at as number, check.partial_at as number, check.kind === 'lower_is_better');
      break;
    }
    case 'ratio': {
      const r = reviewRatio(inputs);
      if (r === null) { status = 'Not checked'; break; }
      value = num(check, r);
      status = band(value, check.pass_at as number, check.partial_at as number, false);
      break;
    }
    case 'form_length': {
      if (isNotChecked(raw)) { status = 'Not checked'; break; }
      value = num(check, raw);
      if (value < 0 || !Number.isInteger(value)) throw new Error(`${check.id}: field count must be a whole number >= 0`);
      status = value === 0 ? 'Fail' : value <= FORM_LENGTH.passMax ? 'Pass' : value <= FORM_LENGTH.partialMax ? 'Partial' : 'Fail';
      break;
    }
    case 'ai_score': {
      if (isNotChecked(raw)) { status = 'Not checked'; break; }
      value = num(check, raw);
      if (value < 0 || value > 100) throw new Error(`${check.id}: AI score must be 0-100`);
      status = band(value, check.pass_at as number, check.partial_at as number, false);
      break;
    }
    default:
      throw new Error(`${check.id}: unknown kind`);
  }

  if (status === 'Not checked') {
    factor = null;
  } else if (check.kind === 'ai_score') {
    factor = (value as number) / 100; // continuous, not the status factor
  } else {
    factor = rules.status_factor[status] as number;
  }
  const assessed = status === 'Not checked' ? 0 : check.weight;
  const earned = factor === null ? 0 : tidy(check.weight * factor);
  return { id: check.id, score: check.score, area: check.area, status, value, factor, earned, assessed, lost: tidy(assessed - earned) };
}

// ---------------------------------------------------------------- audit totals

export interface ScoreSummary {
  earned: number;
  assessed: number;
  /** 0-100, or null when nothing was assessed (report shows "No data yet"). */
  score: number | null;
  /** sum(assessed) / 100. Internal only, never shown to the client. */
  coverage: number;
  /** "Full score" / "Provisional (public data only)". Internal only. */
  label: string;
  /** Strong / Fair / Weak / Critical, or null with no score. */
  grade: string | null;
}

export interface AreaResult {
  area: string;
  client_name: string;
  score: ScoreName;
  earned: number;
  assessed: number;
  /** earned / assessed (0-1), or null when no item in the area was checked. */
  result: number | null;
  checked: number;
  passed: number;
}

export interface Fix {
  id: string;
  lost: number;
  status: Status;
}

export interface AuditScore {
  catalogue_version: string;
  checks: CheckResult[];
  found: ScoreSummary;
  catch: ScoreSummary;
  areas: AreaResult[];
  /** All checks with lost > 0, ranked; report uses [0..5) as top fixes and [5..8) as next fixes. */
  fixes: Fix[];
  top_fixes: Fix[];
  next_fixes: Fix[];
}

export function gradeFor(score: number | null, rules: ReportRules = loadReportRules()): string | null {
  if (score === null) return null;
  const sorted = [...rules.grades].sort((a, b) => b.min - a.min);
  return (sorted.find((g) => score >= g.min) || sorted[sorted.length - 1]).label;
}

function summarise(results: CheckResult[], rules: ReportRules): ScoreSummary {
  const earned = tidy(results.reduce((n, r) => n + r.earned, 0));
  const assessed = tidy(results.reduce((n, r) => n + r.assessed, 0));
  const score = assessed > 0 ? Math.round(tidy((earned / assessed) * 100)) : null;
  const coverage = tidy(assessed / 100);
  const cl = rules.coverage_label;
  return {
    earned,
    assessed,
    score,
    coverage,
    label: coverage >= cl.full_if_coverage_at_least - EPS ? cl.full : cl.provisional,
    grade: gradeFor(score, rules),
  };
}

/** Score a whole audit from its inputs. Same inputs always give the same output. */
export function scoreAudit(inputs: AuditInputs, catalogue: Catalogue = loadCatalogue(), rules: ReportRules = loadReportRules()): AuditScore {
  const known = new Set(catalogue.checks.map((c) => c.id));
  for (const id of Object.keys(inputs.values || {})) {
    if (!known.has(id)) throw new Error(`Unknown check id in inputs: ${id}`);
  }
  const checks = catalogue.checks.map((c) => scoreCheck(c, inputs, rules));

  const areaOrder: string[] = [];
  for (const c of catalogue.checks) if (!areaOrder.includes(c.area)) areaOrder.push(c.area);
  const areas: AreaResult[] = areaOrder.map((area) => {
    const rs = checks.filter((r) => r.area === area);
    const earned = tidy(rs.reduce((n, r) => n + r.earned, 0));
    const assessed = tidy(rs.reduce((n, r) => n + r.assessed, 0));
    return {
      area,
      client_name: catalogue.areas_client_names[area],
      score: rs[0].score,
      earned,
      assessed,
      result: assessed > 0 ? earned / assessed : null,
      checked: rs.filter((r) => r.status !== 'Not checked').length,
      passed: rs.filter((r) => r.status === 'Pass').length,
    };
  });

  // lost desc; ties keep catalogue order (F01..F29, C01..C16). Array.sort is stable.
  const fixes: Fix[] = checks
    .filter((r) => r.lost > EPS)
    .map((r) => ({ id: r.id, lost: r.lost, status: r.status }))
    .sort((a, b) => (Math.abs(b.lost - a.lost) > EPS ? b.lost - a.lost : 0));

  return {
    catalogue_version: catalogue.version,
    checks,
    found: summarise(checks.filter((r) => r.score === 'Found'), rules),
    catch: summarise(checks.filter((r) => r.score === 'Catch'), rules),
    areas,
    fixes,
    top_fixes: fixes.slice(0, 5),
    next_fixes: fixes.slice(5, 8),
  };
}
