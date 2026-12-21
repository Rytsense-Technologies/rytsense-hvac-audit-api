# Rytsense HVAC Audit API — Complete Implementation Audit & Technical Report

**Audit Date:** 2026-12-17  
**Repository:** `rytsense-hvac-audit-api`  
**Audit Scope:** Read-only, evidence-based technical audit of `src/`, `migrations/`, `tests/`, `docs/`, `scripts/`, and configuration files.

> **Evidence Classification Key**
> - **VERIFIED FROM SOURCE**: Directly observed in repository source files, SQL migrations, or JSON configuration.
> - **VERIFIED BY TEST**: Observed passing in executed unit tests (`npm run test:unit`).
> - **VERIFIED BY LIVE EXECUTION**: Observed against a live PostgreSQL instance or live external API (note: `TEST_DATABASE_URL` is not set here, so live DB integration tests and live external API calls are **NOT VERIFIED** in this environment).
> - **INFERRED**: Derived logically from multiple verified source facts.
> - **NOT VERIFIED**: Could not be executed or observed in this environment.

---

## 1. Executive Summary

**VERIFIED FROM SOURCE**: The `rytsense-hvac-audit-api` repository is an Express 5 + TypeScript + PostgreSQL backend implementing:
1. **Lead & Audit Intake (`POST /api/v1/audits`)**: Validates landing-page submissions with Zod, enforces duplicate/idempotency protection, creates `leads`, `audits`, and `reports` (`kind = 'instant_preview'`) rows, and enqueues three background jobs (`audit.collect`, `audit.website`, `lead.sheet_sync`).
2. **Instant Website Audit & Provisional Preview (`audit.website` + `GET /api/v1/reports/current`)**: Crawls up to 8 static HTML pages of the customer's site via an SSRF-hardened `safeFetch`, optionally fetches mobile performance from Google PageSpeed Insights (`F21`), evaluates **14 of the 45 catalogue checks** (plus 24 unscored technical findings `T01`–`T24`), persists `check_results`, and stores a frozen public JSON snapshot in `reports.snapshot`.
3. **Google Business Profile Enrichment (`audit.collect`)**: Safely resolves submitted GBP URLs via `createGbpResolver()` and, when `GOOGLE_PLACES_API_KEY` is configured, fetches `id`, `displayName`, `formattedAddress`, and `addressComponents` from Google Places API (New) to populate `audits.place_id`, `audits.business_name`, `audits.city`, `audits.zip`, `audits.neighborhood`, and `leads.place_id`, `leads.company`.
4. **Google Sheets Lead Sync (`lead.sheet_sync`)**: Posts lead and qualifier fields to a Google Apps Script webhook (`LEAD_SHEET_WEBHOOK_URL`).
5. **Catalogue & Scoring Engine (`src/hvac-audit/scoring.ts`)**: Pure scoring engine for all 45 checks (`F01`–`F29`, `C01`–`C16`), including `computeAiScore()`, `aggregateAiAnswers()`, and `reviewRatio()`.
6. **API Documentation (`/api-docs` and `/api-docs.json`)**: Swagger UI and OpenAPI 3.0.3 spec generated via `swagger-jsdoc` and served via `swagger-ui-express`.

**Critical Reality Gap**: While the scoring engine (`scoring.ts`) and database schema (`0001_initial_schema.sql`) define **45 checks**, **AI visibility (`ai_answers`, `ai_reputation`)**, **top-3 local competitors (`rivals`)**, **directories (`directory_status`)**, **owner answers (`owner_answers`)**, and **reviewed reports (`kind = 'reviewed'`)**, **none of the AI provider integrations, competitor/SERP collectors (DataForSEO/Local Falcon), GBP review/post/photo collectors, or reviewed-report/PDF generation pipelines have any live data-collection or database-write implementation**.

---

## 2. Current API Capabilities

**VERIFIED FROM SOURCE**:
- **Accepts & validates HVAC audit submissions** (`POST /api/v1/audits` in `src/controllers/audit.controller.ts:12-37`, `src/validators/audit.validator.ts:97-233`).
- **Provides dual-layer duplicate protection**: `Idempotency-Key` header with token rotation on replay, plus fingerprint-based duplicate detection within `DUPLICATE_WINDOW_MINUTES` (`src/services/audit.service.ts:87-140`).
- **Runs an embedded PostgreSQL job worker** in the API process (`src/server.ts:33-60`) and also ships a standalone worker entrypoint (`src/worker.ts`, which currently registers only `audit.collect`, not `audit.website` or `lead.sheet_sync`).
- **Crawls static HTML websites safely** (`src/services/website-audit/crawler.ts`, `src/services/safe-fetch.service.ts`) up to 8 pages / 40 link checks / 45s budget, obeying `robots.txt` (`src/services/website-audit/robots.ts`).
- **Measures 14 catalogue checks automatically** (`F13`, `F14`, `F22`, `F24`, `F25`, `C01`, `C05`, `C06`, `C07`, `C09`, `C10`, `C11`, `C13` in `src/services/website-audit/checks.ts`, plus `F21` via PageSpeed Insights in `src/jobs/audit-website.handler.ts:72-74`) and **24 unscored technical findings** (`T01`–`T24` in `src/services/website-audit/checks.ts:286-338`).
- **Enriches basic GBP identity** (`place_id`, `business_name`, `city`, `zip`, `neighborhood`) via Google Places API (New) (`src/services/places.service.ts`, `src/jobs/audit-collect.handler.ts`).
- **Generates & serves provisional instant preview reports** (`GET /api/v1/reports/current` in `src/routes/report.routes.ts`, `src/services/report.service.ts`, `src/services/report-snapshot.ts`).
- **Exposes public audit status polling** (`GET /api/v1/audits/:id/status` in `src/controllers/audit.controller.ts:40-51`).
- **Pushes leads to Google Sheets** (`src/services/lead-sheet.service.ts`, `src/jobs/lead-sheet.handler.ts`).
- **Serves Swagger UI & OpenAPI JSON** (`/api-docs`, `/api-docs.json` in `src/app.ts:69-79`, `src/config/openapi.ts`).

