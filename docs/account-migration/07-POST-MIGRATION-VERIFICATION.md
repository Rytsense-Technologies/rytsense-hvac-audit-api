# 07 – Post-Migration Verification Checklist

Use this checklist in Phase 8 (Pre-Production) and Phase 10 (Post-Deployment).

---

## 1. Automated Tests (Local / CI — Uses Mocks + Disposable `TEST_DATABASE_URL`)

| Check | Command | Requires Live Keys? |
|---|---|---|
| TypeScript check | `npm run typecheck` | No |
| Production build | `npm run build` | No |
| Unit tests (scoring, SSRF, AI fallback, rate limits, PDF) | `npm test` | No (mocked HTTP) |
| Postgres integration tests (migrations, queue, submission, Claude review) | `npm run test:integration` | No (uses local `TEST_DATABASE_URL`) |
| Frontend static export verification | `npm run deploy:verify-out` (in `rytsense-site-nextjs`) | No |

---

## 2. Live Infrastructure & Functional Verification (Requires Live Credentials)

### Backend Health & Security
- [ ] `GET /healthz` returns `200` (`status: "ok"`).
- [ ] `GET /readyz` returns `200` (`database: "ok"`, `migrations: "ok"`, `catalogue: "ok"`).
- [ ] `GET /healthz` with `Origin: https://evil.example` returns `403` (`origin_not_allowed`).
- [ ] `GET /healthz` with `Origin: https://rytsensetech.com` returns `200` + `Access-Control-Allow-Origin`.
- [ ] `GET /api/v1/admin/audits` without token returns `401`; with wrong token returns `403`; with new `ADMIN_API_KEY` returns `200`.

### End-to-End Audit Flow (Browser on `https://rytsensetech.com/hvac/free-seo-audit/`)
- [ ] Website loads cleanly with no console errors; cookie consent loads GTM if migrated.
- [ ] **Audit submission (`POST /api/v1/audits`):** Submit form with valid website + Google Maps/GBP link; returns `201` with `auditId`, `statusToken`, `reportToken`.
- [ ] **Database persistence:** New rows appear in `leads`, `audits`, `reports` (`instant_preview`), and `jobs` in new Neon DB.
- [ ] **Background worker execution:** Embedded worker claims `audit.website` and `audit.collect` jobs (no stuck `running` jobs).
- [ ] **Status polling (`GET /api/v1/audits/:id/status`):** Returns current status (`new` -> `collecting` -> `in_review`).
- [ ] **Website analysis & PageSpeed:** Instant report shows crawled technical checks, `pageSpeed.mobile`, and `pageSpeed.desktop` scores.
- [ ] **Gemini AI Readiness:** Report shows `aiReadiness` (`analysisSource: "gemini_and_crawl"`, or `"crawl_only"` fallback if quota/503).
- [ ] **Google Places & Competitor discovery:** `audits` row populated with `place_id`, `business_name`, `city`, `gbp_rating`, and `rivals` table has up to 3 competitors.
- [ ] **AI Visibility (Gemini / OpenAI / Perplexity):** `ai_answers` rows populated; `collection_diagnostics.aiEngines` reflects configured providers.
- [ ] **Audit scoring & Report retrieval (`GET /api/v1/reports/current`):** Returns `status: "ready"` with Found/Catch scores and top/next fixes.
- [ ] **PDF download (`GET /api/v1/reports/pdf`):** Downloads valid `application/pdf` attachment.
- [ ] **Claude Review & Reviewed Report (`/hvac/free-seo-audit/admin/`):** Triggering `POST /api/v1/admin/audits/:id/claude-review` succeeds and `GET /api/v1/reports/reviewed` returns the reviewed report.
- [ ] **Lead Sheet sync (if `LEAD_SHEET_WEBHOOK_URL` set):** New row appears once in the new Google Sheet; `leads.sheet_sync_status = 'synced'`.
