# 03 – Neon Database Migration (`hvac_audit`)

> [!CAUTION]
> - **Never** run migrations or tests against the production database.
> - **Never** assume `db:migrate` + `db:seed` alone is a migration—that creates empty tables and loses customer leads, audits, and reports.
> - **Always** keep the old Neon project intact and read-only/standby until post-migration verification passes.

---

## 1. Existing Database Architecture

- **Provider:** Neon (PostgreSQL 15+).
- **Database Name:** `hvac_audit` (per migration scope; verify exact DB name in current Neon console).
- **Extensions:** None required beyond PostgreSQL 13+ built-in `gen_random_uuid()` (`pgcrypto` not required).
- **Connection Pooling:**
  - `DATABASE_URL`: Neon **pooled** (`-pooler`) connection string for runtime API & worker (`DB_POOL_MAX=5`).
  - `MIGRATION_DATABASE_URL`: Neon **direct** (non-pooled) connection string for `db:migrate` and `db:seed` (falls back to `DATABASE_URL`; migrator uses transaction-scoped `pg_advisory_xact_lock` so it is safe on PgBouncer too).
  - TLS: `src/db/pool.ts` strips `sslmode` query params and enforces `ssl: { rejectUnauthorized: true }` when `NODE_ENV=production` or `DATABASE_SSL=require`.

### Tables, Foreign Keys, Triggers, and Sequences

1. **`schema_migrations`**: Migration tracking (`version`, `name`, `checksum`, `applied_at`).
2. **`catalogue_versions`**: Scoring catalogue versions (`version` PK, `source_sha256`, weights = 100).
3. **`check_catalogue`**: 45 checks per version (`PK (version, id)`, FK -> `catalogue_versions`).
4. **`leads`**: Submitted leads (`id` UUID PK, `phone_e164`, TCPA consent proof, `crm_sync_status`, `sheet_sync_status`). Trigger: `leads_set_updated_at`.
5. **`audit_statuses` & `audit_status_transitions`**: Lookup tables enforcing `new -> collecting -> in_review -> approved -> sent`.
6. **`audits`**: Audit records (`id` UUID PK, FK -> `leads(id) ON DELETE RESTRICT`, FK -> `catalogue_versions(version)`, GBP fields, `collection_diagnostics`). Triggers: `audits_guard_status`, `audits_record_status_event`.
7. **`audit_status_events`**: Audit status history (`id BIGINT GENERATED ALWAYS AS IDENTITY` sequence, FK -> `audits(id) ON DELETE CASCADE`).
8. **`rivals`**: Top 3 local competitors (`PK (audit_id, rank)`, FK -> `audits(id) ON DELETE CASCADE`).
9. **`check_results`**: Scored checks (`PK (audit_id, check_id)`, composite FKs -> `audits(id, catalogue_version)` and `check_catalogue(version, id)`).
10. **`ai_answers`** & **`ai_reputation`**: AI visibility & reputation rows (`FK -> audits(id) ON DELETE CASCADE`).
11. **`directory_status`** & **`owner_answers`**: Directory & owner inputs (`FK -> audits(id) ON DELETE CASCADE`).
12. **`reports`**: Instant preview (`kind='instant_preview'`) and reviewed (`kind='reviewed'`) snapshots (`UNIQUE (audit_id, kind)`, `FK -> audits(id) ON DELETE RESTRICT`).
13. **`jobs`**: Background job queue (`id` UUID PK, partial unique index `jobs_active_dedupe_key`).

---

## 2. Actual Migration State (Verified from `migrations/`)

| Migration File | Purpose | Status in Repo |
|---|---|---|
| `0001_initial_schema.sql` | Core tables, triggers, status transitions, jobs | Present |
| `0002_instant_report_and_sheet_sync.sql` | Instant preview columns on `reports` & sheet sync on `leads` | Present |
| `0003_separate_reviewed_reports_and_gbp_profile.sql` | `UNIQUE (audit_id, kind)` on `reports` & GBP/diagnostics on `audits` | Present |

> [!NOTE]
> Verify which migrations are currently applied in the **existing** production Neon DB before dump:
> ```powershell
> $env:MIGRATION_DATABASE_URL = Read-Host 'OLD Neon direct URL'
> npm run db:migrate:status
> ```

---

## 3. Step-by-Step Neon Migration Procedure