---

## 3. Complete Feature Inventory

| Feature | Purpose | Input Data | Collection Method | External API / Service | Scoring Method | Output | Source Files & Functions | Endpoint | Status |
|---|---|---|---|---|---|---|---|---|---|
| **Audit Submission & Lead Intake** | Capture lead + queue jobs | Form JSON + `Idempotency-Key` | HTTP POST | None (PostgreSQL) | N/A | `auditId`, `statusToken`, `reportToken`, `thankYou` | `src/controllers/audit.controller.ts` (`submit`), `src/services/audit.service.ts` (`submit`) | `POST /api/v1/audits` | **FULLY IMPLEMENTED** |
| **Public Status Polling** | Poll audit workflow state | `:id` UUID + `Bearer <statusToken>` | HTTP GET | None (PostgreSQL) | N/A | `auditId`, `status`, `submittedAt`, `statusChangedAt` | `src/controllers/audit.controller.ts` (`status`), `src/services/audit.service.ts` (`getPublicStatus`) | `GET /api/v1/audits/:id/status` | **FULLY IMPLEMENTED** |
| **Health & Readiness Probes** | Liveness & DB/migration/seed check | None | HTTP GET | PostgreSQL (`SELECT 1`, migrations, `catalogue_versions`) | N/A | `200 OK` / `503 Not ready` | `src/routes/health.routes.ts` (`healthRoutes`) | `GET /healthz`, `GET /readyz` | **FULLY IMPLEMENTED** |
| **Swagger / OpenAPI Docs** | Interactive API docs | None | HTTP GET | `swagger-jsdoc`, `swagger-ui-express` | N/A | OpenAPI 3.0.3 JSON & HTML UI | `src/config/openapi.ts` (`buildOpenApiSpec`), `src/app.ts:69-79` | `GET /api-docs`, `GET /api-docs.json` | **FULLY IMPLEMENTED** |
| **GBP URL Resolution & Place Details** | Resolve GBP link & verify business name/address | `audits.gbp_link` | Pinned HTTP + Places API | Google Places API (New) `v1/places/{placeId}` | Unscored (metadata only) | `place_id`, `business_name`/`company`, `city`, `zip`, `neighborhood` | `src/services/gbp-resolver.service.ts`, `src/services/places.service.ts`, `src/jobs/audit-collect.handler.ts` | Worker (`audit.collect`) | **PARTIALLY IMPLEMENTED** (identity/address only; no reviews, ratings, photos, posts, categories, hours) |
| **Instant Website SEO & Conversion Audit** | Crawl static HTML & score 14 checks + 24 tech findings | `audits.website` | `safeFetch` static HTML crawl (max 8 pages) | Google PageSpeed Insights v5 (optional, `F21`) | `scoreAudit()` in `src/hvac-audit/scoring.ts` | `check_results` rows + `reports.snapshot` | `src/jobs/audit-website.handler.ts`, `src/services/website-audit/*`, `src/services/pagespeed.service.ts` | Worker (`audit.website`) + `GET /api/v1/reports/current` | **PARTIALLY IMPLEMENTED** (14/45 checks + `T01`–`T24`; no JS rendering) |
| **Google Sheet Lead Sync** | Mirror lead to Google Sheet | `leads` + `audits` row | HTTP POST form-urlencoded | Google Apps Script (`LEAD_SHEET_WEBHOOK_URL`) | N/A | `leads.sheet_sync_status` (`synced`/`failed`) | `src/services/lead-sheet.service.ts`, `src/jobs/lead-sheet.handler.ts` | Worker (`lead.sheet_sync`) | **FULLY IMPLEMENTED** (requires `LEAD_SHEET_WEBHOOK_URL`) |
| **Provisional Instant Report Polling** | Serve frozen instant preview | `Bearer <reportToken>` | HTTP GET | None (PostgreSQL `reports`) | Precomputed in `reports` | `{ status: 'pending' \| 'failed' \| 'ready', report }` | `src/routes/report.routes.ts`, `src/services/report.service.ts`, `src/services/report-snapshot.ts` | `GET /api/v1/reports/current` | **FULLY IMPLEMENTED** |
| **Expired Preview Purge** | Drop expired snapshots | `reports.expires_at` | In-process timer | None (PostgreSQL) | N/A | Sets `snapshot = NULL`, `preview_status = 'expired'` | `src/jobs/maintenance.ts`, `src/repositories/report.repository.ts:106-113` | Background timer in `src/server.ts` | **FULLY IMPLEMENTED** |
| **GBP Extended Checks (`F01`–`F07`)** | Categories, services, hours, photos, posts, booking link | `place_id` | None | None | Defined in `checks.json` + `scoring.ts` | None | `src/hvac-audit/config/checks.json` | None | **CONFIGURATION ONLY** |
| **Local Reviews & Rivals (`F08`–`F12`, `rivals`)** | Compare own reviews/rating vs top 3 rivals | `place_id`, city | None | None | `reviewRatio()` + `scoreCheck()` in `scoring.ts` | None (`rivals` table unused) | `src/hvac-audit/scoring.ts:227-236`, `migrations/0001_initial_schema.sql:223-236` | None | **SCORING ONLY** |
| **Local Pack & Organic SERP (`F18`–`F20`, `F26`–`F27`, `F23`)** | Map pack rank, geo-grid, SoV, GSC/SERP | Domain, keywords, city | None | None (`DATAFORSEO_*` parsed in `env.ts` only) | Defined in `checks.json` + `scoring.ts` | None | `src/config/env.ts:81-82`, `src/hvac-audit/config/checks.json` | None | **CONFIGURATION ONLY** |
| **AI Search Visibility (`F29`, `ai_answers`, `ai_reputation`)** | Query ChatGPT, Gemini, Perplexity & score mentions | Business, city, zip, rivals | None | None | `computeAiScore()`, `aggregateAiAnswers()` in `scoring.ts` | None (`ai_answers`, `ai_reputation` unused) | `src/hvac-audit/config/ai_prompts.json`, `src/hvac-audit/scoring.ts:105-176` | None | **SCORING ONLY** |
| **Directory Listings (`directory_status`)** | Track 11 directories | Business NAP | None | None | Unscored (`directories.json`) | None (`directory_status` unused) | `src/hvac-audit/config/directories.json`, `migrations/0001_initial_schema.sql:324-335` | None | **DATABASE ONLY** |
| **Owner / Call Handling (`C02`–`C04`, `C08`, `C14`–`C16`, `owner_answers`)** | Phone/CRM/nurture checks | Owner questionnaire | None | None | Defined in `checks.json` + `scoring.ts` | None (`owner_answers` unused) | `migrations/0001_initial_schema.sql:338-344` | None | **DATABASE ONLY** |
| **Reviewed Report & PDF Delivery** | Full 45-check reviewed report + PDF + email | `check_results`, `rivals`, `ai_*`, `directory_status` | None | None | `scoreAudit()` | None (`reports.kind = 'reviewed'`, `pdf_url` unused) | `migrations/0001_initial_schema.sql:353-384` | None | **NOT IMPLEMENTED** |
| **CRM Integration** | Push leads to HubSpot/CRM | `leads` | Stub (`not_configured`) | None (`CRM_PROVIDER` throws `ConfigError`) | N/A | `leads.crm_sync_status = 'not_configured'` | `src/services/crm.service.ts`, `src/config/env.ts:196-200` | None | **NOT IMPLEMENTED** |

