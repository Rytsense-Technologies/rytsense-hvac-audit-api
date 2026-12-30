/** Assembles the growth report from stored audit data. Pure: no I/O, no AI. */
import { sha256Hex } from '../../utils/crypto';
import type { WebsiteProfile } from '../website-audit/profile';
import { buildComparison, siteFacts, type RivalFacts } from './competitors';
import { buildFindings, type AppliedCorrection, type CheckRow } from './findings';
import { buildOpportunities } from './opportunities';
import type { GrowthReport } from './types';

export interface GrowthInputs {
  audit: {
    website: string;
    submittedAt: Date | null;
    noGbp: boolean;
    submittedCompany: string | null;
    businessName: string | null;
    placeId: string | null;
    city: string | null;
    address: string | null;
    phone: string | null;
    googleWebsite: string | null;
    rating: number | null;
    reviewCount: number | null;
    googleCategory: string | null;
    hasHours: boolean;
    /** collection_diagnostics.rivalsStatus */
    rivalsStatus: string | null;
    googleCollectedAt: string | null;
  };
  profile: WebsiteProfile | null;
  rows: CheckRow[];
  corrections: AppliedCorrection[];
  rivals: RivalFacts[];
}

export function hostLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** Changes only when the evidence changes. Collection times and crawled rival sites are excluded. */
export function inputsHash(i: GrowthInputs): string {
  const stable = {
    audit: { ...i.audit, googleCollectedAt: null, submittedAt: null },
    profile: i.profile ? { ...i.profile, collectedAt: null } : null,
    rows: [...i.rows].sort((a, b) => a.check_id.localeCompare(b.check_id)).map((r) => [r.check_id, r.status, r.raw_value, r.source, r.evidence?.note ?? null]),
    corrections: i.corrections,
    rivals: i.rivals.map((r) => [r.name, r.website, r.rating, r.reviewCount]),
  };
  return sha256Hex(`growth:v1:${JSON.stringify(stable)}`);
}

export function buildGrowthReport(input: GrowthInputs, generatedAt: Date): GrowthReport {
  const { audit, profile, rivals } = input;
  const onGoogle = Boolean(audit.placeId && audit.businessName);
  const name = audit.businessName ?? audit.submittedCompany ?? hostLabel(audit.website);

  const { findings, scores } = buildFindings({
    rows: input.rows,
    corrections: input.corrections,
    profile,
    noGbp: audit.noGbp,
    submittedAt: audit.submittedAt,
    google: {
      collectedAt: onGoogle ? audit.googleCollectedAt : null,
      placeId: onGoogle ? audit.placeId : null,
      phone: audit.phone,
      website: audit.googleWebsite,
      hasHours: audit.hasHours,
      rating: audit.rating,
      reviewCount: audit.reviewCount,
    },
    rivalReviewCounts: rivals.flatMap((r) => (r.reviewCount === null ? [] : [r.reviewCount])),
  });

  const searched = audit.rivalsStatus === 'completed' || audit.rivalsStatus === 'no_results_found';
  const competitors = buildComparison({
    self: { name, website: audit.website, address: audit.address, rating: audit.rating, reviewCount: audit.reviewCount, onGoogle: onGoogle ? true : audit.noGbp ? false : null, site: siteFacts(profile) },
    rivals,
    unavailableReason: searched ? null : 'Local competitor data was not available for this audit, so no comparison is shown.',
  });

  const { opportunities, actionPlan } = buildOpportunities(findings, { city: audit.city, profile, comparison: competitors });

  const notices: string[] = [];
  if (!audit.website) notices.push('No website was found for your business, so your website could not be checked.');
  else if (!profile?.readable) notices.push('Your website could not be read by our automated check, so website items are marked Not Checked. They did not lower your score.');
  if (!onGoogle && !audit.noGbp) notices.push('Google Business Profile data was not available, so Google items are marked Not Checked. They did not lower your score.');
  if (competitors.limitation) notices.push(competitors.limitation);

  return {
    schemaVersion: 1,
    generatedAt: generatedAt.toISOString(),
    business: {
      name,
      nameSource: audit.businessName ? 'google' : audit.submittedCompany ? 'submitted' : 'website',
      website: audit.website,
      city: audit.city,
      address: audit.address,
      phone: audit.phone,
      serviceAreas: profile?.serviceAreas ?? [],
      services: profile?.services.filter((s) => s.status !== 'not_found').map((s) => s.label) ?? [],
      rating: audit.rating,
      reviewCount: audit.reviewCount,
      googleCategory: audit.googleCategory,
    },
    scores,
    findings,
    competitors,
    opportunities,
    actionPlan,
    notices,
  };
}

/**
 * What the website may show to the holder of the report token: no check IDs, raw evidence or
 * internal keys, and no business name the lead typed (only Google's public name).
 */
export function toPublicGrowth(r: GrowthReport) {
  const { competitors: c, business: b } = r;
  return {
    generatedAt: r.generatedAt,
    business: {
      name: b.nameSource === 'submitted' ? hostLabel(b.website) : b.name,
      website: b.website,
      city: b.city,
      serviceAreas: b.serviceAreas,
      // Google listing details, as printed on page 1 of the PDF.
      address: b.address,
      phone: b.phone,
      services: b.services,
      rating: b.rating,
      reviewCount: b.reviewCount,
    },
    scores: r.scores,
    findings: r.findings.map((f) => ({ category: f.category, title: f.title, status: f.status, finding: f.finding, scored: f.scored, source: f.source.label, verification: f.verification })),
    competitors: {
      status: c.status,
      limitation: c.limitation,
      mapsNote: c.mapsRankings.note,
      position: c.position,
      names: c.competitors.map((x) => x.name),
      // Top Competitors card on page 1 of the PDF: Google listing details only, no website evidence.
      list: c.competitors.map(({ name, website, address, rating, reviewCount }) => ({ name, website, address, rating, reviewCount })),
      rows: c.rows.map(({ label, self, competitors, outcome }) => ({ label, self, competitors, outcome })),
      competitorsAhead: c.competitorsAhead,
      prospectAhead: c.prospectAhead,
    },
    opportunities: r.opportunities.map(({ title, whatWeFound, whyItMatters, whatToImprove }) => ({ title, whatWeFound, whyItMatters, whatToImprove })),
    actionPlan: r.actionPlan.map(({ priority, level, title, explanation, impact, relatedFinding }) => ({ priority, level, title, explanation, impact, relatedFinding })),
    notices: r.notices,
  };
}
export type PublicGrowthReport = ReturnType<typeof toPublicGrowth>;
