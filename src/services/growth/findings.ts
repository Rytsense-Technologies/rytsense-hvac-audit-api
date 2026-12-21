/**
 * Stored evidence -> report findings and category scores.
 *
 * Points come only from the Milestone 1 engine (scoreAudit). A check without evidence stays
 * Not Checked: it earns nothing, costs nothing and is listed with the reason.
 */
import { loadCatalogue, loadReportRules, scoreAudit, type AuditScore, type Catalogue, type CheckInput, type CheckResult, type ReportRules } from '../../hvac-audit/scoring';
import type { StoredCheckResultRow } from '../../repositories/check-results.repository';
import { computeOverallScore } from '../overall-score';
import { siteDomain } from '../places.service';
import { usPhoneDigits } from '../website-audit/analyze';
import { LOCATION_PAGE_CAP, type WebsiteProfile } from '../website-audit/profile';
import { CHECK_MAP, MISSING_TEXT, type MissingReason } from './check-map';
import type { CategoryScore, GrowthCategory, GrowthFinding, GrowthStatus, Verification } from './types';

export type CheckRow = StoredCheckResultRow & { updated_at?: Date | null };

export interface AppliedCorrection {
  checkId: string;
  input: CheckInput;
  notApplicable: boolean;
  note: string;
}

export interface FindingsInput {
  rows: CheckRow[];
  corrections?: AppliedCorrection[];
  profile: WebsiteProfile | null;
  noGbp: boolean;
  submittedAt: Date | null;
  google: {
    collectedAt: string | null;
    placeId: string | null;
    phone: string | null;
    website: string | null;
    hasHours: boolean;
    rating: number | null;
    reviewCount: number | null;
  };
  rivalReviewCounts: number[];
  catalogue?: Catalogue;
  rules?: ReportRules;
}

/**
 * Minimum evidence for a score. A section needs at least 5 completed checks: real audits that
 * read the website complete 12-13 website checks and 8-9 Google and local checks, while a
 * failed homepage load leaves 0-3. The overall score also needs a quarter of the 45 checks
 * (12), a score in both sections and at least one check from Google data, so it never rests
 * on one side of the audit alone.
 */
export const MIN_CATEGORY_CHECKS = 5;
export const MIN_OVERALL_CHECKS = 12;

const STATUS: Record<CheckResult['status'], GrowthStatus> = { Pass: 'good', Partial: 'needs_improvement', Fail: 'needs_attention', 'Not checked': 'not_checked' };

export function scoreStatus(score: number | null, rules: ReportRules): GrowthStatus {
  if (score === null) return 'not_checked';
  // Same bands as the existing grades: 80+ Strong, 60-79 Fair, below 60 Weak or Critical.
  const [strong, fair] = [...rules.grades].sort((a, b) => b.min - a.min);
  return score >= strong!.min ? 'good' : score >= fair!.min ? 'needs_improvement' : 'needs_attention';
}

function verificationOf(row: CheckRow): Verification {
  if (row.source === 'reviewer' || row.source === 'owner') return 'verified';
  // F21 and C12 are lab measurements of the page, not facts about the business.
  return row.source === 'api' && row.check_id !== 'F21' && row.check_id !== 'C12' ? 'verified' : 'automated_observation';
}

function sourceOf(row: CheckRow, placeId: string | null): GrowthFinding['source'] {
  const url = typeof row.evidence?.url === 'string' ? row.evidence.url : null;
  switch (row.source) {
    case 'api':
      return row.check_id === 'F21' || row.check_id === 'C12'
        ? { type: 'pagespeed', label: 'Google PageSpeed Insights', url }
        : { type: 'google_places', label: 'Google Business Profile', url: placeId ? mapsUrl(placeId) : null };
    case 'ai_run':
      return { type: 'ai', label: 'AI assistant answers', url: null };
    case 'owner':
      return { type: 'owner', label: 'Provided by you', url: null };
    case 'reviewer':
      return { type: 'reviewer', label: 'Checked by a Rytsense reviewer', url };
    default:
      return { type: 'website', label: 'Your website', url };
  }
}

export const mapsUrl = (placeId: string) => `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(placeId)}`;

