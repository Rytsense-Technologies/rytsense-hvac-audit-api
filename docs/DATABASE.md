# Database

PostgreSQL 15+ (Neon). Schema: `migrations/0001_initial_schema.sql`. Business fields follow BUILD-BRIEF.md section 6 exactly; extra columns are marked *operational* below with the reason.

## Tables

| Table | Purpose | Key constraints |
|---|---|---|
| `catalogue_versions` | *Operational.* One row per checks.json version: counts, weight totals, area names, source hash | CHECK found = 100 and catch = 100 |
| `check_catalogue` | The 45 checks per version (all brief fields + `sort_order`) | PK `(version, id)`; id `^[FC][0-9]{2}$` and prefix matches score; thresholds present exactly for kinds that need them, in the right order; link phrase/url together; https links |
| `leads` | Form submissions | consent must be true; `no_gbp` true means no link, false means a link; US E.164 phone; `source` = `free audit` |
| `audits` | One audit per submission | FK lead (RESTRICT), FK catalogue version; status via `audit_statuses` + transition trigger; sent needs `sent_at`, approved needs `approved_at`; unique token hash and idempotency hash |
| `audit_statuses`, `audit_status_transitions` | *Operational.* Allowed statuses and the forward-only flow | Referenced by `audits` and the trigger |
| `audit_status_events` | *Operational.* Who changed which status when (written by trigger) | FK audit |
| `rivals` | Top 3 Maps rivals | PK `(audit_id, rank)`, rank 1-3, rating 1-5 |
| `check_results` | One row per audit and check | Composite FKs to `audits(id, catalogue_version)` and `check_catalogue(version, id)`; "Not checked" carries no points; `lost = assessed - earned` |
| `ai_answers` | 30 scored AI answers | Unique `(audit, prompt_no, engine)`; position required exactly when named |
| `ai_reputation` | 18 reputation answers | Unique `(audit, prompt_code, engine)`; codes R1-R6 |
| `directory_status` | Directory listing statuses | `Listed` / `Not listed` / `Not a member`; review count only when Listed |
| `owner_answers` | Owner question answers | PK `(audit_id, question_no)` |
| `reports` | Frozen report per audit | One per audit; grades from report_rules; null score exactly when nothing assessed |
| `jobs` | Background job queue | Running iff locked; finished iff completed_at; attempts <= max; one active job per dedupe key |
| `schema_migrations` | Applied migrations + checksums | Created by the migrator |

## Operational fields and why

| Field | Why it exists |
|---|---|
| `check_catalogue.sort_order` | Top-fix ties keep catalogue order (brief section 8) |
| `leads.phone_e164` | Normalised number for future CRM/dialer use; `phone` keeps what the lead typed |
| `leads.consent_version`, `consent_at`, `consent_ip`, `consent_user_agent` | Proof of consent (TCPA): which wording, when, from where |
| `leads.crm_sync_status`, `crm_synced_at`, `crm_last_error` | CRM push state; `not_configured` until marketing supplies the CRM |
| `audits.gbp_link` | The submitted GBP link the audit works from (reviewer may correct it in M3/M4) |
| `audits.status_changed_at`, `approved_at` | Queue and audit trail; `approved_at` enforced for approved/sent |
| `audits.status_token_hash` | Public status access without storing the token |
| `audits.idempotency_key_hash`, `submission_fingerprint` | Duplicate-submission protection |
| `check_results.catalogue_version` | With the composite FKs, guarantees the check exists in the audit's catalogue version |
| `reports.report_url_token_hash` (brief: `report_url_token`) | Only the hash is stored so a database leak cannot open reports |
| `reports.snapshot`, `approved_at` | Frozen report snapshot at approval (brief section 5) |
| `created_at` / `updated_at` everywhere | Timestamps; `updated_at` maintained by trigger |

Value notes: directory status "Listed with N reviews" (brief) / "Listed, N reviews" (directories.json) is stored as `Listed` + `review_count`. `facts_correct` uses the config's `Y` / `N` / `Partly`. `internal_fix` is empty for F22, C01, C09, C13 exactly as in checks.json (the Excel shows `-`).

## Status flow

```
new -> collecting -> in_review -> approved -> sent
```

Enforced twice: `canTransition()` in `src/types/audit.ts` and the `audits_guard_status` trigger reading `audit_status_transitions`. A unit test keeps the two identical. Public endpoints cannot change status. Set `app.actor` (done by `transitionStatus`) to record who changed it.

## Migrations

