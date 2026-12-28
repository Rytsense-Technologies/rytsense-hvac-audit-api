# 01 – Existing Infrastructure Inventory

All facts below were verified directly in `rytsense-hvac-audit-api-1` and `rytsense-site-nextjs`. Live account dashboards and production secrets are marked `NEEDS MANUAL VERIFICATION`.

---

## 1. Backend Architecture (`rytsense-hvac-audit-api-1`)

- **Runtime & Language:** Node.js `>=22.12 <25` (Render `NODE_VERSION: "24"`), TypeScript (`commonjs`), Express `^5.3.0`.
- **Entry Points:**
  - `src/server.ts` (`npm start` -> `node dist/src/server.js`): Starts Express API, **embedded job worker** (`buildEmbeddedWorkerHandlers`), and hourly expired-preview maintenance (`startMaintenance`).
  - `src/worker.ts` (`npm run start:worker` -> `node dist/src/worker.js`): Standalone worker entry point (commented out in `render.yaml` for free-plan deployments).
- **Database:** PostgreSQL 15+ on Neon via `pg` (`^8.23.1`), TLS enforced (`rejectUnauthorized: true` when `ssl=require` or `NODE_ENV=production`).
- **Job Queue:** PostgreSQL-backed `jobs` table (`FOR UPDATE SKIP LOCKED`, `claimToken`, exponential backoff, `releaseStaleJobs` at 900s).
  - `audit.website` (priority 10, maxAttempts 2): Crawls site, runs PageSpeed Insights + AI Search Readiness, writes `check_results` and `instant_preview` snapshot.
  - `audit.collect` (priority 0, maxAttempts 5): Resolves GBP link (SSRF-safe pinned DNS), calls Google Places (New) + local rivals + AI Visibility (OpenAI/Gemini/Perplexity), transitions `new -> collecting -> in_review`.
  - `lead.sheet_sync` (priority 5, maxAttempts 6): Posts lead to `LEAD_SHEET_WEBHOOK_URL` if configured.
- **Authentication & Security:**
  - Public status/report access: 32-byte random Bearer tokens (`statusToken`, `reportToken`) stored only as SHA-256 hashes.
  - Admin routes (`/api/v1/admin/*`): Fail-closed `ADMIN_API_KEY` Bearer token (`hexDigestsEqual` constant-time compare).
  - `helmet()`, `corsAllowlist(FRONTEND_ORIGINS)` (403 on unlisted `Origin`), `express-rate-limit` (in-memory store; single-instance assumption), `10kb` JSON body limit.

---

## 2. Frontend Architecture (`rytsense-site-nextjs`)

- **Framework:** Next.js `14.2.35`, React `19.2.6`, static export (`output: "export"` when `NODE_ENV !== "development"`), `trailingSlash: true`.
- **Hosting:** GoDaddy cPanel (Apache static files from `out/`, routing/redirects in `public/.htaccess`).
- **HVAC Audit Pages:**
  - `/hvac/free-seo-audit/` (`app/(site)/hvac/free-seo-audit/page.js` + `app/(site)/hvac/_solution/startSolutionPage.js`)
  - `/hvac/free-seo-audit/report/` (`ReportClient.jsx`, `GrowthReport.jsx`, `WebsitePerformance.jsx`)
  - `/hvac/free-seo-audit/admin/` (`AdminReviewClient.jsx`, `lib/hvac-audit/adminClient.js`)
  - API Client: `lib/hvac-audit/auditClient.js` (reads build-time `NEXT_PUBLIC_HVAC_AUDIT_API_URL`).
