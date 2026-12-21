# Rytsense HVAC Audit API — Complete API Response Audit Report

**Audit Date:** 2026-12-17  
**Repository:** `rytsense-hvac-audit-api`  
**Audit Scope:** Read-only end-to-end API response audit tracing **Database → Repository → Service → Controller → API Route → Response JSON → Swagger Documentation**.  
**Live API Execution Status:** **NOT VERIFIED** (no API server is listening on port `4311` and `TEST_DATABASE_URL` is not set in this environment). All findings below are **VERIFIED FROM SOURCE** (and **VERIFIED BY TEST** where covered by `npm run test:unit`).

---

## 1. Executive Summary

**Answering the core question:** *"Which features can my frontend actually receive from the existing HVAC Audit API today, which features are only implemented internally, and exactly what API response fields or endpoints are missing?"*

1. **What the frontend CAN actually receive today**:
   - **Audit submission & tokens** via `POST /api/v1/audits` (`auditId`, `status`, `duplicate`, `statusToken`, `reportToken`, `thankYou`).
   - **Audit workflow status** via `GET /api/v1/audits/:id/status` (`auditId`, `status`, `submittedAt`, `statusChangedAt`).
   - **Provisional instant website preview** via `GET /api/v1/reports/current` (`status: "pending" | "failed" | "ready"` and `report: PublicSnapshot`), which includes:
     - `scores.found` and `scores.catch` (calculated from up to **14 automated checks** out of 45)
     - `strengths` (up to 4)
     - `topFixes` (up to 5) and `nextFixes` (up to 3) with `name`, `status`, `label`, `found`, `todo`, `effort`, `impact`, `tested`
     - `areas` (grouped check items, excluding check IDs)
     - `technical` (`T01`–`T24` unscored technical SEO/security/performance findings, with `id` stripped)
     - `notices`, `attributions`, `preliminaryNote`, `provisionalLabel`
2. **What is ONLY internal (Database / Backend) and NEVER returned to the frontend**:
   - **GBP enrichment fields** (`audits.place_id`, `audits.business_name`, `audits.city`, `audits.zip`, `audits.neighborhood`, `leads.place_id`, `leads.company`) populated by `audit.collect` — deliberately excluded from `PublicSnapshot` (`src/services/report-snapshot.ts:8-9, 55-57`).
   - **Detailed `check_results` evidence objects & check IDs** (`F01`–`F29`, `C01`–`C16`), `points` (`earned`, `assessed`, `lost`), and `coverage` — deliberately stripped by `buildSnapshot()`.
   - **Background job status (`jobs` table)** — never exposed directly; only inferred as `pending` vs `failed` in `GET /api/v1/reports/current`.
   - **`audit_status_events`** history and **`leads.sheet_sync_status` / `crm_sync_status`** — internal only.
3. **What is NOT returned because it is NOT implemented (or DB/Scoring only)**:
   - **AI Visibility Analysis** (`ChatGPT`, `Gemini`, `Perplexity` answers, brand mentions, position, accuracy, share of voice, `ai_score`) — no provider client, no DB writes, no API serialization.
   - **Competitor Analysis** (top 3 `rivals`, competitor ratings, review counts, URLs, review ratio, local share of voice) — no collector, no DB writes, no API serialization.
   - **Reviewed / Final Report** (`reports.kind = 'reviewed'`, `pdf_url`, `directory_status`, `owner_answers`) — no endpoint, no generator, no serializer.
   - **No overall combined SEO score** (only separate `found` and `catch` scores).

---

## 2. All API Endpoints

Discovered directly from `src/app.ts:67-86`, `src/routes/health.routes.ts`, `src/routes/audit.routes.ts`, and `src/routes/report.routes.ts`:

