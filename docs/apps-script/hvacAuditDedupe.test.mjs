// Local tests for hvacAuditDedupe.gs: node --test docs/apps-script/hvacAuditDedupe.test.mjs
// Loads the .gs file into a sandbox with a mock sheet and runs a stand-in doPost shaped like
// the install instructions (consent guard, lock, dedupe, append). No network, no real Sheet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('./hvacAuditDedupe.gs', import.meta.url), 'utf8');

function makeSheet(headers) {
  const rows = [headers.slice()];
  return {
    rows,
    getLastColumn: () => rows[0].length,
    getLastRow: () => rows.length,
    getRange: (r, c, nr, nc) => ({
      getValues: () => rows.slice(r - 1, r - 1 + nr).map((row) => row.slice(c - 1, c - 1 + nc)),
      setValues: (v) => { v[0].forEach((x, i) => { rows[r - 1][c - 1 + i] = x; }); },
    }),
    appendRow: (arr) => rows.push(arr.slice()),
  };
}

function load() {
  const ctx = {
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (s) => ({ body: s, setMimeType() { return this; } }) },
    // Same identification as hvacAuditConsent.gs.
    isHvacSeoAudit_: (p) => String((p || {}).Source || '') === 'hvac-seo-audit',
    JSON, Math, String,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return ctx;
}

function doPost(g, sheet, p) {
  if (g.hvacAuditAlreadyRecorded_(sheet, p)) return g.hvacAuditDuplicate_();
  g.ensureAuditIdHeader_(sheet);
  const headers = sheet.rows[0];
  sheet.appendRow(headers.map((h) => p[h] ?? ''));
  return { body: JSON.stringify({ result: 'success' }) };
}

const ID = '3f2b8a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const lead = (over = {}) => ({ Source: 'hvac-seo-audit', name: 'Test Lead', email: 'test@example.invalid', auditId: ID, ...over });

test('first post writes a row, a retry with the same auditId is a duplicate', () => {
  const g = load();
  const sheet = makeSheet(['name', 'email', 'Source']);
  assert.equal(JSON.parse(doPost(g, sheet, lead()).body).result, 'success');
  assert.equal(JSON.parse(doPost(g, sheet, lead()).body).result, 'duplicate');
  assert.equal(sheet.rows.length, 2);
  assert.equal(sheet.rows[0].at(-1), 'auditId');
});

test('different auditIds both get rows', () => {
  const g = load();
  const sheet = makeSheet(['name', 'email', 'Source', 'auditId']);
  doPost(g, sheet, lead());
  doPost(g, sheet, lead({ auditId: '00000000-0000-4000-8000-000000000001' }));
  assert.equal(sheet.rows.length, 3);
});

test('other forms and posts without a valid auditId are never treated as duplicates', () => {
  const g = load();
  const sheet = makeSheet(['name', 'email', 'Source', 'auditId']);
  sheet.appendRow(['x', 'y', 'contact-form', ID]);
  assert.equal(g.hvacAuditAlreadyRecorded_(sheet, { Source: 'contact-form', auditId: ID }), false);
  assert.equal(g.hvacAuditAlreadyRecorded_(sheet, lead({ auditId: '' })), false);
  assert.equal(g.hvacAuditAlreadyRecorded_(sheet, lead({ auditId: 'not-a-uuid' })), false);
  assert.equal(g.hvacAuditAlreadyRecorded_(sheet, lead()), true);
});

test('duplicate answer echoes no personal data', () => {
  const g = load();
  assert.equal(g.hvacAuditDuplicate_().body, '{"result":"duplicate"}');
});
