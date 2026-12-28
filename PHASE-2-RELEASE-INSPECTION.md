# Phase 2 Release Inspection: Rytsense HVAC Audit API

Date: 22 December 2026 (checked 04:09 UTC)
Type: read-only inspection. No files changed except this report. No database connection, no migration, no server started, no commit, push or deploy. No credentials are reproduced here.

## Summary

The release code is complete and already on `origin/main`, but **production is not ready**:

- The production database has not had at least one migration applied. The live `/readyz` returns **503** with `"migrations": "failed"`.
- The code now on `main` depends on migration 0004.
- Until 0004 is applied, two things fail:
  - Google data collection fails whenever competitors are found.
  - The growth report (the new web layout and the PDF) can never be created.

This explains what the live site shows: the old instant layout, "full report is being prepared", and "Google Business Profile details could not be automatically verified".

---

## 1. Confirmed facts

### Git (backend, `rytsense-hvac-audit-api-1`)

| Item | Value |
|---|---|
| Current branch | `chore/phase-2-production-safety` |
| HEAD | `8e72b1b` "integrate PDF asset fetching and enhance PDF generation" (22 Dec, 09:03 IST) |
| `origin/main` | `d03b8ed`, merge of PR #5 (22 Dec, 09:04 IST), which contains `8e72b1b` |
| HEAD compared with `origin/main` | Same files (`git diff HEAD origin/main` is empty). `main` only adds merge commits. |
| Remote branches | `main`, `chore/phase-2-production-safety`, `feat/instant-website-report`, `fix/code-review-dec-2026`, `claude/audit-spend-and-stuck-jobs-dec20` |
| Working tree | Clean: nothing modified, staged or untracked (before this report was written) |

**Commits on `main` since the instant report:**

| Commit | Contents |
|---|---|
| `205059e` | R1–R4 fixes and growth report (includes migration 0004) |
| `a9e957e` | First PDF redesign. Its message is a placeholder: "Implement feature X…" |
| `4b5e445` | Safety report |
| `8e72b1b` | New PDF page 1, fonts, logo, competitor logos, map support, public fields in `build.ts` |

### Migrations

| File | Lines | First committed in | Changed since |
|---|---|---|---|
| `0001_initial_schema.sql` | 418 | `db5a719` (16 Dec) | No |
| `0002_instant_report_and_sheet_sync.sql` | 41 | `d346bd6` (18 Dec) | No |
| `0003_separate_reviewed_reports_and_gbp_profile.sql` | 21 | `d346bd6` (18 Dec) | No |
| `0004_growth_reports.sql` | 57 | `205059e` (21 Dec) | No |

- Each file has exactly one commit, so no migration was edited after it was created.
- Checksums ignore line endings (`src/db/migrator.ts:52`), so a Windows checkout and Linux give the same checksum.

### Migration scripts (`package.json`)

- `db:migrate:status` runs `tsx scripts/migrate.ts --status`. It reads only and lists applied and pending migrations.
- `db:migrate` runs `tsx scripts/migrate.ts`. It applies pending migrations.
- `db:migrate:prod` runs `node dist/scripts/migrate.js`, the same script from the build.
- `db:seed` / `db:seed:prod` seed the catalogue.
- The script uses `MIGRATION_DATABASE_URL` if set, otherwise `DATABASE_URL`, and never drops or truncates anything.
- `render.yaml`:
  - build: `npm ci --include=dev && npm run build && npm prune --omit=dev`
  - start: `node dist/src/server.js`
  - `autoDeploy: false`, `plan: free`
  - **No migration runs on deploy.** Pre-deploy commands are a paid Render feature.

### `docs/DEPLOYMENT.md` section 7 ("Releasing the HVAC Growth Audit Report (migration 0004)")

1. Create a Neon branch of production as a restore point.
2. Run `db:migrate:status`, then `db:migrate` with `MIGRATION_DATABASE_URL` set to production. Expect `0004_growth_reports.sql`.
3. Optional Render variables: `RYTSENSE_BOOKING_URL`, `RYTSENSE_WEBSITE_URL`, `RYTSENSE_CONTACT_EMAIL`, `RYTSENSE_CONTACT_PHONE`.
4. Deploy the API straight after the migration, then check `/readyz`.
5. Deploy the website.
6. Submit one labelled test audit, open the report and download the PDF.

