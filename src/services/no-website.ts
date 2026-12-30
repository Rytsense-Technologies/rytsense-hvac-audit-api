/**
 * Website checks of a business whose Google listing shows no website. The audit rules score them
 * as Fail: there is no page a customer could call, book or read from. A visitor who types their
 * details by hand and leaves the website blank is different: nothing is known, so nothing is
 * scored.
 */
import { loadCatalogue, loadReportRules, scoreCheck, type CheckInput } from '../hvac-audit/scoring';
import type { PersistableCheckResult } from '../repositories/check-results.repository';

/** Not here: F25 (broken links) and C05 (booking can also be offered on Google). */
const NO_WEBSITE_INPUTS: Record<string, CheckInput> = {
  F13: 0, F14: 'Fail', F15: 0, F16: 0, F17: 'Fail', F21: 0, F22: 'Fail', F23: 'Fail', F24: 'Fail', F28: 'Fail',
  C01: 'Fail', C06: 0, C07: 'Fail', C09: 'Fail', C10: 'Fail', C11: 'Fail', C12: 'Fail', C13: 'Fail',
};

export const NO_WEBSITE_NOTE = 'Your Google listing shows no website.';

/** Shown once in place of eighteen separate website fixes. */
export const NO_WEBSITE_FIX = {
  title: 'A website customers can find',
  found: NO_WEBSITE_NOTE,
  text: 'Set up a simple website with your services, service area, phone number and a short quote form. Then add it to your Google profile.',
} as const;

export function noWebsiteCheckResults(): PersistableCheckResult[] {
  const rules = loadReportRules();
  return loadCatalogue()
    .checks.filter((c) => c.id in NO_WEBSITE_INPUTS)
    .map((c) => ({
      result: scoreCheck(c, { values: { [c.id]: NO_WEBSITE_INPUTS[c.id] } }, rules),
      source: 'api',
      evidence: { note: NO_WEBSITE_NOTE, noWebsite: true },
      updatedBy: 'api:audit-run',
    }));
}
