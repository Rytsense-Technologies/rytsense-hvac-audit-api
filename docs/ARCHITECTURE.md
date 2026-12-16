# Architecture

## Deployment shape

```
Browser on rytsensetech.com (static Next.js export, GoDaddy cPanel; unchanged)
   |  fetch(): HTTPS, JSON, Origin checked against FRONTEND_ORIGINS
   v
Render Web Service "rytsense-hvac-audit-api"  ->  Neon PostgreSQL "rytsense-hvac-audit"
                                                   ^
Render Background Worker (Milestone 3)  -----------+  claims jobs with FOR UPDATE SKIP LOCKED
```

- The static website stays static. It gains one `fetch()` call to `POST /api/v1/audits` when its form is wired up (outside Milestone 2).
- The API is stateless apart from the in-memory rate limiter, so it can restart at any time.
- Schema changes are a separate, manual step (`npm run db:migrate`), never part of startup.

## Layers

| Layer | Folder | Responsibility |
|---|---|---|
| Routes | `src/routes` | URL to handler wiring, per-route rate limits |
| Controllers | `src/controllers` | Parse headers/params/body, call a service, shape the JSON response |
| Validators | `src/validators` | Zod schemas and normalisers (URLs, phone). No I/O |
| Services | `src/services` | Business rules: transactions, duplicate handling, consent snapshot, status rules, CRM state |
| Repositories | `src/repositories`, `src/jobs/queue.ts` | Parameterised SQL only |
| DB | `src/db` | Pool, transactions, migrator, catalogue seed |
| Milestone 1 | `src/hvac-audit` | Scoring engine and config, verbatim |

Dependencies point downwards only. `createApp()` receives its pool, logger and settings, so tests run the real app against a test database.

## Submission flow (brief section 5, first step)

```
POST /api/v1/audits
  -> CORS allowlist, rate limits, JSON only, 10 KB limit
  -> Zod validation (field names from the landing page; unknown fields rejected)
  -> BEGIN
       pg_advisory_xact_lock(fingerprint)          serialise identical submissions
       Idempotency-Key seen?   -> return original audit (or 409 if body differs)
       same fingerprint < 10m? -> return original audit
       INSERT leads   (consent wording snapshot, source "free audit", crm_sync_status)
       INSERT audits  (status new, catalogue_version, hash of status token)
       INSERT jobs    (audit.collect, queued for Milestone 3)
     COMMIT
  -> 201 { auditId, status: "new", statusToken, thankYou }
```

## Key decisions

| Decision | Why |
|---|---|
| Express + plain SQL (`pg`), no ORM | Small surface, explicit transactions and locks, SQL migrations the user asked for |
| Text + CHECK instead of PG enums | Extending a list is a one-line migration; no enum DDL restrictions |
| Catalogue keyed by `(version, id)` | A new checks.json version never overwrites the old one; audits keep the version they started with |
| Composite FKs on `check_results` | A result can only point to a check in its own audit's catalogue version |
| Status transitions in a table + trigger | The database refuses invalid status changes even from ad hoc SQL; history recorded automatically |
| Transaction-scoped advisory locks | Work through Neon's PgBouncer (transaction pooling), unlike session locks |
| PostgreSQL job queue (no Redis) | One less service to pay for and operate; SKIP LOCKED gives safe concurrency at this volume |
| Tokens stored as hashes | A database leak does not expose status links (same for report links later) |
| `/healthz` (no DB) for Render health checks, `/readyz` for full readiness | A database blip should not cause Render to restart healthy instances |
| Milestone 1 copied verbatim, hash-checked | The scoring engine is complete; any edit is caught by a test |

## Future capabilities and where they plug in

| Capability | Plug-in point |
|---|---|
| Playwright crawler, Places, PageSpeed, DataForSEO (M3) | Job handlers in `src/worker.ts`; write `rivals`, `check_results`; move status to `collecting` / `in_review` |
| Reviewer authentication and review screen (M4) | New authenticated routes; `audits.reviewer` becomes a user reference via migration |
| Report page + PDF with Playwright (M5) | `reports` table (snapshot, token hash, pdf_url); a job type for PDF rendering |
| Email + CRM (M6) | Job types `email.*`, `crm.push_lead`; `CrmClient` interface in `src/services/crm.service.ts` |
| Owner questions (M7) | `owner_answers` table; re-score via Milestone 1 |