/** Customer wording for notes that are too technical as stored. */
function findingText(row: CheckRow, input: FindingsInput): string {
  const e = row.evidence ?? {};
  const note = typeof e.note === 'string' ? e.note.trim() : '';
  const human = row.source === 'reviewer' || row.source === 'owner';
  if (!human) {
    if (row.check_id === 'F08' && input.google.reviewCount !== null && input.rivalReviewCounts.length) {
      const n = input.rivalReviewCounts.length;
      const avg = Math.round(input.rivalReviewCounts.reduce((a, b) => a + b, 0) / n);
      return `You have ${input.google.reviewCount} Google review${input.google.reviewCount === 1 ? '' : 's'}. ${n === 1 ? 'The local competitor we compared has' : `The ${n} local competitors we compared average`} ${avg}.`;
    }
    if (row.check_id === 'F09' && input.google.rating !== null) return `Your Google rating is ${input.google.rating.toFixed(1)} out of 5.`;
    if (row.check_id === 'F29' && typeof e.named === 'number' && typeof e.answers === 'number') {
      return `AI assistants named your business in ${e.named} of ${e.answers} answers to local HVAC questions.`;
    }
    if (row.check_id === 'F21' && typeof row.raw_value === 'number') return `Your homepage scored ${row.raw_value} out of 100 in Google's mobile speed test.`;
    if (row.check_id === 'F22' && row.status !== 'Partial') {
      return row.status === 'Pass' ? 'Your website uses a secure connection (HTTPS) and is set up for phone screens.' : 'Your website does not use a secure connection (HTTPS) and is not set up for phone screens.';
    }
    if (row.check_id === 'F23') {
      if (row.status === 'Pass') return 'Nothing we checked stops Google from finding and listing your pages.';
      if (row.status === 'Fail') return 'At least one page we checked tells Google not to list it in search results.';
      const gaps = [e.hasSitemap === false ? 'a sitemap (the list of pages Google reads)' : '', e.hasRobots === false ? 'a robots.txt file' : '', e.hasCanonical === false ? 'a main-address tag on the homepage' : ''].filter(Boolean);
      return gaps.length ? `We could not find ${gaps.join(' or ')}.` : note;
    }
    if (row.check_id === 'F24') {
      if (row.status === 'Pass') return 'Your website tells Google your business type and services in the format it reads.';
      return row.status === 'Partial'
        ? 'Your website gives Google some coded business details, but not both your business type and your services.'
        : 'We found no coded business or service details for Google on the pages we checked.';
    }
    if (row.check_id === 'F17' && typeof e.avgWords === 'number') return `The ${String(e.pagesChecked)} pages we checked average ${e.avgWords} words each.`;
    if (row.check_id === 'F28' && Array.isArray(e.pages)) {
      const n = typeof e.count === 'number' ? e.count : e.pages.length;
      return `Among the pages we checked, ${n} ${n === 1 ? 'is an article, guide or FAQ page' : 'are articles, guides or FAQ pages'}.`;
    }
  }
  return note || 'Recorded during the audit.';
}

function missingReason(id: string, input: FindingsInput): string {
  const meta = CHECK_MAP[id]!;
  let reason: MissingReason = meta.missing;
  if (reason === 'competitor_data' && input.google.reviewCount === null) reason = 'google_data';
  if ((reason === 'website' || reason === 'speed_test') && input.profile && !input.profile.readable) return 'Your website could not be read by our automated check.';
  if (reason === 'website' && !input.profile) return 'Your website was not checked in this audit.';
  return MISSING_TEXT[reason];
}

function unscored(f: Pick<GrowthFinding, 'id' | 'category' | 'title' | 'status' | 'finding' | 'source' | 'verification' | 'collectedAt'> & { evidence?: Record<string, unknown> }): GrowthFinding {
  return { checkId: null, scored: false, earned: 0, assessed: 0, unavailableReason: null, evidence: {}, ...f };
}

