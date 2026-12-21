# Rytsense HVAC Audit API

Backend for the Rytsense Free HVAC SEO and AI visibility audit offered at
`https://rytsensetech.com/hvac/free-seo-audit/`.

**Status: Milestone 2 (database + form API).** It accepts the two-step landing page form, stores the lead and the audit in PostgreSQL in one transaction, queues data collection for Milestone 3 and returns the thank-you message. Nothing has been deployed yet.

---

## 1. Project overview

| Milestone | Scope | State |
|---|---|---|
| 1 | Catalogue + scoring engine (`src/hvac-audit/scoring.ts`) | Complete, supplied, **unchanged** (hash-checked by a test) |
| 2 | Database, migrations, catalogue seed, form API, job queue, CRM foundation | **This repository** |
| 3 | Collectors: Places, rivals, crawler, PageSpeed, Maps rank | Not started (job type `audit.collect` is queued, unhandled) |
| 4-7 | Review screen, customer report + PDF, approve and send, owner questions | Not started (tables exist) |

The rules come from `BUILD-BRIEF.md` (supplied in `hvac-audit.zip`). The most important: never guess, no delivery time anywhere a lead can see it, and calls/emails only with consent.

## 2. Architecture

```
rytsensetech.com (Next.js static export on GoDaddy cPanel, unchanged)
        |  HTTPS + JSON (CORS allowlist)
        v
Render Web Service: rytsense-hvac-audit-api   (Node.js, Express, this repo)
        |  TLS, verified certificate
        v
Neon PostgreSQL: rytsense-hvac-audit          (schema via SQL migrations)
        ^
        |  FOR UPDATE SKIP LOCKED job queue
Render Background Worker (Milestone 3, not deployed yet)
```

The website and the API deploy independently. The website needs no server; it only calls the API. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## 3. Technology stack

Node.js 24 (22.12+ supported), TypeScript (strict), Express 5, Zod 4, Helmet, cors, express-rate-limit, node-postgres (`pg`), PostgreSQL 15+ (Neon). Tests: Vitest + Supertest against a real PostgreSQL. No ORM; plain parameterised SQL.

## 4. Folder structure

```
backend/
  migrations/0001_initial_schema.sql   versioned SQL migrations (never edited once applied)
  scripts/migrate.ts                    npm run db:migrate
  scripts/seed.ts                       npm run db:seed
  src/
    app.ts  server.ts  worker.ts        app factory, API entry, worker entry
    config/env.ts                       environment validation
    config/content.ts                   consent wording, thank-you text (verbatim from the landing page)
    db/pool.ts  db/migrator.ts  db/seed.ts
    routes/  controllers/  services/  repositories/  validators/  middleware/
    jobs/queue.ts  jobs/worker.ts       PostgreSQL job queue
    types/audit.ts                      statuses and allowed transitions
    utils/                              logger (PII redaction), errors, crypto
    hvac-audit/                         Milestone 1, copied verbatim (scoring.ts, config/*.json, __tests__)
  tests/unit/  tests/integration/  tests/helpers/  tests/fixtures/
  docs/                                 architecture, database, API, deployment, security, checklist
  render.yaml                           Render Blueprint (not applied)
```

## 5. Installation (Windows PowerShell)

Requires Node.js 22.12 or newer (`node -v`). From the repository folder:

```powershell
cd "C:\Users\user\Desktop\Ryt\Rytsense HVAC Audit Backend\backend"
npm ci
```

## 6. Environment variables