- **CMS & Analytics:**
  - Sanity CMS (`@sanity/client`, `sanity.config.ts`, `sanity.cli.ts`, `lib/sanity/client.ts`): Project `qpte1dkr`, dataset `production`, studio host `https://rytsense.sanity.studio`.
  - Google Tag Manager: Consent-gated container `GTM-M4ZC6LKR` (`lib/consent/config.js`, `app/layout.js`, `app/components/_app/consent/consentScript.js`).
  - Sentry: Browser-only error tracking (`@sentry/nextjs`, `sentry.client.config.js`), source maps uploaded at build time and deleted from `out/`.
  - Cloudflare: Static asset/edge cache purged post-deploy via `scripts/deploy/purge-cloudflare.mjs` (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ZONE_ID`).
  - EmailJS & Google Apps Script: Used by non-audit/fallback forms across `rytsense-site-nextjs` (hardcoded `/exec` URLs and EmailJS service/template/public keys in client components).

---

## 3. External Services & Integrations Matrix

| Service / Provider | Active in Code? | Current State | Owner / Location |
|---|---|---|---|
| **Neon PostgreSQL** | Yes | Configured in `.env`; production DB `NEEDS MANUAL VERIFICATION` | Backend (`src/db/pool.ts`) |
| **Render** | Yes (`render.yaml`) | Blueprint defined; live service `NEEDS MANUAL VERIFICATION` | Backend (`render.yaml`) |
| **GoDaddy cPanel** | Yes | Production static hosting (`out/` + `.htaccess`) | Frontend (`scripts/deploy/`) |
| **Google Places API (New)** | Yes | Key set in local `.env`; prod `NEEDS MANUAL VERIFICATION` | Backend (`src/services/places.service.ts`) |
| **Google PageSpeed Insights v5** | Yes | Key set in local `.env` (`PAGESPEED_API_KEY`); works keyless at lower quota | Backend (`src/services/pagespeed.service.ts`) |
| **Google Maps (GBP URLs)** | Yes (HTTP fetch, no API key) | Resolves `maps.app.goo.gl`, `share.google`, `google.com/maps` | Backend (`src/services/gbp-resolver.service.ts`) |
| **Google Gemini API** | Yes | Key set in local `.env`; `gemini-flash-lite-latest` | Backend (`ai-readiness.service.ts`, `ai-visibility.service.ts`) |
| **OpenAI API** | Yes | Key set in local `.env`; `gpt-4o-mini` | Backend (`src/services/ai-visibility.service.ts`) |
| **Perplexity API** | Yes | Key set in local `.env`; `sonar` | Backend (`src/services/ai-visibility.service.ts`) |
| **Anthropic Claude API** | Yes (Admin route) | `ANTHROPIC_API_KEY` not in local `.env`; prod `NEEDS MANUAL VERIFICATION` | Backend (`src/services/claude-review.service.ts`) |
| **Google Apps Script (Sheets)** | Optional (Backend) / Hardcoded (Frontend) | `LEAD_SHEET_WEBHOOK_URL` not in local `.env`; frontend has hardcoded `/exec` URLs | Backend (`lead-sheet.service.ts`) & Frontend |
| **Sanity CMS** | Yes | Project `qpte1dkr`, dataset `production` | Frontend (`lib/sanity/client.ts`) |
| **Google Tag Manager** | Yes | Container `GTM-M4ZC6LKR` (GA4 `G-C8JKYVFJ7Y`, Clarity `qmvi3dot9u`) | Frontend (`lib/consent/config.js`) |
| **Sentry** | Yes | DSN & org `rytsense-technologies` / `javascript-nextjs` | Frontend (`sentry.client.config.js`, `next.config.mjs`) |
| **Cloudflare** | Yes (Deploy script) | Cache purge after GoDaddy upload | Frontend (`scripts/deploy/purge-cloudflare.mjs`) |
| **EmailJS** | Yes (Non-HVAC-audit forms) | Hardcoded keys in client components (e.g. `ScorecardClient.jsx`) | Frontend (`@emailjs/browser`) |
| **DataForSEO** | **Unused** | Env vars parsed in `env.ts` only; no client implemented | Backend (`src/config/env.ts`) |
| **CRM (`CRM_PROVIDER`)** | **Disabled by design** | Throws `ConfigError` at startup if set | Backend (`src/services/crm.service.ts`) |
