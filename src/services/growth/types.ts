/** Data model of the HVAC Growth Audit Report. Stored in `growth_reports`, rendered to PDF. */
import type { ServiceKey, ServiceStatus } from '../website-audit/profile';

export type GrowthCategory = 'local_search' | 'website_conversion' | 'competitors';
/** Shown to customers as Good / Needs Improvement / Needs Attention / Not Checked. */
export type GrowthStatus = 'good' | 'needs_improvement' | 'needs_attention' | 'not_checked';
/**
 * verified              = returned by Google for this exact business, or confirmed by a person
 * automated_observation = seen by our crawler, a speed test or an AI answer
 * not_checked           = no evidence
 */
export type Verification = 'verified' | 'automated_observation' | 'not_checked';

export interface GrowthFinding {
  /** Stable key. Catalogue findings use the check ID; others a descriptive key. */
  id: string;
  checkId: string | null;
  category: GrowthCategory;
  title: string;
  status: GrowthStatus;
  finding: string;
  /** Part of the 45-check score. Unscored findings are supporting observations only. */
  scored: boolean;
  earned: number;
  assessed: number;
  evidence: Record<string, unknown>;
  source: { type: string; label: string; url: string | null };
  verification: Verification;
  collectedAt: string | null;
  unavailableReason: string | null;
}

export interface CompetitorEntity {
  name: string;
  website: string | null;
  address: string | null;
  rating: number | null;
  reviewCount: number | null;
  onGoogle: boolean | null;
  /** null = this website could not be read, so nothing about it is claimed. */
  site: {
    pagesChecked: number;
    inventoryComplete: boolean;
    services: { key: ServiceKey; label: string; status: ServiceStatus }[];
    servicesCovered: number;
    servicePages: number;
    locationPages: number;
    tapToCall: boolean;
    onlineBooking: boolean;
    requestForm: boolean;
    emergencyMessage: boolean;
    trustSignals: number;
    secureAndMobile: boolean;
    collectedAt: string;
  } | null;
}

export type CompareOutcome = 'ahead' | 'level' | 'behind';

export interface ComparisonRow {
  key: string;
  label: string;
  self: string;
  competitors: string[];
  /** Prospect against the strongest competitor; null when either side has no data. */
  outcome: CompareOutcome | null;
  detail: string | null;
}

export interface CompetitorComparison {
  status: 'complete' | 'limited' | 'unavailable';
  limitation: string | null;
  mapsRankings: { measured: false; note: string };
  self: CompetitorEntity;
  competitors: CompetitorEntity[];
  rows: ComparisonRow[];
  competitorsAhead: string[];
  prospectAhead: string[];
  position: { label: string; ahead: number; level: number; behind: number; compared: number; summary: string };
}

export interface GrowthOpportunity {
  theme: string;
  title: string;
  whatWeFound: string;
  whyItMatters: string;
  whatToImprove: string[];
  relatedFindings: string[];
}

export interface GrowthAction {
  priority: number;
  level: 'High' | 'Medium' | 'Low';
  title: string;
  explanation: string;
  impact: string;
  relatedFinding: string;
  relatedFindings: string[];
}

export interface CategoryScore {
  score: number | null;
  status: GrowthStatus;
  completed: number;
  notChecked: number;
  applicable: number;
  limitedData: boolean;
  /** Why no score is shown, in customer wording; null when scored. */
  notScoredReason: string | null;
}

export interface GrowthReport {
  schemaVersion: 1;
  generatedAt: string;
  business: {
    name: string;
    nameSource: 'google' | 'submitted' | 'website';
    website: string;
    city: string | null;
    address: string | null;
    phone: string | null;
    /** Places the business itself names on its website. */
    serviceAreas: string[];
    /** HVAC services seen on its website. */
    services: string[];
    rating: number | null;
    reviewCount: number | null;
    googleCategory: string | null;
  };
  scores: { overall: CategoryScore; localSearch: CategoryScore; website: CategoryScore };
  findings: GrowthFinding[];
  competitors: CompetitorComparison;
  opportunities: GrowthOpportunity[];
  actionPlan: GrowthAction[];
  notices: string[];
}