| HTTP Method | Endpoint | Purpose | Request | Response | Data Availability | Frontend Usable |
|---|---|---|---|---|---|---|
| `GET` | `/healthz` | Liveness probe | None | `{ success: true, message: "OK", data: { status: "ok", uptimeSeconds } }` | Complete | Yes (ops) |
| `GET` | `/readyz` | Readiness probe (DB, migrations, catalogue) | None | `{ success, message, data: { checks: { database, migrations, catalogue } } }` | Complete | Yes (ops) |
| `POST` | `/api/v1/audits` | Submit lead & audit; queue `audit.collect`, `audit.website`, `lead.sheet_sync` | JSON body (`website`, `name`, `email`, `phone`, `consent`, `gbp_link`/`no_gbp`, optional qualifiers) + optional `Idempotency-Key` | `201` / `200`: `{ success: true, message, data: { auditId, status, duplicate, statusToken?, reportToken?, thankYou } }` | Complete | Yes |
| `GET` | `/api/v1/audits/:id/status` | Poll public audit workflow status | Path `:id` (UUID) + `Authorization: Bearer <statusToken>` | `200`: `{ success: true, message: "Audit status.", data: { auditId, status, submittedAt, statusChangedAt } }` | Complete | Yes |
| `GET` | `/api/v1/reports/current` | Poll provisional instant website report | `Authorization: Bearer <reportToken>` | `200`: `{ success: true, message: "Report.", data: { status: "pending", retryAfterSeconds } \| { status: "failed" } \| { status: "ready", report: PublicSnapshot } }` | Partial (14/45 checks; no AI, no rivals, no reviewed report) | Yes (instant preview only) |
| `GET` | `/api-docs` | Swagger UI | None | HTML UI (`swagger-ui-express`) | Complete | Yes (docs) |
| `GET` | `/api-docs.json` | OpenAPI 3.0.3 JSON spec | None | OpenAPI JSON (`buildOpenApiSpec()`) | Complete | Yes (docs) |

*Confirmed absent*: There are **no** endpoints for reviewed/final reports, raw `check_results`, `rivals`, `ai_answers`, `ai_reputation`, `directory_status`, `owner_answers`, `leads`, or admin/reviewer actions.

---

## 3. Actual Response JSON Structures

### A. `POST /api/v1/audits` (`src/controllers/audit.controller.ts:25-36`)
```json
{
  "success": true,
  "message": "Your audit request has been submitted.",
  "data": {
    "auditId": "uuid",
    "status": "new",
    "duplicate": false,
    "statusToken": "<43-char base64url>",
    "reportToken": "<43-char base64url>",
    "thankYou": {
      "heading": "Your audit is on its way.",
      "message": "We're running 45 checks on your business now. We'll email your report as soon as it's ready."
    }
  }
}
```
*Note*: On `Idempotency-Key` replay (`200`), `duplicate: true` and rotated `statusToken` + `reportToken` are returned. On duplicate-window match without key (`200`), `duplicate: true` and **no tokens** are returned (`src/services/audit.service.ts:103-113`).

### B. `GET /api/v1/audits/:id/status` (`src/controllers/audit.controller.ts:50`, `src/services/audit.service.ts:162-167`)
```json
{
  "success": true,
  "message": "Audit status.",
  "data": {
    "auditId": "uuid",
    "status": "new | collecting | in_review | approved | sent",
    "submittedAt": "ISO-8601",
    "statusChangedAt": "ISO-8601"
  }
}
```

### C. `GET /api/v1/reports/current` (`src/routes/report.routes.ts:29`, `src/services/report.service.ts:23-26`, `src/services/report-snapshot.ts:46-69, 175-196`)
When `ready`:
- `data.status`: `"ready"`
- `data.report.version`: `1`
- `data.report.kind`: `"instant_preview"`
- `data.report.provisional`: `true`
- `data.report.provisionalLabel`: `"Provisional"`
- `data.report.generatedAt`: ISO-8601 string
- `data.report.expiresAt`: ISO-8601 string
- `data.report.business.website`: string (verified/normalized URL)
- `data.report.scores.found`: `{ score: number | null, grade: string | null, checked: number, total: 29 }`
- `data.report.scores.catch`: `{ score: number | null, grade: string | null, checked: number, total: 16 }`
- `data.report.preliminaryNote`: string
- `data.report.strengths`: `string[]`
- `data.report.topFixes`: `ReportItem[]` (max 5)
- `data.report.nextFixes`: `ReportItem[]` (max 3)
- `data.report.areas`: `Array<{ name, score, result, finding, items: ReportItem[] }>`
- `data.report.technical`: `Array<{ category, name, status, finding, impact, fix, evidence, tested }>`
- `data.report.notices`: `string[]`
- `data.report.attributions`: `string[]`
- `data.report.footer`: string

