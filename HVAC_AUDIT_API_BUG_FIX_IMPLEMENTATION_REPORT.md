# HVAC Audit API — Bug Fix Implementation Report

**Date:** 2026-12-17  
**Repository:** `rytsense-hvac-audit-api-1`

---

## Summary of Fixes Implemented

### FIX 1 — Reviewed Report POST Endpoint Returns 415
- **Root Cause**: `adminRoutes` was mounted behind `requireJson` in `src/app.ts`, rejecting empty-body `POST` requests without `Content-Type: application/json`.
- **Solution**: Added `optionalJson` in [src/middleware/error-handler.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/middleware/error-handler.ts) and mounted `adminRoutes` with `optionalJson` + `express.json` before `requireJson` in [src/app.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/app.ts). Also updated [src/config/openapi.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/config/openapi.ts).
- **Tests**: `tests/unit/final-fixes.test.ts` (empty POST `200`, JSON POST `200`, invalid Content-Type `415`, invalid JSON `400`).

### FIX 2 — Prevent Instant Report Data From Being Overwritten
- **Root Cause**: `reports.audit_id` had a `UNIQUE` constraint (`reports_audit_id_key` in `0001_initial_schema.sql`), so `upsertReviewedReport()` overwrote the `instant_preview` row and dropped `technical` (`T01`–`T24`) and `strengths`.
- **Solution**:
  - Created additive migration [migrations/0003_separate_reviewed_reports_and_gbp_profile.sql](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/migrations/0003_separate_reviewed_reports_and_gbp_profile.sql) replacing `reports_audit_id_key` with `UNIQUE (audit_id, kind)`.
  - Updated `findPreviewByAuditId()` and `upsertReviewedReport()` in [src/repositories/report.repository.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/repositories/report.repository.ts) to scope by `kind`.
  - Updated `createReviewedReportService()` in [src/services/reviewed-report.service.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/services/reviewed-report.service.ts) to preserve `technical` / `technicalFindings` and `strengths`.
- **Migration Required**: Yes — run `npm run db:migrate` against target DBs after review (NOT executed against production here).
- **Tests**: `tests/unit/final-fixes.test.ts`.

### FIX 3 & FIX 6 — Google Business Profile Data & Phone/Website Persistence
- **Root Cause**: `places.service.ts` fetched `websiteUri`, `nationalPhoneNumber`, `rating`, `userRatingCount`, `primaryType`, `types`, `regularOpeningHours`, and `location`, but `audit-collect.handler.ts` discarded `phone`, `websiteUri`, `address`, `rating`, `reviewCount`, `primaryType`, `types`, `openingHours`, and `location` from `audits` and `ReviewedReportSnapshot.business`.
- **Solution**:
  - Added `gbp_address`, `gbp_phone`, `gbp_website`, `gbp_rating`, `gbp_review_count`, `gbp_primary_type`, `gbp_types`, `gbp_opening_hours`, `gbp_location`, and `collection_diagnostics` columns in migration `0003`.
  - Updated [src/repositories/audit.repository.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/repositories/audit.repository.ts), [src/services/places.service.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/services/places.service.ts), [src/jobs/audit-collect.handler.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/jobs/audit-collect.handler.ts), and [src/services/reviewed-report.service.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/services/reviewed-report.service.ts) to persist and expose all verified GBP fields (`null` when unavailable).
- **Tests**: `tests/unit/final-fixes.test.ts`, `tests/unit/places.test.ts`.

### FIX 4 — AI and Competitor API Failure Handling
- **Root Cause**: Transient rival search errors and AI provider errors were silently swallowed.
- **Solution**: Updated `createAuditCollectHandler()` in [src/jobs/audit-collect.handler.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/jobs/audit-collect.handler.ts) to retry transient `searchLocalRivals` errors when attempts remain, persist explicit `collection_diagnostics` (`placesStatus`, `rivalsStatus`, `aiStatus`, `aiEngines`), preserve partial AI provider results when one provider fails, and reflect `partial` / `completed` / `not_configured` / `no_results_found` in `ReviewedReportSnapshot`.
- **Tests**: `tests/unit/final-fixes.test.ts`.

### FIX 5 — Standalone Worker Registration
- **Root Cause**: `src/worker.ts` only registered `audit.collect`.
- **Solution**: Updated [src/config/env.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/config/env.ts) (`loadWorkerConfig`) and [src/worker.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/worker.ts) (`buildWorkerHandlers`) to register `audit.collect`, `audit.website`, and `lead.sheet_sync`.
- **Tests**: `tests/unit/final-fixes.test.ts`.

---

## Test Execution Results
- `npm run typecheck` — **Passed** (exit code `0`)
- `npm run build` — **Passed** (exit code `0`)
- `npm run test:unit` — **Passed**: **20 test files, 284 tests passed**
- `npm run test:integration` — **Not run** (`TEST_DATABASE_URL` is not configured in this environment)

## Remaining Issues
- `TEST_DATABASE_URL` is not set locally, so migration `0003` and PostgreSQL integration tests have not been executed against a live Postgres database yet.
- Live external provider calls (Places, OpenAI, Gemini, Perplexity) require real credentials in a staging environment.
- PDF generation (`reports.pdf_url`) remains unimplemented (no PDF dependency installed).