```powershell
Copy-Item .env.example .env
notepad .env
```

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | Neon **pooled** connection string |
| `FRONTEND_ORIGINS` | yes | Exact allowed origins, comma separated (https only in production) |
| `NODE_ENV` | no | `development` (default), `test`, `production` |
| `PORT` | no | Default `4311`. Do not use 3000, 3001 (website) or 4310 (reserved) |
| `MIGRATION_DATABASE_URL` | no | Neon **direct** connection string for migrations/seed |
| `DATABASE_SSL` | no | `auto` (default), `require`, `disable` (not allowed in production) |
| `DB_POOL_MAX` | no | Default 5 |
| `TRUST_PROXY` | no | Proxy hops for the client IP: 0 locally, 1 on Render |
| `RATE_LIMIT_WINDOW_MINUTES` / `RATE_LIMIT_API_MAX` / `RATE_LIMIT_SUBMIT_MAX` | no | Defaults 15 / 100 / 5 |
| `DUPLICATE_WINDOW_MINUTES` | no | Identical submissions within this window return the first audit. Default 10 |
| `LOG_LEVEL` | no | `debug`, `info` (default), `warn`, `error`, `silent` |
| `AI_VISIBILITY_MAX_TOKENS` | no | Output-token cap per AI visibility answer. Default 1024 |
| `AI_VISIBILITY_DAILY_LIMIT` | no | Audits per UTC day allowed new paid AI visibility calls (table `ai_visibility_runs`). Past it, AI visibility is skipped and the audit still goes to review with `collection_diagnostics.aiBudget`. Default 200; 0 = no new calls |
| `AI_VISIBILITY_REUSE_DAYS` | no | Stored AI answers for the same audit or Google place younger than this are reused instead of asked again. Default 7 (1-30) |
| `RATE_LIMIT_PDF_MAX` | no | PDF downloads per IP per window, separate from report polling. Default 10 |
| `TURNSTILE_SECRET_KEY` | no | Cloudflare Turnstile secret. Unset = off. When set, `POST /api/v1/audits` needs the widget token in the `CF-Turnstile-Response` header (403 without it, 503 if Cloudflare is unreachable). Turn it on only after the form sends the header; tokens are single-use, so an Idempotency-Key retry needs a fresh one |
| `CRM_PROVIDER` | **leave empty** | Startup fails if set: no CRM integration exists yet |
| `GOOGLE_PLACES_API_KEY`, `PAGESPEED_API_KEY`, `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` | no | Milestone 3 placeholders, unused |
| `RYTSENSE_BOOKING_URL`, `RYTSENSE_WEBSITE_URL`, `RYTSENSE_CONTACT_EMAIL`, `RYTSENSE_CONTACT_PHONE` | no | Growth report call to action and contact details (docs/GROWTH-REPORT.md) |
| `TEST_DATABASE_URL` | tests only | Disposable database whose name contains `test` |

The process validates everything at startup and lists every problem without printing values. `.env` is git-ignored; never commit it, and never put a connection string in source code.

## 7. Neon database setup

1. Sign in at https://console.neon.tech and click **New project**. Name it `rytsense-hvac-audit`, PostgreSQL 16 or 17, a US region close to the Render region (e.g. AWS US East / US West). The free plan is enough to start.
2. In the project, create a database named `rytsense_hvac_audit` (or use the default `neondb`).
3. Click **Connect**. Choose the database and role.
   - With **Connection pooling** on, copy the string: this is `DATABASE_URL` (host contains `-pooler`).
   - With pooling off, copy again: this is `MIGRATION_DATABASE_URL`.
   Both end with `?sslmode=require`; keep that.
4. Paste them into `.env` (local) or the Render dashboard (production). Do not paste them anywhere else.

Optional, for integration tests against Neon: create a branch or a second database whose name contains `test` (e.g. `rytsense_hvac_audit_test`) and use it as `TEST_DATABASE_URL`. The test run wipes it.

## 8. Migrations

```powershell
npm run db:migrate            # apply pending migrations
npm run db:migrate:status     # list applied / pending, change nothing
```

Migrations are plain SQL files in `migrations/`, applied in order, each in its own transaction with a checksum recorded in `schema_migrations`. The runner never drops anything, refuses to continue if an applied file was edited, and refuses if the database is ahead of the code. **The API never migrates on startup.** Details: [docs/DATABASE.md](docs/DATABASE.md).

## 9. Catalogue seeding

```powershell
npm run db:seed
```

Loads all 45 checks from the original `src/hvac-audit/config/checks.json` into `check_catalogue`, under the file's `version` (`final-2026-12-11`). Validation uses Milestone 1's `loadCatalogue()` (Found and Catch weights must each total 100) and is re-checked in SQL before commit. It is insert-only and safe to repeat:

- same version, same file: nothing happens;
- same version, changed file: refused (give the file a new `version`);
- rows edited by hand in the database: reported as drift, left untouched, exit code 1.

## 10. Local development

```powershell
npm run dev                   # tsx watch, http://localhost:4311
# or the production build:
npm run build
npm start
```

