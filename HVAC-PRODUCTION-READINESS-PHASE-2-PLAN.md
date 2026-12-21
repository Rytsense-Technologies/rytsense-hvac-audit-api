# HVAC Growth Audit: Phase 2 readiness plan (R5–R16)

**Inspection date:** 2026-12-21.
- **Backend:** `feat/instant-website-report` at `7574ce1`, plus uncommitted work.
- **Frontend:** `main` at `3a2342b7`, level with `origin/main`.

**What this inspection did.** It was read-only: no application code, test, configuration, environment variable or running process was changed. This document is the only file created.
- **Tests:** the existing suites were rerun on the local test database only.
- **Dependency audit:** `npm audit` was run in both projects. It sends the dependency list to the npm registry.
- **Official documents:** Google's terms and the Render and Neon pages were read on 2026-12-21.

Sources: [PRODUCTION-READINESS-REVIEW.md](PRODUCTION-READINESS-REVIEW.md), [HVAC-GROWTH-AUDIT-FIX-REPORT.md](HVAC-GROWTH-AUDIT-FIX-REPORT.md), [HVAC-LIVE-AUDIT-VALIDATION.md](HVAC-LIVE-AUDIT-VALIDATION.md), [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md), [README.md](README.md), [docs/API.md](docs/API.md), [docs/DATABASE.md](docs/DATABASE.md) and [render.yaml](render.yaml).

## 1. Executive summary

Of the 12 remaining issues, **1 is fixed and verified** (R8), **2 are partly fixed** (R9, R13) and **9 are open**. Part of R6 needs a legal or account-owner decision. The inspection also found **8 new items** (N1–N8), none of them a regression in the R1–R4 fixes.

**The most urgent risk is not in the code. An old copy of the API is connected to the production database right now (R7).**
- **The process:** PID 28340, started December 18, listening on port 4311 (`npm run start`, then `node dist/src/server.js`).
- **The connection:** it holds an open connection to the same address as the production Neon host in the local `.env`. That code runs the job worker, so it can take production jobs.
- **Why a restart is dangerous:** both folders it could have started from have a `.env` pointing at production Neon. In this folder, `dist/` was rebuilt on December 20, before the R1–R4 fixes. A restart from here would run code that still makes the four false claims.

**Second: Google's terms (R6).** Two requirements are clear and unmet:
- the report never shows "Google Maps" attribution;
- latitude and longitude are stored with no limit, while Google allows at most 30 days.

Storing and printing business names, ratings and review counts needs a decision by the account owner or a lawyer. Google's general terms forbid caching that content.

**Safe to start Phase 2?** Yes, for local implementation. The working tree builds, type-checks and passes all tests:

| Suite | Result |
|---|---|
| Backend unit | 523 passed |
| Backend integration | 140 passed |
| Frontend audit | 103 passed |

Nothing should be migrated or deployed until R7 is handled. The uncommitted work should be secured first (section 13, step 0).

## 2. Status matrix