- Rollback: roll the code back in Render. The migration is additive and can stay.
- **Ordering note:** the document says to migrate *before* deploying. The current live state is the reverse: the new code was deployed without the migration.

### `/readyz` (`src/routes/health.routes.ts:20-38`)

- It checks the database (`SELECT 1`), the migrations (`getMigrationStatus`) and the catalogue version.
- `migrations` is `failed` when any migration file in the deployed code has no row in `schema_migrations`.
- It is also `failed` if `getMigrationStatus` throws. That happens when a migration file was changed after it was applied (checksum mismatch), or the database has a migration the code lacks (`migrator.ts:90-101`).
- Any failed check gives HTTP 503. `/healthz`, the Render health check, does not check migrations, so it stays 200 and the service keeps running.

**Live state at 04:09 UTC:**
- `/healthz` returned 200 (uptime 789 s, so a deploy restarted it about 13 minutes earlier).
- `/readyz` returned 503: `{"database":"ok","migrations":"failed","catalogue":"ok"}`.

**Why `migrations` is failed:**
- **Most likely:** 0004 is pending. It is the newest file, the deployment guide marks it as a manual step, and earlier reviews recorded it as not applied.
- A checksum mismatch is unlikely: no migration file changed after its first commit, and checksums ignore line endings.
- **Not confirmed:** confirming needs `db:migrate:status` against production, which this inspection did not run. It is also possible that 0003 is pending as well.

### Is 0004 in the backend code?

Yes. It is in `migrations/` on HEAD and on `origin/main`, added in `205059e`. The deployed code needs it in three places:

| Code | Needs | Effect if 0004 is missing |
|---|---|---|
| `rivals.repository.ts:38` `upsertRivals` | `rivals.website`, `rivals.address`, `rivals.primary_type` | The insert fails |
| `audit-collect.handler.ts:219-229` | runs `updateAuditEnrichment` and `upsertRivals` **in one transaction** | When competitors are found, the whole Google data save rolls back. The job retries and then fails. **This breaks the instant report's Google section too, not just the growth report.** |
| `audit.repository.ts:212` `saveWebsiteProfile` | `audits.website_profile` | Fails, but the error is caught and logged (`audit-website.handler.ts:189`) |
| `growth-report.repository.ts` | table `growth_reports` | The growth report can never be stored. The page stays on "being prepared"; the PDF is never made. |

### PDF, assets and `build.ts` (all in `8e72b1b`, on `main`)

- **`src/services/growth/pdf.ts`:**
  - Brand colours from rytsensetech.com: `#2748C9`, `#0B2559` and `#F3F6FF`.
  - Plus Jakarta Sans and DM Sans fonts, with a fallback to Helvetica if the files are missing.
  - The navbar logo on a white header.
  - Page 1: a business card, the score ring and breakdown, and a Top Competitors card with the map on the right.
  - The map only appears when a real Google map image is supplied.
- **`src/services/growth/pdf-assets.ts` (new):**
  - Competitor and business logos, taken from each company's own homepage through `safeFetch`.
  - A Google Static Map, only when `GOOGLE_STATIC_MAPS_API_KEY` is set.
  - Every failure falls back to a letter tile or leaves the map out.
- **`assets/`:** the fonts (two DM Sans, two Plus Jakarta Sans, with OFL licences) and `rytsense-logo-full.png` are tracked on `main`.
- **`src/services/growth/build.ts`:** `toPublicGrowth` now also sends:
  - in `business`: `address`, `phone`, `services`, `rating`, `reviewCount`
  - in `competitors`: `list[]` with `name`, `website`, `address`, `rating`, `reviewCount`
  - Google listing data only; no check IDs or website evidence.
- **Configuration:**
  - `GOOGLE_STATIC_MAPS_API_KEY` was added as optional to `env.ts`, `.env.example`, `render.yaml` and `docs/GROWTH-REPORT.md`.
  - The image fetcher is wired into the server and the worker. In `app.ts` it is switched off in tests.
- **Tests (at the time of the change):** 507 unit and 140 integration tests passed, all on the local test database.

### Frontend (`rytsense-site-nextjs`)