Check it (second PowerShell window):

```powershell
Invoke-RestMethod http://localhost:4311/healthz
Invoke-RestMethod http://localhost:4311/readyz
```

`/readyz` returns 503 until migrations are applied and the catalogue is seeded.

Submit a test audit:

```powershell
$body = @{
  gbp_link = 'https://maps.app.goo.gl/Xy12AbCdEf34'; no_gbp = $false; website = 'yourcompany.com'
  name = 'Test Owner'; email = 'owner@example.com'; phone = '(614) 555-0142'; consent = $true
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://localhost:4311/api/v1/audits `
  -ContentType 'application/json' -Headers @{ 'Idempotency-Key' = [guid]::NewGuid().ToString() } -Body $body
```

## 11. API documentation

| Method | Path | Purpose |
|---|---|---|
| GET | `/healthz` | Process is running (no database call) |
| GET | `/readyz` | Database reachable, migrations applied, catalogue seeded |
| POST | `/api/v1/audits` | Landing page form submission |
| GET | `/api/v1/audits/:id/status` | Audit status; requires `Authorization: Bearer <statusToken>` |

Full reference with every field, error and status code: [docs/API.md](docs/API.md).

## 12. Request and response examples

**Request** `POST /api/v1/audits` (`Content-Type: application/json`, optional `Idempotency-Key: <uuid>`)

```json
{
  "gbp_link": "https://maps.app.goo.gl/Xy12AbCdEf34",
  "no_gbp": false,
  "website": "northsideheating.com",
  "name": "Dana Rivera",
  "email": "dana@northsideheating.com",
  "phone": "(614) 555-0142",
  "consent": true
}
```

**201 Created**

```json
{
  "success": true,
  "message": "Your audit request has been submitted.",
  "data": {
    "auditId": "5646774d-5964-44a8-97d5-5d93d5a38539",
    "status": "new",
    "duplicate": false,
    "statusToken": "TbWVV6LhJD76ldvhVuA2WVqY3esnByuNQ5Es04sucbg",
    "thankYou": {
      "heading": "Your audit is on its way.",
      "message": "We're running 45 checks on your business now. We'll email your report as soon as it's ready."
    }
  }
}
```

**400 Validation failed**

```json
{
  "success": false,
  "message": "Validation failed.",
  "errors": [
    { "field": "email", "message": "Please enter a valid email address." },
    { "field": "consent", "message": "Please tick the consent box so we can email and call you about your audit." }
  ],
  "requestId": "29d52d53-4278-4d02-83b1-9ee7bcdb6c5e"
}
```

## 13. Testing

```powershell
npm test                      # unit tests, incl. the original Milestone 1 scoring tests (no database)
npm run test:milestone1       # only the original Milestone 1 tests
npm run test:integration      # needs TEST_DATABASE_URL (database name must contain "test")
npm run test:all              # typecheck + unit + integration
```

Integration tests **drop and recreate the public schema** of `TEST_DATABASE_URL`, then migrate and seed it. Guards refuse to run if the variable is missing, if the database name lacks `test`, if it equals `DATABASE_URL`, or if `NODE_ENV=production`.

Local test database options on Windows:

- **Neon** (simplest): a separate database or branch named e.g. `rytsense_hvac_audit_test`.
- **Local PostgreSQL**: if you have a local server and its password, `CREATE DATABASE hvac_audit_test;` and set `TEST_DATABASE_URL=postgresql://postgres:<password>@localhost:5432/hvac_audit_test` in `.env` only.
- **Throwaway cluster in WSL** (how Milestone 2 was tested; needs WSL Ubuntu with the `postgresql-18` binaries, no sudo, no system service; it lives in `/tmp`, so it is gone after WSL restarts):

  ```powershell
  wsl -e bash -lc 'B=/usr/lib/postgresql/18/bin; D=/tmp/rytsense-pg; [ -d $D ] || $B/initdb -D $D -U postgres --auth=trust --no-locale >/dev/null; mkdir -p /tmp/rytsense-pgsock; $B/pg_ctl -D $D -o "-p 54329 -c listen_addresses=localhost -c unix_socket_directories=/tmp/rytsense-pgsock" -l /tmp/rytsense-pg.log start -w; $B/psql -h localhost -p 54329 -U postgres -c "CREATE DATABASE hvac_audit_dev" -c "CREATE DATABASE hvac_audit_test" 2>/dev/null; true'
  # .env:  DATABASE_URL=postgresql://postgres@localhost:54329/hvac_audit_dev
  #        TEST_DATABASE_URL=postgresql://postgres@localhost:54329/hvac_audit_test
  # stop:  wsl -e bash -lc '/usr/lib/postgresql/18/bin/pg_ctl -D /tmp/rytsense-pg stop'
  ```

  Trust authentication on localhost only: never use this setup for real data.

