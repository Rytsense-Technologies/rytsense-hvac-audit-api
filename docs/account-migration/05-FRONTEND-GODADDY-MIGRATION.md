# 05 – Frontend GoDaddy cPanel Migration

## 1. Existing Frontend Architecture (`rytsense-site-nextjs`)

- **Framework:** Next.js `14.2.35` (`output: "export"` in production, `trailingSlash: true`, `images.unoptimized: true`).
- **Hosting:** GoDaddy cPanel (static HTML/JS/CSS served by Apache from `public_html/`, with redirects/headers in `public/.htaccess`).
- **CDN / DNS:** Cloudflare in front of GoDaddy (`scripts/deploy/purge-cloudflare.mjs` purges edge cache post-upload).
- **HVAC Audit Client (`lib/hvac-audit/auditClient.js`):**
  - Reads `process.env.NEXT_PUBLIC_HVAC_AUDIT_API_URL` **at build time** (inlined into the static JS bundle).
  - If unset, `/hvac/free-seo-audit/` falls back to posting directly to the hardcoded Google Apps Script URL in `app/(site)/hvac/_solution/startSolutionPage.js`.
  - Report tokens travel in `#t=<token>` (moved to `sessionStorage` before GTM/Sentry load).
  - Admin page (`/hvac/free-seo-audit/admin/`) uses `ADMIN_API_KEY` entered by the admin at runtime (stored in `sessionStorage` only).

> [!WARNING]
> **Every `NEXT_PUBLIC_*` variable is public.** It is compiled directly into client-side JavaScript bundles in `out/` and visible to any website visitor. **Never** put `ADMIN_API_KEY`, `SANITY_API_WRITE_TOKEN`, `SENTRY_AUTH_TOKEN`, or backend API keys into `NEXT_PUBLIC_*` variables.

---

## 2. Hardcoded Frontend Values That Require Code Updates (If Migrating Those Accounts)

Unlike backend secrets, several frontend third-party IDs are currently hardcoded in source files:

| Integration | Current Value / Location | Action if Migrating Account |
|---|---|---|
| **Google Tag Manager** | `GTM-M4ZC6LKR` in `lib/consent/config.js` (and `app/components/_app/consent/consentScript.js`) | Update `GTM_ID` to new container ID |
| **Sanity Studio Host** | `studioHost: 'rytsense'`, `appId: 'qzz2pdygskqlsqhcldczv20f'` in `sanity.cli.ts` (fallback `'qpte1dkr'` in `sanity.config.ts`) | Update `NEXT_PUBLIC_SANITY_PROJECT_ID` + `sanity.cli.ts` if creating a new Sanity project |
| **Google Apps Script (Forms)** | Hardcoded `/exec` URLs in `startSolutionPage.js` and other site form components | Replace `/exec` URLs if migrating Google Workspace/Sheets |
| **EmailJS** | Hardcoded service/template/public key in non-audit forms (e.g. `ScorecardClient.jsx`) | Replace IDs if migrating EmailJS |

---

## 3. Step-by-Step Frontend Migration & GoDaddy Deployment

### Step 1: Update Frontend Environment Variables (`.env.local` on Build Machine)
Update `rytsense-site-nextjs/.env.local` (do not commit):
- `NEXT_PUBLIC_HVAC_AUDIT_API_URL=https://<new-api-host>` (no trailing slash)
- `NEXT_PUBLIC_SITE_URL=https://rytsensetech.com`
- `NEXT_PUBLIC_SANITY_PROJECT_ID=<new-or-existing-project-id>`
- `NEXT_PUBLIC_SANITY_DATASET=production`
- `NEXT_PUBLIC_SANITY_API_VERSION=2024-10-01`
- `NEXT_PUBLIC_SENTRY_DSN=<new-sentry-dsn>`
- `NEXT_PUBLIC_SENTRY_ENVIRONMENT=production`
- Build-time only (never `NEXT_PUBLIC_`): `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_AUTH_TOKEN`

### Step 2: Build & Static Export
Run in `rytsense-site-nextjs`:
```powershell
npm ci
npm run build
```
This runs `next-process-guard`, `clean-static-build`, `next build` (producing `out/`), `strip-sourcemaps`, `optimize-css-loading`, sitemap scripts, `check-seo-integrity`, and `verify-out`.
- Verify `out/` exists and contains `hvac/free-seo-audit/index.html`, `hvac/free-seo-audit/report/index.html`, `hvac/free-seo-audit/admin/index.html`, and `.htaccess`.
- Confirm the new API URL is inlined in `out/_next/static/...` (no `localhost:4311` or old Render URL).

### Step 3: Package & Upload to GoDaddy cPanel
1. Package `out/`:
   ```powershell
   npm run deploy:package
   ```
2. **Backup current live site first:** In GoDaddy **cPanel > File Manager > `public_html/`**, compress/download or rename a backup copy of the existing files (or retain the previous build archive).
3. Upload the new archive to `public_html/` in cPanel File Manager and extract it (ensuring `.htaccess` is overwritten/preserved).
4. **Purge Cloudflare Cache** (if Cloudflare is in front of GoDaddy):
   ```powershell
   $env:CLOUDFLARE_API_TOKEN = Read-Host 'Cloudflare API Token'
   $env:CLOUDFLARE_ZONE_ID = Read-Host 'Cloudflare Zone ID'
   node scripts/deploy/purge-cloudflare.mjs
   Remove-Item Env:CLOUDFLARE_API_TOKEN, Env:CLOUDFLARE_ZONE_ID
   ```

### Step 4: Verify Live Website & CORS
1. Open `https://rytsensetech.com/hvac/free-seo-audit/` and `https://www.rytsensetech.com/hvac/free-seo-audit/`.
2. Confirm `FRONTEND_ORIGINS` on the new Render backend includes **both** `https://rytsensetech.com` and `https://www.rytsensetech.com`.
3. Submit a test audit and confirm `POST https://<new-api-host>/api/v1/audits` returns `201` with CORS headers (`Access-Control-Allow-Origin`).
4. Run `npm run deploy:verify-live` if applicable.
