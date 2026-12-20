# Rytsense HVAC Audit API — Post-Implementation Complete Codebase Verification Report

**Audit Date:** 2026-12-17  
**Repository:** `rytsense-hvac-audit-api-1`  
**Audit Type:** Strict, read-only post-implementation verification.

---

## 1. Executive Summary

The recent implementation added `overall-score.ts`, extended `places.service.ts` (GBP fields + `searchLocalRivals`), `rivals.repository.ts`, `ai-visibility.service.ts` (OpenAI, Gemini, Perplexity adapters), `ai-answers.repository.ts`, `recommendations.ts`, `reviewed-report.service.ts`, `admin.routes.ts`, and updated `report-snapshot.ts`, `audit-collect.handler.ts`, `report.routes.ts`, `app.ts`, `server.ts`, `worker.ts`, and `openapi.ts`.

**Strict Verification Verdict**:
- **TypeScript & Unit Tests**: `npm run typecheck` and `npm run test:unit` pass (**19 files, 277 tests**) using mocked HTTP/DB layers.
- **Database Integration & Live External Providers**: **NOT VERIFIED** in this environment because `TEST_DATABASE_URL` is unset and live API keys (`GOOGLE_PLACES_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `PERPLEXITY_API_KEY`) were not exercised.
- **Real Codebase Bugs & Gaps Found**:
  1. `POST /api/v1/admin/audits/:id/reviewed-report` fails with `415 Unsupported Media Type` if called without `Content-Type: application/json` (even with an empty body, contrary to OpenAPI `requestBody.required: false`).
  2. `ReviewedReportSnapshot.technical` and `strengths` are hardcoded `[]` in `src/services/reviewed-report.service.ts:183, 229`, and generating a reviewed report overwrites the `instant_preview` row (`ON CONFLICT (audit_id) DO UPDATE`)—destroying the `T01`–`T24` technical findings and breaking `GET /api/v1/reports/current` for that audit.
  3. `VerifiedPlaceDetails.websiteUri` and `nationalPhoneNumber` (`phone`) are fetched from Google Places API (`places.service.ts:12`), but never persisted to `audits`/`leads` or returned in `ReviewedReportSnapshot.business`.
  4. `audit-collect.handler.ts:304-322` ignores transient errors from `searchLocalRivals()` and `aiVisibilityService` instead of retrying or recording partial failure state.
  5. `src/worker.ts` still only registers `audit.collect`, omitting `audit.website` and `lead.sheet_sync`.
  6. PDF generation is **NOT IMPLEMENTED**.

---

## 2. Repository and Changed-File Overview

- **Recent Commits**:
  - `ceb003a` `feat: run job worker in API service`
  - `3049331` `fix: harden safe fetch and worker lifecycle`
  - `8fa8c5a` `feat: add GBP enrichment and PostgreSQL job queue`
- **Verified Existing & Connected New Files**:
  - `src/services/overall-score.ts` (`computeOverallScore`) -> used by `report-snapshot.ts` & `reviewed-report.service.ts`.
  - `src/services/places.service.ts` (`getPlaceDetails`, `searchLocalRivals`) -> used by `audit-collect.handler.ts`.
  - `src/repositories/rivals.repository.ts` (`upsertRivals`, `findRivalsByAuditId`) -> used by `audit-collect.handler.ts` & `reviewed-report.service.ts`.
  - `src/services/ai-visibility.service.ts` (`createAiVisibilityService`) -> wired in `server.ts` & `worker.ts`, called by `audit-collect.handler.ts`.
  - `src/repositories/ai-answers.repository.ts` (`upsertAiAnswers`, `findAiAnswersByAuditId`) -> used by `audit-collect.handler.ts` & `reviewed-report.service.ts`.
  - `src/services/recommendations.ts` -> used by `report-snapshot.ts` & `reviewed-report.service.ts`.
  - `src/services/reviewed-report.service.ts` -> wired in `app.ts`, `report.routes.ts`, `admin.routes.ts`.
  - `src/routes/admin.routes.ts` -> mounted in `app.ts`.

---

## 3. Six Planned Fixes Verification

1. **Overall SEO Score**:
   - **Verified**: `computeOverallScore()` (`src/services/overall-score.ts:20-34`) sums `found.earned + catch.earned` and `found.assessed + catch.assessed` (disjoint check sets, zero double-counting), returns `null` when `assessed === 0`, computes `coverage = assessed / 200`, and is serialized into both `PublicSnapshot` (`scores.overall`, `summary`) and `ReviewedReportSnapshot` (`scores.overall`, `summary`).
   - **Gap**: Not yet verified against live PostgreSQL integration tests.
2. **Google Business Profile / Local SEO**:
   - **Verified**: `PLACES_FIELD_MASK` (`places.service.ts:10-11`) requests `rating`, `userRatingCount`, `websiteUri`, `nationalPhoneNumber`, `primaryType`, `types`, `regularOpeningHours`, `location`. `audit-collect.handler.ts:65-115` scores and persists `F02`, `F04`, `F09` into `check_results`.
   - **Gap**: `websiteUri` and `phone` are fetched but never persisted or returned; `F01`, `F03`, `F05`, `F06`, `F07`, `F10`–`F12` remain uncollected.
3. **AI Visibility (`ChatGPT`, `Gemini`, `Perplexity`)**:
   - **Verified**: Real HTTP `POST` adapters exist in `ai-visibility.service.ts:141-225` for OpenAI, Gemini, and Perplexity, reading `scored_prompts` from `ai_prompts.json`. Unconfigured engines are recorded as `not_configured` (never faked). `ai_answers` are persisted and `F29` is scored via `aggregateAiAnswers()` + `computeAiScore()`.
   - **Gap**: `reputation_prompts` (`R1`–`R6`) and `ai_reputation` table are unused; no live provider calls verified; provider errors are logged and swallowed without retrying.
4. **Top 3 Local Competitor Analysis**:
   - **Verified**: `searchLocalRivals()` (`places.service.ts:313-391`) queries `places:searchText`, excludes `excludePlaceId`, caps at 3, and `upsertRivals()` persists to `rivals`. `F08` (`reviewRatio`) is computed and persisted.
   - **Gap**: No rating-comparison delta or competitor website SEO crawl; relevance relies solely on Places text query; transient search errors are not retried.
5. **Recommendation Engine**:
   - **Verified**: `topFixes` / `nextFixes` are ranked from actual `check_results` (`lost` desc) with `priority`, `explanation`, `steps`, `impact`, `effort`, and (in reviewed reports) `checkId`, `evidence`, and `estimatedScoreGain` (`null` when `assessed <= 0`).
   - **Note**: `steps` and `todo.text` come from static `checks.json` `client_fix` templates, not LLM-generated custom prose.
6. **Reviewed Report Workflow**:
   - **Verified**: `POST /api/v1/admin/audits/:id/reviewed-report` (gated by `ADMIN_API_KEY`) generates and stores `kind = 'reviewed'` in `reports`; `GET /api/v1/reports/reviewed` retrieves it by hashed Bearer token.
   - **Bugs**: Overwrites `instant_preview` row on `audit_id`, drops `technical` (`[]`) and `strengths` (`[]`), and `requireJson` blocks empty-body `POST` without `Content-Type: application/json`.

---

## 4. Detailed Feature Implementation Audit & 5. API Endpoint & Actual JSON Response Audit

| Endpoint | Auth | Actual JSON Returned | Data Source | Missing / Caveats |
|---|---|---|---|---|
| `POST /api/v1/audits` | None (`Idempotency-Key` opt) | `{ success, message, data: { auditId, status, duplicate, statusToken?, reportToken?, thankYou } }` | PostgreSQL (`leads`, `audits`, `reports`, `jobs`) | Complete |
| `GET /api/v1/audits/:id/status` | `Bearer <statusToken>` | `{ success, message, data: { auditId, status, submittedAt, statusChangedAt } }` | PostgreSQL (`audits`) | Complete |
| `GET /api/v1/reports/current` | `Bearer <reportToken>` | `{ success, message, data: { status, retryAfterSeconds?, report?: PublicSnapshot } }` | `reports.snapshot` (`kind = 'instant_preview'`) | `aiVisibility: null`, `competitors: null`, `directories: null`; invalidated if reviewed report overwrites `reports` row |
| `POST /api/v1/admin/audits/:id/reviewed-report` | `Bearer <ADMIN_API_KEY>` | `{ success, message, data: { auditId, reportToken, report: ReviewedReportSnapshot } }` | `audits`, `check_results`, `rivals`, `ai_answers`, `directory_status` | Requires `Content-Type: application/json` even when body is empty; `technical` & `strengths` are `[]` |
| `GET /api/v1/reports/reviewed` | `Bearer <reviewedToken>` | `{ success, message, data: { status: "ready", report: ReviewedReportSnapshot } }` | `reports.snapshot` (`kind = 'reviewed'`) | Complete for stored snapshot |

---

## 6. Database Persistence Audit

- All tables and columns used (`audits`, `leads`, `jobs`, `check_results`, `rivals`, `ai_answers`, `reports`, `audit_status_events`) exist in `migrations/0001_initial_schema.sql` and `0002_instant_report_and_sheet_sync.sql`. No unmigrated columns are referenced.
- **Unused tables**: `ai_reputation`, `directory_status` (read-only in `reviewed-report.service.ts`, no writer), `owner_answers` (no writer/reader).
- **Schema conflict**: `reports.audit_id` has a `UNIQUE` constraint (`0001_initial_schema.sql:355`), so `upsertReviewedReport()` overwrites the `instant_preview` row rather than storing both side-by-side.

---

## 7. AI Provider Integration Audit & 8. Google Places & Competitor Audit

- `ai-visibility.service.ts` makes real `fetch` calls to `api.openai.com`, `generativelanguage.googleapis.com`, and `api.perplexity.ai` using `Authorization: Bearer` / `x-goog-api-key`. Live calls are **NOT VERIFIED** (no credentials tested).
- `places.service.ts` makes real `fetch` calls to `places.googleapis.com/v1/places/{id}` and `places.googleapis.com/v1/places:searchText`. Live calls are **NOT VERIFIED**.

---

## 9. Recommendation Engine & 10. Reviewed Report Workflow Audit

- `PublicSnapshot` (`GET /api/v1/reports/current`) exposes `topFixes` and `nextFixes` with `priority`, `explanation`, `steps`, `impact`, `effort` (no `checkId`, `lost`, or `estimatedScoreGain`, preserving `review-fixes.test.ts` and `website-audit.test.ts`).
- `ReviewedReportSnapshot` (`GET /api/v1/reports/reviewed`) exposes `checkId`, `priority`, `impact`, `effort`, `estimatedScoreGain`, `explanation`, `steps`, and `evidence`.

---

## 11. Security Findings

- **Token & Admin Auth**: `ADMIN_API_KEY` uses `sha256Hex` + `hexDigestsEqual` (constant-time); returns `503` when unset, `401` when missing, `403` when wrong (`src/routes/admin.routes.ts:19-30`). Report/status tokens use 256-bit random tokens hashed with SHA-256 (`status:v1:`, `report:v1:`).
- **SSRF & Validation**: `safe-fetch.service.ts` and `gbp-resolver.service.ts` pin DNS, block private/reserved IPs, restrict ports, and cap response bytes/redirects.
- **No secret leakage**: Logger redacts keys; `openapi.test.ts` and `places.test.ts` verify no credentials appear in responses.

---

## 12. Test Execution Results

- `npm run typecheck` — **Passed** (exit code `0`).
- `npm run test:unit` — **Passed**: **19 test files, 277 tests passed** (all HTTP/DB calls mocked).
- `npm run test:integration` — **Not executed** (`TEST_DATABASE_URL` is not configured in this environment).

---

## 13. PDF Status

- **NOT IMPLEMENTED** — No PDF library is installed in `package.json`, no PDF endpoint exists, and `reports.pdf_url` is never written.

---

## 14. Feature Status Matrix

| Feature | Code Exists | Connected to Workflow | Data Persisted | Returned by API | Tests | Live Verified | Final Status |
|---|---|---|---|---|---|---|---|
| 1. Overall SEO score | Yes | Yes | Yes (`reports.snapshot`) | Yes (`scores.overall`) | Unit (passed) | No | **IMPLEMENTED BUT NOT VERIFIED** |
| 2. Google Business Profile | Yes | Yes (`audit.collect`) | Partial (`F02/F04/F09`; no `phone`/`websiteUri`) | Reviewed only | Unit (mocked) | No | **PARTIALLY IMPLEMENTED** |
| 3. AI visibility | Yes | Yes (`audit.collect`) | Partial (`ai_answers`; not `ai_reputation`) | Reviewed only | Unit (mocked) | No | **IMPLEMENTED BUT NOT VERIFIED** |
| 4. ChatGPT integration | Yes | Yes | Yes (`ai_answers`) | Reviewed only | Unit (mocked) | No | **IMPLEMENTED BUT NOT VERIFIED** |
| 5. Gemini integration | Yes | Yes | Yes (`ai_answers`) | Reviewed only | Unit (mocked) | No | **IMPLEMENTED BUT NOT VERIFIED** |
| 6. Perplexity integration | Yes | Yes | Yes (`ai_answers`) | Reviewed only | Unit (mocked) | No | **IMPLEMENTED BUT NOT VERIFIED** |
| 7. Competitor discovery | Yes | Yes (`audit.collect`) | Yes (`rivals`) | Reviewed only | Unit (mocked) | No | **IMPLEMENTED BUT NOT VERIFIED** |
| 8. Competitor comparison | Partial | Partial (`F08` only) | Partial (`F08` in `check_results`) | Reviewed only | Unit (mocked) | No | **PARTIALLY IMPLEMENTED** |
| 9. Top 5 fixes | Yes | Yes | Yes (`reports`) | Yes (`topFixes`) | Unit (passed) | No | **IMPLEMENTED BUT NOT VERIFIED** |
| 10. Recommendation engine | Yes | Yes | Yes (`reports`) | Yes | Unit (passed) | No | **IMPLEMENTED BUT NOT VERIFIED** |
| 11. Reviewed report generation | Yes | Yes (`admin.routes.ts`) | Yes (`reports`, drops `technical`/`strengths`) | Yes (`POST /admin/...`) | Unit (mocked) | No | **PARTIALLY IMPLEMENTED** |
| 12. Reviewed report retrieval | Yes | Yes (`report.routes.ts`) | Reads `reports` | Yes (`GET /reports/reviewed`) | Unit (mocked) | No | **IMPLEMENTED BUT NOT VERIFIED** |
| 13. PDF generation | No | No | No | No | None | No | **NOT IMPLEMENTED** |
| 14. Security | Yes | Yes | N/A | Yes | Unit (passed) | No | **IMPLEMENTED BUT NOT VERIFIED** |
| 15. Background worker | Yes | Partial (`worker.ts` missing 2 handlers) | Yes (`jobs`) | Indirect | Unit (passed) | No | **PARTIALLY IMPLEMENTED** |

---

## 15. Critical Bugs & 16. Missing Implementations (Structured Findings)

### Issue 1 — `POST /api/v1/admin/audits/:id/reviewed-report` rejects empty-body requests with HTTP 415
- **Type:** Bug (`src/app.ts:95-103`, `src/middleware/error-handler.ts:59-65`)
- **Finding:** `adminRoutes` is mounted after `requireJson`, which rejects any `POST` without `Content-Type: application/json` (`415`), even though `openapi.ts:505` marks `requestBody.required: false`.
- **Fix:** Allow empty `POST` bodies (when `content-length` is `0` or absent) in `requireJson` or mount `adminRoutes` with optional JSON body handling.
- **Acceptance Criteria:** `POST /api/v1/admin/audits/:id/reviewed-report` with `Authorization: Bearer <ADMIN_API_KEY>` and no body returns `200`, not `415`.
- **How to Fix This:** In `src/middleware/error-handler.ts:59-65`, allow `req.method === 'POST'` when `req.headers['content-length'] === '0'` or `req.headers['content-length'] === undefined && req.headers['transfer-encoding'] === undefined`.

### Issue 2 — Reviewed report generation overwrites `instant_preview` and drops `technical` & `strengths`
- **Type:** Bug (`src/services/reviewed-report.service.ts:183, 229`, `src/repositories/report.repository.ts:144-169`)
- **Finding:** `upsertReviewedReport()` overwrites the single `reports` row (`kind = 'instant_preview'` -> `'reviewed'`) and sets `technical: []` and `strengths: []`, breaking `GET /api/v1/reports/current` (`404`) and losing `T01`–`T24`.
- **Fix:** Read existing `instant_preview` `snapshot.technical` and compute `strengths` before upserting `reviewed` (or add a migration allowing both `instant_preview` and `reviewed` rows per `audit_id`).
- **Acceptance Criteria:** `ReviewedReportSnapshot` preserves `technical` (`T01`–`T24`) and `strengths`; `GET /api/v1/reports/current` continues to behave predictably.
- **How to Fix This:** In `reviewed-report.service.ts`, call `findPreviewByAuditId(deps.pool, params.auditId)` to carry over `technical` and compute `strengths` from `score`, or migrate `reports` unique constraint to `(audit_id, kind)`.

### Issue 3 — `VerifiedPlaceDetails.websiteUri` and `phone` are fetched but discarded
- **Type:** Bug (`src/services/places.service.ts:12`, `src/jobs/audit-collect.handler.ts:328-334`)
- **Finding:** Google Places API returns `websiteUri` and `nationalPhoneNumber`, but `audit-collect.handler.ts` never persists them or exposes `business.phone` in `ReviewedReportSnapshot`.
- **Fix:** Store verified `phone` in `audits` or `reviewed-report.service.ts` `business` object.
- **Acceptance Criteria:** `data.report.business` in `GET /api/v1/reports/reviewed` includes verified phone when available.
- **How to Fix This:** Add `gbp_phone` / `gbp_website` columns (or store in a `places_profile` jsonb column) and map into `ReviewedReportSnapshot.business`.

### Issue 4 — Transient errors in `searchLocalRivals` and `aiVisibilityService` are silently ignored
- **Type:** Bug (`src/jobs/audit-collect.handler.ts:304-322`)
- **Finding:** `audit-collect.handler.ts` only retries on `getPlaceDetails` transient errors; `searchLocalRivals` `transient_error` and AI provider `error` statuses are logged and marked `succeeded`.
- **Fix:** Surface partial errors or retry transient `searchLocalRivals` failures; store `aiDiagnostics` engine statuses in `reports` or `audits`.
- **Acceptance Criteria:** Transient rival search failures trigger job retry or record explicit degraded status in the report.
- **How to Fix This:** Throw a retryable `Error` on `rivalRes.status === 'transient_error'` (before transitioning to `in_review`) and persist `engineStatuses` so `reviewed-report.service.ts` can include them.

### Issue 5 — Standalone `src/worker.ts` lacks `audit.website` and `lead.sheet_sync` handlers
- **Type:** Gap (`src/worker.ts:19-28` vs `src/server.ts:33-46`)
- **Finding:** Running `npm run start:worker` only processes `audit.collect`, leaving `audit.website` and `lead.sheet_sync` queued.
- **Fix:** Register `createAuditWebsiteHandler` and `createLeadSheetHandler` in `src/worker.ts`.
- **Acceptance Criteria:** Both `src/server.ts` and `src/worker.ts` register all 3 `JOB_TYPES`.
- **How to Fix This:** Update `loadWorkerConfig()` in `src/config/env.ts` to include `pagespeedApiKey` and `leadSheetWebhookUrl`, and register both handlers in `src/worker.ts`.

### Issue 6 — Integration tests & live external APIs not verified; PDF generation not implemented
- **Type:** Missing Verification / Missing Feature
- **Finding:** `npm run test:integration` has not been executed (`TEST_DATABASE_URL` unset); live Google Places / OpenAI / Gemini / Perplexity calls are unverified; PDF generation (`reports.pdf_url`) is not implemented.
- **Fix:** Configure `TEST_DATABASE_URL` in CI/local and run `npm run test:all`; test with real sandbox keys; add a PDF renderer if PDF download is required.
- **Acceptance Criteria:** `npm run test:all` passes against PostgreSQL and staging smoke test passes with real API keys.
- **How to Fix This:** Provision a disposable Postgres test DB, set `TEST_DATABASE_URL`, run `npm run test:integration`, and execute one staging audit with real keys.

---

## 17. Exact Files and Functions Responsible

- Overall Score: `src/services/overall-score.ts` (`computeOverallScore`)
- GBP & Rivals: `src/services/places.service.ts` (`getPlaceDetails`, `searchLocalRivals`), `src/repositories/rivals.repository.ts` (`upsertRivals`), `src/jobs/audit-collect.handler.ts` (`createAuditCollectHandler`)
- AI Visibility: `src/services/ai-visibility.service.ts` (`createAiVisibilityService`, `evaluateAiAnswer`), `src/repositories/ai-answers.repository.ts` (`upsertAiAnswers`)
- Recommendations & Snapshots: `src/services/recommendations.ts`, `src/services/report-snapshot.ts` (`buildSnapshot`)
- Reviewed Report & Admin: `src/services/reviewed-report.service.ts` (`createReviewedReportService`), `src/routes/admin.routes.ts` (`adminRoutes`), `src/routes/report.routes.ts` (`reportRoutes`), `src/repositories/report.repository.ts` (`upsertReviewedReport`, `findReviewedByTokenHash`)

---

## 18. Direct Answers & Prioritized Remaining Work

1. **Did the previous implementation plan get completed?** Mostly in code (6/6 planned code areas written, except PDF generation which was explicitly conditional), but not yet verified against PostgreSQL or live providers.
2. **Which fixes are genuinely working (in unit tests)?** Overall SEO score (`computeOverallScore`), recommendation ranking (`recommendations.ts`), GBP/AI/rival unit logic, and admin/reviewed-report route auth (`phase2-features.test.ts`).
3. **Which fixes are only partially implemented?** Reviewed report generation (drops `technical`/`strengths`, overwrites `instant_preview`), GBP persistence (discards `phone`/`websiteUri`), `src/worker.ts` (missing 2 job handlers), and AI reputation (`R1`–`R6` unused).
4. **Which features are still missing?** PDF generation, directory collector (`directory_status`), owner questionnaire endpoints (`owner_answers`), and live integration verification.
5. **Does the frontend receive all expected data?** Instant preview (`GET /api/v1/reports/current`) returns `summary`, `scores.overall/found/catch`, `topFixes`, `nextFixes`, `areas`, `technical`, `evidence`, `reportType`, `reportStatus` (with `aiVisibility: null`, `competitors: null`, `directories: null`). Full GBP, AI visibility, and competitors are only returned by `GET /api/v1/reports/reviewed`.
6. **What is preventing production readiness?** Unrun PostgreSQL integration tests (`TEST_DATABASE_URL`), unverified live API keys, the `requireJson` 415 bug on empty-body admin POST, and `upsertReviewedReport` overwriting `instant_preview` while dropping `technical`.
7. **Priority Order to Fix Next:**
   1. **P0**: Fix `requireJson` empty-body `415` on `POST /api/v1/admin/audits/:id/reviewed-report`.
   2. **P0**: Preserve `technical` and `strengths` in `reviewed-report.service.ts` (and avoid breaking `instant_preview`).
   3. **P0**: Run `npm run test:integration` against a disposable PostgreSQL database (`TEST_DATABASE_URL`).
   4. **P1**: Register `audit.website` and `lead.sheet_sync` in `src/worker.ts`, and retry/record `searchLocalRivals` transient errors.
   5. **P1**: Smoke-test Google Places, OpenAI, Gemini, and Perplexity with real non-production credentials.
   6. **P2**: Implement `directory_status` / `ai_reputation` collectors and PDF generation if needed.
