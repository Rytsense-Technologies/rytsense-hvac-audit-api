# Rytsense HVAC Audit API — Production Readiness Final Report

**Date:** 2026-12-18  
**Repository:** `C:\Users\user\Desktop\Ryt\rytsense-hvac-audit-api-1`

---

## A. Executive Summary

All safe, code-level production-readiness fixes identified in the previous audit have been implemented and verified with unit/endpoint tests (`npm run typecheck`, `npm run build`, and **22 test files / 300 unit tests passed**). Specifically, the live `share.google` -> `www.google.com/search?...` redirect failure (`unexpected_redirect_host`) is fixed while preserving strict initial input validation and SSRF protections, safe admin re-enrichment (`POST /api/v1/admin/audits/:id/re-enrich`) is implemented, `render.yaml` documents optional integration secrets, and AI provider calls now perform bounded retries on transient `429`/`5xx` errors.

**Remaining Blockers**:
1. PostgreSQL integration tests (`npm run test:integration`) could not run locally because `TEST_DATABASE_URL` is not configured (Production `DATABASE_URL` was strictly untouched).
2. Live external API verification (Google Places, OpenAI, Gemini, Perplexity) has not been executed in this environment.

---

## B. Findings and Implementation Status

| # | Severity | Root Cause | Files Changed | Fix Implemented | Regression Tests | Verification Result | Remaining Limitations |
|---|---|---|---|---|---|---|---|
| **1** | **P0** | `gbp-resolver.service.ts` called `normalizeGbpLink()` on redirect hops, rejecting `www.google.com/search?kgmid=...` & `maps.google.com/?cid=...` | `src/services/gbp-resolver.service.ts` | Added `isApprovedGbpRedirectUrl()` for redirect hops + `data-pid`/`placeId` HTML markers while keeping `normalizeGbpLink()` strict for user input | `tests/unit/production-readiness-fixes.test.ts` (2 tests) | Passed | Live `share.google` network call not run here |
| **2** | **P0** | Migration `0003` required before deploying new queries | `migrations/0003_separate_reviewed_reports_and_gbp_profile.sql` | Verified schema alignment (`reports` `UNIQUE (audit_id, kind)`, `audits` GBP + `collection_diagnostics` columns). Already applied to Neon Production (not re-run) | N/A | Verified from source | Live Neon query not run (read-only rule) |
| **3** | **P1** | `render.yaml` omitted optional M3+ API keys | `render.yaml` | Added `GOOGLE_PLACES_API_KEY`, `ADMIN_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `PERPLEXITY_API_KEY` with `sync: false` | N/A | Verified from source | Secrets must be set in Render dashboard |
| **4** | **P1** | `in_review` audits could not be re-enriched after fixing transient/GBP issues | `src/jobs/audit-collect.handler.ts`, `src/routes/admin.routes.ts`, `src/app.ts`, `src/config/openapi.ts` | Added `POST /api/v1/admin/audits/:id/re-enrich` (`ADMIN_API_KEY` auth, `409` on `approved`/`sent`, deduped `force: true` job) | `tests/unit/production-readiness-fixes.test.ts` (2 tests) | Passed | Integration test against Postgres not run |
| **5** | **P2** | `safeFetch` rejects IPv6-only target websites | `src/services/safe-fetch.service.ts` | Preserved explicit IPv6 rejection (required by `tests/unit/safe-fetch.test.ts:68`) and documented IPv4-only crawler scope | `tests/unit/production-readiness-fixes.test.ts` (IPv6 SSRF test) | Passed | IPv6-only target websites will fail to crawl |
| **6** | **P2** | `F15`, `F16`, `F17`, `F28` unmeasured by 8-page static crawl | `src/services/website-audit/checks.ts` | Kept `Not checked` rather than fabricating ratios without knowing full service/city denominators (preserves `website-audit.test.ts:113`) | `tests/unit/website-audit.test.ts` | Passed | Requires reviewer or full-site sitemap/denominator input |
| **7** | **P2** | AI provider calls lacked bounded retries on `429`/`5xx`; `ai_reputation` unused | `src/services/ai-visibility.service.ts` | Added up to 2 retries with `Retry-After` cap (`2000ms`) & exponential backoff on `408`/`429`/`5xx`; no retry on `401`/`403`/`400` | `tests/unit/production-readiness-fixes.test.ts` (1 test) | Passed | `reputation_prompts` (`R1`–`R6`) / `ai_reputation` remain unimplemented |
| **8** | **P3** | `npm audit --omit=dev` reported 3 moderate advisories | `package.json`, `package-lock.json` | Inspected: all 3 are in `glob`/`minimatch` under `swagger-jsdoc@6.3.0`; `openapi.ts` uses `apis: []` (no globbing). Downgrade to `6.2.8` avoided | `npm audit --omit=dev` | Inspected | Accepted transitive advisory (`apis: []` safe) |

---

## C. Test Results

- `npm run typecheck` — **PASSED** (exit code `0`)
- `npm run build` — **PASSED** (exit code `0`)
- `npm run test:unit` — **PASSED**: **22 test files, 300 tests passed** (includes resolver security, crawler SSRF, worker lifecycle, report auth, PDF generation, and AI retry tests)
- `npm run test:integration` — **BLOCKED / NOT RUN** (`TEST_DATABASE_URL` is not configured in this environment; Production `DATABASE_URL` was not used)
- `npm audit --omit=dev` — **3 moderate, 0 high, 0 critical** (all 3 transitive via `swagger-jsdoc` `glob`/`minimatch`)

---

## D. Security Verification

- **SSRF & Redirects**: `gbp-resolver.service.ts` enforces `validateProtocolAndHost()`, `createPinnedLookup()` DNS pinning, private/reserved IPv4 & IPv6 blocking, default ports (`80`/`443`), `maxRedirects: 5`, `256 KB` response cap, and restricts Google redirects to `/maps`, `/search?...`, `/localservices`, `/viewer/place`, and `maps.google.*/?cid=...` (rejecting `/accounts/`, `/drive/`, and non-Google hosts). `safe-fetch.service.ts` enforces IPv4 DNS pinning and blocks IPv6 literals.
- **Auth & Tokens**: `ADMIN_API_KEY` uses constant-time SHA-256 comparison (`hexDigestsEqual`), returning `503` when unconfigured; report/status tokens use 256-bit random tokens hashed with domain-separated SHA-256.
- **Ports & Secrets**: Ports `3000`/`3001` untouched; no secrets printed or committed.

---

## E. Database Status

- Confirmed Neon Production migration `0003_separate_reviewed_reports_and_gbp_profile.sql` was already applied prior to this task; **no migrations or SQL write operations were executed against Production** during this task.

---

## F. Remaining Blockers

1. Run `npm run test:integration` against a disposable PostgreSQL database (`TEST_DATABASE_URL`).
2. Execute a staging smoke test with live `GOOGLE_PLACES_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `PERPLEXITY_API_KEY`, and a real `share.google` link.

---

## G. Deployment Readiness

**Status: Ready for staging verification** (not yet verified for unattended production deployment until `npm run test:integration` and a staging `share.google` smoke test pass).