- `npm run db:migrate` applies `migrations/NNNN_name.sql` files in order. `npm run db:migrate:status` lists them.
- Each file runs in one transaction together with its `schema_migrations` row.
- A transaction-scoped advisory lock serialises concurrent runs (safe through the Neon pooler).
- Checksums (CRLF normalised) stop the run if an applied file was edited, or if the database has a migration the code does not know.
- Never edit an applied migration. Add a new file. Never put `DROP TABLE`, `TRUNCATE` or `DELETE FROM` in a migration without explicit approval and a backup; a test scans for these.

## Migration 0002: instant report and Sheet sync (not yet applied to production)

Additive only (`ADD COLUMN` with defaults, new `CHECK`s and indexes); no existing column, constraint or row changes. Frozen 2026-12-17, sha256 `2fb64a771e6fe154097ddfe890f363d9d961c56f55353c0a9e9824ac890113b0`.

| Column | Purpose |
|---|---|
| `leads.submitted_company`, `qualifiers`, `consent_client_at` | Live form fields (company typed, optional qualifiers, browser consent time) |
| `leads.sheet_sync_status`, `sheet_synced_at`, `sheet_last_error` | Google Sheet mirror state: `not_configured`, `pending`, `synced`, `failed` |
| `reports.kind` | `instant_preview` (automatic) or `reviewed` (default, future phase) |
| `reports.preview_status` | `pending`, `ready`, `failed`, `expired` (purged: snapshot removed) |
| `reports.generated_at`, `expires_at` | When the preview was built; when it stops being readable (at most 30 days) |

`reports.report_url_token_hash` for an instant preview is `sha256("report-token:v1:" + token)`; status tokens use `token:v1:`.

Order: apply 0002, then deploy the code that uses it at once. Old code reports `/readyz` 503 once 0002 is applied (unknown migration) but keeps accepting submissions; new code without 0002 cannot insert submissions.

## Catalogue versioning

See README section 9. Changing checks.json: edit the file, change its `version`, run `npm run db:seed`. New audits use the version bundled with the running code; existing audits keep theirs. The old version's rows stay (foreign keys protect them).

## Neon notes

- Use the **pooled** URL for the API (`DATABASE_URL`) and the **direct** URL for migrations (`MIGRATION_DATABASE_URL`).
- TLS is always verified (`rejectUnauthorized: true`); `sslmode` in the URL is honoured and then handled by an explicit `ssl` setting.
- Pool size defaults to 5 (`DB_POOL_MAX`), statement timeout 15 s.
- Backups: Neon keeps point-in-time history (retention depends on plan). Create a branch before risky migrations.

## Migration 0004: growth reports (not yet applied to production)

Additive only. Adds `audits.website_profile`, `rivals.website`, `rivals.address`, `rivals.primary_type` and the table `growth_reports` (one row per generated version: status, scores, check counts, findings, competitors, opportunities, action plan, PDF bytes, PDF status and attempts, last error).

`reports` could not be reused: it holds one row per audit and kind and is overwritten in place, so it keeps no history, no retry state and no file. The PDF is stored in PostgreSQL because the Render disk is temporary.

Order: apply 0004, then deploy the code at once. New code without 0004 cannot store competitors, so Google collection jobs fail and retry until it is applied.

Retention: the report content and PDF are removed when the instant report expires (`REPORT_TTL_DAYS`). Scores and version history stay. Audits with a reviewed report keep everything.

## Migration 0005: audit runs (not yet applied to production)

Additive. An audit can now exist before its lead, and a business can have no website.

| Change | Purpose |
|---|---|
| `leads.website`, `audits.website`, `audits.lead_id` nullable | `audits_form_is_complete` keeps lead and website required for the original form (`flow = 'form'`) |
| `audits.flow`, `run_token_hash`, `submitted_name`, `submitted_city`, `keywords`, `scan_center`, `area_miles`, `service_area_business`, `gbp_maps_url`, `unlocked_at` | What the visitor picked; only the hash of the run token is stored |
| `rivals.location` | Rival position on the map |
| `grid_points` | One row per grid point and keyword: position, rank (21 = not in the first 20), top 3 |
| `grid_scans` | One row per keyword grid sent to Google, counted by `GRID_DAILY_SCAN_CAP`; survives a purge |

Order: apply 0005, then deploy the code at once. New code without 0005 cannot collect any audit.

Retention: a run that expires (24 hours) before anyone leaves contact details is deleted with everything collected for it. An unlocked run follows `REPORT_TTL_DAYS`.