- Current branch `main`; `origin/main` is at `44487d70`.
- Commit `20c98a84` ("Refactor HVAC Growth Audit Report styles and layout to match PDF design", 21 Dec 17:40 IST) is on `origin/main`.
- Uncommitted: only sitemap XML files, unrelated to this release.
- `NEXT_PUBLIC_HVAC_AUDIT_API_URL` points to the live API (`https://rytsense-hvac-audit-api.onrender.com`).
- Whether the live website is already deployed from `44487d70` was not checked.

### Local configuration and production

| File | `DATABASE_URL` | `MIGRATION_DATABASE_URL` | `TEST_DATABASE_URL` |
|---|---|---|---|
| `rytsense-hvac-audit-api-1/.env` | **Neon production** (pooled, database `hvac_audit`) | **Neon production** (direct, `hvac_audit`) | local (`hvac_audit_test`) |
| `rytsense-hvac-audit-api/.env` | **Neon production** (pooled) | **Neon production** (direct) | empty |

- `.env` is git-ignored. `GOOGLE_STATIC_MAPS_API_KEY` is not set locally.
- **Risk:** any local `npm run dev`, `db:migrate` or worker run in either folder writes to production.

---

## 2. Missing changes

| # | Missing | Where |
|---|---|---|
| M1 | **Migration 0004 not applied to the production database** (most likely; see section 1) | Production Neon |
| M2 | A restore point (Neon branch) before migrating | Neon console |
| M3 | `GOOGLE_STATIC_MAPS_API_KEY` (optional: no map without it) and Maps Static API enabled on the Google Cloud project. A live check on 21 Dec returned "This API is not activated". | Google Cloud, Render environment |
| M4 | Optional contact variables `RYTSENSE_CONTACT_EMAIL` / `RYTSENSE_CONTACT_PHONE` (without them the PDF shows only the website link) | Render environment |
| M5 | Confirmation that the live website is deployed from frontend `main` (`44487d70`, which includes `20c98a84`) | Website hosting |
| M6 | A separate development database. Both local `.env` files point to production. | Local setup |

No code is missing. `main` holds everything built in this work.

---

## 3. Migration 0004 explained

**What it does** (`migrations/0004_growth_reports.sql`, 57 lines). It only adds things:

1. `ALTER TABLE audits ADD COLUMN IF NOT EXISTS website_profile jsonb` (nullable, must be a JSON object).
2. `ALTER TABLE rivals ADD COLUMN IF NOT EXISTS website text, address text, primary_type text` (all nullable).
3. `CREATE TABLE growth_reports (...)`: one row per generated report version, holding the scores, findings, competitors, opportunities, action plan, the report JSON and the PDF bytes, with constraints and an `updated_at` trigger.

**It does not** change or delete any existing row or column, rename anything, or rewrite any table.

**Locking and risk:**
- The `ADD COLUMN` statements with no default are metadata-only in PostgreSQL. They take a brief lock and do not rewrite the table.
- `CREATE TABLE` touches nothing existing.
- The migrator runs each file in its own transaction under an advisory lock and records it in `schema_migrations`.

**Re-running:**
- The migrator skips applied files.
- Steps 1–2 use `IF NOT EXISTS`. `CREATE TABLE growth_reports` does not, but the migrator never re-runs a recorded file.

**Rollback:** not needed for the code. The older code ignores the new columns and table. Restoring from the Neon branch undoes it completely if ever required.

**Storage:** PDFs are stored in `growth_reports.pdf` (bytea). Each PDF is about 70–250 KB, depending on the logos. The free Neon plan has a storage limit, so watch it as audits grow.

---

## 4. Backend/frontend compatibility

**Fields the frontend reads (`GrowthReport.jsx`) compared with the backend (`toPublicGrowth` on `main`):**

| Frontend reads | Backend sends | Status |
|---|---|---|
| `generatedAt`, `scores.{overall,localSearch,website}.{score,status,completed,applicable,notChecked}` | Yes | Match |
| `business.{name,website,city,address,phone,services,rating,reviewCount}` | Yes (`address`…`reviewCount` added in `8e72b1b`) | Match |
| `findings[].{category,title,status,finding,scored,source,verification}` | Yes | Match |
| `competitors.{list[],names,position,limitation,mapsNote,rows,competitorsAhead,prospectAhead}` | Yes (`list` added in `8e72b1b`) | Match |
| `opportunities[].{title,whatWeFound,whyItMatters,whatToImprove}` | Yes | Match |
| `actionPlan[].{priority,level,title,impact,relatedFinding}` | Yes | Match |
| `notices`, `growth.status`, `growth.report`, `growth.bookingUrl` | Yes | Match |

