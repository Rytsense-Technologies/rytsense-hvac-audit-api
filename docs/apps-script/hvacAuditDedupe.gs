/**
 * HVAC SEO Audit: one Sheet row per audit (dedupe by auditId) for the shared Rytsense lead
 * Apps Script. Companion to hvacAuditConsent.gs (website repo, docs/hvac-audit/apps-script/).
 *
 * WHY: the audit API (Neon is the source of truth) mirrors each lead to the Sheet with
 * retries. If the Sheet write succeeds but the response is lost (timeout), the API retries.
 * Without this check the retry adds a second row for the same lead.
 *
 * INSTALL (manual, by the Sheet owner; not deployed by the API):
 *   1. Add this file to the existing Apps Script project (File > New > Script file,
 *      name it "hvacAuditDedupe").
 *   2. In doPost, AFTER the consent guard and BEFORE the row is appended, add:
 *
 *        var lock = LockService.getScriptLock();
 *        lock.waitLock(20000);
 *        try {
 *          if (hvacAuditAlreadyRecorded_(sheet, e.parameter)) return hvacAuditDuplicate_();
 *          ensureAuditIdHeader_(sheet);            // only if the sheet maps fields by header
 *          sheet.appendRow(...existing row...);    // existing code, unchanged
 *        } finally {
 *          lock.releaseLock();
 *        }
 *
 *      If rows are written by column position instead of header name, put the auditId in a
 *      fixed column and set HVAC_AUDIT_ID_COLUMN below to that column number.
 *   3. Deploy a NEW VERSION of the same web app deployment (Deploy > Manage deployments >
 *      Edit > Version: New version) so the /exec URL stays the same.
 *
 * Other forms are untouched: requests without Source=hvac-seo-audit or without an auditId
 * are never treated as duplicates. No personal data is echoed back.
 */

var HVAC_AUDIT_ID_HEADER = 'auditId';
/** Set to a 1-based column number when the sheet is written by position; 0 = find by header. */
var HVAC_AUDIT_ID_COLUMN = 0;
var HVAC_AUDIT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 1-based column holding auditId, or 0 when the sheet has none yet. */
function auditIdColumn_(sheet) {
  if (HVAC_AUDIT_ID_COLUMN > 0) return HVAC_AUDIT_ID_COLUMN;
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
  return headers.indexOf(HVAC_AUDIT_ID_HEADER) + 1;
}

/** For header-mapped sheets: add the auditId header to the END of row 1 if missing. */
function ensureAuditIdHeader_(sheet) {
  if (HVAC_AUDIT_ID_COLUMN > 0 || auditIdColumn_(sheet) > 0) return;
  sheet.getRange(1, sheet.getLastColumn() + 1, 1, 1).setValues([[HVAC_AUDIT_ID_HEADER]]);
}

/** True when this HVAC audit (same auditId) already has a row. Call while holding the lock. */
function hvacAuditAlreadyRecorded_(sheet, p) {
  p = p || {};
  if (typeof isHvacSeoAudit_ === 'function' && !isHvacSeoAudit_(p)) return false;
  var id = String(p.auditId || '').trim();
  if (!HVAC_AUDIT_ID_RE.test(id)) return false;
  var col = auditIdColumn_(sheet);
  var last = sheet.getLastRow();
  if (!col || last < 2) return false;
  var values = sheet.getRange(2, col, last - 1, 1).getValues();
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][0]).trim().toLowerCase() === id.toLowerCase()) return true;
  }
  return false;
}

/** The API treats this answer as "already synced". */
function hvacAuditDuplicate_() {
  return ContentService.createTextOutput(JSON.stringify({ result: 'duplicate' }))
    .setMimeType(ContentService.MimeType.JSON);
}