### Step 1: Create New Neon Account, Project, and Database
1. Sign up / log in to the **new** Neon account.
2. Create a new Project (e.g., `rytsense-hvac-audit`), select PostgreSQL **15 or 16** and region **US East (Ohio) `us-east-2`** or **US West (Oregon) `us-west-2`** (Oregon matches `render.yaml` `region: oregon` for lowest latency).
3. Create database **`hvac_audit`** (or use the default if named `hvac_audit`) and note:
   - **Pooled** connection string (`-pooler...sslmode=require`) -> `DATABASE_URL`
   - **Direct** connection string (`...sslmode=require`) -> `MIGRATION_DATABASE_URL`
4. Verify the default role (`neondb_owner` or dedicated app role) has `CREATE`, `USAGE`, `SELECT`, `INSERT`, `UPDATE`, `DELETE` on `public` schema, and `USAGE`/`SELECT` on sequences (`audit_status_events_id_seq`).

### Step 2: Backup Existing Production Database
1. In the **old** Neon Console, create a **Restore Branch** from `main` at `"now"` (safety snapshot).
2. Ensure PostgreSQL 15+ client tools (`pg_dump`, `pg_restore`, `psql`) are installed locally (`pg_dump --version`).
3. Take a full custom-format backup AND a plain SQL backup using the **old** direct URL:
   ```powershell
   $OLD_DIRECT = Read-Host 'OLD Neon direct connection string'
   pg_dump "$OLD_DIRECT" --format=custom --no-owner --no-acl --file="hvac_audit_prod_backup.dump"
   pg_dump "$OLD_DIRECT" --format=plain  --no-owner --no-acl --file="hvac_audit_prod_backup.sql"
   ```

### Step 3: Restore Schema, Data, Sequences, and Migration History to New Neon
1. Restore into the **new** Neon direct URL (this transfers all tables, data, indexes, constraints, triggers, sequences, and `schema_migrations`):
   ```powershell
   $NEW_DIRECT = Read-Host 'NEW Neon direct connection string'
   pg_restore --dbname="$NEW_DIRECT" --no-owner --no-acl --clean --if-exists "hvac_audit_prod_backup.dump"
   ```
   *(If `hvac_audit` is brand new/empty, omit `--clean --if-exists` or ignore harmless "does not exist" notices.)*
2. If any pending migrations exist in the repo that were not yet in the old DB, run them now against the **new** DB:
   ```powershell
   $env:NODE_ENV = 'production'
   $env:DATABASE_URL = $NEW_DIRECT
   $env:MIGRATION_DATABASE_URL = $NEW_DIRECT
   npm run db:migrate:status
   npm run db:migrate
   npm run db:seed
   ```

### Step 4: Verify Data Integrity
Run row-count and sequence checks comparing **OLD** vs **NEW**:
```sql
SELECT 'leads' AS tbl, count(*) FROM leads
UNION ALL SELECT 'audits', count(*) FROM audits
UNION ALL SELECT 'reports', count(*) FROM reports
UNION ALL SELECT 'check_results', count(*) FROM check_results
UNION ALL SELECT 'rivals', count(*) FROM rivals
UNION ALL SELECT 'ai_answers', count(*) FROM ai_answers
UNION ALL SELECT 'jobs', count(*) FROM jobs
UNION ALL SELECT 'schema_migrations', count(*) FROM schema_migrations;
```
Also verify:
- `SELECT version, name, checksum FROM schema_migrations ORDER BY version;` matches between old and new.
- `SELECT pg_get_serial_sequence('audit_status_events', 'id');` and `SELECT max(id) FROM audit_status_events;` match.

### Step 5: Test Against New Database & Cutover
1. Point a **staging/local** backend (or new Render service before DNS cutover) to the **new** Neon `DATABASE_URL` and check `GET /readyz` (`200 OK`).
2. Freeze writes briefly or accept minimal delta during cutover: if any new leads arrived on the old DB between backup and Render cutover, re-sync or run the backup/restore right before switching Render `DATABASE_URL`.
3. **Retain the old Neon project** untouched for at least 14–30 days as an instant rollback target.
4. Clear shell variables immediately: `Remove-Item Env:DATABASE_URL, Env:MIGRATION_DATABASE_URL, Env:NODE_ENV -ErrorAction SilentlyContinue`.
