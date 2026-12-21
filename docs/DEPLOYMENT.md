# Deployment (Render + Neon)

**Nothing has been deployed.** This is the procedure for when deployment is approved. Creating a paid Render plan or Neon plan needs approval first.

Target:

- Render Web Service: `rytsense-hvac-audit-api`
- Neon project/database: `rytsense-hvac-audit`
- Website: unchanged on GoDaddy cPanel; it calls the API over HTTPS.

## 1. Prerequisites

- The code in its own Git repository Render can read (GitHub/GitLab), with this package at the repository root: `package.json`, `render.yaml`, `src/`, `migrations/` at the top level. The website stays in its own repository, so the two deploy independently. `render.yaml` therefore has no `rootDir`, and Render's **Root Directory** stays empty.
- If the backend is ever placed in a subfolder of a larger repository instead, move `render.yaml` to that repository's root, add `rootDir: <subfolder>` to the service, and set Root Directory to the subfolder.
- A Neon project with a database (README section 7). Note both the **pooled** and the **direct** connection strings.

## 2. Prepare the production database (manual, before the first deploy)

From your own machine (PowerShell), with the production connection strings set **only for this window**:

```powershell
cd "C:\Users\user\Desktop\Ryt\Rytsense HVAC Audit Backend\backend"
npm ci
$env:NODE_ENV = 'production'
$env:DATABASE_URL = Read-Host 'Neon pooled connection string'
$env:MIGRATION_DATABASE_URL = Read-Host 'Neon direct connection string'
npm run db:migrate:status
npm run db:migrate
npm run db:seed
npm run db:migrate:status
Remove-Item Env:DATABASE_URL, Env:MIGRATION_DATABASE_URL, Env:NODE_ENV
```

`Read-Host` keeps the string out of your shell history and out of files. Expected output: `Applied 1 migration(s): 0001_initial_schema.sql`, then `Seeded catalogue final-2026-12-11: 45 checks (Found 100, Catch 100).`

## 3. Create the Render web service

Either apply `render.yaml` (Render dashboard > Blueprints > New Blueprint Instance; review the plan first; it is set to `free`), or create it by hand:

| Setting | Value |
|---|---|
| Type | Web Service, runtime Node |
| Name | `rytsense-hvac-audit-api` |
| Root Directory | empty (package is the repository root) |
| Build Command | `npm ci --include=dev && npm run build && npm prune --omit=dev` |
| Start Command | `node dist/src/server.js` |
| Health Check Path | `/healthz` |
| Auto-Deploy | Off at first (deploy deliberately) |

Environment variables (Environment tab):

| Key | Value |
|---|---|
| `NODE_ENV` | `production` |
| `NODE_VERSION` | `24` |
| `TRUST_PROXY` | `1` |
| `FRONTEND_ORIGINS` | `https://rytsensetech.com,https://www.rytsensetech.com` |
| `DATABASE_URL` | Neon pooled connection string (secret) |
| `MIGRATION_DATABASE_URL` | Neon direct connection string (optional, secret) |
| `LOG_LEVEL` | `info` |

Do **not** set `CRM_PROVIDER` (startup fails by design) or the Milestone 3 API keys yet. Render sets `PORT`.

Why `--include=dev`: with `NODE_ENV=production`, `npm ci` would skip TypeScript, which the build needs. `npm prune --omit=dev` then removes dev packages from the running image.

Why `/healthz` and not `/readyz` for the health check: `/healthz` does not touch the database, so a short Neon outage does not make Render cycle healthy instances. Use `/readyz` for monitoring and post-deploy checks.

## 4. Verify the deployment

Only call the API live once these pass:

```powershell
$api = 'https://rytsense-hvac-audit-api.onrender.com'   # or the custom domain
Invoke-RestMethod "$api/healthz"
Invoke-RestMethod "$api/readyz"       # expect database/migrations/catalogue = ok
# CORS: an unlisted origin must be refused (expect 403)
try { Invoke-WebRequest "$api/healthz" -Headers @{ Origin = 'https://evil.example' } } catch { $_.Exception.Response.StatusCode.value__ }
```

Optionally submit one clearly labelled test lead (README section 10) and delete it afterwards with a reviewed SQL statement in the Neon console.

Custom domain (optional): add `api.rytsensetech.com` in Render > Settings > Custom Domains, then create the CNAME in GoDaddy DNS as Render instructs. TLS is issued by Render.

## 5. Production migration procedure (every later schema change)

1. Write a new file `migrations/000N_description.sql`. Never edit applied files.
2. Run `npm run test:all` locally (integration tests apply all migrations to a fresh test database).
3. Make the migration backward compatible with the running code (add columns/tables; do not drop or rename in the same release).
4. In Neon, create a branch of production as a restore point (Branches > New branch from main, "now").
5. Run `npm run db:migrate:status`, then `npm run db:migrate` against production as in section 2.
6. Deploy the code (Render > Manual Deploy > Deploy latest commit).
7. Check `/readyz`.

The API never migrates on startup, so a deploy cannot change the schema by accident.

## 6. Rollback

**Code rollback** (most common): Render > the service > Events/Deploys > pick the previous successful deploy > **Rollback**. Safe as long as migrations were backward compatible (step 3 above).

**Bad configuration**: fix the variable in Render's Environment tab; Render redeploys. Startup validation stops the process with a clear message if a value is invalid, so the previous deploy keeps serving.

**Database rollback**: there are no automatic down migrations, on purpose. Options, in order of preference:
1. Write a new forward migration that reverses the change (reviewed, tested on a Neon branch first).
2. Restore from Neon: use the branch created in step 5.4, or Neon's point-in-time restore. **This discards writes (new leads) made after the restore point.** Export them first and get approval.

Never run `DROP`, `TRUNCATE` or bulk `DELETE` on production without a backup branch and explicit approval.

## 7. Website hookup (later, outside Milestone 2)

When the landing page is updated to the reference form (with the consent checkbox), point its submit handler at `POST https://<api-host>/api/v1/audits` (see docs/API.md browser example). The current live page does not send the required fields or consent and would be rejected.

## 7. Releasing the HVAC Growth Audit Report (migration 0004)

Nothing here runs automatically.

1. Neon: create a branch of production as a restore point.
2. Run `npm run db:migrate:status`, then `npm run db:migrate` with `MIGRATION_DATABASE_URL` set to production. Expect `0004_growth_reports.sql`.
3. Render > Environment: optionally set `RYTSENSE_BOOKING_URL`, `RYTSENSE_WEBSITE_URL`, `RYTSENSE_CONTACT_EMAIL` and `RYTSENSE_CONTACT_PHONE`. No existing variable changes.
4. Deploy the API straight after the migration (Manual Deploy > Deploy latest commit), then check `/readyz`.
5. Deploy the website. The order is safe: the old page ignores the new `growth` field, and the new page works without it.
6. Submit one labelled test audit, open the report and download the PDF.

Rollback: roll the code back in Render. The migration only adds columns and a table, so it can stay, but the older code reports `/readyz` 503 while it does not know 0004 (`/healthz`, the Render health check, stays 200).
