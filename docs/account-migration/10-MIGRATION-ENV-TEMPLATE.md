# 10 – Migration Environment Variable Templates

Use these clean placeholder templates when configuring the new Render service, local development, and frontend build machine. **Never commit real values.**

---

## 1. Backend Production Template (Render Environment Tab)

```env
NODE_ENV=production
NODE_VERSION=24
TRUST_PROXY=1
LOG_LEVEL=info
FRONTEND_ORIGINS=https://rytsensetech.com,https://www.rytsensetech.com

# Neon PostgreSQL (New Account)
DATABASE_URL=postgresql://<USER>:<PASSWORD>@<NEW-POOLER-HOST>.aws.neon.tech/hvac_audit?sslmode=require
MIGRATION_DATABASE_URL=postgresql://<USER>:<PASSWORD>@<NEW-DIRECT-HOST>.aws.neon.tech/hvac_audit?sslmode=require
DATABASE_SSL=auto
DB_POOL_MAX=5

# Rate Limiting & Retention
RATE_LIMIT_WINDOW_MINUTES=15
RATE_LIMIT_API_MAX=100
RATE_LIMIT_SUBMIT_MAX=5
RATE_LIMIT_REPORT_MAX=300
DUPLICATE_WINDOW_MINUTES=10
REPORT_TTL_DAYS=30

# Admin Auth (generate 32+ random bytes)
ADMIN_API_KEY=<GENERATE_NEW_64_CHAR_HEX_SECRET>

# External Integrations (New Accounts)
GOOGLE_PLACES_API_KEY=<NEW_GCP_PLACES_API_KEY>
GOOGLE_PAGESPEED_API_KEY=<NEW_GCP_PAGESPEED_API_KEY>
GEMINI_API_KEY=<NEW_GEMINI_API_KEY>
OPENAI_API_KEY=<NEW_OPENAI_API_KEY>
PERPLEXITY_API_KEY=<NEW_PERPLEXITY_API_KEY>
ANTHROPIC_API_KEY=<NEW_ANTHROPIC_API_KEY>
LEAD_SHEET_WEBHOOK_URL=https://script.google.com/macros/s/<NEW_SCRIPT_ID>/exec

# Leave empty / unset
CRM_PROVIDER=
```

---

## 2. Backend Local Development & Testing Template (`.env`)

```env
NODE_ENV=development
PORT=4311
TRUST_PROXY=0
LOG_LEVEL=info
FRONTEND_ORIGINS=http://localhost:3000,https://rytsensetech.com,https://www.rytsensetech.com

DATABASE_URL=postgresql://postgres:<PASSWORD>@localhost:5432/rytsense_hvac_audit_dev
MIGRATION_DATABASE_URL=postgresql://postgres:<PASSWORD>@localhost:5432/rytsense_hvac_audit_dev
DATABASE_SSL=disable
DB_POOL_MAX=5

TEST_DATABASE_URL=postgresql://postgres:<PASSWORD>@localhost:5432/rytsense_hvac_audit_test
```

---

## 3. Frontend Build Template (`rytsense-site-nextjs/.env.local`)

```env
# Public (inlined into static JS bundle — never put secrets here)
NEXT_PUBLIC_SITE_URL=https://rytsensetech.com
NEXT_PUBLIC_HVAC_AUDIT_API_URL=https://<NEW_RENDER_SERVICE>.onrender.com
NEXT_PUBLIC_SANITY_PROJECT_ID=<NEW_OR_EXISTING_SANITY_PROJECT_ID>
NEXT_PUBLIC_SANITY_DATASET=production
NEXT_PUBLIC_SANITY_API_VERSION=2024-10-01
NEXT_PUBLIC_SENTRY_DSN=<NEW_SENTRY_DSN>
NEXT_PUBLIC_SENTRY_ENVIRONMENT=production

# Private (build/CLI only — NEVER prefix with NEXT_PUBLIC_)
SANITY_API_WRITE_TOKEN=<NEW_SANITY_WRITE_TOKEN>
SANITY_API_READ_TOKEN=<NEW_SANITY_READ_TOKEN>
SENTRY_ORG=<NEW_SENTRY_ORG>
SENTRY_PROJECT=<NEW_SENTRY_PROJECT>
SENTRY_AUTH_TOKEN=<NEW_SENTRY_AUTH_TOKEN>
```
