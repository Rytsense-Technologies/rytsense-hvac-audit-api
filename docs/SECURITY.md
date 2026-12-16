# Security

This is a public lead-capture endpoint. Controls in place in Milestone 2:

| Area | Control | Where |
|---|---|---|
| Transport | HTTPS on Render; HSTS via Helmet; verified TLS to Neon (`rejectUnauthorized: true`) | `render.yaml`, `src/db/pool.ts` |
| Headers | Helmet defaults (CSP, nosniff, frameguard, HSTS, no `X-Powered-By`) | `src/app.ts` |
| CORS | Exact allowlist from `FRONTEND_ORIGINS`; other origins get 403 and no CORS headers; production requires https origins; no wildcard, no credentials | `src/middleware/cors.ts`, `src/config/env.ts` |
| Abuse | Per-IP limits: 5 submissions and 100 API calls per 15 minutes (configurable); `TRUST_PROXY=1` on Render so the real IP is used | `src/middleware/rate-limit.ts` |
| Input | JSON only, 10 KB limit, strict Zod schema (unknown fields rejected), URL normalisation that blocks IPs/localhost/credentials (protects the future crawler from SSRF), control characters rejected | `src/validators` |
| SQL | Parameterised queries everywhere; no string-built SQL with user input | `src/repositories`, `src/jobs/queue.ts` |
| Data integrity | Constraints, FKs, status trigger, transactions for every multi-table write | `migrations/0001_initial_schema.sql` |
| Secrets | Only in environment variables; `.env` git-ignored; startup validation names problems without printing values; no fake credentials anywhere | `src/config/env.ts`, `.gitignore` |
| Logging | Structured JSON; no request bodies, no IPs, no query strings; keys like email/phone/name/token/authorization/DATABASE_URL redacted; postgres URLs scrubbed from messages | `src/utils/logger.ts`, `src/middleware/request-logger.ts` |
| Errors | Central handler; generic 500 in production (no stack, no internal message); every error has a request id | `src/middleware/error-handler.ts` |
| Tokens | 256-bit random status tokens; only SHA-256 hashes stored; constant-time compare; wrong token and unknown id are indistinguishable | `src/utils/crypto.ts`, `src/services/audit.service.ts` |
| Privacy | Status endpoint returns no personal data; no public status changes | `src/controllers/audit.controller.ts` |

## Consent (TCPA)

- The consent box is required; the database refuses a lead without consent.
- The stored wording is the server's copy (`src/config/content.ts`), with a version id, timestamp, IP and user agent as proof.
- The wording covers **email and calls only**. Nothing may send text messages on this consent. `CONSENT_CHANNELS` records that for later milestones.
- The brief's C04 live test call needs separate written permission and must not be recorded; that is out of scope here.
- If the landing page wording changes, update `CONSENT_TEXT` and bump `CONSENT_VERSION` in the same release; a test compares the stored wording with the reference page.

## Operating rules

- Never commit `.env` or paste connection strings into code, tickets or chat.
- Never put API keys in the website (frontend). Only the backend holds secrets.
- Rotate the Neon password from the Neon console if it is ever exposed, then update Render.
- Run integration tests only against disposable databases (enforced by name guard).

## Known gaps / next steps

- In-memory rate limiting is per instance. Before running more than one instance, move to a shared store (a PostgreSQL table or Redis).
- No bot challenge (e.g. Turnstile or reCAPTCHA) yet. If spam appears, add one; it needs a frontend change.
- No authenticated internal endpoints yet; reviewer login is Milestone 4.
- Data retention and deletion policy for leads is not defined; marketing/legal to decide.