/** Supporting observations with no catalogue check. They never change the score. */
function supportingFindings(input: FindingsInput): GrowthFinding[] {
  const out: GrowthFinding[] = [];
  const { google, profile } = input;
  const googleSource = { type: 'google_places', label: 'Google Business Profile', url: google.placeId ? mapsUrl(google.placeId) : null };
  if (google.placeId && google.collectedAt) {
    out.push(unscored({ id: 'gbp_listed', category: 'local_search', title: 'Business listed on Google Maps', status: 'good', finding: 'We found your business listing on Google Maps. This confirms the listing exists, not where it ranks.', source: googleSource, verification: 'verified', collectedAt: google.collectedAt }));
    if (google.hasHours) {
      out.push(unscored({ id: 'gbp_hours', category: 'local_search', title: 'Opening hours on Google', status: 'good', finding: 'Your opening hours are shown on your Google listing.', source: googleSource, verification: 'verified', collectedAt: google.collectedAt }));
    }
    const gPhone = usPhoneDigits(google.phone);
    if (gPhone && profile?.readable && profile.phones.length) {
      const match = profile.phones.includes(gPhone);
      out.push(unscored({
        id: 'nap_phone', category: 'local_search', title: 'Same phone number on Google and your website',
        status: match ? 'good' : 'needs_improvement',
        finding: match ? 'The phone number on your Google listing also appears on your website.' : 'The phone number on your Google listing was not among the clickable phone numbers on the website pages we checked. This can be intentional, for example a call-tracking number.',
        evidence: { googlePhone: gPhone, websitePhones: profile.phones }, source: { type: 'google_places+website', label: 'Google listing and your website', url: profile.url }, verification: 'automated_observation', collectedAt: profile.collectedAt,
      }));
    }
    const gSite = siteDomain(google.website);
    const own = profile ? siteDomain(profile.url) : null;
    if (own && (gSite || google.website === null)) {
      const match = gSite === own;
      out.push(unscored({
        id: 'nap_website', category: 'local_search', title: 'Google listing links to your website',
        status: match ? 'good' : 'needs_improvement',
        finding: match ? 'Your Google listing links to the website we audited.' : gSite ? `Your Google listing links to ${gSite}, not to ${own}.` : 'Your Google listing does not show a website link.',
        evidence: { googleWebsite: google.website, website: profile!.url }, source: googleSource, verification: 'verified', collectedAt: google.collectedAt,
      }));
    }
  }
  if (profile?.readable) {
    const seen = profile.services.filter((s) => s.status !== 'not_found');
    const collected = { source: { type: 'website', label: 'Your website', url: profile.url }, verification: 'automated_observation' as const, collectedAt: profile.collectedAt };
    if (seen.length && (profile.businessCategory === 'hvac' || profile.businessCategory === 'home_services')) {
      out.push(unscored({
        id: 'service_keywords', category: 'local_search', title: 'HVAC services named on your website',
        status: seen.length >= 4 ? 'good' : 'needs_improvement',
        finding: `We looked for six common HVAC services and found ${seen.length}: ${seen.map((s) => s.label).join(', ')}.`,
        evidence: { services: profile.services }, ...collected,
      }));
    }
    if (profile.locationPages.length) {
      out.push(unscored({ id: 'location_pages', category: 'local_search', title: 'Location pages', status: 'good', finding: `We found ${profile.locationPages.length >= LOCATION_PAGE_CAP ? `at least ${LOCATION_PAGE_CAP} pages` : `${profile.locationPages.length} page${profile.locationPages.length === 1 ? '' : 's'}`} for a specific city or service area.`, evidence: { pages: profile.locationPages.slice(0, 10) }, ...collected }));
    }
  }
  return out;
}

function categoryScore(findings: GrowthFinding[], rules: ReportRules, minChecks = MIN_CATEGORY_CHECKS): CategoryScore {
  const scored = findings.filter((f) => f.scored);
  const done = scored.filter((f) => f.status !== 'not_checked');
  const assessed = done.reduce((n, f) => n + f.assessed, 0);
  const earned = done.reduce((n, f) => n + f.earned, 0);
  const limitedData = done.length < minChecks || assessed <= 0;
  const score = limitedData ? null : Math.round(Math.round((earned / assessed) * 1e8) / 1e6);
  const notScoredReason = !limitedData
    ? null
    : done.length === 0
      ? 'None of these checks could be completed, so there is no score.'
      : `Only ${done.length} of these checks could be completed. A fair score needs at least ${minChecks}.`;
  return { score, status: scoreStatus(score, rules), completed: done.length, notChecked: scored.length - done.length, applicable: scored.length, limitedData, notScoredReason };
}

/** Checks F01-F12 are about the Google Business Profile (from Google, a reviewer or the owner). */
const GBP_CHECK = /^F(?:0[1-9]|1[0-2])$/;
/** At least one completed Google Business Profile check, such as the rating or the owner's "no profile yet". */
const hasGoogleEvidence = (findings: GrowthFinding[]) => findings.some((f) => f.scored && f.status !== 'not_checked' && GBP_CHECK.test(f.id));

export interface FindingsResult {
  findings: GrowthFinding[];
  scores: { overall: CategoryScore; localSearch: CategoryScore; website: CategoryScore };
  auditScore: AuditScore;
}

