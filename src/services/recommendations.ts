/**
 * Recommendation engine helpers for ranking and formatting actionable fixes.
 */
import type { Check, CheckResult } from '../hvac-audit/scoring';
import type { BusinessCategory } from './website-audit/checks';

export interface RecommendationStepsResult {
  priority: number;
  explanation: string;
  steps: string[];
}

export const SOFTWARE_IT_OVERRIDES: Record<string, string[]> = {
  C05: ['Add a self-serve consultation or demo scheduling link (such as Calendly or HubSpot Meetings) on key service pages.'],
  C10: ['Highlight verified client reviews, security/compliance certifications, and delivery guarantees near your main call to action.'],
  C11: ['Clarify your core capabilities, engagement models or starting pricing tiers, and supported industries on service pages.'],
  F02: ['Set an accurate primary business category and secondary service categories on your Google Business Profile.'],
  F15: ['Publish dedicated pages for each core software, AI, or engineering service you offer.'],
  F16: ['Add regional or industry landing pages only where your team actively targets local markets.'],
};

export function extractActionSteps(fixText: string): string[] {
  const cleaned = fixText.replace(/\[([^\]]+)\]/g, '$1').trim();
  if (!cleaned) return [];
  return cleaned
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function computeEstimatedScoreGain(lostPoints: number, totalAssessed: number): number | null {
  if (!Number.isFinite(lostPoints) || !Number.isFinite(totalAssessed) || totalAssessed <= 0 || lostPoints <= 0) {
    return null;
  }
  return Math.round((lostPoints / totalAssessed) * 100);
}

function shortPath(url: unknown): string {
  if (typeof url !== 'string' || !url) return '/';
  try {
    return new URL(url).pathname || '/';
  } catch {
    return url;
  }
}

export function buildDynamicRecommendationSteps(params: {
  check: Check;
  result: CheckResult;
  finding: string;
  evidence?: Record<string, unknown>;
  businessCategory?: BusinessCategory;
}): string[] {
  const { check, result, evidence, businessCategory } = params;
  const isSoftware = businessCategory === 'software_it';
  const ev = evidence ?? {};

  if (check.id === 'C01' && Array.isArray(ev.pages)) {
    const pages = ev.pages as Array<{ url?: string; top?: number }>;
    const missing = pages.filter((p) => (p.top ?? 0) === 0).map((p) => shortPath(p.url));
    if (missing.length > 0) {
      const sample = missing.slice(0, 3).join(', ');
      return [
        `Add a clickable tel: link in the header on ${missing.length} of ${pages.length} checked pages (missing on ${sample}${missing.length > 3 ? ', ...' : ''}).`,
      ];
    }
  }

  if (check.id === 'C09' && Array.isArray(ev.pages)) {
    const pages = ev.pages as Array<{ url?: string; call?: boolean; book?: boolean }>;
    const noCall = pages.filter((p) => !p.call).length;
    const noBook = pages.filter((p) => !p.book).length;
    const missingBoth = pages.filter((p) => !p.call || !p.book).slice(0, 3).map((p) => shortPath(p.url));
    if (noCall > 0 || noBook > 0) {
      const parts: string[] = [];
      if (noCall > 0) parts.push(`a direct phone/tel: CTA on ${noCall}/${pages.length} pages`);
      if (noBook > 0) parts.push(`a booking/schedule CTA on ${noBook}/${pages.length} pages`);
      return [
        `Add ${parts.join(' and ')}${missingBoth.length ? ` (e.g. ${missingBoth.join(', ')})` : ''}.`,
      ];
    }
  }

  if (check.id === 'C10') {
    const missing: string[] = [];
    if (isSoftware) {
      if (!ev.licence && !ev.insurance) missing.push('security or compliance certifications (e.g. ISO/SOC2)');
      if (!ev.reviews) missing.push('verified client ratings or Clutch/Google review counts');
      if (!ev.guarantee) missing.push('delivery or SLA guarantees');
    } else {
      if (!ev.licence) missing.push('state/local licence numbers');
      if (!ev.insurance) missing.push('insurance coverage');
      if (!ev.reviews) missing.push('verified customer review counts');
      if (!ev.guarantee) missing.push('workmanship guarantees');
    }
    if (missing.length > 0 && missing.length < 4) {
      return [`Add ${missing.join(', ')} near your primary call-to-action buttons.`];
    }
  }

  if (check.id === 'C11') {
    const missing: string[] = [];
    if (isSoftware) {
      if (!ev.pricing) missing.push('engagement models or starting pricing tiers');
      if (!ev.serviceArea) missing.push('supported regions or industries');
    } else {
      if (!ev.serviceArea) missing.push('service areas/cities served');
      if (!ev.pricing) missing.push('upfront pricing or a free estimate offer');
      if (!ev.financing) missing.push('financing options');
    }
    if (missing.length > 0) {
      return [`Clearly display ${missing.join(' and ')} on your main service pages.`];
    }
  }

  if (check.id === 'F14' && typeof ev.h1 === 'string' && ev.h1.trim()) {
    return [
      isSoftware
        ? `Refine your homepage H1 ("${ev.h1.trim()}") so it clearly names your core software/AI service and value proposition.`
        : `Update your homepage H1 ("${ev.h1.trim()}") to include your primary service and target city.`,
    ];
  }

  if (check.id === 'F25' && Array.isArray(ev.broken) && ev.broken.length > 0) {
    const first = ev.broken[0] as { url?: string };
    return [`Fix ${ev.broken.length} broken internal link(s)${first?.url ? ` starting with ${shortPath(first.url)}` : ''}.`];
  }

  if (check.id === 'F21' && typeof ev.mobileSpeed === 'number') {
    return [`Improve mobile PageSpeed score (currently ${ev.mobileSpeed}/100) by deferring unused scripts and optimizing render-blocking assets.`];
  }

  const override = isSoftware ? SOFTWARE_IT_OVERRIDES[check.id] : undefined;
  if (override?.length) return override;
  const fallback = extractActionSteps(check.client_fix);
  return fallback.length ? fallback : [`Address ${check.client_name} (currently ${result.status}).`];
}

export function buildClientRecommendationMeta(params: {
  priority: number;
  check: Check;
  result: CheckResult;
  finding: string;
  evidence?: Record<string, unknown>;
  businessCategory?: BusinessCategory;
}): RecommendationStepsResult {
  const steps = buildDynamicRecommendationSteps(params);
  const explanation = params.finding.trim() || `This item is marked ${params.result.status}.`;
  return {
    priority: params.priority,
    explanation,
    steps,
  };
}