---

## 4. Detailed Technical Audit Findings

### A. Technical SEO Audit
**VERIFIED FROM SOURCE** (`src/services/website-audit/crawler.ts`, `analyze.ts`, `checks.ts`):
- **Actually collected & measured**:
  - Website availability & HTTP status (`T01`, `crawler.ts:171-185`)
  - HTTPS (`T02`, `F22`) and Mixed Content (`T18`, `analyze.ts:242-246`)
  - Homepage redirects (`T03`, `crawler.ts:178`)
  - `robots.txt` parsing & enforcement (`T12`, `robots.ts:26-92`)
  - XML Sitemap presence (`T13`, `crawler.ts:206-214`, checks `robots.txt` `Sitemap:` or `/sitemap.xml`)
  - Canonical tag presence on homepage (`T07`, `analyze.ts:218`, `checks.ts:305`)
  - Meta titles (`T04`, `F13`) & duplicate titles (`T06`, `checks.ts:301-303`)
  - Meta descriptions (`T05`, `F13`, `checks.ts:121-126`)
  - H1 presence & target term (`F14`, `T08`, `checks.ts:185-192, 306-307`) and heading order (`T09`, `checks.ts:308-309`)
  - Image `alt` attributes (`T10`, `analyze.ts:229-231`, `checks.ts:311-313`)
  - Broken internal links (`F25`, `T24`, up to 40 link checks in `crawler.ts:260-285`)
  - Indexability / `noindex` via `<meta name="robots">` or `X-Robots-Tag` (`T11`, `checks.ts:315-316`)
  - Structured data / Schema.org JSON-LD & Microdata (`F24`, `T15`, `analyze.ts:169-182`, `checks.ts:154-166`) — checks `LocalBusiness`, `HVACBusiness`, `HomeAndConstructionBusiness`, `Service`, `OfferCatalog`, `Offer`, etc.
  - Mobile viewport tag (`T16`, `F22`, `checks.ts:135-141, 322`) — **note**: approximates mobile-friendliness via `<meta name="viewport" content="width=device-width">`; does not render layout or test tap targets.
  - HTML size (`T19`), `Cache-Control` (`T21`), security headers (`T22`: HSTS, `nosniff`, `X-Frame-Options`/CSP), favicon (`T23`), language (`T17`), Open Graph (`T14`).
  - PageSpeed Insights mobile performance score (`F21`, `src/services/pagespeed.service.ts:16-36`) — calls `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?strategy=mobile&category=performance`.
- **Not collected / Configured only**:
  - `T20` (Compression) is hardcoded `'Not tested'` because `safeFetch` requests uncompressed responses (`checks.ts:328`).
  - Core Web Vitals (LCP, INP, CLS) are **not** extracted from PageSpeed Insights (`pagespeed.service.ts:28` only reads `lighthouseResult.categories.performance.score`).
  - `F23` (Search Console Indexing & crawlability) is `collected_by: "v2"` and never collected.
  - JavaScript-rendered SPAs are **not** executed (`crawler.ts:6`, `checks.ts:112-115`).

### B. On-Page SEO Audit
**VERIFIED FROM SOURCE**:
- `F13` (Unique title + meta description ratio across crawled pages) is measured by `checks.ts:121-126`.
- `F14` (H1 + HVAC target term on homepage) is measured by regex `HVAC_TERM` (`checks.ts:47, 185-192`).
- **Not collected**: `F15` (Service pages), `F16` (City pages / areas served), `F17` (Content depth & internal linking), and `F28` (Blog / topical coverage) are **never** populated by `checks.ts` (even though `F15` is referenced in `STRENGTH_ITEMS` at `report-snapshot.ts:107`, it is never written to `values` in `checks.ts`). There is no keyword-density, thin-content, or duplicate-body analysis.

### C. Local SEO Audit
**VERIFIED FROM SOURCE**:
- `src/jobs/audit-collect.handler.ts` + `src/services/gbp-resolver.service.ts` + `src/services/places.service.ts` resolve the submitted GBP URL and call `GET https://places.googleapis.com/v1/places/{placeId}` with field mask `id,displayName,formattedAddress,addressComponents`.
- **Actually persisted**: `place_id`, `business_name`/`company`, `city`, `zip`, `neighborhood`.
- **Not collected**:
  - `F01`–`F07` (GBP claimed/verified, primary/secondary categories, services/products, description/hours/attributes, photo count, posts in last 30 days, booking link/messaging) are **not** requested in `PLACES_FIELD_MASK` and have no collector.
  - `F08` (Review count vs top-3 rivals), `F09` (Star rating), `F10`–`F12` (Review velocity, owner replies, keywords in reviews) are **not** collected (`rating` and `userRatingCount` are not in `PLACES_FIELD_MASK`).
  - `F18`–`F20` (Map-pack position, Local Falcon geo-grid, local share of voice) are **not** collected.
  - NAP consistency check is **not** implemented.