| ID | Original finding | Current status | Severity | Affected files | Evidence | Required action |
|---|---|---|---|---|---|---|
| R5 | New work is uncommitted; Render deploys from Git | **OPEN** | High | Backend: 26 modified, 26 untracked | `git status`: nothing committed since `7574ce1`. `.gitignore` excludes only `dist/`, `.env*` and logs, so the new `assets/`, `migrations/0004…`, `src/services/growth/` and other new files would be picked up by `git add`. Nothing is stashed | Commit in reviewed groups (section 3.1). Run the tests on a clean checkout |
| R6a | Visible "Google Maps" attribution required | **OPEN** | High | [pdf.ts](src/services/growth/pdf.ts), [findings.ts](src/services/growth/findings.ts) `:76`, `:147`, [build.ts](src/services/growth/build.ts), frontend `GrowthReport.jsx` and `ReportClient.jsx` | Google data is labelled "Google Business Profile". No report or PDF shows "Google Maps" as the source. The only attribution list is the PageSpeed one ([report-snapshot.ts:268](src/services/report-snapshot.ts#L268)). Google's policy page: "Attribution should take the form of the Google Maps logo whenever possible. In cases where space is limited, the text Google Maps is acceptable." | Add the attribution near Google-sourced content in the PDF and on the web page (section 3.2) |
| R6b | Latitude and longitude retention | **OPEN** | High | `audits.gbp_location` (migration 0003), [maintenance.ts](src/jobs/maintenance.ts), [growth-report.repository.ts](src/repositories/growth-report.repository.ts) | Service Terms 15.3 allow caching coordinates "for up to 30 consecutive calendar days". The purge clears snapshots and growth content only. `audits.gbp_*` columns and `rivals` rows are never cleared | Clear `gbp_location` after 30 days (or do not store it). No schema change |
| R6c | Storing and printing names, addresses, ratings and reviews from Places; comparisons built from them | **NEEDS EXTERNAL CONFIRMATION** | High | `audits.gbp_*`, `rivals`, `growth_reports.competitors`, PDF | Terms 3.2.3(b): "Customer will not cache Google Maps Content except as expressly permitted". 3.2.3(a) forbids "export … for use outside the Services". 3.2.3(c) forbids "create content based on Google Maps Content". Only place IDs are exempt. A downloadable PDF and a stored comparison may fall under these | Account owner or lawyer decides. The engineering options are in section 3.2 |
| R7 | Local process may process production jobs | **OPEN** (confirmed) | Critical | PID 28340 on port 4311; local `.env`; `dist/` | Listening since 2026-12-18 17:53. One established connection to remote port 5432, at the IP of the `.env` `DATABASE_URL` and `MIGRATION_DATABASE_URL` host (a Neon host). Started by `npm run start`. The working folder is either this one (`dist` rebuilt 2026-12-20, before R1–R4) or `rytsense-hvac-audit-api` (`dist` from 2026-12-16, migration 0001 only). Both `.env` files point at Neon. The production migration state could not be checked (no production connection, by rule) | Owner: stop PID 28340, point the local `.env` files at a development database, rebuild or delete the stale `dist/`, and run `npm run db:migrate:status` against production read-only |
| R8 | "Helpful content" check too generous | **FIXED AND VERIFIED** | Medium | [checks.ts](src/services/website-audit/checks.ts), [findings.ts](src/services/growth/findings.ts) | Service pages are no longer counted, and the real count is stored. Unit tests "F28: only real articles…". Live run 4: counts of 1, 2, 3, 4, 5 and 7, matching the pages (fix report E1) | None |
| R9 | Competitors may be weak or unrepresentative | **PARTIALLY FIXED** | Medium | [places.service.ts](src/services/places.service.ts) `:277-339`, `:530`; [competitors.ts](src/services/growth/competitors.ts) | Done: within 50 km, same area (25 km) first, 10+ reviews preferred, same-address and same-domain exclusion, tested. Not done: the rule is not stated in the report (the review asked for this). Weak listings can still appear when nothing better exists (Standard: 16–21 reviews; "Your Phoenix HVAC Contractor": 10) | Add one sentence stating the selection rule to the comparison (web and PDF) |
| R10 | A finished report can be hidden | **OPEN** | Medium | [report.service.ts:61-63](src/services/report.service.ts#L61-L63); frontend `ReportClient.jsx` | Unchanged. `preview_status === 'failed'` returns `{ status: 'failed' }` before the growth report is read. `withGrowthTrigger` queues the growth job when a collector "will not be retried", so a growth report can exist for a failed preview | Return `growth` with the failed status; show it on the page |
| R11 | PDF layout details | **OPEN** | Low | [pdf.ts](src/services/growth/pdf.ts) | Run 4 PDFs: in 7 of 13, page 8 holds only the "Where you are ahead" block (187–433 characters). In #12, a page holds only "Competitor data was not available". The fonts are Helvetica only, and `pdfText` drops characters outside Latin-1, so a name in Arabic, Hebrew or Chinese prints empty | Keep short blocks with their section; fall back to the website host when a name prints empty |
| R12 | Public API documentation describes admin endpoints | **OPEN** | Low | [app.ts:82-93](src/app.ts#L82-L93), [openapi.ts](src/config/openapi.ts) | `/api-docs` and `/api-docs.json` are mounted with no environment check or key. The spec lists `/api/v1/admin/...` | Do not mount in production (or require the admin key) |
| R13 | Mixed frontend changes | **PARTIALLY FIXED** | Medium | Frontend repository | Now uncommitted: 2 feature files (`GrowthReport.jsx`, `reportClient.test.jsx`, nothing else mixed in) and 3 unrelated files (`docs/agent/HANDOFF.md`, `public/sitemap.xml`, `public/us/sitemap.xml`). No file mixes the two. However, commit `3a2342b7` ("add script to set lang attribute…"), already on `origin/main`, contains the whole earlier HVAC frontend together with the US page work. It also adds `docs/hvac-audit(1).zip` and `lib/hvac-audit.zip` (internal brief, audit-logic spreadsheet, scoring config; nothing named like a secret). `package.zip` is also tracked | Commit the 2 feature files on their own. Decide whether to remove the zips. Confirm the repository's visibility |
| R14 | Deprecated `maxResultCount` | **OPEN** | Low | [places.service.ts:471](src/services/places.service.ts#L471), [:565](src/services/places.service.ts#L565) | Both Text Search calls still send `maxResultCount`. Google's reference: "maxResultCount (deprecated)… Use `pageSize` instead"; "If both… are specified, `maxResultCount` will be ignored." No removal date is published | Send `pageSize` (20 and 5) |
| R15 | Deployment documents out of date | **OPEN** | Medium | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md), [README.md:94](README.md#L94), [.env.example](.env.example), [render.yaml](render.yaml) | The deployment guide still has two sections numbered 7 (`:108`, `:112`) and still expects only 0001 (`:34`). It still says not to set "the Milestone 3 API keys" (section 3), and has no step to stop older workers. README still calls the Google keys "unused". `.env.example` lacks `ADMIN_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `PERPLEXITY_API_KEY` and `ANTHROPIC_*`. `render.yaml` still says "Do not add the background worker until Milestone 3", but the worker now runs inside the API service | Correct all of these (section 3.6) |
| R16 | Dependency vulnerabilities | **OPEN** | Medium | Both lock files | Backend: 3 moderate (`glob`, `minimatch` via `swagger-jsdoc`, which builds the API spec at startup), unchanged. Frontend: 61 (6 critical, 21 high, 32 moderate, 2 low); 48 in production dependencies. Direct critical: `next`, `@sentry/nextjs`, `swiper`. The fix for `next` is a major upgrade (16.5.3) | Separate work item (section 3.7) |

### New items found in this inspection

| ID | Finding | Status | Severity | Evidence | Required action |
|---|---|---|---|---|---|
| N1 | `notScoredReason` (added by R4) is not documented | OPEN | Low | [docs/API.md:117](docs/API.md#L117) lists the score as `{ score\|null, status, completed, notChecked, applicable, limitedData }`. The OpenAPI text does not describe it either | Add it to both. The change is additive |
| N2 | Stale build in this folder | OPEN | High (with R7) | `dist/` built 2026-12-20 12:52, before the R1–R4 fixes; `npm start` runs `dist` | Rebuild or delete it after R7. Do not start it against production |
| N3 | Render free plan behaviour | NEEDS EXTERNAL CONFIRMATION | Medium | `render.yaml` has `plan: free`. Render: a free service "spins down" after "15 minutes without receiving any inbound traffic"; pre-deploy commands are "available for paid web services". Free builds expire after 7 days, which limits rollback. The in-process job worker and the hourly retention purge stop while the service is asleep | Account owner chooses a plan. If it stays free, write down that purges and queued jobs run only while the service is awake |
| N4 | No error alerting | OPEN | Medium | No error-tracking or alerting package in the backend; JSON logs only | Decide on a minimum: a Render log alert or a health monitor on `/readyz`, plus a check for failed jobs |
| N5 | The homepage retry uses crawl budget | Observation | Low | The retry can take up to 16 s of the 45 s budget. Live: one site's sitemap was not fetched (now reported as Not Checked, so no false claim) | Watch the Not Checked rate after release. No change now |
| N6 | Two growth jobs per audit | To verify | Low | Live runs: `report.growth` succeeded twice per audit (after `audit.collect` and after `audit.website`), as the handler is designed to | Confirm that the version count and PDF rendering per audit are as intended; this is cost, not correctness |
| N7 | Frontend development settings may use the live API | NEEDS EXTERNAL CONFIRMATION | Medium | The frontend's handoff notes (2026-12-18) say `.env.local` points `NEXT_PUBLIC_HVAC_AUDIT_API_URL` at the live Render API. Not checked here, because `.env.local` was not read | Owner confirms. Test submissions from port 3000 would create production records |
| N8 | Release checks from the first review not done | OPEN | Medium | Section 12 steps 3–5 of the first review were not done: AI checks never run live, no full frontend build, 0004 never applied to a Neon branch. Production migration state, API key restrictions and quotas are unknown | Owner-run steps (section 3.8) |

**Regression review of R1–R4 (Phase 4).**

| Area checked | Result |
|---|---|
| Google category | Correct in 12 of 12 live reports (none fails F02) |
| HVAC competitors | 36 of 36 relevant |
| Service areas | No junk in run 4 |
| Evidence thresholds and Not Scored | Behaved as designed for #4 and #7 |
| Homepage retry | Behaved as designed for #10 |
| Opportunities | Appear only for confirmed findings |
| PDFs | 13 of 13 at HTTP 200 |
| API compatibility | Additions only: `notScoredReason`, the optional `reviewWidgets`, F23 may be absent. `business.googleCategory` is now usually `null`, and the frontend never reads it. Production holds no growth reports yet (0004 not applied there), so no stored report carries the old F02 claim |
| Routes, authentication, rate limits | Not touched by the R1–R4 work. `app.ts` and `admin.routes.ts` changes date from the original feature and were probed in the first review |
| Test suites | Type check, 523 unit, 140 integration and 103 frontend all pass |

## 3. Remaining work: cause, fix and why

### 3.1 R5 and R13: commits

- **Cause:** the feature was built across several sessions without commits. On the frontend, someone else committed it together with unrelated pages.
- **Backend fix:** commit on a feature branch in four groups, then open a pull request (needs approval):
  1. Migration 0004, repositories and growth services, jobs and wiring (`src/`, `migrations/`, `assets/`).
  2. Tests (`tests/`).
  3. Documents (`docs/`, `README.md`, `.env.example`, `render.yaml`).
  4. The three review reports and this plan. Keep them in the repository or move them to the wiki: owner's choice.
- **Frontend fix:** commit only `GrowthReport.jsx` and `reportClient.test.jsx`. Leave `HANDOFF.md` and both sitemaps to their owner.
- **Zip archives:** remove them in a separate commit only if the owner agrees. They are already in history, so removing them does not erase them; if the repository is public, history rewriting is a separate decision.
- **Why:** Render deploys only what is committed, and a clean checkout is the only proof that nothing is missing.

### 3.2 R6: Google Maps Platform terms

**R6a, attribution.** This requirement is verified.
- Show "Google Maps" next to every block of Places content:
  - the business facts;
  - the competitor table;
  - the review and rating rows.
- This applies on the web page and in the PDF. Change the finding source label from "Google Business Profile" to "Google Maps" where it names the data source; "Google Business Profile" stays where it names the product (for example "claim your Google Business Profile").
- **Google's text rules:**
  - keep the exact capitalisation;
  - keep it on one line;
  - do not translate it;
  - put it near the top or bottom of the same container;
  - use a 12–16 point size.
- **Open question:** Google asks for Roboto in a stated colour. The PDF uses Helvetica, so either embed Roboto (Apache-licensed; a font file, no npm dependency) or have the account owner accept the Helvetica text.
- **Legal step:** the website's terms must mention Google Maps features and link Google's End User Additional Terms and Privacy Policy (Terms 3.2.2(a)).

**R6b, coordinates.** This requirement is verified.
- Clear `audits.gbp_location` 30 days after it was collected, through the existing hourly maintenance job.
- Distances to competitors are calculated during collection, so nothing later needs the stored coordinates.

**R6c, other Places content.** This needs a decision first. The options, from least to most change:
1. Keep the current design and get written confirmation that it is acceptable.
2. Keep place IDs indefinitely. Clear names, addresses, phone numbers, ratings and review counts in `audits`, `rivals` and `growth_reports` on the same 30-day timer as the report. That timer already exists for instant reports.
3. Store place IDs only, and fetch fresh details whenever a report or PDF is shown. This means more API calls and cost, and a PDF downloaded once is still a copy.

The terms do not mention PDFs by name. Whether a downloadable report is an "export" is the legal question.

**Why:** losing Places API access would stop the Google half of every audit.

### 3.3 R10: report hidden after a failed preview

- **Cause:** an early return in `getCurrent`.
- **Fix:** when the preview has failed, still read the growth report and return `{ status: 'failed', growth }` when one exists. The frontend shows the growth report with a short note that the instant check did not finish.
- **Why:** the customer should not see an error when a report exists. The change is additive for the API, because old pages ignore the new field.

### 3.4 R12, R14 and R9: small API changes

- **R12:**
  - **Fix:** mount `/api-docs` and `/api-docs.json` only when `NODE_ENV !== 'production'`, with no new environment variable. Skipping the spec build in production also keeps `swagger-jsdoc` out of the production start path (helps R16).
  - **Why:** it removes a public map of the admin routes.
- **R14:**
  - **Fix:** replace `maxResultCount` with `pageSize` in both bodies.
  - **Why:** the field is deprecated; today Google ignores `maxResultCount` when `pageSize` is present.
- **R9:**
  - **Fix:** add one fixed sentence to the comparison limitation: "Competitors are open HVAC businesses from Google's search for 'HVAC contractor' in your city: nearest first (within 25 km), preferring those with at least 10 reviews."
  - **Why:** the reader can judge the comparison.

### 3.5 R11: PDF layout

- **Short blocks:** keep "Where you are ahead" and "Where you are behind" with the table they follow. For example, measure the block and call `ensure()` with the table's last rows. Apply the same treatment to the one-line "not available" section.
- **Names:** when `pdfText(name)` is empty or has no letters, print the website host, or "Competitor N" as a last resort.
- **Fonts:** embedding a Unicode font is optional. It adds about 0.5 MB per font.
- **Why:** nearly empty pages and blank names look careless in a document meant to win trust.

### 3.6 R15 and N1: documentation and configuration

- **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md):**
  - renumber the sections;
  - say that the database must show migrations 0001 to 0004;
  - list the keys this feature needs (`GOOGLE_PLACES_API_KEY`, `GOOGLE_PAGESPEED_API_KEY`, `ADMIN_API_KEY`, and the AI keys if AI checks are wanted);
  - add "stop every older API or worker process" before the migration;
  - add Render's rollback behaviour: a rollback re-runs the target deploy and disables auto-deploy; free builds expire after 7 days.
- **[README.md](README.md):** drop "unused".
- **[.env.example](.env.example):** add empty placeholders for the missing keys.
- **[render.yaml](render.yaml):** update the worker comment.
- **API docs:** add `notScoredReason` to [docs/API.md](docs/API.md) and the OpenAPI text.
- **Environment:** no environment variable changes.

### 3.7 R16: dependencies

- **Backend:** the 3 moderate items sit in `swagger-jsdoc` and its file-pattern libraries, used only to build the spec from fixed paths. Their practical risk here is low; this is a reading, not a tested exploit. Fix: R12, or upgrade only if a non-breaking version appears.
- **Frontend:** a separate project for the site owner, not part of this feature:
  - `next` (major upgrade), `@sentry/nextjs` and `swiper` first;
  - then the transitive ones (`cross-spawn`, `tar`, `vite` are mostly build-time tools).

### 3.8 R7, N2, N3, N4, N7 and N8: owner actions

These need the owner's approval, because they stop processes or touch production settings:
1. Stop PID 28340.
2. Point both local `.env` files at a development database.
3. Rebuild or delete `dist/`.
4. Check the frontend `.env.local` API address.
5. Run `npm run db:migrate:status` against production. It reads, but uses the production connection.
6. Apply 0004 to a Neon branch of production first. Neon: "A branch is a copy-on-write clone … Changes to a branch are independent".
7. Note that Neon's free plan has a 6-hour restore window. Take a branch or backup right before the production migration.
8. Confirm API key restrictions, quotas and billing alerts.
9. Run one AI-enabled audit, which has a small cost and needs approval.
10. Run the full frontend build in a clean copy, not in the `.next` folder used on port 3000.
11. Choose the Render plan and minimum alerting.

## 4. Dependencies between fixes

| Must come first | Then | Why |
|---|---|---|
| R7: stop the process, fix the `.env` files | Any production migration or deploy; N8 step 5 | Otherwise old code keeps taking production jobs |
| Step 0: secure the uncommitted work | Every code change | No copy of this work exists outside this folder |
| R6c decision | R6 retention code | Decides which columns are cleared |
| R6a | R11 | Attribution lines change the PDF layout |
| R10 backend | R10 frontend | The new page relies on the new field. The backend change alone is harmless |
| All code fixes | R5 commits, clean-checkout tests, R15 final wording | The documents describe the final behaviour |
| Neon branch test of 0004 | Production migration | First review, section 12 step 5 |

## 5. Risk assessment

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| The old local process takes production jobs (R7) | Already possible now | High: old results, no growth report, or false claims | Stop it before anything else |
| Google enforcement over attribution or caching (R6) | Unknown | High: loss of Places access | R6a and R6b now; R6c decision |
| The uncommitted work is lost | Low | Very high | Step 0 |
| R10 change breaks old pages | Low | Low | Additive field; frontend test |
| R12 hides docs someone relies on | Low | Low | Docs stay available locally |
| PDF layout changes cause new overflow | Medium | Low | Existing PDF tests, plus regenerating the 13 live PDFs |
| `next` major upgrade breaks the site | Medium | High | Separate project, out of scope here |

## 6. Testing requirements and expected regression tests

All tests use the local test database. No production connection is needed.

| Item | Expected tests |
|---|---|
| R6a | PDF text contains "Google Maps" in the business section and the comparison. The public JSON source label is "Google Maps" for Google data. The frontend renders the attribution next to the Google blocks |
| R6b | Maintenance clears `gbp_location` older than 30 days and leaves newer rows. Running it again changes nothing |
| R6c (option 2) | The purge clears the chosen columns and keeps `place_id`. Old audits stay readable (integration) |
| R9 | The comparison limitation contains the rule sentence; the PDF shows it |
| R10 | Failed preview with a ready growth report gives `status: 'failed'` and `growth`. Failed preview without one gives `{ status: 'failed' }` exactly as today. The frontend shows the growth report on a failed preview |
| R11 | A report whose "ahead" block falls at a page end does not leave a page under N characters (render the run 4 fixtures). A competitor named only in Arabic or Hebrew prints its website host |
| R12 | In production mode `/api-docs` and `/api-docs.json` return 404; in development they return 200 |
| R14 | The Text Search request body has `pageSize` and no `maxResultCount` (both calls) |
| All | Full unit, integration and frontend suites pass. No existing test is weakened. Re-run 3 to 5 live audits on a local database and recheck the PDFs |

## 7. Database impact

- **No new migration** for R6a, R9–R12 or R14.
- **R6b and R6c (option 2):** `UPDATE … SET column = NULL` statements in the existing maintenance job, with no schema change. Index needs: `reports.expires_at` is already used by the purges. Check the plan for an `audits` time filter on production-sized data before release.
- **Migration 0004** is still not applied to production. Its status there is unconfirmed (R7 and N8).

## 8. API impact

| Change | Effect |
|---|---|
| R10 | Adds an optional `growth` to the `failed` answer |
| R6a | The `source.label` text changes for Google data |
| N1 | Documentation only |
| R12 | `/api-docs` disappears in production |
| R14 | Changes only the request sent to Google |

There are no breaking changes for the website.

## 9. Frontend impact

- **R10:** show the growth report on a failed preview (`ReportClient.jsx`), with a test.
- **R6a:** show "Google Maps" attribution in `GrowthReport.jsx` (and the existing Google section of `ReportClient.jsx`).
- **R6a (legal):** update the website's terms page.
- **R13:** commit hygiene.
- **R16:** separate project.

## 10. Deployment impact

**Order:**
1. Stop old processes.
2. Branch or back up Neon.
3. Apply 0004.
4. Deploy the API.
5. Check `/readyz`.
6. Deploy the website.
7. Run one labelled test audit.

**Free plan limits:** Render's free plan has no pre-deploy command, so migrations stay manual, as documented. Free-plan builds expire after 7 days, so a rollback may need a rebuild. Rolling back the code does not roll back the migration; 0004 only adds a table and columns and can stay.

**Environment:** no new environment variables.

## 11. What is not in this plan

- **The AI visibility checks.** They are implemented but were never run live; that is N8.
- **Maps ranking measurement.** It is not connected, and the report says so.
- **Any refactoring beyond the fixes above.**

## 12. Items needing legal or account-owner review

| Item | Reason |
|---|---|
| R6c | Whether storing Places fields and including them in a downloadable PDF and comparison is permitted; how long they may be kept |
| R6a | Whether Helvetica is acceptable for the "Google Maps" text, and the terms-page wording |
| N3 | The Render plan |
| N7 | Which API the development site uses |
| R13 | Whether the frontend repository is public, and whether to remove the zips |
| N8 | API key restrictions, quotas and billing alerts; approval to run a paid AI audit |

## 13. Recommended implementation order

| Phase | Work | Who |
|---|---|---|
| 0. Secure the work | Commit the current backend tree to a work-in-progress branch locally, or take a copy. Needs approval; no push | Owner approves |
| 1. Production safety | R7 and N2: stop PID 28340, point the local `.env` files at a development database, rebuild `dist/`. Run a read-only `db:migrate:status` on production. Check N7 | Owner |
| 2. Security and data integrity | R12; R6b; R6c once decided | Engineering |
| 3. Google compliance | R6a (backend, PDF, frontend); terms page | Engineering, then legal |
| 4. API reliability | R14; R10 (backend, then frontend) | Engineering |
| 5. Report accuracy and PDF | R9 sentence; R11 layout and name fallback; regenerate the live PDFs | Engineering |
| 6. Documentation | R15 and N1 | Engineering |
| 7. Commit and verify | R5 and R13 commits; tests on a clean checkout; full frontend build in a clean copy | Engineering, owner approves the pushes |
| 8. Release rehearsal | 0004 on a Neon branch; AI audit with approval; key and quota check; Render plan and alerting (N3, N4) | Owner |
| Separate | R16 frontend upgrades | Site owner |

Each phase ends with the full test suites. Phases 2–6 are small, local changes to existing files; no module is rebuilt and the 45-check catalogue is not touched.