### D. Requested Fields Check (Exact JSON Paths)
| Requested Field | Returned? | Exact JSON Path (if exists) | Notes |
|---|---|---|---|
| Overall SEO score | No | — | Only separate `data.report.scores.found.score` & `data.report.scores.catch.score` |
| Technical SEO score | Partial | `data.report.areas[?name=='Technical SEO'].result` | Area percentage `0..100` (not `T01`–`T24`, which are unscored) |
| On-page SEO score | Partial | `data.report.areas[?name=='Your website'].result` | Only `F13` & `F14` measured; `F15`–`F17` unmeasured |
| Local SEO score | No | — | `GMB`, `Reviews`, `Local pack` areas return `result: null` |
| AI visibility score | No | — | `F29` is `Not checked`; `ai_score` is not in `PublicSnapshot` |
| Competitor comparison / Top 3 competitors | No | — | Not collected or serialized |
| AI platform results / mentions / SoV | No | — | Not collected or serialized |
| Top 5 recommended fixes | Yes | `data.report.topFixes` | Up to 5 `ReportItem` objects |
| Priority and impact for each fix | Partial | `data.report.topFixes[].impact`, `.effort` | Ranked by `lost` points; `impact` is `"High impact" \| "Medium impact" \| "Low impact" \| null` |
| Check-by-check results | Yes (sanitized) | `data.report.areas[].items[]` | Excludes internal `id` (`F##`/`C##`) and `points` |
| Passed / Failed / Warnings | Yes | `data.report.areas[].items[].status` & `data.report.technical[].status` | `Pass/Partial/Fail/Not checked` & `Pass/Warning/Fail/Not tested` |
| Evidence and source URLs | Partial | `data.report.technical[].evidence` (`string \| null`), `data.report.areas[].items[].found` | Raw `check_results.evidence` JSONB is **not** returned |
| Explanations & Suggested fixes | Yes | `...items[].found`, `...items[].todo`, `...technical[].impact`, `...technical[].fix` | Static fix text from `checks.json` / `checks.ts` |
| Audit status & Last updated | Yes | `data.status`, `data.statusChangedAt` (`GET /api/v1/audits/:id/status`) | |
| Report status | Yes | `data.status` (`GET /api/v1/reports/current`) | `"pending" \| "failed" \| "ready"` (`410` when expired) |

---

## 4. Complete API Response Inventory (14 Requested Audit Sections)

| # | Audit Section | Returned by API? | Endpoint & JSON Path | Populated? | Instant vs Reviewed | Dynamic vs DB |
|---|---|---|---|---|---|---|
| 1 | **Executive Summary** | Partial | `GET /api/v1/reports/current` -> `data.report.scores`, `preliminaryNote`, `strengths` | Yes (for 14 checks) | Instant | Stored in `reports.snapshot` |
| 2 | **Complete Feature Inventory** | No | — | N/A | Neither | Not exposed |
| 3 | **Technical SEO Findings** | Yes | `GET /api/v1/reports/current` -> `data.report.technical[]` (`T01`–`T24`) | Yes (`T20` always `Not tested`) | Instant | Computed by `technicalFindings()`, stored in `reports.snapshot` |
| 4 | **AI Visibility Analysis** | No | — | Always absent | Neither | Not implemented |
| 5 | **Competitor Analysis** | No | — | Always absent | Neither | Not implemented |
| 6 | **Recommendation Engine Results** | Yes | `GET /api/v1/reports/current` -> `data.report.topFixes[]`, `data.report.nextFixes[]` | Yes (from measured checks) | Instant | Dynamic ranking + static `checks.json` text |
| 7 | **API Audit Results** | Partial | `GET /api/v1/reports/current` -> `data.report.areas[].items[]` | Only 14/45 checks populated | Instant | Stored in `reports.snapshot` |
| 8 | **Database-Related Audit Results** | No | — (internal tables only) | N/A | Neither | Internal only |
| 9 | **Background Job Status** | Indirect | `GET /api/v1/reports/current` -> `data.status` (`pending` \| `failed`) | Derived from `jobs.status` | Instant | `report.repository.ts:35-37` |
| 10 | **Scoring Methodology & Breakdown** | Partial | `GET /api/v1/reports/current` -> `data.report.scores`, `areas[]`, `footer` | `found` & `catch` only; no `ai_score`, no points/coverage | Instant | `scoreAudit()` -> `reports.snapshot` |
| 11 | **Security Findings** | Partial | `GET /api/v1/reports/current` -> `data.report.technical[]` (`T02` HTTPS, `T18` Mixed Content, `T22` Security Headers) | Yes | Instant | `checks.ts:293, 324-332` |
| 12 | **Implementation Status Matrix** | No | — | N/A | Neither | Internal only |
| 13 | **Missing Features** | No | — | N/A | Neither | Internal only |
| 14 | **Development Roadmap** | No | — | N/A | Neither | Internal only |

