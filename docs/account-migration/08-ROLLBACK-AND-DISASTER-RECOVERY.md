# 08 – Rollback, Risks & Disaster Recovery

## 1. Rollback Strategy (RTO < 15 minutes)

Because the old Neon database, old Render service, and GoDaddy `public_html/` backup are retained untouched during cutover:

### Scenario A: Frontend or API Cutover Fails
1. **If using custom domain (`api.rytsensetech.com`):** Revert the GoDaddy DNS CNAME back to the old Render service hostname.
2. **If `NEXT_PUBLIC_HVAC_AUDIT_API_URL` changed in `out/`:** Restore the pre-migration `public_html/` backup in GoDaddy cPanel File Manager, then purge Cloudflare cache (`node scripts/deploy/purge-cloudflare.mjs`).
3. **Result:** Live traffic immediately returns to the old Render API + old Neon DB.

### Scenario B: New Render Backend Fails After Deploy
1. **Bad env var / `ConfigError`:** Fix the variable in Render Environment tab; Render automatically redeploys, and the previous healthy deploy stays up until the new one passes `/healthz`.
2. **Code regression:** Render > **Events / Deploys** > select previous deploy > **Rollback**.

### Scenario C: Database Corruption / Missing Data on New Neon
1. **Never** run `DROP TABLE` or `TRUNCATE` on production.
2. Either restore from the Neon branch/backup (`hvac_audit_prod_backup.dump`) into a fresh Neon branch/DB, or point Render `DATABASE_URL` back to the old Neon DB (if no post-cutover writes need preserving, or export post-cutover rows first).

---

## 2. Migration Risks & Mitigations

| Risk | Impact | Prevention | Recovery |
|---|---|---|---|
| **Missing GCP API enablement / wrong key restriction** | Places / PSI / Gemini fail (`403` / `400`) | Enable **Places API (New)**, **PageSpeed Insights API**, **Generative Language API**; avoid HTTP-referer restrictions on server-side keys (use API-only restrictions) | Update key restrictions in GCP Console; no code deploy needed |
| **API quotas & missing billing** | Gemini `429`, OpenAI/Anthropic/Perplexity auth or quota errors | Enable billing & set spend caps on GCP, OpenAI, Anthropic, Perplexity before cutover | Top up billing; `audit.website` falls back to `crawl_only` automatically on Gemini 429/503 |
| **Wrong `FRONTEND_ORIGINS` (CORS)** | Browser requests fail with `403` | Include exact `https://rytsensetech.com,https://www.rytsensetech.com` (no trailing slash) | Update `FRONTEND_ORIGINS` in Render Environment tab |
| **Inlined `NEXT_PUBLIC_HVAC_AUDIT_API_URL` mismatch** | Frontend still calls old Render URL | Rebuild `rytsense-site-nextjs` after updating `.env.local` and verify `out/` before upload | Rebuild `out/`, re-upload to GoDaddy, purge Cloudflare |
| **Stale Cloudflare cache after GoDaddy upload** | Visitors load old JS bundle calling old API | Always run `purge-cloudflare.mjs` immediately after GoDaddy upload | Run Cloudflare "Purge Everything" in dashboard |
| **Database connection / TLS failure** | `/readyz` returns `503` (`database: failed`) | Use Neon pooled URL with `?sslmode=require` and `DATABASE_SSL=auto` (never `disable` in prod) | Correct `DATABASE_URL` in Render |
| **Data loss between dump and cutover** | New leads submitted during migration window missing in new DB | Run migration during low-traffic window; perform final delta check / dump right before GoDaddy upload | Export delta rows from old Neon and insert into new Neon |
| **Exposed secrets in `NEXT_PUBLIC_*` or Git** | Compromised `ADMIN_API_KEY` or API keys | Audit `.env.local` and `git status` before every build/commit | Rotate compromised keys immediately in provider dashboards |
| **TCPA / Consent & Data Retention** | `leads` stores `consent_ip`, `consent_user_agent`, `consent_text`; `instant_preview` expires after 30 days | Preserve `leads` consent columns verbatim during `pg_dump`/`pg_restore`; keep `REPORT_TTL_DAYS=30` | Restore from Neon backup if truncated |
| **Existing Security Note (`admin.routes.ts`)** | `ADMIN_API_KEY` is entered in browser `sessionStorage` on `/hvac/free-seo-audit/admin/` | Restrict access to `/hvac/free-seo-audit/admin/`, use a strong 32+ byte `ADMIN_API_KEY`, and rotate periodically | Rotate `ADMIN_API_KEY` in Render |
