import { describe, expect, it, vi } from 'vitest';

import {
  upsertCheckResults,
  type PersistableCheckResult,
} from '../../src/repositories/check-results.repository';
import type { CheckResult } from '../../src/hvac-audit/scoring';
import type { Queryable } from '../../src/db/pool';

const AUDIT_ID = '11111111-1111-4111-8111-111111111111';
const CATALOGUE_VERSION = 'final-2026-12-11';

function makeResult(overrides: Partial<CheckResult> = {}): CheckResult {
  return {
    id: 'F01',
    score: 'Found',
    area: 'GBP',
    status: 'Pass',
    value: 1,
    factor: 1,
    earned: 10,
    assessed: 10,
    lost: 0,
    ...overrides,
  };
}

function makeItem(
  result: CheckResult = makeResult(),
): PersistableCheckResult {
  return {
    result,
    source: 'api',
    evidence: { note: 'Unit test evidence' },
    updatedBy: 'test-user',
  };
}

function makeDb() {
  const query = vi.fn().mockResolvedValue({
    rows: [],
    rowCount: 1,
  });

  return {
    db: { query } as unknown as Queryable,
    query,
  };
}

describe('upsertCheckResults', () => {
  it('inserts a valid check result with parameterized values', async () => {
    const { db, query } = makeDb();

    const count = await upsertCheckResults(
      db,
      AUDIT_ID,
      CATALOGUE_VERSION,
      [makeItem()],
    );

    expect(count).toBe(1);
    expect(query).toHaveBeenCalledOnce();

    const [sql, values] = query.mock.calls[0] as [string, unknown[]];

    expect(sql).toContain('INSERT INTO check_results');
    expect(sql).toContain('ON CONFLICT (audit_id, check_id)');
    expect(sql).not.toContain(
      'catalogue_version = EXCLUDED.catalogue_version',
    );

    expect(values[0]).toBe(AUDIT_ID);
    expect(values[1]).toBe(CATALOGUE_VERSION);
    expect(values[2]).toBe('F01');
    expect(values[3]).toBe('1');
    expect(values[4]).toBe('Pass');
    expect(values[9]).toBe('api');
    expect(values[10]).toBe(
      JSON.stringify({ note: 'Unit test evidence' }),
    );
    expect(values[11]).toBe('test-user');
  });

  it('persists Not checked results with zero points and null factor', async () => {
    const { db, query } = makeDb();

    const result = makeResult({
      status: 'Not checked',
      factor: null,
      earned: 0,
      assessed: 0,
      lost: 0,
      value: null,
    });

    await upsertCheckResults(
      db,
      AUDIT_ID,
      CATALOGUE_VERSION,
      [makeItem(result)],
    );

    expect(query).toHaveBeenCalledOnce();

    const values = query.mock.calls[0]?.[1] as unknown[];

    expect(values[4]).toBe('Not checked');
    expect(values[5]).toBeNull();
    expect(values[6]).toBe(0);
    expect(values[7]).toBe(0);
    expect(values[8]).toBe(0);
    expect(values[3]).toBeNull();
  });

  it('rejects duplicate check IDs before executing database queries', async () => {
    const { db, query } = makeDb();

    await expect(
      upsertCheckResults(
        db,
        AUDIT_ID,
        CATALOGUE_VERSION,
        [makeItem(), makeItem()],
      ),
    ).rejects.toThrow('Duplicate check result: F01');

    expect(query).not.toHaveBeenCalled();
  });

  it('rejects invalid Not checked point values', async () => {
    const { db, query } = makeDb();

    const result = makeResult({
      status: 'Not checked',
      factor: null,
      earned: 5,
      assessed: 0,
      lost: 0,
    });

    await expect(
      upsertCheckResults(
        db,
        AUDIT_ID,
        CATALOGUE_VERSION,
        [makeItem(result)],
      ),
    ).rejects.toThrow('Invalid Not checked result for F01');

    expect(query).not.toHaveBeenCalled();
  });

  it('rejects invalid scored results', async () => {
    const { db, query } = makeDb();

    const result = makeResult({
      factor: 1.5,
    });

    await expect(
      upsertCheckResults(
        db,
        AUDIT_ID,
        CATALOGUE_VERSION,
        [makeItem(result)],
      ),
    ).rejects.toThrow('Invalid scored result for F01');

    expect(query).not.toHaveBeenCalled();
  });

  it('rejects empty audit ID and catalogue version', async () => {
    const { db, query } = makeDb();

    await expect(
      upsertCheckResults(db, ' ', CATALOGUE_VERSION, [makeItem()]),
    ).rejects.toThrow('auditId is required');

    await expect(
      upsertCheckResults(db, AUDIT_ID, ' ', [makeItem()]),
    ).rejects.toThrow('catalogueVersion is required');

    expect(query).not.toHaveBeenCalled();
  });

  it('returns zero and does not query for an empty result list', async () => {
    const { db, query } = makeDb();

    const count = await upsertCheckResults(
      db,
      AUDIT_ID,
      CATALOGUE_VERSION,
      [],
    );

    expect(count).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});