---

## 5. AI Visibility Implementation Findings

**VERIFIED FROM SOURCE**:
Tracing the required end-to-end AI visibility flow:
1. **Prompt generation**: **MISSING in runtime**. `src/hvac-audit/config/ai_prompts.json` defines 10 `scored_prompts` (intents: `Discovery`, `Service`, `Urgent`, `Local`) and 6 `reputation_prompts` (`R1`–`R6`) with `[city]`, `[zip]`, `[neighborhood]`, `[business]`, `[rival 1]` placeholders, but **no TypeScript code interpolates or reads `ai_prompts.json`**.
2. **AI platform API requests (ChatGPT, Gemini, Perplexity)**: **NOT IMPLEMENTED**. There are no OpenAI, Gemini, or Perplexity SDKs, HTTP clients, or API key environment variables in `package.json` or `src/config/env.ts`.
3. **Answer collection, brand/rival detection, position & accuracy evaluation**: **NOT IMPLEMENTED**.
4. **Database storage (`ai_answers`, `ai_reputation`)**: **NO WRITE OR READ CODE EXISTS**. A repository-wide search (`Select-String`) confirmed `ai_answers` and `ai_reputation` appear only in `migrations/0001_initial_schema.sql`, `tests/helpers/db.ts` (`TRUNCATE`), and comments in `src/hvac-audit/scoring.ts:153`.
5. **Score calculation**: `computeAiScore()` and `aggregateAiAnswers()` exist as pure functions in `src/hvac-audit/scoring.ts:131-176` and are tested with fixture data in `src/hvac-audit/__tests__/scoring.test.ts`, feeding `F29` (`weight = 10`).
6. **Report display**: Because `F29` is never measured, `audit.website` leaves `F29` as `Not checked` (excluded from `Found` score), and `PublicSnapshot` does not include `ai_score` or `ai_diagnostics`.

---

## 6. Competitor Analysis Findings

**VERIFIED FROM SOURCE**:
- The `rivals` table (`migrations/0001_initial_schema.sql:223-236`) defines columns `rank` (1–3), `name`, `place_id`, `review_count`, `rating`, `map_position`.
- **No code in `src/` inserts, updates, or reads `rivals`**.
- `reviewRatio()` in `src/hvac-audit/scoring.ts:227-236` can compute `own_review_count / avg(rival_review_counts)` for check `F08`, but nothing in `src/` supplies `own_review_count` or `rival_review_counts`.
- `previewFooter()` in `src/services/report-snapshot.ts:82-86` explicitly strips the sentence *"Reviews and Maps results are compared with your top 3 local rivals."* from instant previews because rival comparison does not exist.
- **Status**: Competitor identification, competitor website/SEO comparison, rating/review comparison, and share-of-voice calculation are **NOT IMPLEMENTED** (scoring formula and DB table only).

---

## 7. Top Five Fixes & Recommendation Engine Findings

**VERIFIED FROM SOURCE** (`src/hvac-audit/scoring.ts:392-406`, `src/services/report-snapshot.ts:88-100, 189-190`):
- **Ranking formula**: `scoreAudit()` filters checks where `lost > 0` (`lost = assessed - earned`), sorts by `lost` descending, and breaks ties by catalogue order (`F01`..`F29`, `C01`..`C16`). `top_fixes = fixes.slice(0, 5)` and `next_fixes = fixes.slice(5, 8)`.
- **Dynamic vs static**:
  - **Which** fixes appear is **dynamic** based on measured `check_results` (`lost > 0`).
  - **Fix text (`client_fix`)**, `link_phrase`, `link_url`, and `effort` are **static** strings loaded from `src/hvac-audit/config/checks.json`.
  - **Impact tags** (`High impact` >= 5 pts lost, `Medium impact` >= 3 pts lost, `Low impact` >= 0 pts lost) are computed dynamically from `r.lost` using `report_rules.json:38-51`.
  - **Technical findings (`T01`–`T24`)** have hardcoded `impact` and `fix` strings in `src/services/website-audit/checks.ts:286-338`, with dynamic `finding` and `evidence` strings.

---

## 8. Full Execution Flow (Submission to Report)

**VERIFIED FROM SOURCE**:
1. **Customer submits form** -> `POST /api/v1/audits` (`src/routes/audit.routes.ts:10`, `src/controllers/audit.controller.ts:12`).
2. **Request validation** -> `requireJson`, `express.json({ limit: '10kb' })`, `parseIdempotencyKey()`, `parseAuditSubmission()` (`src/validators/audit.validator.ts:200-250`).
3. **Transactional creation** -> `createAuditService.submit()` (`src/services/audit.service.ts:92-140`):
   - Acquires `pg_advisory_xact_lock` on `submissionFingerprint`.
   - Inserts `leads` (`src/repositories/lead.repository.ts`), `audits` with `status = 'new'` (`src/repositories/audit.repository.ts`), and `reports` with `kind = 'instant_preview', preview_status = 'pending'` (`src/repositories/report.repository.ts:22-29`).
4. **Jobs queued** in the same transaction (`src/services/audit.service.ts:127-136`):
   - `audit.collect` (default priority 0, maxAttempts 5)
   - `audit.website` (priority 10, maxAttempts 2)
   - `lead.sheet_sync` (priority 5, maxAttempts 6, only if `LEAD_SHEET_WEBHOOK_URL` is set)
