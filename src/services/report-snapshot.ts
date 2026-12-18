/**
 * Builds the public, frozen snapshot of an instant preview report.
 *
 * Wording comes from checks.json (client_name, client_fix) and report_rules.json, except the
 * few preview-only texts below (the reviewed report's wording promises things this
 * automatic preview does not do, such as a rival comparison).
 * Never included (report_rules.never_show_client + privacy): check IDs (F##, C##, T##), rule
 * text, points, coverage %, product names, delivery time, any lead contact detail, and any
 * Google Places / Business Profile data.
 */
import reportRulesJson from '../hvac-audit/config/report_rules.json';
import type { AuditScore, Catalogue, Check, Status } from '../hvac-audit/scoring';
import {
  buildDefaultPlatformVisibility,
  type AiPlatformVisibilityReport,
  type AiReadinessReport,
} from './ai-readiness.service';
import { computeOverallScore } from './overall-score';
import type { FullPageSpeedReport } from './pagespeed.service';
import { buildClientRecommendationMeta, buildDynamicRecommendationSteps } from './recommendations';
import type { BusinessCategory, MeasuredCheck, TechnicalFinding } from './website-audit/checks';

interface Rules {
  client_labels: Record<Status, string>;
  impact_tag: { min_points_lost: number; label: string }[];
  area_finding: { all_pass: string; one_checked: string; default: string; none_checked: string };
  what_we_found: { not_checked: string };
  what_to_do: { pass: string; not_checked: string };
  footer: string;
}
const RULES = reportRulesJson as unknown as Rules;

export interface FixText {
  text: string;
  linkPhrase: string | null;
  linkUrl: string | null;
}

export interface ReportItem {
  name: string;
  score: 'Found' | 'Catch';
  status: Status | 'Not applicable';
  label: string;
  found: string;
  todo: FixText;
  effort: string | null;
  impact: string | null;
  tested: boolean;
  priority?: number;
  explanation?: string;
  steps?: string[];
}

/** A technical finding as shown to the lead: no internal ID. */
export type PublicTechnicalFinding = Omit<TechnicalFinding, 'id'>;

export interface PublicBusinessInfo {
  website: string;
  name?: string | null;
  address?: string | null;
  phone?: string | null;
  rating?: number | null;
  reviewCount?: number | null;
  primaryType?: string | null;
  openingHours?: unknown;
  placeId?: string | null;
}

export interface PublicSnapshot {
  version: 1;
  kind: 'instant_preview';
  reportType: 'instant_preview';
  reportStatus: 'ready';
  /** Always true: every instant preview is provisional (decision 2). */
  provisional: true;
  /** Label to show prominently on the report. */
  provisionalLabel: string;
  generatedAt: string;
  expiresAt: string;
  /** Audited website (and GBP business fields when already verified). */
  business: PublicBusinessInfo;
  summary: {
    overallScore: number | null;
    overallGrade: string | null;
    checked: number;
    total: number;
  };
  scores: {
    overall: { score: number | null; grade: string | null; checked: number; total: number };
    found: { score: number | null; grade: string | null; checked: number; total: number };
    catch: { score: number | null; grade: string | null; checked: number; total: number };
  };
  preliminaryNote: string;
  strengths: string[];
  topFixes: ReportItem[];
  nextFixes: ReportItem[];
  areas: { name: string; score: 'Found' | 'Catch'; result: number | null; finding: string; items: ReportItem[] }[];
  technical: PublicTechnicalFinding[];
  pageSpeed?: FullPageSpeedReport | null;
  aiVisibility: { status: string; score: number | null; providers: unknown[]; error?: string | null };
  aiReadiness?: AiReadinessReport | null;
  aiPlatformVisibility?: AiPlatformVisibilityReport | null;
  competitors: { status: string; items: unknown[]; error?: string | null };
  directories: null;
  evidence: { testedChecks: number; totalChecks: number; technicalChecks: number };
  notices: string[];
  /** Data-source credits to show with the report (e.g. Google PageSpeed Insights). */
  attributions: string[];
  footer: string;
}

export const PROVISIONAL_LABEL = 'Provisional';

export const PRELIMINARY_NOTE =
  'Provisional score from an automatic check of your public website. Many items need a person to verify them. Items this check could not confirm, such as your Google profile, reviews and AI search answers, are marked Not checked and left out of the score, never counted as a fail.';

