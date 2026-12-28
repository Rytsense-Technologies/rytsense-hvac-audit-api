# 02 – API Key and Environment Variable Migration

> [!CAUTION]
> Never commit or log real API keys, tokens, passwords, or connection strings. Preserve all existing variable names so application code requires zero changes.

---

## 1. External Provider Migration Matrix

| Provider | Purpose | Env Variable(s) | Current Status | Code Location | New Account Requirement | Migration Procedure | Verification | Deployment Impact |
|---|---|---|---|---|---|---|---|---|
| **Neon PostgreSQL** | Primary DB & job queue | `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `TEST_DATABASE_URL` | Local `.env` set; Prod `NEEDS MANUAL VERIFICATION` | `src/db/pool.ts`, `src/db/migrator.ts` | New Neon account + project + `hvac_audit` DB | Dump old DB, restore to new Neon, update URLs | `GET /readyz` returns `200` (`database/migrations/catalogue: ok`) | Render Web Service (+ Worker if enabled) |
| **Google Places API (New)** | Verified GBP details & local rivals | `GOOGLE_PLACES_API_KEY` | Set in local `.env`; Prod `NEEDS MANUAL VERIFICATION` | `src/services/places.service.ts`, `src/server.ts`, `src/worker.ts` | New GCP Project + Billing + Places API (New) enabled | Create API key restricted to **Places API (New)** | Submit test audit with GBP link; verify `place_id` & rivals populate | Render |
| **Google PageSpeed Insights** | Mobile & Desktop Lighthouse | `GOOGLE_PAGESPEED_API_KEY` (alias: `PAGESPEED_API_KEY`) | `PAGESPEED_API_KEY` set locally; Prod `NEEDS MANUAL VERIFICATION` | `src/services/pagespeed.service.ts` | New GCP Project + PageSpeed Insights API enabled | Create key restricted to **PageSpeed Insights API** | Submit test audit; verify `pageSpeed.mobile/desktop` in report | Render |
| **Google Maps (GBP URLs)** | Resolve short/Maps GBP links | None (HTTP fetch) | Active | `src/services/gbp-resolver.service.ts` | None | No credential migration needed | Unit tests + test audit with `maps.app.goo.gl` link | None |
| **Google Gemini API** | AI Readiness + Gemini Visibility | `GEMINI_API_KEY` | Set in local `.env`; Prod `NEEDS MANUAL VERIFICATION` | `src/services/ai-readiness.service.ts`, `src/services/ai-visibility.service.ts` | New Google AI Studio / GCP project + Generative Language API | Generate Gemini API key; enable billing if paid tier needed | Trigger `audit.website`; check `aiReadiness.analysisSource === 'gemini_and_crawl'` | Render |
| **OpenAI API** | AI Platform Visibility (`gpt-4o-mini`) | `OPENAI_API_KEY` | Set in local `.env`; Prod `NEEDS MANUAL VERIFICATION` | `src/services/ai-visibility.service.ts` | New OpenAI Organization + billing + API key | Create secret key in OpenAI dashboard | Trigger `audit.collect`; check `aiEngines` `openai` status `completed` | Render |
| **Anthropic Claude API** | Admin automated audit review | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_TIMEOUT_MS`, `ANTHROPIC_MAX_TOKENS` | Not in local `.env`; Prod `NEEDS MANUAL VERIFICATION` | `src/services/claude-review.service.ts`, `src/routes/admin.routes.ts` | New Anthropic Console account + billing + API key | Generate key; set `ANTHROPIC_API_KEY` in Render | `GET /api/v1/admin/claude-review/status` returns `configured: true` | Render |
| **Perplexity API** | AI Platform Visibility (`sonar`) | `PERPLEXITY_API_KEY` | Set in local `.env`; Prod `NEEDS MANUAL VERIFICATION` | `src/services/ai-visibility.service.ts` | New Perplexity API account + credits + key | Generate API key in Perplexity settings | Trigger `audit.collect`; check `aiEngines` `perplexity` status | Render |
| **Google Apps Script (Sheets)** | Lead mirror (Backend) & fallback forms (Frontend) | `LEAD_SHEET_WEBHOOK_URL` (Backend); hardcoded URLs in Frontend | Not in local `.env`; Frontend has hardcoded `/exec` URLs | `src/services/lead-sheet.service.ts`; `startSolutionPage.js` & other site forms | New Google Workspace/Drive account + Sheet + Apps Script | Copy Sheet, install `docs/apps-script/hvacAuditDedupe.gs`, deploy Web App `/exec` | Submit test lead; verify row appears once with `sheet_sync_status = 'synced'` | Render + Frontend rebuild |
| **Admin Auth** | Protects `/api/v1/admin/*` | `ADMIN_API_KEY` | Not in local `.env`; Prod `NEEDS MANUAL VERIFICATION` | `src/routes/admin.routes.ts` | None (self-generated secret) | Generate 32+ byte random secret (`openssl rand -hex 32`) | `GET /api/v1/admin/audits` with `Bearer` token returns `200` | Render (+ Admin user entry in browser) |
| **Sanity CMS** | Blog & case study content | `NEXT_PUBLIC_SANITY_PROJECT_ID`, `NEXT_PUBLIC_SANITY_DATASET`, `NEXT_PUBLIC_SANITY_API_VERSION`, `SANITY_API_WRITE_TOKEN`, `SANITY_API_READ_TOKEN` | Local `.env.local` set (`qpte1dkr`) | `lib/sanity/client.ts`, `sanity.config.ts`, `sanity.cli.ts` | New Sanity account + project (or transfer ownership) | Export dataset (`sanity dataset export`), import to new project, update ID/tokens | `npm run build` fetches posts cleanly | Frontend build + GoDaddy |
| **Google Tag Manager** | Analytics & consent-gated tags | None (Hardcoded `GTM-M4ZC6LKR` in `lib/consent/config.js`) | Active (`GTM-M4ZC6LKR`) | `lib/consent/config.js`, `app/layout.js` | New Google Tag Manager account/container (if migrating GA4/Clarity) | Update `GTM_ID` in `lib/consent/config.js` (and `consentScript.js` if mirrored) | Accept cookies on live site; verify GTM loads in Network tab | Frontend rebuild + GoDaddy |
| **Sentry** | Browser error tracking & sourcemaps | `NEXT_PUBLIC_SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_ENVIRONMENT`, `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_AUTH_TOKEN` | Configured in frontend `.env.example` | `sentry.client.config.js`, `next.config.mjs` | New Sentry org/project | Create Next.js project in Sentry, copy DSN & auth token | Build with `SENTRY_AUTH_TOKEN`, trigger test error in browser | Frontend build + GoDaddy |
| **Cloudflare** | Edge cache purge after GoDaddy deploy | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ZONE_ID` | Used by deploy scripts | `scripts/deploy/purge-cloudflare.mjs`, `verify-live.mjs` | New Cloudflare account (if moving DNS/CDN) | Create API token with `Zone.Cache Purge` permission | Run `node scripts/deploy/purge-cloudflare.mjs` | Deploy machine env |
| **EmailJS** | Auto-reply on non-HVAC-audit forms | None (Hardcoded in client components, e.g. `ScorecardClient.jsx`) | Active on non-audit pages | `app/(site)/ai-agent-readiness-scorecard/ScorecardClient.jsx`, etc. | New EmailJS account (if migrating entire site) | Create service + template, update IDs in components | Submit non-audit form | Frontend rebuild + GoDaddy |
| **DataForSEO** | Reserved (not implemented) | `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` | Empty / Unused | `src/config/env.ts` | None | Leave unset | N/A | None |

---

## 2. Complete Centralized Environment Variable Inventory

### A. Backend (`rytsense-hvac-audit-api-1`) — 31 Variables

| Variable | Category | Purpose | Local `.env` | Prod Status | New Account Needed? | Restart/Rebuild |
|---|---|---|---|---|---|---|
| `DATABASE_URL` | Database | Neon pooled connection string | Set | `NEEDS MANUAL VERIFICATION` | Yes (Neon) | Render restart |
| `MIGRATION_DATABASE_URL` | Database | Neon direct (non-pooled) URL for migrations | Set | `NEEDS MANUAL VERIFICATION` | Yes (Neon) | Migration CLI only |
| `TEST_DATABASE_URL` | Dev/Test | Disposable test DB (name must contain `test`) | Set | N/A (never in prod) | No (local Postgres) | Test run |
| `DATABASE_SSL` | Database | `auto` \| `require` \| `disable` (`disable` blocked in prod) | Set | `auto` (default) | No | Render restart |
| `DB_POOL_MAX` | Database | Max pool size (default `5`) | Set | `5` | No | Render restart |
| `ADMIN_API_KEY` | Auth Secret | Bearer token for `/api/v1/admin/*` | Missing | `NEEDS MANUAL VERIFICATION` | Rotate/Generate new | Render restart |
| `GOOGLE_PLACES_API_KEY` | API Credential | Google Places API (New) | Set | `NEEDS MANUAL VERIFICATION` | Yes (GCP) | Render restart |
| `GOOGLE_PAGESPEED_API_KEY` | API Credential | PageSpeed Insights v5 (preferred name) | Missing | `NEEDS MANUAL VERIFICATION` | Yes (GCP) | Render restart |
| `PAGESPEED_API_KEY` | API Credential | Legacy alias for `GOOGLE_PAGESPEED_API_KEY` | Set | `NEEDS MANUAL VERIFICATION` | Yes (GCP) | Render restart |
| `GEMINI_API_KEY` | API Credential | Gemini AI Readiness & Visibility | Set | `NEEDS MANUAL VERIFICATION` | Yes (GCP / AI Studio) | Render restart |
| `OPENAI_API_KEY` | API Credential | OpenAI AI Visibility | Set | `NEEDS MANUAL VERIFICATION` | Yes (OpenAI) | Render restart |
| `PERPLEXITY_API_KEY` | API Credential | Perplexity AI Visibility | Set | `NEEDS MANUAL VERIFICATION` | Yes (Perplexity) | Render restart |
| `ANTHROPIC_API_KEY` | API Credential | Claude automated review | Missing | `NEEDS MANUAL VERIFICATION` | Yes (Anthropic) | Render restart |
| `ANTHROPIC_MODEL` | Integration | Claude model (default `claude-sonnet-4-20250514`) | Missing | Default | No | Render restart |
| `ANTHROPIC_TIMEOUT_MS` | Integration | Claude timeout ms (default `45000`) | Missing | Default | No | Render restart |
| `ANTHROPIC_MAX_TOKENS` | Integration | Claude max tokens (default `2500`) | Missing | Default | No | Render restart |
| `LEAD_SHEET_WEBHOOK_URL` | Integration | Google Apps Script `/exec` URL | Missing | `NEEDS MANUAL VERIFICATION` | Yes (Google Workspace) | Render restart |
| `DATAFORSEO_LOGIN` | Integration | Unused placeholder | Empty | Empty | No | N/A |
| `DATAFORSEO_PASSWORD` | Integration | Unused placeholder | Empty | Empty | No | N/A |
| `CRM_PROVIDER` | Integration | Must remain empty (fails startup if set) | Empty | Empty | No | N/A |
| `NODE_ENV` | Deployment | `development` \| `test` \| `production` | Set | `production` | No | Render restart |
| `PORT` | Deployment | Listen port (Render injects automatically) | Set | Render-managed | No | Render restart |
| `FRONTEND_ORIGINS` | Deployment | Exact allowed HTTPS origins (CORS) | Set | `https://rytsensetech.com,https://www.rytsensetech.com` | Only if domain changes | Render restart |
| `TRUST_PROXY` | Deployment | Proxy hops for `req.ip` (`1` on Render) | Set | `1` | No | Render restart |
| `LOG_LEVEL` | Deployment | `debug` \| `info` \| `warn` \| `error` \| `silent` | Set | `info` | No | Render restart |
| `RATE_LIMIT_WINDOW_MINUTES` | Deployment | Rate limit window (default `15`) | Set | `15` | No | Render restart |
| `RATE_LIMIT_API_MAX` | Deployment | Shared `/api/v1` max/IP/window (default `100`) | Set | `100` | No | Render restart |
| `RATE_LIMIT_SUBMIT_MAX` | Deployment | `POST /audits` max/IP/window (default `5`) | Set | `5` | No | Render restart |
| `RATE_LIMIT_REPORT_MAX` | Deployment | Report polling max/IP/window (default `300`) | Missing | `300` in `render.yaml` | No | Render restart |
| `DUPLICATE_WINDOW_MINUTES` | Deployment | Duplicate submission window (default `10`) | Set | `10` | No | Render restart |
| `REPORT_TTL_DAYS` | Deployment | Instant preview retention days (max `30`) | Missing | `30` in `render.yaml` | No | Render restart |

### B. Frontend (`rytsense-site-nextjs`) — 14 Variables

| Variable | Category | Purpose | Local `.env.local` | Security / Exposure | New Account Needed? | Rebuild Required? |
|---|---|---|---|---|---|---|
| `NEXT_PUBLIC_HVAC_AUDIT_API_URL` | Frontend Public | Base URL of Render API | Set | Public (inlined in JS bundle) | Yes (new Render URL) | Yes (`npm run build`) |
| `NEXT_PUBLIC_SITE_URL` | Frontend Public | Canonical site URL | Missing (defaults `https://rytsensetech.com`) | Public | Only if domain changes | Yes |
| `NEXT_PUBLIC_ASSET_PREFIX` | Frontend Public | Optional CDN prefix | Missing | Public | No | Yes |
| `NEXT_PUBLIC_SANITY_PROJECT_ID` | Frontend Public | Sanity project ID | Set (`qpte1dkr`) | Public (not a secret) | Yes (if migrating Sanity) | Yes |
| `NEXT_PUBLIC_SANITY_DATASET` | Frontend Public | Sanity dataset (`production`) | Set | Public | Yes (if migrating Sanity) | Yes |
| `NEXT_PUBLIC_SANITY_API_VERSION` | Frontend Public | Sanity API version (`2024-10-01`) | Set | Public | No | Yes |
| `SANITY_API_WRITE_TOKEN` | Auth Secret | Sanity migration scripts only | Missing | **Private** (never `NEXT_PUBLIC_`) | Yes (if migrating Sanity) | CLI only |
| `SANITY_API_READ_TOKEN` | Auth Secret | Optional draft preview | Missing | **Private** | Yes (if migrating Sanity) | Build-time only |
| `NEXT_PUBLIC_SENTRY_DSN` | Frontend Public | Sentry browser DSN | Missing (in `.env.example`) | Public (DSN is public identifier) | Yes (Sentry) | Yes |
| `NEXT_PUBLIC_SENTRY_ENVIRONMENT` | Frontend Public | Sentry environment label | Missing | Public | No | Yes |
| `SENTRY_ORG` | Build/Deploy | Sentry organization slug | Missing | Build-time only | Yes (Sentry) | Yes |
| `SENTRY_PROJECT` | Build/Deploy | Sentry project slug | Missing | Build-time only | Yes (Sentry) | Yes |
| `SENTRY_AUTH_TOKEN` | Auth Secret | Build-time sourcemap upload | Missing | **Private** (build machine only) | Yes (Sentry) | Yes |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ZONE_ID` | Deployment | Post-deploy cache purge | Missing | **Private** (deploy machine only) | Yes (if migrating Cloudflare) | Deploy script only |
| `FRONTEND_ORIGINS` | Unused in Frontend | Present in `.env.local` by mistake; not read by Next.js | Set | N/A | No | N/A |
