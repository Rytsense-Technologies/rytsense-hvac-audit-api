import { describe, expect, it } from 'vitest';

import fixtures from './acceptance.json';
import checksJson from '../config/checks.json';
import {
  FORM_LENGTH,
  NOT_RANKED,
  aggregateAiAnswers,
  computeAiScore,
  loadCatalogue,
  scoreAudit,
  scoreCheck,
  type AuditInputs,
  type Check,
} from '../scoring';

const catalogue = loadCatalogue();
const byId = (id: string) => catalogue.checks.find((c) => c.id === id) as Check;
const SPECIAL_KEYS = ['own_review_count', 'rival_review_counts', 'own_rating'];

/** Fixture inputs mix check ids with the F08 helper fields; split them. */
function toInputs(raw: Record<string, unknown>): AuditInputs {
  const values: AuditInputs['values'] = {};
  for (const [k, v] of Object.entries(raw)) if (!SPECIAL_KEYS.includes(k)) values[k] = v as never;
  return {
    values,
    own_review_count: raw.own_review_count as number | undefined,
    rival_review_counts: raw.rival_review_counts as number[] | undefined,
    own_rating: raw.own_rating as number | undefined,
  };
}

const [american, northside, aiFixture] = fixtures as any[];

describe('catalogue', () => {
  it('loads 45 checks with Found and Catch weights totalling 100 each', () => {
    expect(catalogue.checks).toHaveLength(45);
    const total = (s: string) => catalogue.checks.filter((c) => c.score === s).reduce((n, c) => n + c.weight, 0);
    expect(total('Found')).toBe(100);
    expect(total('Catch')).toBe(100);
  });

  it('rejects a catalogue whose weights do not total 100', () => {
    const broken = JSON.parse(JSON.stringify(checksJson));
    broken.checks[0].weight += 1;
    expect(() => loadCatalogue(broken)).toThrow(/Found weights total 101/);
  });

  it('C06 rule text still matches the form_length bands coded in the engine', () => {
    expect(byId('C06').rule).toContain(`1-${FORM_LENGTH.passMax}`);
    expect(byId('C06').rule).toContain(`${FORM_LENGTH.passMax + 1}-${FORM_LENGTH.partialMax}`);
    expect(byId('C06').rule).toContain(`${FORM_LENGTH.partialMax + 1}+`);
  });
});

describe('acceptance: ' + american.name, () => {
  const out = scoreAudit(toInputs(american.inputs));

  it('F08 ratio', () => {
    const f08 = out.checks.find((r) => r.id === 'F08')!;
    expect(f08.value).toBeCloseTo(american.expected.F08.value, 4);
    expect(f08.status).toBe(american.expected.F08.status);
    expect(f08.earned).toBe(american.expected.F08.earned);
    expect(f08.assessed).toBe(american.expected.F08.assessed);
  });

  it('Found and Catch summaries', () => {
    expect(out.found).toEqual(american.expected.found);
    expect(out.catch).toEqual(american.expected.catch);
  });

  it('top 5 fixes', () => {
    expect(out.top_fixes.map((f) => [f.id, f.lost])).toEqual(american.expected.top5);
  });
});

describe('acceptance: ' + northside.name, () => {
  const out = scoreAudit(toInputs(northside.inputs));

  it('Found and Catch', () => {
    for (const k of ['found', 'catch'] as const) {
      expect(out[k].earned).toBe(northside.expected[k].earned);
      expect(out[k].assessed).toBe(northside.expected[k].assessed);
      expect(out[k].score).toBe(northside.expected[k].score);
      expect(out[k].grade).toBe(northside.expected[k].grade);
    }
  });

  it('top 8 fixes (top 5 + next 3)', () => {
    expect([...out.top_fixes, ...out.next_fixes].map((f) => [f.id, f.lost])).toEqual(northside.expected.top8);
  });
});

describe('acceptance: ' + aiFixture.name, () => {
  it('AI score components and F29', () => {
    const ai = computeAiScore(aiFixture.inputs)!;
    const e = aiFixture.expected;
    expect(ai.coverage).toBeCloseTo(e.coverage, 4);
    expect(ai.share_of_voice).toBeCloseTo(e.share_of_voice, 4);
    expect(ai.position).toBeCloseTo(e.position, 4);
    expect(ai.accuracy).toBeCloseTo(e.accuracy, 4);
    expect(ai.ai_score).toBe(e.ai_score);

    const f29 = scoreCheck(byId('F29'), { values: { F29: ai.ai_score } });
    expect(f29.earned).toBe(e.F29_points);
    expect(f29.status).toBe(e.F29_label);
  });

  it('aggregating 30 recorded answer rows gives the same score', () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ named: false, rival1_named: false, rival2_named: false, rival3_named: false }));
    // 44 rival mentions spread over the rows
    let left = 44;
    for (const r of rows) for (const k of ['rival1_named', 'rival2_named', 'rival3_named'] as const) if (left > 0) { (r as any)[k] = true; left--; }
    Object.assign(rows[0], { named: true, position: 2, accurate: true });
    Object.assign(rows[1], { named: true, position: 3, accurate: true });
    Object.assign(rows[2], { named: true, position: 3, accurate: false });
    expect(computeAiScore(aggregateAiAnswers(rows))!.ai_score).toBe(24);
  });

  it('no answers -> null (F29 Not checked)', () => {
    expect(computeAiScore({ answers: 0, named: 0, positions: [], accurate_named: 0, rival_mentions: 0 })).toBeNull();
  });
});

