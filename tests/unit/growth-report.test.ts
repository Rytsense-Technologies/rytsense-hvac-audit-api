/** Growth report content: scenarios A-G, scoring, evidence, competitors, opportunities and actions. */
import { describe, expect, it } from 'vitest';

import { loadCatalogue, loadReportRules } from '../../src/hvac-audit/scoring';
import { buildGrowthReport, inputsHash, toPublicGrowth, type GrowthInputs } from '../../src/services/growth/build';
import { CHECK_MAP } from '../../src/services/growth/check-map';
import { buildComparison, MAPS_NOTE, siteFacts } from '../../src/services/growth/competitors';
import { scoreStatus } from '../../src/services/growth/findings';
import { approvedCorrections, growthPdfFilename } from '../../src/services/growth/growth-report.service';
import type { GrowthReport } from '../../src/services/growth/types';
import { googleRows, inputs, NO_GOOGLE, profile, rival, row, websiteRows } from '../helpers/growth-fixtures';

const AT = new Date('2026-12-20T10:05:00Z');
const build = (over: Parameters<typeof inputs>[0] = {}) => buildGrowthReport(inputs(over), AT);
const find = (r: GrowthReport, id: string) => r.findings.find((f) => f.id === id);
const unread = () => profile({ readable: false, failure: 'blocked', services: [], phones: [] });

