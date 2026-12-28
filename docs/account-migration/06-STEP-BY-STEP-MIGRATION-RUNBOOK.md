# 06 – Step-by-Step Migration Runbook

Execute phases strictly in order. Do **not** decommission old accounts until Phase 10 passes completely.

---

## Phase 1 – Existing System Inspection (`COMPLETED` for Repo; Verify Live State)
- **Steps:** Confirm current production Neon DB migration state (`npm run db:migrate:status` against old `MIGRATION_DATABASE_URL`), verify active Render env vars, and note current GoDaddy `public_html/` backup.
- **Expected Output:** `0001`, `0002`, `0003` listed; row counts recorded for `leads`, `audits`, `reports`.
- **Failure / Rollback:** Read-only phase; no changes made.

## Phase 2 – New Account Creation
- **Steps:** Create accounts/projects per [09-NEW-ACCOUNT-SETUP-CHECKLIST.md](./09-NEW-ACCOUNT-SETUP-CHECKLIST.md): Neon, Render, GCP, OpenAI, Anthropic, Perplexity, Google Workspace/Sheet, Sanity (if migrating), GTM (if migrating), Sentry, Cloudflare (if migrating).
- **Permissions:** Admin/Owner on each new account; billing enabled on GCP, OpenAI, Anthropic, Perplexity.

## Phase 3 – New API Credential Generation
- **Steps:**
  1. GCP: Enable **Places API (New)**, **PageSpeed Insights API**, and **Generative Language API**; create restricted API keys.
  2. OpenAI / Anthropic / Perplexity: Generate secret API keys.
  3. Generate new `ADMIN_API_KEY` (`openssl rand -hex 32` or 32+ random chars).
  4. Google Sheet: Duplicate Sheet, install `docs/apps-script/hvacAuditDedupe.gs`, deploy Web App `/exec`.
  5. Sanity / Sentry / Cloudflare: Generate new tokens/DSNs.
- **Verification:** Keys stored in a password manager; never committed to Git.

## Phase 4 – Database Migration (Neon)
- **Steps:** Follow [03-NEON-DATABASE-MIGRATION.md](./03-NEON-DATABASE-MIGRATION.md):
  1. Create Neon restore branch on old DB.
  2. `pg_dump` old DB (`--format=custom`).
  3. `pg_restore` into new Neon `hvac_audit` DB.
  4. Run `npm run db:migrate` & `npm run db:seed` against **new** DB.
  5. Compare row counts & `schema_migrations` checksums.
- **Rollback:** Old Neon DB is untouched; simply do not point Render to the new DB.

## Phase 5 – Backend Configuration (Render)
- **Steps:** Follow [04-BACKEND-RENDER-MIGRATION.md](./04-BACKEND-RENDER-MIGRATION.md):
  1. Create `rytsense-hvac-audit-api` web service in new Render account.
  2. Populate all env vars in Render Environment tab (pointing `DATABASE_URL` to new Neon).
  3. Trigger **Manual Deploy**.
- **Verification:** `GET https://<new-render>/healthz` -> `200`; `GET https://<new-render>/readyz` -> `200` (`database/migrations/catalogue: ok`).
- **Failure / Rollback:** Fix invalid env vars if `ConfigError` appears in Render logs; old Render service remains live.

## Phase 6 – Frontend Configuration
- **Steps:** Follow [05-FRONTEND-GODADDY-MIGRATION.md](./05-FRONTEND-GODADDY-MIGRATION.md):
  1. Update `NEXT_PUBLIC_HVAC_AUDIT_API_URL` (and Sanity/Sentry/GTM if applicable) in `rytsense-site-nextjs`.
  2. Run `npm run build` to produce `out/`.
- **Verification:** `verify-out.mjs` passes; `out/` contains new API URL and no `.map` files.

## Phase 7 – Local Testing
- **Steps:** Run full backend test suite against disposable `TEST_DATABASE_URL`:
  ```powershell
  npm run typecheck
  npm run build
  npm test
  npm run test:integration
  ```
- **Expected Output:** Typecheck, build, 343+ unit tests, and 121 integration tests pass.

## Phase 8 – Staging / Pre-Production Verification
- **Steps:**
  1. Serve `rytsense-site-nextjs` locally or test via `curl`/Postman against `https://<new-render>.onrender.com`.
  2. Add `http://localhost:3000` temporarily to `FRONTEND_ORIGINS` only if testing from local Next.js; remove before Phase 9.
  3. Submit 1 test audit against the new Render service; verify `audit.website`, `audit.collect`, PageSpeed, Places, Gemini, OpenAI, Perplexity, PDF download, and Admin Claude Review.

## Phase 9 – Production Migration (Cutover)
- **Steps:**
  1. Run a final `pg_dump` / delta sync if any new leads arrived on old DB since Phase 4.
  2. Confirm `FRONTEND_ORIGINS=https://rytsensetech.com,https://www.rytsensetech.com` on new Render service.
  3. Backup `public_html/` on GoDaddy cPanel, upload new `out/` archive, extract, and purge Cloudflare cache.
  4. If using a custom API domain (`api.rytsensetech.com`), update the CNAME in GoDaddy DNS to the new Render target.

## Phase 10 – Post-Deployment Verification
- **Steps:** Execute every check in [07-POST-MIGRATION-VERIFICATION.md](./07-POST-MIGRATION-VERIFICATION.md) on `https://rytsensetech.com/hvac/free-seo-audit/`.
- **Criteria:** End-to-end submission, instant report, PDF download, and DB persistence succeed with zero console/CORS/500 errors.

## Phase 11 – Rollback (If Cutover Fails)
- **Steps:** Follow [08-ROLLBACK-AND-DISASTER-RECOVERY.md](./08-ROLLBACK-AND-DISASTER-RECOVERY.md): restore old `out/` backup on GoDaddy (or revert DNS CNAME to old Render), purge Cloudflare, and retain old Neon DB.