5. **Embedded worker claims jobs** (`src/server.ts:33-60`, `src/jobs/worker.ts:53-58`) using `FOR UPDATE SKIP LOCKED` (`src/jobs/queue.ts:70-87`).
6. **`audit.website` executes** (`src/jobs/audit-website.handler.ts:48-120`):
   - Calls `crawlWebsite(audit.website)` and `pageSpeed.mobilePerformance(audit.website)` in parallel.
   - Calls `measureWebsite(crawled)` -> scores 13 static HTML checks + `F21` via `scoreAudit()`.
   - Builds `PublicSnapshot` via `buildSnapshot()`.
   - Saves `check_results` and updates `reports` (`preview_status = 'ready'`, `snapshot`, scores, `top_fixes`, `next_fixes`). Does **not** change `audits.status`.
7. **`audit.collect` executes** (`src/jobs/audit-collect.handler.ts:89-203`):
   - Transitions `audits.status`: `'new' -> 'collecting'`.
   - Resolves `gbp_link` via `createGbpResolver()`.
   - Fetches `places.service.ts` (if `placeId` & `GOOGLE_PLACES_API_KEY` exist).
   - Updates `audits` (`place_id`, `business_name`, `city`, `zip`, `neighborhood`) and `leads` (`place_id`, `company`) and transitions `audits.status`: `'collecting' -> 'in_review'`.
   - **Disconnection**: Nothing reads `audits.business_name` or runs GBP/rival/AI collectors afterward.
8. **`lead.sheet_sync` executes** (`src/jobs/lead-sheet.handler.ts:10-46`):
   - Posts lead + qualifiers to `LEAD_SHEET_WEBHOOK_URL` and updates `leads.sheet_sync_status`.
9. **Customer polls status/report**:
   - `GET /api/v1/reports/current` (`Bearer <reportToken>`) returns `pending` (with `Retry-After`), `failed`, or `ready` (`PublicSnapshot`).
   - `GET /api/v1/audits/:id/status` (`Bearer <statusToken>`) returns `auditId`, `status`, `submittedAt`, `statusChangedAt`.
10. **Missing workflow connections**:
   - **No collector** for `F01`–`F12`, `F15`–`F20`, `F23`, `F26`–`F29`, `C02`–`C04`, `C08`, `C12`, `C14`–`C16`.
   - **No reviewer/admin API** to submit `owner_answers`, `rivals`, `directory_status`, `ai_answers`, or approve/send `reviewed` reports (`transitionStatus()` exists in `audit.service.ts:170-181` but is not exposed on any route).
   - **Note on `src/worker.ts`**: The standalone worker (`npm run start:worker`) only registers `audit.collect`; `audit.website` and `lead.sheet_sync` are only registered in `src/server.ts`.

---

## 9. Scoring Methodology

**VERIFIED FROM SOURCE** (`src/hvac-audit/scoring.ts:131-408`, `src/hvac-audit/config/report_rules.json`, `checks.json`):
- **Two top-level scores**: `Found` (29 checks `F01`–`F29`, weights sum to `100`) and `Catch` (16 checks `C01`–`C16`, weights sum to `100`).
- **Status factors** (`report_rules.json:26-31`): `Pass = 1.0`, `Partial = 0.5`, `Fail = 0.0`, `Not checked = null`.
- **Per-check calculation** (`scoreCheck`, `scoring.ts:287-296`):
  - If `Not checked`: `assessed = 0`, `earned = 0`, `lost = 0` (excluded from denominator).
  - If `ai_score` (`F29`): `factor = value / 100` (continuous), `assessed = weight`, `earned = weight * factor`, `lost = assessed - earned`.
  - Otherwise: `assessed = weight`, `earned = weight * factor`, `lost = assessed - earned`.
- **Category & overall aggregation** (`summarise`, `scoring.ts:350-364`):
  - `score = assessed > 0 ? Math.round((earned / assessed) * 100) : null`
  - `coverage = assessed / 100` (internal only; `>= 0.7` = `"Full score"`, `< 0.7` = `"Provisional (public data only)"`).
  - `grades`: `>= 80` Strong, `>= 60` Fair, `>= 40` Weak, `>= 0` Critical.
- **AI visibility formula** (`computeAiScore`, `scoring.ts:131-151`):
  - `coverage = named / answers`
  - `share_of_voice = named / (named + rival_mentions)`
  - `position = (count_pos1 * 1.0 + count_pos2 * 0.6 + count_pos3 * 0.3) / named`
  - `accuracy = accurate_named / named`
  - `ai_score = Math.round(40 * coverage + 25 * share_of_voice + 20 * position + 15 * accuracy)`
- **Data basis today**: In live execution via `audit.website`, `Found` and `Catch` scores are based **only on the 14 checks** measured from static HTML + PageSpeed (`F21`). The remaining 31 checks stay `Not checked`. `computeAiScore()` and `reviewRatio()` are currently exercised **only by unit tests** (`scoring.test.ts`).

---

## 10. Database Audit

**VERIFIED FROM SOURCE** (`migrations/0001_initial_schema.sql`, `0002_instant_report_and_sheet_sync.sql`, `src/repositories/*`):

