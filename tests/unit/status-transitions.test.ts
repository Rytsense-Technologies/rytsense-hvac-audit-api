import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { AUDIT_STATUSES, AUDIT_STATUS_TRANSITIONS, canTransition } from '../../src/types/audit';

describe('audit status transitions', () => {
  it('allow only the forward flow new -> collecting -> in_review -> approved -> sent', () => {
    expect(canTransition('new', 'collecting')).toBe(true);
    expect(canTransition('collecting', 'in_review')).toBe(true);
    expect(canTransition('in_review', 'approved')).toBe(true);
    expect(canTransition('approved', 'sent')).toBe(true);
    expect(canTransition('new', 'approved')).toBe(false);
    expect(canTransition('sent', 'new')).toBe(false);
    expect(canTransition('in_review', 'collecting')).toBe(false);
  });

  it('match the statuses and transitions seeded by migration 0001', () => {
    const sql = readFileSync(path.resolve(__dirname, '../../migrations/0001_initial_schema.sql'), 'utf8');
    const statuses = /INSERT INTO audit_statuses \(status, sort_order\) VALUES([\s\S]*?);/.exec(sql)![1]!;
    expect([...statuses.matchAll(/\('([a-z_]+)', \d+\)/g)].map((m) => m[1])).toEqual([...AUDIT_STATUSES]);
    const transitions = /INSERT INTO audit_status_transitions \(from_status, to_status\) VALUES([\s\S]*?);/.exec(sql)![1]!;
    const fromSql = [...transitions.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => `${m[1]}>${m[2]}`).sort();
    const fromTs = Object.entries(AUDIT_STATUS_TRANSITIONS).flatMap(([from, tos]) => tos.map((to) => `${from}>${to}`)).sort();
    expect(fromSql).toEqual(fromTs);
  });
});