/** Preview-only "what to do" for an item the automatic check could not confirm. */
export const PREVIEW_NOT_CHECKED_TODO = 'This instant check could not confirm this item.';

export const PAGESPEED_ATTRIBUTION = 'Mobile speed score from Google PageSpeed Insights.';

/** The reviewed-report footer without the sentence about a rival comparison the preview does not make. */
export function previewFooter(date: string): string {
  return RULES.footer
    .replace('{date}', date)
    .replace(/\s*Reviews and Maps results are compared with your top 3 local rivals\./, '');
}

function fixText(
  check: Check,
  businessCategory?: BusinessCategory,
  evidence?: Record<string, unknown>,
  result?: { status: Status },
  finding = '',
): FixText {
  const steps = buildDynamicRecommendationSteps({
    check,
    result: result as Parameters<typeof buildDynamicRecommendationSteps>[0]['result'],
    finding,
    evidence,
    businessCategory,
  });
  const m = check.client_fix.match(/\[([^\]]+)\]/);
  const dynamicText = steps.join(' ');
  const fallbackText = check.client_fix.replace(/\[([^\]]+)\]/g, '$1');
  const usedFallback = dynamicText === fallbackText;
  return {
    text: dynamicText || fallbackText,
    linkPhrase: usedFallback && m && check.link_url ? m[1]! : null,
    linkUrl: usedFallback && m && check.link_url ? check.link_url : null,
  };
}

function impactFor(lost: number): string | null {
  if (lost <= 0) return null;
  return RULES.impact_tag.find((t) => lost >= t.min_points_lost)?.label ?? null;
}

const STRENGTH_ITEMS: [string, string][] = [
  ['C05', 'Online booking in place'],
  ['C01', 'Tap-to-call on every page'],
  ['F22', 'Secure, phone-friendly website'],
  ['C10', 'Licences and guarantees shown'],
  ['F15', 'A page for every service'],
  ['C13', 'Clear emergency message'],
];