| Table | Purpose | Inserts | Reads | Updates | Status |
|---|---|---|---|---|---|
| `catalogue_versions` | Versioned catalogue metadata & SHA-256 | `seed.ts` | `health.routes.ts`, `seed.ts` | None | **Actively used** |
| `check_catalogue` | 45 check definitions per version | `seed.ts` | `seed.ts` | None | **Actively used** |
| `leads` | Contact info, consent proof, `place_id`, `company`, `qualifiers`, sync status | `lead.repository.ts` (`insertLead`) | `lead.repository.ts` (`findSheetLeadByAuditId`) | `lead.repository.ts` (`updateLeadEnrichment`, `updateSheetSync`) | **Actively used** |
| `audits` | Audit workflow state, GBP/website URLs, verified business details, tokens | `audit.repository.ts` (`insertAudit`) | `audit.repository.ts` | `audit.repository.ts` (`updateStatus`, `updateAuditEnrichment`, `rotateStatusTokenHash`) | **Actively used** |
| `audit_status_events` | Immutable audit status transition log | DB trigger `audits_record_status_event` | None in `src/` | None | **Actively written by trigger** |
| `jobs` | PostgreSQL job queue (`FOR UPDATE SKIP LOCKED`) | `queue.ts` (`enqueueJob`) | `queue.ts` (`claimJobs`), `report.repository.ts` | `queue.ts` (`completeJob`, `failJob`, `releaseStaleJobs`) | **Actively used** |
| `check_results` | Per-check raw value, status, points, evidence | `check-results.repository.ts` (`upsertCheckResults`) | `audit-website.handler.ts` (checks `HUMAN_SOURCES`) | `upsertCheckResults` (`ON CONFLICT DO UPDATE`) | **Actively used** (only 14/45 checks written) |
| `reports` | Instant preview snapshot + future reviewed report | `report.repository.ts` (`insertPendingPreview`) | `report.repository.ts` (`findPreviewByTokenHash`, `findPreviewByAuditId`) | `report.repository.ts` (`rotatePreviewToken`, `markPreviewReady`, `markPreviewFailed`, `purgeExpiredPreviews`) | **Actively used** (`instant_preview` only; `reviewed` unused) |
| `rivals` | Top 3 local competitors | **None** | **None** | **None** | **Unused (Schema only)** |
| `ai_answers` | 10 scored prompts x 3 AI engines | **None** | **None** | **None** | **Unused (Schema only)** |
| `ai_reputation` | 6 reputation prompts (`R1`–`R6`) x 3 AI engines | **None** | **None** | **None** | **Unused (Schema only)** |
| `directory_status` | 11 directory listing statuses | **None** | **None** | **None** | **Unused (Schema only)** |
| `owner_answers` | Owner questionnaire answers | **None** | **None** | **None** | **Unused (Schema only)** |

---

## 11. API Endpoint Inventory

**VERIFIED FROM SOURCE** (`src/app.ts`, `src/routes/*.ts`, `src/config/openapi.ts`):

| Method | Route | Purpose | Auth | Rate Limit | Documented in Swagger? |
|---|---|---|---|---|---|
| `GET` | `/healthz` | Liveness probe (no DB) | None | None | Yes |
| `GET` | `/readyz` | Readiness probe (DB + migrations + catalogue) | None | None | Yes |
| `POST` | `/api/v1/audits` | Submit audit + lead; queue jobs | None (`Idempotency-Key` optional) | `RATE_LIMIT_SUBMIT_MAX` (5/15m) + `RATE_LIMIT_API_MAX` (100/15m) | Yes |
| `GET` | `/api/v1/audits/:id/status` | Poll public audit status | `Authorization: Bearer <statusToken>` | `RATE_LIMIT_API_MAX` (100/15m) | Yes |
| `GET` | `/api/v1/reports/current` | Poll provisional instant report | `Authorization: Bearer <reportToken>` | `RATE_LIMIT_REPORT_MAX` (300/15m) | Yes |
| `GET` | `/api-docs` | Swagger UI | None (CORS still enforced) | None | N/A (Docs UI) |
| `GET` | `/api-docs.json` | OpenAPI 3.0.3 JSON | None (CORS still enforced) | None | N/A (Docs spec) |

Swagger documentation in `src/config/openapi.ts` accurately matches all 5 registered application routes; no unimplemented endpoints are documented.

---

## 12. Background Jobs & Integrations Audit