describe('boundaries', () => {
  const st = (id: string, v: number) => scoreCheck(byId(id), { values: { [id]: v } }).status;

  it('higher_is_better at pass_at and partial_at (F21: 90 / 50)', () => {
    expect(st('F21', 90)).toBe('Pass');
    expect(st('F21', 89.99)).toBe('Partial');
    expect(st('F21', 50)).toBe('Partial');
    expect(st('F21', 49.99)).toBe('Fail');
  });

  it('lower_is_better at pass_at and partial_at (C08: 5 / 60)', () => {
    expect(st('C08', 5)).toBe('Pass');
    expect(st('C08', 6)).toBe('Partial');
    expect(st('C08', 60)).toBe('Partial');
    expect(st('C08', 61)).toBe('Fail');
  });

  it('F18 not ranked (99) -> Fail; 3 Pass; 7 Partial', () => {
    expect(st('F18', NOT_RANKED)).toBe('Fail');
    expect(st('F18', 3)).toBe('Pass');
    expect(st('F18', 7)).toBe('Partial');
  });

  it('form_length 0 / 5 / 6 / 8 / 9', () => {
    expect([0, 5, 6, 8, 9].map((n) => st('C06', n))).toEqual(['Fail', 'Pass', 'Partial', 'Partial', 'Fail']);
  });

  it('F29 label at 60 / 25, factor stays continuous', () => {
    expect(st('F29', 60)).toBe('Pass');
    expect(st('F29', 59)).toBe('Partial');
    expect(st('F29', 25)).toBe('Partial');
    expect(st('F29', 24)).toBe('Fail');
    expect(scoreCheck(byId('F29'), { values: { F29: 59 } }).earned).toBe(5.9);
  });

  it('F08 ratio at 1 and 0.5', () => {
    const f08 = (own: number, rivals: number[]) => scoreCheck(byId('F08'), { values: {}, own_review_count: own, rival_review_counts: rivals }).status;
    expect(f08(100, [100, 100, 100])).toBe('Pass');
    expect(f08(50, [100, 100, 100])).toBe('Partial');
    expect(f08(49, [100, 100, 100])).toBe('Fail');
  });
});

describe('Not checked handling', () => {
  it('missing rival average -> F08 Not checked, not a fail', () => {
    for (const rivals of [undefined, [] as number[], [0, 0, 0]]) {
      const r = scoreCheck(byId('F08'), { values: {}, own_review_count: 120, rival_review_counts: rivals });
      expect(r.status).toBe('Not checked');
      expect(r.assessed).toBe(0);
      expect(r.lost).toBe(0);
    }
  });

  it('everything Not checked -> both scores null, no grade, no fixes', () => {
    const out = scoreAudit({ values: {} });
    for (const k of ['found', 'catch'] as const) {
      expect(out[k].score).toBeNull();
      expect(out[k].grade).toBeNull();
      expect(out[k].assessed).toBe(0);
    }
    expect(out.fixes).toEqual([]);
    expect(out.areas.every((a) => a.result === null)).toBe(true);
  });

  it('"Not checked" string and null behave like a missing input', () => {
    const a = scoreAudit({ values: { F01: 'Not checked', F21: null } });
    expect(a.found.assessed).toBe(0);
  });
});

describe('F09 rating', () => {
  it('uses own_rating from Google when F09 is not given; an explicit F09 wins', () => {
    expect(scoreCheck(byId('F09'), { values: {}, own_rating: 4.6 }).status).toBe('Partial');
    expect(scoreCheck(byId('F09'), { values: { F09: 4.8 }, own_rating: 4.0 }).status).toBe('Pass');
    expect(scoreCheck(byId('F09'), { values: {} }).status).toBe('Not checked');
  });
});

describe('input validation', () => {
  it('rejects unknown check ids and wrong input types', () => {
    expect(() => scoreAudit({ values: { X99: 'Pass' } as never })).toThrow(/Unknown check id/);
    expect(() => scoreAudit({ values: { F01: 3 } })).toThrow(/pick/);
    expect(() => scoreAudit({ values: { F21: 'Pass' } })).toThrow(/needs a number/);
    expect(() => scoreAudit({ values: { C06: 2.5 } })).toThrow(/whole number/);
  });
});

describe('area results', () => {
  it('11 areas in catalogue order with client names', () => {
    const out = scoreAudit(toInputs(northside.inputs));
    expect(out.areas).toHaveLength(11);
    expect(out.areas[0]).toMatchObject({ area: 'GMB', client_name: 'Google Business Profile' });
    const phone = out.areas.find((a) => a.area === 'Phone')!;
    // C01 Pass 8, C02 Partial 5 of 10, C03 Fail 0 of 8, C04 Not checked
    expect(phone).toMatchObject({ earned: 13, assessed: 26, checked: 3, passed: 1 });
    expect(phone.result).toBeCloseTo(0.5, 6);
  });
});