---

## 5. AI Visibility Response Investigation

Tracing the complete flow:
1. **AI provider integration (ChatGPT, Gemini, Perplexity)**: **MISSING** — No API clients or env vars exist in `src/`.
2. **AI answer collection**: **MISSING** — `src/hvac-audit/config/ai_prompts.json` is never read by any runtime service.
3. **Database insertion (`ai_answers`, `ai_reputation`)**: **MISSING** — No repository or SQL `INSERT` exists for either table.
4. **Aggregation & Scoring**: **EXISTS INTERNALLY** (`aggregateAiAnswers()`, `computeAiScore()` in `src/hvac-audit/scoring.ts:131-176`), tested with unit fixtures only.
5. **Report serialization (`buildSnapshot`)**: **MISSING** — `PublicSnapshot` (`src/services/report-snapshot.ts:46-69`) has no `ai_score` or `ai_diagnostics` fields.
6. **API JSON response**: **NOT RETURNED** — `F29` is always `Not checked` and excluded from `data.report.scores.found`.

**First missing step**: **Step 1 (AI provider integration)** — no AI provider requests exist anywhere in the codebase.

---

## 6. Competitor Analysis Response Investigation

- **Top 3 local competitors (`rivals` table)**: **NOT IMPLEMENTED** — No collector queries Google Maps/Places/DataForSEO for rivals, and no code writes to or reads from `rivals`.
- **Competitor ratings, review counts, URLs, SEO metrics, local share of voice, rival mentions**: **NOT IMPLEMENTED** and **NOT RETURNED**.
- **Review ratio (`F08`)**: `reviewRatio()` exists in `src/hvac-audit/scoring.ts:227-236` as a pure scoring helper, but `audit.website` never passes `own_review_count` or `rival_review_counts` (`src/jobs/audit-website.handler.ts:78`), so `F08` is always `Not checked`.
- **Explicit removal in instant report**: `previewFooter()` (`src/services/report-snapshot.ts:82-86`) strips *"Reviews and Maps results are compared with your top 3 local rivals."*

---

## 7. Recommendation Engine API Response Investigation

**VERIFIED FROM SOURCE** (`src/hvac-audit/scoring.ts:392-406`, `src/services/report-snapshot.ts:88-100, 125-140, 189-190`):
- **Returned JSON structure** (`data.report.topFixes[]` [max 5] and `data.report.nextFixes[]` [max 3]):
  ```json
  {
    "name": "Client-friendly check name",
    "score": "Found | Catch",
    "status": "Partial | Fail",
    "label": "Needs attention | Fix now",
    "found": "Measured evidence string",
    "todo": { "text": "Static client_fix from checks.json", "linkPhrase": "string | null", "linkUrl": "string | null" },
    "effort": "Quick | Medium | Project | null",
    "impact": "High impact | Medium impact | Low impact | null",
    "tested": true
  }
  ```
- **Dynamic vs Static**: Selection and ranking (by `lost` points descending, tie-broken by catalogue order) and `impact` tags are dynamic; `todo.text`, `linkPhrase`, `linkUrl`, and `effort` are static from `checks.json`.
- **Missing fields**: `check_id` (deliberately omitted), numeric `priority` / `lost` points, and estimated score improvement are not returned.