export function buildFindings(input: FindingsInput): FindingsResult {
  const catalogue = input.catalogue ?? loadCatalogue();
  const rules = input.rules ?? loadReportRules();
  const rowById = new Map(input.rows.map((r) => [r.check_id, r]));
  const corrections = new Map((input.corrections ?? []).map((c) => [c.checkId, c]));
  const values: Record<string, CheckInput> = {};
  for (const check of catalogue.checks) {
    const row = rowById.get(check.id);
    if (row && row.status !== 'Not checked') values[check.id] = check.kind === 'pick' ? row.status : (row.raw_value as number);
    const c = corrections.get(check.id);
    if (c) values[check.id] = c.notApplicable ? 'Not checked' : c.input;
  }
  // The owner told us on the form: "I don't have a Google Business Profile yet".
  const ownerSaysNoGbp = input.noGbp && !input.google.placeId && !rowById.has('F01') && !corrections.has('F01');
  if (ownerSaysNoGbp) values.F01 = 'Fail';

  const notApplicable = new Set([...corrections.values()].filter((c) => c.notApplicable).map((c) => c.checkId));
  if (input.profile?.businessCategory === 'software_it') {
    if (!rowById.has('F16')) notApplicable.add('F16');
    if (!rowById.has('C13')) notApplicable.add('C13');
  }

  const auditScore = scoreAudit({ values }, catalogue, rules);
  const findings: GrowthFinding[] = [];
  for (const result of auditScore.checks) {
    if (notApplicable.has(result.id)) continue;
    const meta = CHECK_MAP[result.id];
    if (!meta) throw new Error(`Check ${result.id} has no growth report category`);
    const base = { id: result.id, checkId: result.id, category: meta.category as GrowthCategory, title: meta.title, status: STATUS[result.status], scored: true, earned: result.earned, assessed: result.assessed };
    const row = rowById.get(result.id);
    const correction = corrections.get(result.id);
    if (result.status === 'Not checked') {
      const reason = missingReason(result.id, input);
      findings.push({ ...base, finding: reason, evidence: {}, source: { type: 'none', label: 'Not checked', url: null }, verification: 'not_checked', collectedAt: null, unavailableReason: reason });
    } else if (correction) {
      findings.push({ ...base, finding: correction.note, evidence: { correctedStatus: result.status }, source: { type: 'reviewer', label: 'Checked by a Rytsense reviewer', url: null }, verification: 'verified', collectedAt: null, unavailableReason: null });
    } else if (row) {
      findings.push({ ...base, finding: findingText(row, input), evidence: { ...row.evidence, rawValue: row.raw_value }, source: sourceOf(row, input.google.placeId), verification: verificationOf(row), collectedAt: row.updated_at ? row.updated_at.toISOString() : null, unavailableReason: null });
    } else {
      findings.push({ ...base, title: 'Google Business Profile', finding: 'You told us you do not have a Google Business Profile yet.', evidence: { noGbp: true }, source: { type: 'owner', label: 'Provided by you', url: null }, verification: 'verified', collectedAt: input.submittedAt?.toISOString() ?? null, unavailableReason: null });
    }
  }
  const all = [...findings, ...supportingFindings(input)];
  const localSearch = categoryScore(all.filter((f) => f.category === 'local_search'), rules);
  const website = categoryScore(all.filter((f) => f.category === 'website_conversion'), rules);
  const overallBase = categoryScore(all, rules, MIN_OVERALL_CHECKS);
  // Enough evidence overall means enough on both sides: a total made of Google checks alone
  // (or website checks alone) would describe only half of the business.
  const gaps = [
    ...(website.limitedData ? ['your website could not be checked fully'] : []),
    ...(localSearch.limitedData ? ['too few Google and local search checks could be completed'] : []),
    ...(!localSearch.limitedData && !hasGoogleEvidence(all) ? ['no Google Business Profile data was available'] : []),
  ];
  const overallLimited = overallBase.limitedData || gaps.length > 0;
  // The overall number comes from the shared calculator, so every report uses one formula.
  const overallScore = overallLimited ? null : computeOverallScore(auditScore, rules).score;
  const overallReason = !overallLimited
    ? null
    : gaps.length
      ? `No overall score: ${gaps.join(' and ')}. A score built from part of the audit would not be fair.`
      : `No overall score: only ${overallBase.completed} of ${overallBase.applicable} checks could be completed. A fair score needs at least ${MIN_OVERALL_CHECKS}.`;
  return {
    findings: all,
    auditScore,
    scores: {
      overall: { ...overallBase, limitedData: overallLimited, score: overallScore, status: scoreStatus(overallScore, rules), notScoredReason: overallReason },
      localSearch,
      website,
    },
  };
}