/** Rules every report must respect, whatever data is missing. */
function expectHonest(r: GrowthReport) {
  const scored = r.findings.filter((f) => f.scored);
  expect(r.scores.overall.completed + r.scores.overall.notChecked).toBe(r.scores.overall.applicable);
  expect(scored).toHaveLength(r.scores.overall.applicable);
  for (const f of r.findings) {
    expect(f.finding.trim().length, f.id).toBeGreaterThan(0);
    if (f.status === 'not_checked') {
      expect([f.earned, f.assessed, f.verification], f.id).toEqual([0, 0, 'not_checked']);
      expect(f.unavailableReason, f.id).toBeTruthy();
      expect(f.collectedAt).toBeNull();
    } else {
      expect(f.verification, f.id).not.toBe('not_checked');
      expect(f.source.type, f.id).not.toBe('none');
      expect(f.unavailableReason).toBeNull();
    }
  }
  const open = new Map(r.findings.filter((f) => f.status === 'needs_improvement' || f.status === 'needs_attention').map((f) => [f.id, f]));
  for (const o of [...r.opportunities, ...r.actionPlan]) {
    expect(o.relatedFindings.length).toBeGreaterThan(0);
    for (const id of o.relatedFindings) expect(open.has(id), `${o.title} uses unconfirmed ${id}`).toBe(true);
  }
  for (const o of r.opportunities) {
    expect(o.whatWeFound).toContain(open.get(o.relatedFindings[0]!)!.finding);
    expect(o.whatToImprove.length).toBeGreaterThan(0);
  }
  for (const a of r.actionPlan) expect(a.relatedFinding).toBe(open.get(a.relatedFindings[0]!)!.title);
  expect(r.actionPlan.map((a) => a.priority)).toEqual(r.actionPlan.map((_, i) => i + 1));
  expect(r.opportunities.length).toBeLessThanOrEqual(3);
  expect(r.actionPlan.length).toBeLessThanOrEqual(5);
  expect(JSON.stringify(r)).not.toMatch(/undefined|NaN|\[object/);
}

describe('check map', () => {
  it('gives each of the 45 catalogue checks a category, a title and a missing-data reason', () => {
    const ids = loadCatalogue().checks.map((c) => c.id);
    expect(ids).toHaveLength(45);
    expect(Object.keys(CHECK_MAP).sort()).toEqual([...ids].sort());
    for (const m of Object.values(CHECK_MAP)) expect(m.title && m.category && m.missing).toBeTruthy();
  });
});

describe('scenarios', () => {
  it('A: website, Google and competitor data', () => {
    const r = build();
    expectHonest(r);
    expect(r.business).toMatchObject({ name: 'Northside Heating & Cooling', nameSource: 'google', city: 'Columbus', serviceAreas: ['Columbus', 'Dublin', 'Westerville', 'Hilliard'] });
    expect(r.business.services).toContain('AC repair');
    expect(r.scores.overall.score).toBeGreaterThan(0);
    expect(r.scores.localSearch.score).not.toBeNull();
    expect(r.scores.website.score).not.toBeNull();
    expect(r.competitors.competitors.map((c) => c.name)).toEqual(['Capital City Heating & Cooling', 'Buckeye Comfort Services', 'Franklin Air Pros']);
    expect(r.opportunities).toHaveLength(3);
    expect(r.actionPlan.length).toBeGreaterThanOrEqual(3);
  });

  it('B: website available, Google unavailable', () => {
    const r = build({ audit: NO_GOOGLE, rows: websiteRows(), rivals: [] });
    expectHonest(r);
    expect(r.business.name).toBe('northside.example');
    for (const id of ['F01', 'F02', 'F08', 'F09']) expect(find(r, id)!.status).toBe('not_checked');
    expect(r.scores.website.score).not.toBeNull();
    expect(r.competitors.status).toBe('unavailable');
    expect(r.notices.join(' ')).toMatch(/Google Business Profile data was not available.*did not lower your score/);
  });

  it('C: Google available, competitors unavailable', () => {
    const r = build({ audit: { rivalsStatus: 'failed' }, rows: [...websiteRows(), ...googleRows().filter((x) => x.check_id !== 'F08')], rivals: [] });
    expectHonest(r);
    expect(r.competitors).toMatchObject({ status: 'unavailable', competitors: [], rows: [], position: { label: 'Not Checked', compared: 0 } });
    expect(r.competitors.limitation).toMatch(/was not available for this audit/);
    expect(find(r, 'F09')!.verification).toBe('verified');
    expect(find(r, 'F08')!.status).toBe('not_checked');
  });

  it('C2: a completed search that found nobody says so, instead of blaming missing data', () => {
    expect(build({ audit: { rivalsStatus: 'no_results_found' }, rivals: [] }).competitors.limitation).toMatch(/could not confirm any HVAC competitor/);
  });

  it('D: the crawler fails', () => {
    const r = build({ profile: unread(), rows: googleRows() });
    expectHonest(r);
    expect(find(r, 'F13')).toMatchObject({ status: 'not_checked', unavailableReason: 'Your website could not be read by our automated check.' });
    expect(r.scores.website).toMatchObject({ score: null, status: 'not_checked' });
    expect(r.competitors.self.site).toBeNull();
    expect(r.notices[0]).toMatch(/could not be read/);
  });

  it('E: only one relevant competitor', () => {
    const r = build({ rivals: [rival()] });
    expectHonest(r);
    expect(r.competitors.status).toBe('limited');
    expect(r.competitors.limitation).toMatch(/Only one relevant HVAC competitor/);
    expect(r.competitors.competitors).toHaveLength(1);
    expect(r.competitors.position.summary).toContain('the local competitor');
  });

  it('F: every applicable check completed', () => {
    const rows = loadCatalogue().checks.map((c) => row(c.id, c.kind === 'pick' ? 'Pass' : 1));
    const r = build({ rows });
    expectHonest(r);
    expect(r.scores.overall).toMatchObject({ completed: 45, notChecked: 0, applicable: 45, limitedData: false });
  });

  it('G: some checks Not Checked are counted apart', () => {
    const r = build();
    expect(r.scores.overall).toMatchObject({ completed: 18, notChecked: 27, applicable: 45 });
    expect(r.scores.localSearch.applicable + r.scores.website.applicable).toBe(44); // F20 belongs to the competitor section
  });

  it('nothing at all could be collected: a report without scores or claims', () => {
    const r = build({ audit: NO_GOOGLE, profile: null, rows: [], rivals: [] });
    expectHonest(r);
    expect(r.scores.overall).toMatchObject({ score: null, status: 'not_checked', completed: 0 });
    expect(r.opportunities).toEqual([]);
    expect(r.actionPlan).toEqual([]);
  });
});

describe('scoring', () => {
  it('unavailable data neither adds nor removes points', () => {
    const rows = websiteRows();
    const withNothing = build({ audit: NO_GOOGLE, rows, rivals: [] });
    const notChecked = build({ audit: NO_GOOGLE, rows: [...rows, row('F02', 'Not checked', 'api'), row('F09', 'Not checked', 'api')], rivals: [] });
    expect(notChecked.scores).toEqual(withNothing.scores);
  });

  it('is earned points over assessed points of the completed checks', () => {
    const r = build();
    for (const [key, category] of [['localSearch', 'local_search'], ['website', 'website_conversion']] as const) {
      const done = r.findings.filter((f) => f.scored && f.category === category && f.status !== 'not_checked');
      const sum = (k: 'earned' | 'assessed') => done.reduce((n, f) => n + f[k], 0);
      expect(r.scores[key].score).toBe(Math.round((100 * sum('earned')) / sum('assessed')));
    }
  });

  it('gives no category score from fewer than three checks', () => {
    const r = build({ rows: [row('C01', 'Pass'), row('C05', 'Fail')] });
    expect(r.scores.website).toMatchObject({ score: null, completed: 2, limitedData: true });
    expect(r.scores.overall.score).toBeNull();
  });

  it('uses the existing grade bands', () => {
    const rules = loadReportRules();
    expect([80, 79, 60, 59, null].map((s) => scoreStatus(s, rules))).toEqual(['good', 'needs_improvement', 'needs_improvement', 'needs_attention', 'not_checked']);
  });

  it('supporting observations never affect the score', () => {
    const match = build();
    const other = build({ audit: { phone: '(614) 555-9999', googleWebsite: 'https://other.example/' } });
    expect(find(other, 'nap_phone')!.status).toBe('needs_improvement');
    expect(find(match, 'nap_phone')!.status).toBe('good');
    expect(other.scores).toEqual(match.scores);
  });
});

describe('evidence', () => {
  it('every completed finding carries its ID, source, verification type and time', () => {
    const r = build();
    expect(find(r, 'F09')).toMatchObject({ checkId: 'F09', category: 'local_search', verification: 'verified', source: { type: 'google_places' }, finding: 'Your Google rating is 4.6 out of 5.', collectedAt: '2026-12-20T10:01:00.000Z' });
    expect(find(r, 'F21')).toMatchObject({ verification: 'automated_observation', source: { type: 'pagespeed' } });
    expect(find(r, 'F29')).toMatchObject({ verification: 'automated_observation', finding: 'AI assistants named your business in 9 of 30 answers to local HVAC questions.' });
    expect(find(r, 'C01')).toMatchObject({ verification: 'automated_observation', source: { type: 'website' } });
  });

  it('"no profile yet" on the form is an owner statement; an unknown listing is Not Checked', () => {
    const rows = websiteRows();
    expect(find(build({ audit: { ...NO_GOOGLE, noGbp: true }, rows, rivals: [] }), 'F01')).toMatchObject({ status: 'needs_attention', source: { type: 'owner' } });
    expect(find(build({ audit: NO_GOOGLE, rows, rivals: [] }), 'F01')!.status).toBe('not_checked');
  });

  it('never states a Google Maps ranking', () => {
    const r = build();
    for (const id of ['F18', 'F19', 'F20']) expect(find(r, id)!.status).toBe('not_checked');
    expect(r.competitors.mapsRankings).toEqual({ measured: false, note: MAPS_NOTE });
    expect(JSON.stringify(toPublicGrowth(r))).not.toMatch(/rank(?:s|ed|ing)? (?:#|no\.? ?)\d/i);
  });

  it('applies only corrections from an approved review', () => {
    const snapshot = { claudeReview: { appliedCorrections: [{ checkId: 'C05', reviewedStatus: 'Pass', reason: 'Booking calendar confirmed.' }, { checkId: 'F16', reviewedStatus: 'Not applicable' }, { checkId: 'F21', reviewedStatus: 'Pass' }, { checkId: 'ZZ', reviewedStatus: 'Pass' }] } };
    expect(approvedCorrections({ reviewed_snapshot: snapshot, reviewed_approved_at: null })).toEqual([]);
    const corrections = approvedCorrections({ reviewed_snapshot: snapshot, reviewed_approved_at: AT });
    expect(corrections).toHaveLength(3);
    const r = build({ corrections });
    expect(find(r, 'C05')).toMatchObject({ status: 'good', verification: 'verified', finding: 'Booking calendar confirmed.' });
    expect(find(r, 'F16')).toBeUndefined();
    expect(find(r, 'F21')!.status).toBe('not_checked'); // a rejected measurement is not kept
    expect(r.scores.overall.applicable).toBe(44);
    expectHonest(r);
  });
});

describe('competitor comparison', () => {
  const self = { name: 'Us', website: null, address: null, rating: 4.6, reviewCount: 120, onGoogle: true, site: siteFacts(profile()) };

  it('compares with the strongest competitor per area and quotes the numbers', () => {
    const c = buildComparison({ self, rivals: [rival(), rival({ name: 'Small Air', rating: 4.1, reviewCount: 10 }, null)] });
    const by = (k: string) => c.rows.find((r) => r.key === k)!;
    expect(by('reviews')).toMatchObject({ self: '120', competitors: ['512', '10'], outcome: 'behind', detail: 'Capital City Heating & Cooling has 512 Google reviews. You have 120.' });
    expect(by('booking')).toMatchObject({ self: 'Not found', competitors: ['Yes', 'Not available'], outcome: 'behind' });
    expect(by('emergency').outcome).toBe('level');
    expect(c.limitation).toContain('We could not read the website of Small Air');
    expect(c.position.ahead + c.position.level + c.position.behind).toBe(c.position.compared);
  });

  it('leaves unknown values out instead of counting them as a loss', () => {
    const c = buildComparison({ self: { ...self, rating: null, site: null }, rivals: [rival({ rating: null })] });
    expect(c.rows.find((r) => r.key === 'rating')).toMatchObject({ self: 'Not available', competitors: ['Not available'], outcome: null });
    expect(c.position.compared).toBe(1); // only review counts exist on both sides
  });

  it('never shows more than three competitors', () => {
    expect(buildComparison({ self, rivals: [1, 2, 3, 4].map((n) => rival({ name: `R${n}` })) }).competitors).toHaveLength(3);
  });
});

describe('opportunities and action plan', () => {
  it('returns fewer than three when fewer problems are confirmed', () => {
    const r = build({ rows: [row('C01', 'Pass'), row('C05', 'Fail', 'crawler', 'No booking or form found.'), row('C10', 'Pass'), row('C13', 'Pass')], rivals: [] });
    expect(r.opportunities).toHaveLength(1);
    expect(r.opportunities[0]).toMatchObject({ theme: 'booking', title: 'Let customers book service online' });
    expect(r.actionPlan).toHaveLength(1);
    expectHonest(r);
  });

  it('ranks by points lost and customer impact, and the plan follows the same order', () => {
    const r = build();
    expect(r.actionPlan.slice(0, 3).map((a) => a.title)).toEqual(r.opportunities.map((o) => o.title));
    const levels = { High: 3, Medium: 2, Low: 1 };
    const seq = r.actionPlan.map((a) => levels[a.level]);
    expect(seq).toEqual([...seq].sort((a, b) => b - a));
  });

  it('names the actual missing services and areas only when the full page list is known', () => {
    const only = [row('F15', 0.4, 'crawler', 'x'), row('F16', 0.25, 'crawler', 'y')];
    expect(build({ rows: only }).actionPlan.map((a) => a.title).join(' ')).toMatch(/AC repair.*Columbus/);
    expect(build({ rows: only, profile: profile({ inventoryComplete: false }) }).actionPlan.map((a) => a.title)).toEqual(expect.arrayContaining(['Give each HVAC service its own page', 'Add a page for each area you serve']));
  });
});

describe('public payload', () => {
  it('has no check IDs, raw evidence or typed company name', () => {
    const r = build({ audit: { ...NO_GOOGLE, submittedCompany: 'Typed Company LLC' }, rivals: [] });
    expect(r.business.name).toBe('Typed Company LLC');
    const text = JSON.stringify(toPublicGrowth(r));
    expect(text).not.toContain('Typed Company');
    expect(text).not.toMatch(/"(?:checkId|evidence|relatedFindings|theme|id)"/);
    expect(text).not.toMatch(/\b[FC]\d{2}\b/);
  });

  it('sends the Google listing details printed on page 1 of the PDF, and no website evidence of competitors', () => {
    const r = build();
    const pub = toPublicGrowth(r);
    expect(pub.business).toMatchObject({ address: r.business.address, phone: r.business.phone, services: r.business.services, rating: r.business.rating, reviewCount: r.business.reviewCount });
    expect(pub.competitors.list).toEqual(r.competitors.competitors.map(({ name, website, address, rating, reviewCount }) => ({ name, website, address, rating, reviewCount })));
    expect(pub.competitors.list.map((x) => x.name)).toEqual(pub.competitors.names);
    expect(JSON.stringify(pub.competitors.list)).not.toMatch(/"(?:site|onGoogle)"/);
  });
});

describe('inputs hash and file name', () => {
  it('ignores collection times but changes with evidence', () => {
    const base: GrowthInputs = inputs();
    expect(inputsHash(inputs({ audit: { googleCollectedAt: '2027-01-01T00:00:00Z' }, profile: profile({ collectedAt: '2027-01-01T00:00:00Z' }) }))).toBe(inputsHash(base));
    expect(inputsHash({ ...base, rows: [...base.rows].reverse() })).toBe(inputsHash(base));
    expect(inputsHash(inputs({ audit: { reviewCount: 121 } }))).not.toBe(inputsHash(base));
  });

  it('makes a safe personalised file name', () => {
    expect(growthPdfFilename('Northside Heating & Cooling')).toBe('hvac-growth-audit-northside-heating-cooling.pdf');
    expect(growthPdfFilename('"; rm -rf / \r\n')).toBe('hvac-growth-audit-rm-rf.pdf');
    expect(growthPdfFilename('空調')).toBe('hvac-growth-audit-report.pdf');
  });
});
