# HVAC Audit API — Root Cause Investigation Report

**Date:** 2026-12-17  
**Repository:** `rytsense-hvac-audit-api`  
**Phase:** 1 — Root Cause Investigation

---

## 1. Overall SEO Score

1. **Root Cause**: `scoreAudit()` in `src/hvac-audit/scoring.ts` (protected by `tests/unit/milestone1-integrity.test.ts` SHA-256 hash) computes `found` (29 checks, weight 100) and `catch` (16 checks, weight 100) separately, without a combined `overall` summary.
2. **First Missing Step**: Aggregation helper combining `found` and `catch` without double-counting, plus serialization into `PublicSnapshot` and `ReviewedReportSnapshot`.
3. **Existing Reusable Code**: `scoreAudit()`, `gradeFor()`, `loadReportRules()` in `src/hvac-audit/scoring.ts`.
4. **Required New Components**: `src/services/overall-score.ts` (`computeOverallScore(score, rules)`), plus `scores.overall` in `report-snapshot.ts` and `reviewed-report.service.ts`.
5. **Required Env Vars**: None.
6. **Database Changes**: None (`reports.snapshot` JSONB stores the full report; `found_*` and `catch_*` columns remain unchanged).
7. **API Endpoints & Response Fields**: `data.report.scores.overall` (`{ score, grade, checked, total }` in public snapshot; plus `coverage` in reviewed report) and `data.report.summary`.
8. **Tests Needed**: Unit tests for `computeOverallScore()` covering all `Not checked`, partial coverage, mixed `Found`/`Catch`, and zero double-counting.

---

## 2. Local SEO / Google Business Profile (`F01`–`F12`, `audits` & `leads`)

1. **Root Cause**: `src/services/places.service.ts` only requests `id,displayName,formattedAddress,addressComponents` in `PLACES_FIELD_MASK`, and `audit-collect.handler.ts` only updates `audits` and `leads` metadata without writing `check_results` (`F02`, `F04`, `F09`) or exposing verified business details in reports.
2. **First Missing Step**: Requesting `rating,userRatingCount,websiteUri,nationalPhoneNumber,primaryType,types,regularOpeningHours,location` in `places.service.ts` and persisting `check_results` in `audit-collect.handler.ts`.
3. **Existing Reusable Code**: `createPlacesService()`, `createGbpResolver()`, `upsertCheckResults()`, `createAuditCollectHandler()`.
4. **Required New Components**: Extended `VerifiedPlaceDetails` in `places.service.ts`, GBP check mapping in `audit-collect.handler.ts`, and `business` details in `reviewed-report.service.ts`.
5. **Required Env Vars**: `GOOGLE_PLACES_API_KEY` (already in `src/config/env.ts`).
6. **Database Changes**: None (`audits`, `leads`, and `check_results` already have all required columns).
7. **API Endpoints & Response Fields**: `data.report.business` in `GET /api/v1/reports/reviewed` (`name`, `placeId`, `website`, `city`, `zip`, `neighborhood`, `rating`, `reviewCount`, `phone`).
8. **Tests Needed**: Unit tests for extended `places.service.ts` parsing and `audit-collect.handler.ts` persisting `F02`/`F04`/`F09`.

---

## 3. AI Visibility (`F29`, `ai_answers`, `ai_reputation`)

1. **Root Cause**: `ai_prompts.json` and `computeAiScore()`/`aggregateAiAnswers()` exist, but no provider adapters (OpenAI, Gemini, Perplexity), prompt runner, or `ai_answers`/`ai_reputation` repository exist.
2. **First Missing Step**: Provider HTTP adapters + prompt interpolation service.
3. **Existing Reusable Code**: `src/hvac-audit/config/ai_prompts.json`, `computeAiScore()`, `aggregateAiAnswers()` in `src/hvac-audit/scoring.ts`, and `ai_answers` / `ai_reputation` tables in `0001_initial_schema.sql`.
4. **Required New Components**:
   - `src/services/ai-visibility.service.ts` (prompt interpolation, OpenAI/Gemini/Perplexity adapters, brand/rival/accuracy/sentiment extraction, error tracking).
   - `src/repositories/ai-answers.repository.ts` (`upsertAiAnswers`, `findAiAnswersByAuditId`, `upsertAiReputation`, `findAiReputationByAuditId`).
   - Integration into `audit-collect.handler.ts` (or `audit.ai` step) to persist `ai_answers` and `F29` in `check_results`.
5. **Required Env Vars**: `OPENAI_API_KEY`, `GEMINI_API_KEY`, `PERPLEXITY_API_KEY` (optional; unconfigured engines are recorded as unavailable, never faked).
6. **Database Changes**: None (`ai_answers` and `ai_reputation` already exist with unique constraints `(audit_id, prompt_no, engine)` and `(audit_id, prompt_code, engine)`).
7. **API Endpoints & Response Fields**: `data.report.aiVisibility` (`score`, `coverage`, `shareOfVoice`, `position`, `accuracy`, `engines[]`, `mentions`, `promptsChecked`, `answersCollected`, `errors[]`) in `GET /api/v1/reports/reviewed`.
8. **Tests Needed**: Unit tests for prompt interpolation, provider adapters (mocked HTTP), error/missing-key handling, `ai-answers.repository.ts`, and `F29` scoring integration.