---

## 8. Instant vs Final Report Comparison

| Feature | Instant Report (`kind = 'instant_preview'`) | Final Report (`kind = 'reviewed'`) | API Response (`GET /api/v1/reports/current`) |
|---|---|---|---|
| Overall / Found & Catch scores | Yes (`found`, `catch` from 14 checks) | Schema columns exist; **no generator** | `data.report.scores.found`, `.catch` |
| Technical SEO | Yes (`T01`–`T24`, `F22`, `F24`, `F25`, `F21`) | Schema supports all 45 checks; **no generator** | `data.report.technical[]`, `areas[]` |
| AI visibility | Excluded (`F29` = `Not checked`) | `reports.ai_score`, `ai_diagnostics` columns exist; **no generator** | **Not returned** |
| Competitor analysis | Excluded (sentence stripped from footer) | `rivals` table exists; **no generator** | **Not returned** |
| Top 5 fixes | Yes (from 14 measured checks) | `reports.top_fixes` column exists; **no generator** | `data.report.topFixes[]` |
| Check results | Sanitized (`areas[].items[]`, no IDs/points) | `check_results` table exists; **no endpoint** | `data.report.areas[].items[]` |
| Evidence | Summary `found` string + `technical[].evidence` | Raw `check_results.evidence` JSONB; **no endpoint** | Summary strings only |
| Security findings | Yes (`T02`, `T18`, `T22`) | Not separate | `data.report.technical[]` |

---

## 9. API Response Completeness Matrix

| Feature | Backend Logic | Database Data | API Serialization | Actual JSON Verified | Frontend Accessible | Status |
|---|---|---|---|---|---|---|
| Executive Summary | Yes (`buildSnapshot`) | Yes (`reports.snapshot`) | Yes (`report.routes.ts`) | **NOT VERIFIED** (no live server) | Yes (instant preview) | **PARTIALLY RETURNED** (14/45 checks) |
| Technical SEO | Yes (`crawler.ts`, `checks.ts`) | Yes (`check_results`, `reports.snapshot`) | Yes (`data.report.technical`) | **NOT VERIFIED** | Yes | **PARTIALLY RETURNED** (`T20` untested; no CWV) |
| AI Visibility | Scoring only (`computeAiScore`) | Schema only (`ai_answers`, `ai_reputation`) | No | **NOT VERIFIED** | No | **NOT IMPLEMENTED** |
| Competitor Analysis | Scoring helper only (`reviewRatio`) | Schema only (`rivals`) | No | **NOT VERIFIED** | No | **NOT IMPLEMENTED** |
| Recommendations | Yes (`scoreAudit`, `buildSnapshot`) | Yes (`reports.top_fixes`, `snapshot`) | Yes (`topFixes`, `nextFixes`) | **NOT VERIFIED** | Yes (static text) | **PARTIALLY RETURNED** |
| Scoring | Yes (`scoreAudit` for 45 checks) | Yes (`reports.found_*`, `catch_*`) | Yes (`data.report.scores`) | **NOT VERIFIED** | Partial (`found`/`catch` only) | **PARTIALLY RETURNED** |
| Security Findings | Yes (`T02`, `T18`, `T22`) | Yes (`reports.snapshot`) | Yes (`data.report.technical`) | **NOT VERIFIED** | Yes | **FULLY RETURNED** |
| Evidence | Yes (`check_results.evidence`) | Yes (`check_results.evidence` jsonb) | Stripped to strings (`found`, `technical[].evidence`) | **NOT VERIFIED** | Partial | **PARTIALLY RETURNED** |

---

## 10. Missing Response Fields

