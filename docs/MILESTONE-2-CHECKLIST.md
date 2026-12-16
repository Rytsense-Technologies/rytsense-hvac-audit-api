# Milestone 2 checklist

Milestone 2 (brief section 14): database + form endpoint, lead and audit creation, thank-you message, CRM push.

Legend: **Done** = implemented and covered by passing automated tests. **Foundation** = groundwork done; the item cannot be finished without external input. **Pending** = waiting on marketing or approval.

## Features

| # | Feature | State | Evidence |
|---|---|---|---|
| 1 | PostgreSQL schema: all 10 brief tables + job queue, UUID PKs, FKs, uniques, CHECKs, indexes, timestamps, JSONB | Done | `migrations/0001_initial_schema.sql`; `tests/integration/database.test.ts` |
| 2 | Versioned SQL migrations, tracked with checksums, manual command, never on startup, never destructive | Done | `src/db/migrator.ts`, `npm run db:migrate`; migration tests |
| 3 | Catalogue seed: 45 checks, all fields preserved, version stored, 100/100 validated, idempotent, no overwrite (drift reported) | Done | `src/db/seed.ts`, `npm run db:seed`; catalogue tests |
| 4 | `POST /api/v1/audits` with landing page field names and validation | Done | `src/validators`, `tests/integration/audit-submission.test.ts` |
| 5 | Lead creation: links, contact details, consent + wording snapshot, source "free audit", company empty until Google | Done | `src/services/lead.service.ts`; "stores the lead and audit exactly" test |
| 6 | Audit creation (status new, catalogue version) + validated status transitions; no public status changes | Done | DB trigger + `transitionStatus`; status rule tests |
| 7 | Job queue: create, status, attempts, errors, timestamps, SKIP LOCKED exclusivity, retries, stale-lock recovery | Done | `src/jobs/queue.ts`; `tests/integration/job-queue.test.ts` |
| 8 | CRM push | **Foundation** | Interface, sync status column, disabled state; startup refuses `CRM_PROVIDER`. Not done until a real CRM is configured and tested |
| 9 | Thank-you response, no delivery time, no internal details | Done | Response tests; landing page contract test |
| 10 | Status API with unguessable token, hash stored, no PII | Done | `GET /api/v1/audits/:id/status`; status tests |
| - | Health and readiness endpoints | Done | `/healthz`, `/readyz` tests |
| - | Security: Helmet, CORS allowlist, rate limits, body limit, parameterised SQL, log redaction, production error hygiene | Done | `tests/integration/status-and-security.test.ts`, unit tests |
| - | Render/Neon readiness: build/start commands, health path, env docs, migration + rollback procedure | Done (not deployed) | `render.yaml`, `docs/DEPLOYMENT.md` |

## Tests actually run (16 Dec 2026, Windows 11, Node 24.17.0)

PostgreSQL used for integration tests: PostgreSQL 18.6, a disposable local cluster (database `hvac_audit_test`). It has not been run against Neon yet.

| Suite | Command | Result |
|---|---|---|
| Type check (strict) | `npm run typecheck` | pass |
| Original Milestone 1 scoring tests (unchanged file) | `npm run test:milestone1` | **23 / 23 pass** |
| All unit tests (incl. the 23 above, M1 hash guard, validators, env, logger, landing page contract) | `npm test` | **105 / 105 pass** |
| Integration tests (database 26, submission 35, status/security 16, job queue 12) | `npm run test:integration` | **89 / 89 pass** |
| Production build | `npm run build` | pass |

Milestone 1 acceptance results (from the unchanged tests):

- American HVAC: Found 16.5 / 26 = **63 Fair**, coverage 0.26, Provisional; Catch 44.5 / 55 = **81 Strong**; top 5 C06 4.0, C07 4.0, F08 3.5, C11 2.5, F24 2.0. Pass.
- Northside Heating & Air: Found **63 Fair**, Catch **53 Weak**; top 8 C03, F29, F08, C05, C02, C06, C07, C08. Pass.
- AI score: **24**; F29 earns **2.4** points, label **Fail**. Pass.

Not run: the full Rytsense website test suite (the website repository's own tests are outside this backend and were not executed). No claim is made about them.

## Pending: marketing

| Item | Needed for |
|---|---|
| CRM provider, API credentials, required fields, pipeline stage, lead owner | Finishing feature 8 (and Milestone 6 CRM update) |
| Email sender address | Milestone 6 |
| Follow-up email copy for days 2, 5 and 10 | Milestone 6 |
| Reviewer identities | Milestone 4 (login) |
| Walkthrough booking URL | Milestone 5/6 |
| Approval to show Google review counts and ratings in PDFs | Milestone 5 |
| Confirm the reference form's step 2 fields are final (the HTML comment says they "must match the existing HVAC forms exactly") | Wiring the landing page |
| Update the live `hvac/free-seo-audit` page to the reference form, including the consent checkbox (the current page has no consent box and different field names) | Wiring the landing page |
| Business hours, time zone and holidays for the internal "approve within 1 business day" target (`audits.due_at`) | Milestone 4 queue |
| Lead data retention policy | Before launch |

## Pending: credentials and approvals

| Item | Needed for |
|---|---|
| Neon project `rytsense-hvac-audit` and its connection strings (owner creates; never shared in code or chat) | Deployment |
| Approval to create the Render web service (and its plan) | Deployment |
| Google Places API key, PageSpeed API key, DataForSEO login/password | Milestone 3 |

## Discrepancies found in the source files

| Finding | Handling |
|---|---|
| Excel sheet 6 vs checks.json: all 45 weights, kinds, thresholds, rules, names, data sources match. internal_fix is `-` in Excel and `""` in JSON for F22, C01, C09, C13 | Cosmetic. JSON stored as-is |
| Directory status "Listed with N reviews" (brief) vs "Listed, N reviews" (directories.json) | Stored as `Listed` + `review_count`; satisfies both |
| Brief names `tests/acceptance.json`; the package has `__tests__/acceptance.json` | Cosmetic; original layout kept |
| Live website landing page differs from the reference form (see above) | Reference form + brief followed, as instructed. Flagged for marketing |
