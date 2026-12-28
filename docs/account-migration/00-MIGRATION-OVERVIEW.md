# 00 – Migration Overview

## Purpose

This document set defines the complete, zero-data-loss procedure for migrating the **Rytsense HVAC Audit** system (backend API, background worker, PostgreSQL database, and Next.js static frontend) from the currently configured external service accounts to a new set of accounts.

> [!IMPORTANT]
> **Inspection & Documentation Only:** No application logic, database schemas, credentials, or deployments were altered while producing this documentation. Any live dashboard value not directly observable in the repositories is marked `NEEDS MANUAL VERIFICATION`.

---

## System Architecture

```mermaid
flowchart LR
  User["Visitor Browser (rytsensetech.com)"] -->|Static HTML/JS| GoDaddy["GoDaddy cPanel (Static Export)"]
  User -->|GTM Consent-Gated| GTM["Google Tag Manager (GTM-M4ZC6LKR)"]
  User -->|Client Errors| Sentry["Sentry (@sentry/nextjs)"]
  User -->|HTTPS + Bearer Token / Idempotency-Key| RenderAPI["Render Web Service (rytsense-hvac-audit-api)"]
  RenderAPI -->|Pooled TLS| Neon["Neon PostgreSQL (hvac_audit)"]
  RenderAPI -->|Embedded Worker| Worker["Job Queue (audit.website, audit.collect, lead.sheet_sync)"]
  Worker -->|Safe Crawl| TargetSite["Submitted HVAC Website"]
  Worker -->|PSI v5| PSI["Google PageSpeed Insights"]
  Worker -->|GBP + Places v1| Places["Google Places API (New)"]
  Worker -->|AI Readiness + Visibility| Gemini["Google Gemini API"]
  Worker -->|AI Visibility| OpenAI["OpenAI API"]
  Worker -->|AI Visibility| Perplexity["Perplexity API"]
  Worker -->|Optional Sheet Mirror| AppsScript["Google Apps Script (/exec)"]
  RenderAPI -->|Admin Claude Review| Anthropic["Anthropic Claude API"]
  NextBuild["Frontend Build Machine"] -->|Build-time GROQ| Sanity["Sanity CMS (qpte1dkr)"]
  NextBuild -->|Build-time Sourcemaps| Sentry
```

### Repositories

| Component | Repository | Runtime / Output |
|---|---|---|
| Backend API & Worker | `rytsense-hvac-audit-api-1` | Node.js `>=22.12 <25` (Express 5 + PostgreSQL `pg`) |
| Frontend Website | `rytsense-site-nextjs` | Next.js `14.2.35` (`output: "export"` static HTML/JS/CSS) |

---

## Migration Scope

This migration covers **infrastructure, accounts, credentials, and data**:

1. **PostgreSQL Database (Neon):** Full schema + production data + migration history (`0001`–`0003`) + catalogue seed transfer to a new Neon account/project.
2. **Backend Hosting (Render):** New Render account/service (`rytsense-hvac-audit-api`), GitHub connection, production environment variables, and embedded worker.
3. **Google Cloud Platform (GCP):** New project with Google Places API (New), PageSpeed Insights API, and Gemini API (or Google AI Studio) credentials and restrictions.
4. **AI Providers:** New OpenAI, Anthropic (Claude Review), and Perplexity accounts/keys.
5. **Google Workspace / Apps Script:** New Google Sheet + `hvacAuditDedupe.gs` web app `/exec` deployment (and any direct-to-sheet fallback URLs).
6. **Frontend Services & Hosting:** New Sanity CMS project/dataset (if migrating content), Google Tag Manager container, Sentry project, EmailJS (other site forms), Cloudflare cache purge token, and GoDaddy cPanel static export deployment.

---

## High-Level Migration Phases

| Phase | Name | Primary Target |
|---|---|---|
| 1 | Existing System Inspection | Both repos, Neon, Render, GoDaddy (`COMPLETED` for repo inspection) |
| 2 | New Account Creation | Neon, Render, GCP, OpenAI, Anthropic, Perplexity, Sanity, GTM, Sentry |
| 3 | New API Credential Generation | Restricted API keys, `ADMIN_API_KEY`, DB connection strings |
| 4 | Database Migration | Backup old Neon -> Restore/load into new Neon -> Verify integrity |
| 5 | Backend Configuration | New Render service + env vars -> Verify `/healthz` & `/readyz` |
| 6 | Frontend Configuration | Update `.env.local` / hardcoded URLs -> `npm run build` -> Verify `out/` |
| 7 | Local Testing | Test against disposable local DB (`TEST_DATABASE_URL`) & dev env |
| 8 | Staging / Pre-production Verification | Test end-to-end against new Render URL + new Neon DB |
| 9 | Production Migration | Upload `out/` to GoDaddy cPanel, purge Cloudflare, switch DNS/API URL |
| 10 | Post-deployment Verification | Execute full functional checklist (Section 07) |
| 11 | Rollback | Retain old Neon, Render, and GoDaddy backup for instant revert |

---

## Related Documents

- [01-EXISTING-INFRASTRUCTURE-INVENTORY.md](./01-EXISTING-INFRASTRUCTURE-INVENTORY.md)
- [02-API-KEY-AND-ENV-MIGRATION.md](./02-API-KEY-AND-ENV-MIGRATION.md)
- [03-NEON-DATABASE-MIGRATION.md](./03-NEON-DATABASE-MIGRATION.md)
- [04-BACKEND-RENDER-MIGRATION.md](./04-BACKEND-RENDER-MIGRATION.md)
- [05-FRONTEND-GODADDY-MIGRATION.md](./05-FRONTEND-GODADDY-MIGRATION.md)
- [06-STEP-BY-STEP-MIGRATION-RUNBOOK.md](./06-STEP-BY-STEP-MIGRATION-RUNBOOK.md)
- [07-POST-MIGRATION-VERIFICATION.md](./07-POST-MIGRATION-VERIFICATION.md)
- [08-ROLLBACK-AND-DISASTER-RECOVERY.md](./08-ROLLBACK-AND-DISASTER-RECOVERY.md)
- [09-NEW-ACCOUNT-SETUP-CHECKLIST.md](./09-NEW-ACCOUNT-SETUP-CHECKLIST.md)
- [10-MIGRATION-ENV-TEMPLATE.md](./10-MIGRATION-ENV-TEMPLATE.md)