| Feature Name | Existing Source File | Existing Function | Current Data Location | Missing Response Layer | Suggested Endpoint / Property | Frontend Changes Required? |
|---|---|---|---|---|---|---|
| **Verified GBP Identity & Address** | `src/jobs/audit-collect.handler.ts` | `createAuditCollectHandler` | `audits` (`place_id`, `business_name`, `city`, `zip`, `neighborhood`), `leads` (`company`) | Deliberately excluded from `PublicSnapshot` & `getPublicStatus` | Internal reviewer endpoint or `data.report.business` (for reviewed report) | Yes (display business name/city) |
| **AI Visibility Score & Diagnostics** | `src/hvac-audit/scoring.ts` | `computeAiScore`, `aggregateAiAnswers` | `ai_answers`, `ai_reputation`, `reports.ai_score`, `reports.ai_diagnostics` | Collector + `buildSnapshot` + API route | `data.report.scores.ai` & `data.report.aiDiagnostics` on reviewed report endpoint | Yes |
| **Top 3 Local Competitors** | `src/hvac-audit/scoring.ts` | `reviewRatio` | `rivals` table | Collector + serializer + API route | `data.report.rivals[]` on reviewed report endpoint | Yes |
| **Directory Listings** | `src/hvac-audit/config/directories.json` | N/A | `directory_status`, `reports.directories` | Collector + serializer + API route | `data.report.directories[]` on reviewed report endpoint | Yes |
| **Reviewed / Final Report** | `migrations/0001_initial_schema.sql` | N/A | `reports` (`kind = 'reviewed'`, `pdf_url`) | Service + controller + route | `GET /api/v1/reports/reviewed` (or `kind = 'reviewed'` in `/reports/current`) | Yes |
| **Audit Status History** | `migrations/0001_initial_schema.sql` | `audits_record_status_event` | `audit_status_events` | Repository + admin route | `GET /api/v1/admin/audits/:id` | Admin UI only |
| **Raw Check Evidence & IDs** | `src/repositories/check-results.repository.ts` | `upsertCheckResults` | `check_results` | Intentionally hidden from public API | Admin/reviewer endpoint only | Admin UI only |

---

## 11. Frontend Accessibility Findings

- **What the frontend can render today** using `POST /api/v1/audits` + `GET /api/v1/reports/current` + `GET /api/v1/audits/:id/status`:
  - Thank-you screen (`data.thankYou`), audit workflow status (`new` -> `collecting` -> `in_review`), and a **Provisional Instant Website Preview** showing `found`/`catch` scores, up to 4 `strengths`, `topFixes` (5), `nextFixes` (3), area breakdowns, and 24 technical checks (`T01`–`T24`).
- **Critical frontend constraints**:
  - `reportToken` and `statusToken` are returned **only** on `201` creation and `Idempotency-Key` `200` replays (not on window-based duplicates).
  - `CORS` (`FRONTEND_ORIGINS`) blocks any browser origin not explicitly allowlisted with `403`.
  - `data.report.business` contains **only** `{ website }`—the frontend cannot display the verified Google business name, city, rating, or reviews from any API response today.

---

## 12. Prioritized API Development Roadmap

1. **P0 — Live Integration Verification & Worker Parity**: Configure `TEST_DATABASE_URL` in CI, verify `tests/integration/*.test.ts`, and register `audit.website` + `lead.sheet_sync` in `src/worker.ts`.
2. **P1 — GBP Metrics & Competitor API Integration**: Extend `places.service.ts` (`rating`, `userRatingCount`, hours, categories, photos) and implement DataForSEO `rivals` + map-pack collector, persisting to `rivals` and `check_results`.
3. **P2 — AI Visibility Collector & Reviewed Report Endpoint**: Implement ChatGPT/Gemini/Perplexity prompt runners writing to `ai_answers`/`ai_reputation`, build the `reviewed` report serializer (including `ai_score`, `rivals`, `directories`), and expose an authenticated reviewed-report endpoint + admin review routes.
4. **P3 — PDF Delivery & Core Web Vitals**: Extract CWV metrics (LCP/INP/CLS) in `pagespeed.service.ts`, generate PDFs (`reports.pdf_url`), and add email delivery.

---

## 13. Final Conclusion

Today, your frontend can reliably submit audits, poll status, and display a **provisional instant website report** (`GET /api/v1/reports/current`) covering **14 automated static-HTML/PageSpeed checks and 24 unscored technical findings**, plus top/next fixes. However, **GBP business details** remain internal to the database, and **AI visibility, competitor analysis, directory checks, and reviewed/PDF reports** are not yet collected or returned in any API response.