## 14. Render deployment

Summary (full procedure and rollback: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)):

| Setting | Value |
|---|---|
| Service | Web Service `rytsense-hvac-audit-api`, Node, Root Directory empty (this package is the repository root) |
| Build command | `npm ci --include=dev && npm run build && npm prune --omit=dev` |
| Start command | `node dist/src/server.js` |
| Health check path | `/healthz` |
| Env vars | `NODE_ENV=production`, `TRUST_PROXY=1`, `FRONTEND_ORIGINS=https://rytsensetech.com,https://www.rytsensetech.com`, `DATABASE_URL` (secret), optional `MIGRATION_DATABASE_URL` |

Run migrations and the seed **manually** before the first deploy; the API never migrates on startup. Nothing has been deployed; doing so needs approval.

## 15. Security considerations

Helmet headers, exact-origin CORS allowlist (403 otherwise), per-IP rate limits, 10 KB JSON body limit, strict Zod validation that rejects unknown fields, parameterised SQL only, verified TLS to Neon, secrets only in environment variables, startup config validation that never prints values, PII redaction in logs, generic 500s in production, status tokens stored only as SHA-256 hashes, and consent stored as a wording snapshot. See [docs/SECURITY.md](docs/SECURITY.md).

## 16. Known limitations

- Rate limits use an in-memory store: correct for one instance. Multiple instances need a shared store.
- Phone validation accepts US/NANP numbers only (the audit is for US HVAC companies).
- `due_at` is not set: the internal "1 business day" target needs business hours, time zone and holidays from marketing.
- The duplicate replay response cannot repeat the status token (only its hash is stored).
- Status transitions are forward-only. Going back (for example re-collecting) needs a business decision and a migration.
- **The live website's `hvac/free-seo-audit` page does not use the reference form.** It posts `gmbLink`/`fullName`, asks for company name and four other fields, and has **no consent checkbox**. This API follows the reference form and the brief, so it rejects that payload. The page needs updating (outside Milestone 2) before it is connected.
- No real CRM, email, Places, PageSpeed or DataForSEO calls exist yet, by design.

## 17. Pending marketing requirements

1. CRM provider, credentials, required fields, pipeline stage, lead owner.
2. Email sender address.
3. Follow-up email copy for days 2, 5 and 10.
4. Reviewer identities.
5. Walkthrough booking URL.
6. Approval to show Google review counts and ratings in PDFs.
7. Google Places API key. 8. PageSpeed API key. 9. DataForSEO credentials.
10. Confirmation that the step 2 fields of the reference form are final ("must match the existing HVAC forms exactly" comment), and an updated live landing page with the consent checkbox.
11. Business hours/time zone for the internal `due_at` target.

Tracked in [docs/MILESTONE-2-CHECKLIST.md](docs/MILESTONE-2-CHECKLIST.md).

## 18. Milestone 3 integration points

- **Job:** each new audit queues `audit.collect` (`payload.auditId`, dedupe key `audit.collect:<id>`). Register a handler in `src/worker.ts`; the worker claims only types it handles.
- **Status:** call `auditService.transitionStatus(id, 'collecting', actor)` when collection starts and `'in_review'` when scored. The database enforces the order.
- **Writes:** Places resolve fills `leads.place_id`, `leads.company` (Google name) and `audits.place_id`, `business_name`, `city`, `zip`. Collectors write `rivals` and `check_results` (with `source` and `evidence`).
- **Scoring:** feed `check_results` into Milestone 1 `scoreAudit()` with the audit's `catalogue_version`; never hard-code thresholds.
- **CRM:** implement `CrmClient` in `src/services/crm.service.ts` once marketing supplies the details.