export function buildSnapshot(input: {
  score: AuditScore;
  catalogue: Catalogue;
  measured: Record<string, MeasuredCheck>;
  technical: TechnicalFinding[];
  notices: string[];
  website: string;
  business?: PublicBusinessInfo;
  businessCategory?: BusinessCategory;
  pageSpeed?: FullPageSpeedReport | null;
  aiVisibility?: PublicSnapshot['aiVisibility'];
  aiReadiness?: AiReadinessReport | null;
  aiPlatformVisibility?: AiPlatformVisibilityReport | null;
  competitors?: PublicSnapshot['competitors'];
  generatedAt: Date;
  expiresAt: Date;
}): PublicSnapshot {
  const { score, catalogue, measured } = input;
  const byId = new Map(catalogue.checks.map((c) => [c.id, c]));
  const resultById = new Map(score.checks.map((r) => [r.id, r]));

  const item = (id: string, priority?: number): ReportItem => {
    const c = byId.get(id)!;
    const r = resultById.get(id)!;
    const isNa = Boolean(measured[id]?.notApplicable);
    const tested = r.status !== 'Not checked' && !isNa;
    const foundText = tested
      ? (measured[id]?.finding ?? '')
      : isNa
        ? (measured[id]?.finding ?? 'Not applicable for this business category.')
        : RULES.what_we_found.not_checked;
    const base: ReportItem = {
      name: c.client_name,
      score: c.score,
      status: isNa ? 'Not applicable' : r.status,
      label: isNa ? 'Not applicable' : (RULES.client_labels[r.status] ?? r.status),
      found: foundText,
      todo: r.status === 'Pass'
        ? { text: RULES.what_to_do.pass, linkPhrase: null, linkUrl: null }
        : isNa
          ? { text: 'Not applicable for this business category.', linkPhrase: null, linkUrl: null }
          : tested
            ? fixText(c, input.businessCategory, measured[id]?.evidence, r, foundText)
            : { text: PREVIEW_NOT_CHECKED_TODO, linkPhrase: null, linkUrl: null },
      effort: tested && r.status !== 'Pass' ? c.effort : null,
      impact: impactFor(r.lost),
      tested,
    };
    if (priority !== undefined) {
      const rec = buildClientRecommendationMeta({
        priority,
        check: c,
        result: r,
        finding: foundText,
        evidence: measured[id]?.evidence,
        businessCategory: input.businessCategory,
      });
      base.priority = rec.priority;
      base.explanation = rec.explanation;
      base.steps = rec.steps;
    }
    return base;
  };

  const areas = score.areas.map((a) => {
    const ids = catalogue.checks.filter((c) => c.area === a.area).map((c) => c.id);
    const items = ids.map((id) => item(id));
    const checkedItems = items.filter((i) => i.tested);
    const worst = ids
      .map((id) => resultById.get(id)!)
      .filter((r) => r.status !== 'Not checked' && r.lost > 0)
      .sort((x, y) => y.lost - x.lost)[0];
    let finding: string;
    if (!checkedItems.length) finding = RULES.area_finding.none_checked;
    else if (checkedItems.every((i) => i.status === 'Pass')) finding = RULES.area_finding.all_pass;
    else if (checkedItems.length === 1) finding = RULES.area_finding.one_checked.replace('{item}', worst ? byId.get(worst.id)!.client_name : checkedItems[0]!.name);
    else
      finding = RULES.area_finding.default
        .replace('{passed}', String(a.passed))
        .replace('{checked}', String(a.checked))
        .replace('{is|are}', a.passed === 1 ? 'is' : 'are')
        .replace('{worst_item}', worst ? byId.get(worst.id)!.client_name : '');
    return { name: a.client_name, score: a.score, result: a.result === null ? null : Math.round(a.result * 100), finding, items };
  });

  const strengths: string[] = [];
  for (const a of score.areas) {
    const areaTotal = catalogue.checks.filter((c) => c.area === a.area).length;
    if (a.result !== null && a.checked >= 2 && a.checked === areaTotal && a.result >= 0.9 && strengths.length < 4) {
      strengths.push(`${a.client_name}: ${Math.round(a.result * 100)}% in good shape (${a.checked}/${areaTotal} checked)`);
    }
  }
  for (const [id, text] of STRENGTH_ITEMS) if (strengths.length < 4 && resultById.get(id)?.status === 'Pass') strengths.push(text);

  const count = (s: 'Found' | 'Catch') => {
    const rs = score.checks.filter((r) => r.score === s && !measured[r.id]?.notApplicable);
    return { checked: rs.filter((r) => r.status !== 'Not checked').length, total: rs.length };
  };

  const attributions: string[] = [];
  if (resultById.get('F21') && resultById.get('F21')!.status !== 'Not checked') attributions.push(PAGESPEED_ATTRIBUTION);

  const overall = computeOverallScore(score);
  const naCount = score.checks.filter((r) => Boolean(measured[r.id]?.notApplicable)).length;
  const applicableTotal = Math.max(0, overall.total - naCount);

  return {
    version: 1,
    kind: 'instant_preview',
    reportType: 'instant_preview',
    reportStatus: 'ready',
    provisional: true,
    provisionalLabel: PROVISIONAL_LABEL,
    generatedAt: input.generatedAt.toISOString(),
    expiresAt: input.expiresAt.toISOString(),
    business: input.business ?? { website: input.website },
    summary: {
      overallScore: overall.score,
      overallGrade: overall.grade,
      checked: overall.checked,
      total: applicableTotal,
    },
    scores: {
      overall: { score: overall.score, grade: overall.grade, checked: overall.checked, total: applicableTotal },
      found: { score: score.found.score, grade: score.found.grade, ...count('Found') },
      catch: { score: score.catch.score, grade: score.catch.grade, ...count('Catch') },
    },
    preliminaryNote: PRELIMINARY_NOTE,
    strengths,
    topFixes: score.top_fixes.map((f, idx) => item(f.id, idx + 1)),
    nextFixes: score.next_fixes.map((f, idx) => item(f.id, score.top_fixes.length + idx + 1)),
    areas,
    technical: input.technical.map(({ id: _id, ...rest }) => rest),
    ...(input.pageSpeed ? { pageSpeed: input.pageSpeed } : {}),
    aiVisibility: input.aiVisibility ?? { status: 'not_collected', score: null, providers: [] },
    ...(input.aiReadiness !== undefined ? { aiReadiness: input.aiReadiness } : {}),
    aiPlatformVisibility: input.aiPlatformVisibility ?? buildDefaultPlatformVisibility(),
    competitors: input.competitors ?? { status: 'not_collected', items: [] },
    directories: null,
    evidence: {
      testedChecks: overall.checked,
      totalChecks: applicableTotal,
      technicalChecks: input.technical.filter((t) => t.tested).length,
    },
    notices: input.notices,
    attributions,
    footer: previewFooter(input.generatedAt.toISOString().slice(0, 10)),
  };
}