**VERIFIED FROM SOURCE**:
- **Worker architecture (`src/jobs/worker.ts`, `src/jobs/queue.ts`)**: Claims 1 job per `tick()` via `FOR UPDATE SKIP LOCKED`, releases stale locks after `900s` (`releaseStaleJobs`), retries transient errors with exponential backoff (`min(30 * 2^(attempt-1), 3600)` seconds), and marks `PermanentJobError` as `failed` immediately.
- **External Integrations & Env Vars (`src/config/env.ts`)**:
  - `GOOGLE_PLACES_API_KEY`: **Actually called** by `src/services/places.service.ts` (`https://places.googleapis.com/v1/places/{placeId}`). Optional; missing key routes to manual review.
  - `PAGESPEED_API_KEY`: **Actually called** by `src/services/pagespeed.service.ts` (`https://www.googleapis.com/pagespeedonline/v5/runPagespeed`). Optional; Google allows unauthenticated/rate-limited calls when omitted.
  - `LEAD_SHEET_WEBHOOK_URL`: **Actually called** by `src/services/lead-sheet.service.ts` (Google Apps Script `/exec` URL). Optional; job only queued when set.
  - `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD`: **Validated in `env.ts:201-203` only** — **NOT referenced anywhere else in `src/`**. No DataForSEO client exists.
  - `CRM_PROVIDER`: **Blocked in `env.ts:196-200`** — throws `ConfigError` if set; `src/services/crm.service.ts` is a stub returning `not_configured`.
  - **Other env vars referenced in `src/config/env.ts`**: `NODE_ENV`, `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `DATABASE_SSL`, `DB_POOL_MAX`, `LOG_LEVEL`, `PORT`, `FRONTEND_ORIGINS`, `TRUST_PROXY`, `RATE_LIMIT_WINDOW_MINUTES`, `RATE_LIMIT_API_MAX`, `RATE_LIMIT_SUBMIT_MAX`, `RATE_LIMIT_REPORT_MAX`, `DUPLICATE_WINDOW_MINUTES`, `REPORT_TTL_DAYS`.

---

## 13. Instant vs Reviewed Report Comparison

| Aspect | Instant Preview (`kind = 'instant_preview'`) | Reviewed Report (`kind = 'reviewed'`) |
|---|---|---|
| **Generation status** | **Implemented** (`audit.website` + `buildSnapshot()`) | **Not implemented** (schema columns only) |
| **Checks included** | Up to 14 automated checks + `T01`–`T24`; 31 checks `Not checked` | Intended: all 45 checks (`F01`–`F29`, `C01`–`C16`) |
| **Scores included** | `found` and `catch` (provisional) | Intended: `found`, `catch`, `ai_score`, `ai_diagnostics` |
| **Competitor comparison** | Stripped from footer; not available | Intended: top 3 `rivals` comparison |
| **AI visibility** | Not available (`F29` = `Not checked`) | Intended: 10 scored + 6 reputation prompts |
| **Snapshot storage** | Frozen JSON in `reports.snapshot`, purged after `REPORT_TTL_DAYS` (max 30) | Intended: `reports.snapshot` + `pdf_url` |
| **Token & retrieval** | `Bearer <reportToken>` on `GET /api/v1/reports/current`; `410` after expiry | Not implemented |
| **Failure handling** | `markPreviewFailed()` on last attempt/permanent error, or derived from failed `jobs` row | Not implemented |

---

## 14. Security & Reliability Findings

**VERIFIED FROM SOURCE**:
- **Input validation**: Strict Zod schemas (`z.strictObject`), length caps, control-character rejection, US phone normalization (`+1XXXXXXXXXX`), domain validation (`src/validators/audit.validator.ts`, `normalize.ts`).
- **SSRF protection**: Both `safe-fetch.service.ts` (for website crawling) and `gbp-resolver.service.ts` (for GBP URLs) implement DNS resolution pinning, private/loopback/link-local/reserved IP blocking, port restrictions (`80`/`443`), credential rejection, redirect-hop re-validation, timeouts, and byte-size limits.
  - *Note*: `safe-fetch.service.ts` blocks IPv6 entirely (`isIP(hostname) === 6` throws) and resolves IPv4 only, which is safe against SSRF though IPv6-only target websites will fail to crawl.
- **Auth & tokens**: 256-bit random tokens (`newToken()`), SHA-256 hashed with domain-separated prefixes (`status:v1:`, `report:v1:`), constant-time comparison (`hexDigestsEqual`), rotated on idempotent replay.
- **Rate limiting & CORS**: Express-rate-limit with separate budgets for `/api/v1` (`100/15m`), `POST /api/v1/audits` (`5/15m`), and `GET /api/v1/reports/current` (`300/15m`); strict `FRONTEND_ORIGINS` CORS allowlist (`403` on unlisted `Origin`).
- **SQL injection & logging**: All SQL queries use parameterized `$1, $2...` bindings; `src/utils/logger.ts` redacts sensitive keys (`password`, `token`, `api_key`, `email`, `phone`, `name`, `ip`, etc.) and strips Postgres URLs.
- **Reliability**: `withTransaction` handles `BEGIN`/`COMMIT`/`ROLLBACK`; `audit.collect` uses compare-and-set `updateStatus` with status re-reading on conflict; `worker.ts` wraps `failJob` in `try/catch` and `server.ts` implements graceful shutdown.

---

## 15. Test & Verification Status

- **Unit tests (`npm run typecheck; npm run test:unit`)**: **VERIFIED BY TEST** — Executed during this audit: `typecheck` passed (exit 0); **18 test files, 268 tests passed**.
  - Note: Unit tests mock HTTP/fetch, DNS, and/or PostgreSQL pools (`audit-collect-handler.test.ts`, `openapi.test.ts`, `website-audit.test.ts`, `gbp-resolver.test.ts`, `places.test.ts`, `safe-fetch.test.ts`, `report-and-sheet.test.ts`).
- **Integration tests (`npm run test:integration`)**: **NOT VERIFIED** — `TEST_DATABASE_URL` is not configured in this environment, so `tests/integration/*.test.ts` (7 files) were not executed.
- **Live external integrations**: **NOT VERIFIED** — No live calls to Google Places API, PageSpeed Insights, or Google Apps Script were executed.

---

## 16. Complete Implementation Status Matrix

| Feature | Implemented in Code | Data Collection Connected | Scoring Connected | Report Connected | Tests | Final Status |
|---|---|---|---|---|---|---|
| **Audit Submission & Idempotency** | Yes | N/A | N/A | Yes (creates pending preview) | Unit + Integration (unrun) | **FULLY IMPLEMENTED** |
| **Public Status Polling** | Yes | N/A | N/A | N/A | Integration (unrun) | **FULLY IMPLEMENTED** |
| **Health & Readiness Probes** | Yes | N/A | N/A | N/A | Integration (unrun) | **FULLY IMPLEMENTED** |
| **Swagger / OpenAPI Docs** | Yes | N/A | N/A | N/A | Unit (3 passed) | **FULLY IMPLEMENTED** |
| **Instant Website Crawl (`F13`–`F14`, `F22`, `F24`–`F25`, `C01`, `C05`–`C07`, `C09`–`C11`, `C13`, `T01`–`T24`)** | Yes | Yes (static HTML) | Yes | Yes (`PublicSnapshot`) | Unit (16 passed) | **PARTIALLY IMPLEMENTED** |
| **PageSpeed Insights (`F21`)** | Yes | Yes (optional) | Yes | Yes (`PublicSnapshot`) | Unit (mocked) | **PARTIALLY IMPLEMENTED** |
| **GBP Resolution & Places Identity/Address** | Yes | Yes (optional key) | No (metadata only) | No (excluded from preview) | Unit (50 passed) | **PARTIALLY IMPLEMENTED** |
| **Google Sheet Lead Sync** | Yes | N/A | N/A | N/A | Unit (mocked) | **FULLY IMPLEMENTED** |
| **Instant Preview Report & Expiry Purge** | Yes | Yes (14 checks) | Yes | Yes | Unit (9 passed) | **FULLY IMPLEMENTED** |
| **GBP Profile Details (`F01`–`F07`)** | No | No | Yes (`checks.json`) | Reviewed only (unbuilt) | Scoring fixture only | **CONFIGURATION ONLY** |
| **Reviews & Rivals Comparison (`F08`–`F12`, `rivals`)** | No | No | Yes (`reviewRatio`) | No | Scoring fixture only | **SCORING ONLY** |
| **Map Pack & Organic SERP (`F18`–`F20`, `F26`–`F27`, `F23`)** | No (`env.ts` only) | No | Yes (`checks.json`) | No | Scoring fixture only | **CONFIGURATION ONLY** |
| **AI Search Visibility (`F29`, `ai_answers`, `ai_reputation`)** | No | No | Yes (`computeAiScore`) | No | Scoring fixture only | **SCORING ONLY** |
| **Directory Listings (`directory_status`)** | No | No | Unscored | No | None | **DATABASE ONLY** |
| **Owner / Call Handling (`C02`–`C04`, `C08`, `C14`–`C16`, `owner_answers`)** | No | No | Yes (`checks.json`) | No | Scoring fixture only | **DATABASE ONLY** |
| **Reviewed Report, PDF & Email Delivery** | No | No | Yes (`scoreAudit`) | No | None | **NOT IMPLEMENTED** |
| **CRM Integration** | Stub only | No | N/A | N/A | Env test only | **NOT IMPLEMENTED** |

---

## 17. Missing Features

1. **GBP Extended Collector (`F01`–`F07`, `F08`–`F09` own counts)**: `places.service.ts` does not request `rating`, `userRatingCount`, `regularOpeningHours`, `primaryType`, `types`, `photos`, or `editorialSummary`.
2. **Competitor / Rival Discovery & Comparison (`rivals`, `F08`, `F18`–`F20`)**: No DataForSEO / Maps SERP integration to find the top 3 local HVAC rivals, their ratings, review counts, and map-pack positions.
3. **AI Visibility Runner (`ai_answers`, `ai_reputation`, `F29`)**: No runner for ChatGPT, Gemini, or Perplexity prompts, brand/rival extraction, or persistence.
4. **Directory Checker (`directory_status`)**: No collector for the 11 directories in `directories.json`.
5. **Internal Reviewer / Owner API**: No authenticated admin endpoints to record `owner_answers`, review/override `check_results`, approve audits, or trigger `reviewed` report generation.
6. **Reviewed Report Builder, PDF Generator & Emailer**: No code creates `kind = 'reviewed'` snapshots, renders PDFs (`reports.pdf_url`), or emails reports to leads.
7. **On-page/Content Depth Collectors (`F15`–`F17`, `F28`)**: No service-page/city-page or blog-coverage analyzer.
8. **Standalone Worker Parity**: `src/worker.ts` does not register `audit.website` or `lead.sheet_sync`.

---

## 18. Prioritized Development Roadmap

### P0 – Critical (Reliability & Trustworthiness of Existing Audit)
1. **Run & CI-gate PostgreSQL Integration Tests**: Provision `TEST_DATABASE_URL` in CI and verify all 7 integration test suites (`audit-collect`, `instant-report`, `audit-submission`, `job-queue`, etc.).
2. **Worker Handler Parity (`src/worker.ts`)**: Register `audit.website` and `lead.sheet_sync` in `src/worker.ts` (reusing `createAuditWebsiteHandler` and `createLeadSheetHandler`) so standalone workers process all job types.
3. **Expand Places API Field Mask (`F04`, `F05`, `F09`, own `F08` count)**: Extend `PLACES_FIELD_MASK` in `src/services/places.service.ts` to request `rating,userRatingCount,primaryType,types,regularOpeningHours,photos` and persist `F09` + own review count into `check_results`.

### P1 – High Priority (Complete HVAC SEO Audit)
1. **Rival & Local Pack Collector (`F08`, `F18`–`F20`, `rivals`)**: Implement `src/services/dataforseo.service.ts` using existing `DATAFORSEO_LOGIN` / `DATAFORSEO_PASSWORD` in `src/config/env.ts` to fetch Google Maps SERP top-3 rivals, ratings, review counts, and map-pack rank, writing to `rivals` and `check_results`.
2. **Service-Page & City-Page Heuristics (`F15`, `F16`)**: Extend `src/services/website-audit/analyze.ts` and `checks.ts` to detect HVAC service and location URLs/headings.
3. **Internal Reviewer / Owner Endpoints**: Add admin-authenticated routes (`ADMIN_API_KEY` or OAuth) to submit `owner_answers`, `directory_status`, manual `check_results` overrides, and transition `in_review -> approved -> sent`.

### P2 – Advanced (AI Search Visibility & Reviewed Reports)
1. **AI Visibility Collector (`F29`, `ai_answers`, `ai_reputation`)**: Add provider clients (OpenAI, Gemini, Perplexity) + prompt interpolator for `ai_prompts.json`, structured brand/rival/accuracy evaluator, repository writers for `ai_answers` / `ai_reputation`, and wire `aggregateAiAnswers()` + `computeAiScore()` into `check_results`.
2. **Reviewed Report Snapshot, PDF & Email Delivery**: Build `reviewed` report generator (including `rivals`, `ai_diagnostics`, `directories`), PDF rendering, and transactional email delivery.

### P3 – Future Enhancements
1. **Scheduled Re-audits & Historical Tracking**: Cron/recurring job scheduling to track score trends, review velocity (`F10`), and AI Share of Voice over time.
2. **Headless Browser Fallback**: Optional Playwright/headless rendering for JS-only HVAC websites where static HTML returns `< 200` visible characters.
3. **CRM Integration**: Implement `src/services/crm.service.ts` once a CRM provider is selected.

---

## 19. Final Conclusion

**What the API can genuinely do today**: It is a solid, security-hardened **lead-intake, instant static-website preview, and GBP identity-enrichment backend**. It reliably validates submissions, protects against duplicates, crawls static HTML safely, measures 14 of 45 checks (plus 24 unscored technical findings and optional PageSpeed mobile score), serves provisional instant preview reports, resolves/verifies basic GBP business name and address via Google Places API (New), and syncs leads to Google Sheets.

**What it is designed/intended to do (but does not yet do)**: It is architected for a 45-check reviewed HVAC audit with top-3 local competitor comparisons, multi-engine AI visibility scoring (ChatGPT/Gemini/Perplexity), directory tracking, owner call-handling questionnaires, and PDF/email report delivery—but those data-collection, persistence, and reviewed-report pipelines are not yet implemented.
