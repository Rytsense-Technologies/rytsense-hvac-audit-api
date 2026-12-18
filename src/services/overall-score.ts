/**
 * Overall SEO & Lead-Capture score calculator.
 *
 * Combines `Found` (weight 100, 29 checks) and `Catch` (weight 100, 16 checks)
 * without double-counting any check. Unchecked ("Not checked") items are excluded
 * from both earned and assessed totals.
 */
import { gradeFor, loadReportRules, type AuditScore, type ReportRules } from '../hvac-audit/scoring';

const tidy = (n: number) => Math.round(n * 1e6) / 1e6;

export interface OverallScoreSummary {
  score: number | null;
  grade: string | null;
  earned: number;
  assessed: number;
  coverage: number;
  checked: number;
  total: number;
}

export function computeOverallScore(score: AuditScore, rules: ReportRules = loadReportRules()): OverallScoreSummary {
  const earned = tidy(score.found.earned + score.catch.earned);
  const assessed = tidy(score.found.assessed + score.catch.assessed);
  const overallScore = assessed > 0 ? Math.round(tidy((earned / assessed) * 100)) : null;
  const checked = score.checks.filter((c) => c.status !== 'Not checked').length;

  return {
    score: overallScore,
    grade: gradeFor(overallScore, rules),
    earned,
    assessed,
    coverage: tidy(assessed / 200),
    checked,
    total: score.checks.length,
  };
}