**Other compatibility notes:**
- **Fallback:** without `competitors.list` the page shows names only. Older backends still work.
- **By design:** the web page shows **no logos and no map**. Its own header comment says the browser receives no logo files or coordinates. Only the PDF has logos and the map.
- **Deploy order:** either order works. The website ignores missing fields, and the backend's extra fields are harmless to the old website.
- **What users see now:** the web growth layout only appears when `growth.status === 'ready'`. That cannot happen until 0004 is applied, so users see the old instant layout.

---

## 5. Production release blockers

| # | Blocker | Severity | Evidence |
|---|---|---|---|
| B1 | **Migration 0004 not applied while the code that needs it is live** | Critical | `/readyz` 503 `migrations: failed`. The code writes to columns and a table from 0004. |
| B2 | **Google data collection fails when competitors are found**, because of B1. The competitor insert and the Google data save share one transaction. | Critical (live now) | `audit-collect.handler.ts:219-229`, `rivals.repository.ts:38`. Matches the live message "Google Business Profile details could not be automatically verified". Inferred from code; production logs not read. |
| B3 | Growth report and PDF can never be produced (B1) | Critical | `growth-report.repository.ts`. The page stays on "being prepared". |
| B4 | Local `.env` files point to production | High (operational) | Section 1. Any local run writes to production. |
| B5 | Open readiness items from the Phase 2 plan: Google attribution and coordinate rules (R6), public `/api-docs` (R12), dependency advisories (R16), a non-HVAC business getting an HVAC-worded report with HVAC competitors, and no error alerting (N4) | Medium | `HVAC-PRODUCTION-READINESS-PHASE-2-PLAN.md`, live audit of rytsensetech.com on 21 Dec |
| B6 | Render free plan: spins down after 15 minutes idle. The in-process worker stops with it, so queued jobs wait for the next request. | Medium | `render.yaml` `plan: free` |

The map (M3) is **not** a blocker. Without it the PDF shows the competitor list at full width.

---

## 6. Recommended next steps, in order

Each step that touches production needs your explicit approval at the time.

1. **Restore point.** In the Neon console, create a branch of the production database, for example `pre-0004-2026-12-22`.
2. **Confirm what is pending (read-only).** From a trusted machine, with `MIGRATION_DATABASE_URL` set to production, run `npm run db:migrate:status`.
   - Expect `Pending: 0004_growth_reports.sql`, and possibly 0003.
   - If it reports a checksum mismatch instead, **stop**: that needs a different fix.
3. **Apply the migration.** Run `npm run db:migrate` with the same URL. Expect `applied: 0004_growth_reports.sql`, and nothing else besides possibly 0003.
4. **Verify.** `/readyz` should return 200 with all three checks `ok`. No redeploy is needed: the code on `main` is already live, and `/readyz` reads the database on every call.
5. **Smoke test on live.** Submit one clearly labelled test audit with a real HVAC business's Google link and website. Then check:
   - The Google Business Profile section is filled in.
   - The page switches to the new growth layout after a few minutes.
   - The PDF downloads with the new page 1, brand fonts and logo, and competitor logos where found.
6. **Website deployment.** Confirm the live site serves frontend `main` (`44487d70`). If not, deploy it.
7. **Optional map.**
   - Enable Maps Static API in Google Cloud and check the free allowance and billing.
   - Confirm Google's terms allow storing map images inside saved PDFs.
   - Set `GOOGLE_STATIC_MAPS_API_KEY` in Render and redeploy.
8. **Optional contacts.** Set `RYTSENSE_CONTACT_EMAIL` and `RYTSENSE_CONTACT_PHONE` in Render, so the PDF's call to action shows them.
9. **Separate local work from production.** Create a Neon development branch, or a local database, and point both local `.env` files at it.
10. **Then the remaining Phase 2 items (B5),** starting with Google attribution (R6), `/api-docs` (R12) and the non-HVAC guard.