---

## 4. Competitor Analysis (`rivals`, `F08`)

1. **Root Cause**: `rivals` table and `reviewRatio()` exist, but no service queries Google Places Text Search / Nearby Search for local HVAC competitors or persists `rivals`.
2. **First Missing Step**: Competitor discovery call in `places.service.ts` (`places:searchText`) + `rivals.repository.ts`.
3. **Existing Reusable Code**: `places.service.ts`, `reviewRatio()` in `scoring.ts`, `rivals` table in `0001_initial_schema.sql`.
4. **Required New Components**: `searchLocalRivals()` in `src/services/places.service.ts`, `src/repositories/rivals.repository.ts`, and `F08` persistence in `audit-collect.handler.ts`.
5. **Required Env Vars**: `GOOGLE_PLACES_API_KEY`.
6. **Database Changes**: None (`rivals` table already has `audit_id`, `rank`, `name`, `place_id`, `review_count`, `rating`, `map_position`).
7. **API Endpoints & Response Fields**: `data.report.competitors` (`rivals[]`, `ownRating`, `ownReviewCount`, `rivalAvgReviews`, `reviewRatio`, `insights[]`) in `GET /api/v1/reports/reviewed`.
8. **Tests Needed**: Unit tests for rival filtering (excluding own `placeId`, max 3, relevance), `rivals.repository.ts`, and `F08` calculation.

---

## 5. Recommendation Engine (`topFixes`, `nextFixes`)

1. **Root Cause**: `buildSnapshot()` outputs `name`, `score`, `status`, `label`, `found`, `todo`, `effort`, `impact`, `tested`, omitting `priority`, `explanation`, actionable `steps`, `checkId` (for reviewed reports), and reliable `estimatedImprovement` (only `lost` points when `assessed > 0`).
2. **First Missing Step**: Enriching fix serialization in `report-snapshot.ts` (without violating `website-audit.test.ts` constraints on `PublicSnapshot`) and `reviewed-report.service.ts`.
3. **Existing Reusable Code**: `scoreAudit().fixes`, `top_fixes`, `next_fixes` in `scoring.ts`, `checks.json`, `report_rules.json`.
4. **Required New Components**: `buildRecommendation()` helper in `src/services/recommendations.ts`.
5. **Required Env Vars**: None.
6. **Database Changes**: None.
7. **API Endpoints & Response Fields**: `priority`, `impact`, `effort`, `explanation`, `steps`, and (in reviewed report) `checkId` and `estimatedScoreGain` (computed strictly as `round((lost / assessed) * 100)` when `assessed > 0`, otherwise `null`).
8. **Tests Needed**: Unit tests for ranking, step extraction, and `estimatedScoreGain` edge cases.

---

## 6. Reviewed / Final Report & Detailed Evidence

1. **Root Cause**: `reports` table supports `kind = 'reviewed'`, `approved_by`, `approved_at`, `sent_at`, `snapshot`, `ai_score`, `ai_diagnostics`, `directories`, but no service, repository methods, controller, or route exist to generate or serve reviewed reports.
2. **First Missing Step**: `src/services/reviewed-report.service.ts` + `src/routes/admin.routes.ts` + `GET /api/v1/reports/reviewed` in `src/routes/report.routes.ts`.
3. **Existing Reusable Code**: `reports` table, `audit.service.ts` (`transitionStatus`), `report.repository.ts`, `check-results.repository.ts`, `hashReportToken()` / `newToken()`.
4. **Required New Components**:
   - `src/services/reviewed-report.service.ts`
   - `src/repositories/report.repository.ts` (`upsertReviewedReport`, `findReviewedByTokenHash`)
   - `src/repositories/check-results.repository.ts` (`findCheckResultsByAuditId`)
   - `src/routes/admin.routes.ts` (`POST /api/v1/admin/audits/:id/reviewed-report` gated by `ADMIN_API_KEY`)
   - `GET /api/v1/reports/reviewed` in `src/routes/report.routes.ts`
5. **Required Env Vars**: `ADMIN_API_KEY` (optional in `env.ts`; admin routes return `503` if unconfigured).
6. **Database Changes**: None required (`reports` table in `0001_initial_schema.sql` + `0002_instant_report_and_sheet_sync.sql` already has all required columns and constraints).
7. **API Endpoints & Response Fields**: `POST /api/v1/admin/audits/:id/reviewed-report`, `GET /api/v1/reports/reviewed`, updated `GET /api/v1/reports/current`, and updated Swagger schemas in `src/config/openapi.ts`.
8. **Tests Needed**: Unit & route tests for admin auth (`503`/`401`/`403`/`200`), reviewed report generation, token verification, and OpenAPI schema validation.
