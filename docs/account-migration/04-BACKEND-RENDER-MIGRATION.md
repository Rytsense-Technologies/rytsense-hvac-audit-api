# 04 – Backend Render Migration

## 1. Current Render Configuration (`render.yaml`)

- **Service Name:** `rytsense-hvac-audit-api`
- **Service Type:** Web Service (`runtime: node`, `plan: free`, `region: oregon`)
- **Repository:** `https://github.com/Rytsense-Technologies/rytsense-hvac-audit-api.git` (`NEEDS MANUAL VERIFICATION` if moving to a new GitHub org/repo; production branch `main`)
- **Root Directory:** empty (package files live at repo root)
- **Build Command:** `npm ci --include=dev && npm run build && npm prune --omit=dev`
- **Start Command:** `node dist/src/server.js`
- **Health Check Path:** `/healthz` (never use `/readyz` as Render's health check so brief DB blips don't restart the container)
- **Auto-Deploy:** `false` (`autoDeploy: false` — deploys are triggered deliberately)
- **Node.js Version:** `24` (`NODE_VERSION="24"`, `engines: ">=22.12 <25"`)
- **Embedded Worker:** `src/server.ts` starts the Express API, the embedded job worker (`audit.website`, `audit.collect`, `lead.sheet_sync`), and hourly expired-preview cleanup (`startMaintenance`). The standalone `rytsense-hvac-audit-worker` service in `render.yaml` is commented out (requires a paid worker plan).

---

## 2. Security, Networking & Runtime Settings

- `NODE_ENV=production`: Enables strict HTTPS-only `FRONTEND_ORIGINS` validation, enforces `DATABASE_SSL` (blocks `disable`), hides stack traces in error responses.
- `TRUST_PROXY=1`: Required on Render so `req.ip` reflects the real client IP behind Render's reverse proxy (used by `express-rate-limit` and TCPA `consent_ip`).
- `FRONTEND_ORIGINS=https://rytsensetech.com,https://www.rytsensetech.com`: Exact origin allowlist enforced by `src/middleware/cors.ts` (403 on unlisted `Origin`).
- `LOG_LEVEL=info`: Structured JSON logging (`src/utils/logger.ts`); secrets/tokens/URLs with credentials are never logged.

---

## 3. Migrating to a New Render Account

### Step 1: Connect GitHub Repository
1. Log in to the **new** Render account.
2. Connect the GitHub account/org hosting `rytsense-hvac-audit-api` (or the forked/migrated repo).
3. Ensure the production branch (`main`) contains the latest verified code.

### Step 2: Create the Web Service
1. **Dashboard > New + > Blueprint** (if using `render.yaml`) OR **New + > Web Service**.
2. Configure:
   - Name: `rytsense-hvac-audit-api`
   - Region: `Oregon (US West)` (or match your new Neon region)
   - Branch: `main`
   - Build Command: `npm ci --include=dev && npm run build && npm prune --omit=dev`
   - Start Command: `node dist/src/server.js`
   - Health Check Path: `/healthz`

### Step 3: Configure Environment Variables (Render > Environment Tab)
Set all required and integration variables from [10-MIGRATION-ENV-TEMPLATE.md](./10-MIGRATION-ENV-TEMPLATE.md):
- **Core:** `NODE_ENV=production`, `NODE_VERSION=24`, `TRUST_PROXY=1`, `LOG_LEVEL=info`, `FRONTEND_ORIGINS=https://rytsensetech.com,https://www.rytsensetech.com`, `REPORT_TTL_DAYS=30`, `RATE_LIMIT_REPORT_MAX=300`
- **Database:** `DATABASE_URL` (new Neon pooled URL), `MIGRATION_DATABASE_URL` (optional, new Neon direct URL)
- **Auth & Integrations:** `ADMIN_API_KEY`, `GOOGLE_PLACES_API_KEY`, `GOOGLE_PAGESPEED_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `PERPLEXITY_API_KEY`, `ANTHROPIC_API_KEY` (if using Claude Review), `LEAD_SHEET_WEBHOOK_URL` (if using Google Sheet sync)
- **Do NOT set:** `CRM_PROVIDER` (causes startup `ConfigError` by design).

### Step 4: Deploy & Verify Before Frontend Cutover
1. Click **Manual Deploy > Deploy latest commit** and watch Build + Deploy logs for:
   - `api listening`
   - `embedded job worker started`
2. Verify `/healthz` and `/readyz`:
   ```powershell
   $newApi = 'https://<new-render-service>.onrender.com'
   Invoke-RestMethod "$newApi/healthz"
   Invoke-RestMethod "$newApi/readyz"   # must return 200 with database/migrations/catalogue = ok
   ```
3. **Custom Domain (if used):** If using `api.rytsensetech.com`, keep the old Render service running until you are ready to switch the CNAME record in GoDaddy DNS (or deploy the frontend pointing to the new `.onrender.com` URL).
4. **Restart Procedure:** Any Environment variable edit in Render triggers a redeploy/restart; you can also use **Manual Deploy > Restart service**.
