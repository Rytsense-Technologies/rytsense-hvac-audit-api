/** Google category (F02) and profile completeness (F04) are scored only on what Google returns. */
import { describe, expect, it } from 'vitest';

import { buildGbpAndAiCheckResults } from '../../src/jobs/audit-collect.handler';
import { loadCatalogue } from '../../src/hvac-audit/scoring';

const run = (details: Record<string, unknown>) => {
  const out = buildGbpAndAiCheckResults({ details: { placeId: 'p', businessName: 'Northside Heating', ...details } as never, rivals: [], aiAnswers: [], catalogueVersion: loadCatalogue().version });
  return new Map(out.map((r) => [r.result.id, r]));
};

describe('Google Business Profile checks', () => {
  it('passes an HVAC main category with related categories', () => {
    const f02 = run({ primaryType: 'HVAC contractor', types: ['hvac_contractor', 'plumber'] }).get('F02')!;
    expect(f02.result.status).toBe('Pass');
    expect(f02.evidence?.note).toBe('Your main Google category is "HVAC contractor".');
  });
  it('does not guess about secondary categories Google did not return', () => {
    expect(run({ primaryType: 'HVAC contractor', types: ['hvac_contractor', 'establishment'] }).has('F02')).toBe(false);
  });
  // R1 (production readiness review): this test used to expect 'Fail'. Google's Places API has
  // no HVAC place type, so the "General Contractor" it reports says nothing about the category
  // the owner chose in the Business Profile. The check stays Not checked instead.
  it('does not fail an HVAC business that Google lists as General Contractor', () => {
    expect(run({ primaryType: 'General Contractor', types: ['general_contractor', 'service', 'point_of_interest', 'establishment'] }).has('F02')).toBe(false);
  });
  it('opening hours alone do not score profile completeness', () => {
    expect(run({ primaryType: 'HVAC contractor', types: [], hasOpeningHours: true }).has('F04')).toBe(false);
  });
});
