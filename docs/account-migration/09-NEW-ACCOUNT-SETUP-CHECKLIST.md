# 09 – New Account Setup Checklist

Create and verify all required accounts, projects, and permissions before starting Phase 3.

---

## Core Infrastructure (Required)

- [ ] **Neon (PostgreSQL):** New account, Project (`rytsense-hvac-audit`), PostgreSQL 15/16, Database `hvac_audit`, Pooled + Direct connection strings.
- [ ] **Render (Backend Hosting):** New account, GitHub OAuth connected to backend repo, Web Service (`rytsense-hvac-audit-api`, Node 24).
- [ ] **GoDaddy cPanel (Frontend Hosting):** Access to target cPanel `public_html/` File Manager (and DNS management if updating `api.rytsensetech.com` CNAME).
- [ ] **Cloudflare (DNS / Cache):** Access to `rytsensetech.com` zone + API token with `Zone > Cache Purge > Purge` permission.

## Google Cloud & Google Workspace (Required for Full Audit Functionality)

- [ ] **Google Cloud Platform (GCP) Project:** Billing enabled.
  - [ ] Enable **Places API (New)** (`places.googleapis.com`)
  - [ ] Enable **PageSpeed Insights API** (`pagespeedonline.googleapis.com`)
  - [ ] Enable **Generative Language API** (Gemini) — or create key in **Google AI Studio**
- [ ] **Google Workspace / Drive (if using Sheet sync):**
  - [ ] Copy lead Google Sheet
  - [ ] Install `docs/apps-script/hvacAuditDedupe.gs` and deploy Web App (`/exec`, access: Anyone)
- [ ] **Google Tag Manager (if migrating analytics):** New GTM account/container + GA4/Clarity tags configured (`lib/consent/config.js`).

## AI Providers

- [ ] **OpenAI:** New organization + billing + API key (`gpt-4o-mini` access).
- [ ] **Anthropic:** New console account + billing + API key (`claude-sonnet-4-20250514` access for Admin Claude Review).
- [ ] **Perplexity:** New API account + credits + API key (`sonar` access).

## Frontend Content & Monitoring

- [ ] **Sanity CMS (if migrating CMS):** New account/project, dataset `production`, Editor/Write token for migrations, Read token (optional).
- [ ] **Sentry (if migrating error tracking):** New org + Next.js project, browser DSN + `SENTRY_AUTH_TOKEN` (with `project:releases` & `org:read` for sourcemap upload).
- [ ] **EmailJS (if migrating non-audit forms):** New account + email service + template + public key.
