# Instant website report (preview)

Branch `feat/instant-website-report`. V1 user experience: within about a minute of submission
the lead sees an **instant SEO audit preview**, always labelled **Provisional** because many
checks need a person to verify them. A reviewed full audit is a future phase; nothing in the
preview promises one.

Infrastructure is unchanged: the existing Render web service (API + embedded worker) and the
existing Neon database. Neon is the source of truth; the Google Sheet is a secondary mirror.

## Flow

```
POST /api/v1/audits (live form fields, consent required)
  -> one transaction: lead + audit + pending report row (hashed report token, expires_at <= 30 days)
     + jobs: audit.website (priority 10, 2 attempts), lead.sheet_sync (if LEAD_SHEET_WEBHOOK_URL), audit.collect
  -> 201 { auditId, statusToken, reportToken, thankYou }
browser -> /hvac/free-seo-audit/report/#<reportToken>          (token in the #fragment, never sent to a server)
  -> GET /api/v1/reports/current  with  Authorization: Bearer <reportToken>
     pending (+ retryAfterSeconds / Retry-After: 3, 5, 10, then 15 s) | ready | failed
worker audit.website: robots.txt -> crawl (safeFetch, site origins only) || PageSpeed
                      -> measure -> scoreAudit -> check_results + snapshot (one transaction)
worker lead.sheet_sync: POST to the Apps Script, read the answer, leads.sheet_sync_status
API process, hourly: purge expired previews (snapshot -> NULL, preview_status 'expired', 410)
```

## What "Found" and "Catch" mean

Unchanged from the build brief (section 8, `checks.json`, Milestone 1 engine, no new weights):

- **Found** (29 checks): can homeowners find you: Google profile, reviews, website pages, map rank, technical health, organic, AI search.
- **Catch** (16 checks): do you turn visits and calls into booked jobs: phone, booking and forms, conversion and trust, lead handling.
- `score = round(sum(earned) / sum(assessed) x 100)` over the checks actually measured. Not checked items are left out, never counted as a fail. Grade: 80+ Strong, 60+ Fair, 40+ Weak, else Critical.

## Catalogue checks measured automatically

Absence rule: checks the catalogue marks `crawler+reviewer` are scored **only from positive
evidence**. Not finding something in a few pages of static HTML is not proof it is missing, so
those checks stay **Not checked** (for a reviewer), never Fail. Crawler-only checks may fail on
static HTML.

| Check | Collected by | Measured from | Scored as |
|---|---|---|---|
| F13 Page titles and descriptions | crawler | Share of crawled pages with both, as a **fraction** 0..1 | Pass >= 0.9, Partial 0.6-0.89, Fail < 0.6 |
| F14 Clear page headings | crawler+reviewer | Homepage H1, contains an HVAC term | Pass / Partial (generic); no H1 = Not checked |
| F21 Website speed on mobile | api | PageSpeed Insights mobile performance | Pass >= 90, Partial 50-89, Fail < 50 |
| F22 Phone-friendly and secure | crawler | HTTPS + `width=device-width` viewport | Interim until the owner settles the rule: both = Pass, neither = Fail, exactly one issue = Not checked |
| F24 Schema | crawler | JSON-LD / microdata types | Pass business type + Service, Partial some, Fail none; Not checked when the site is JavaScript-rendered |
| F25 Broken links | crawler | Internal links checked (max 40, robots.txt allowed) | Only when every link was checked, or 6+ broken |
| C01 Tap-to-call | crawler | `tel:` links in header/nav on every page | Pass every page, Partial elsewhere only, Fail none |
| C05 Online booking | crawler+reviewer | Known booking widgets; lead form | Pass widget, Partial form only; nothing found = Not checked |
| C06 Quote form length | crawler+reviewer | Shortest lead form's visible fields | 1-5 Pass, 6-8 Partial, 9+ Fail; no form found = Not checked |
| C07 Chat or text | crawler+reviewer | Known chat widgets, `sms:` links | Pass chat + SMS, Partial one; nothing found = Not checked |
| C09 Call and Book buttons | crawler+reviewer | tel link + book/schedule CTA per page | Pass every page, Partial some; nothing found = Not checked |
| C10 Trust signals | crawler+reviewer | Licence, insurance, review count/rating, guarantee wording | Pass all 4, Partial some; nothing found = Not checked |
| C11 Area, pricing, financing | crawler+reviewer | Service-area, free-estimate/pricing, financing wording | Pass all 3, Partial some; nothing found = Not checked |
| C13 Emergency message | crawler+reviewer | 24/7, after-hours, emergency-service wording; "call us" | Pass, Partial ("call us"); nothing found = Not checked |

Text checks read **visible text only**: script (including JSON-LD), style, noscript, template
and svg content is excluded. Patterns are deliberately narrow (`TRUST_PATTERNS`, `C11_PATTERNS`,
`C13_PATTERNS` in `checks.ts`): a "Reviews" menu link, a coupon price or "we reply within 24
hours" is not evidence. Reviewers can override any result, and `audit.website` never overwrites a
result with source reviewer, owner or ai_run.

Everything else (Google profile, reviews and rivals, map rank, AI search, owner questions,
service/city page coverage, C12) is Not checked in the preview. Pages with under 200 characters
of visible text in their HTML leave all content checks Not checked, with a plain notice.

## Unscored technical findings

Status, HTTPS, redirect, titles, descriptions, duplicate titles, canonical, H1 count, heading
order, image alt text, noindex, robots.txt, XML sitemap, Open Graph, JSON-LD validity, viewport,
language, mixed content, HTML size, compression (Not tested), Cache-Control, security headers,
favicon, internal links. Shown in their own section, without internal IDs; they do not change
Found or Catch.

## Public snapshot (what the lead sees)

`provisional: true` and `provisionalLabel: "Provisional"` on every preview. No business name (no
Google Places data and no lead-typed company), no contact details, no check IDs (F##, C##, T##),
points, rule text or coverage. `attributions[]` credits Google PageSpeed Insights whenever the
speed score is shown. Preview-only wording replaces the reviewed-report texts that promise things
the preview does not do (a walkthrough, a rival comparison, "our team" follow-up).

## Safety

- **Site only.** Every request is limited to the submitted site's origins (http/https, with and
  without `www.`), enforced inside `safeFetch` (`allowedOrigins`, checked on every redirect) and
  again on the final URL. A redirect to another domain is never crawled or scored.
- **robots.txt first**, RFC 9309 subset: our product token (`Rytsense-HVAC-Audit`) group, else
  `*`; longest match wins, Allow wins ties, `*` and `$` supported. 4xx = no rules; 5xx, 429 or
  unreachable (after one retry) = disallow all. Disallowed pages and links are skipped (F25 then
  stays Not checked).
- All fetches use `safeFetch`: public IPv4 only, each redirect re-validated, HTTPS->HTTP refused,
  10 s per request, 45 s per crawl, 2 MB per page, 8 pages, 40 link checks. No JavaScript is run
  and nothing is bypassed (401/403/429/503 = blocked).
- **Report token**: 256-bit random; stored only as `sha256("report-token:v1:" + token)` (status
  tokens use a different prefix). Sent only as `Authorization: Bearer`; never in a path or query
  string. Request logs mask any token-shaped path segment and never log headers.
  401 missing/malformed, 404 unknown, 410 expired or purged; `Cache-Control: no-store`,
  `X-Robots-Tag: noindex`, `Referrer-Policy: no-referrer`.
- **Token recovery**: replaying `POST /api/v1/audits` with the same `Idempotency-Key` and the same
  body returns new status and report tokens (the old ones stop working). A duplicate *without*
  the key returns no tokens.
- **Failure** comes from the job, never from elapsed time: `failed` when the preview was marked
  failed (last attempt or permanent error) or its `audit.website` job is failed/cancelled (this
  includes a crashed worker's job given up by the stale-lock sweep).
- **Polling** has its own per-IP limiter (`RATE_LIMIT_REPORT_MAX`, default 300 / 15 min), separate
  from the shared `/api/v1` budget (100 / 15 min) and the submit limit (5 / 15 min). A page
  following the backoff makes about 75 requests in 15 minutes.
- **Retention**: previews expire after `REPORT_TTL_DAYS` (default and maximum 30). An hourly purge
  in the API process sets `snapshot = NULL` and `preview_status = 'expired'`.

## Google Sheet mirror

`lead.sheet_sync` runs after the Neon commit; a Sheet failure never affects the submission. It
retries timeouts, 5xx and 429 (6 attempts) and records `failed` with the reason otherwise.
Retries are duplicate-safe **only after** `docs/apps-script/hvacAuditDedupe.gs` is installed in the
shared Apps Script (manual step): it answers `{"result":"duplicate"}` for an auditId already in
the sheet, which the API counts as synced. The website must stop posting the audit form to the
Apps Script directly once it uses this API, or every lead appears twice.

## Environment

| Variable | Required | Purpose |
|---|---|---|
| `PAGESPEED_API_KEY` | No | F21. Without it Google's keyless quota is used; on failure F21 is Not checked |
| `LEAD_SHEET_WEBHOOK_URL` | No | `https://script.google.com/macros/s/<id>/exec`; empty = no Sheet mirror (`not_configured`) |
| `REPORT_TTL_DAYS` | No | Default 30, maximum 30 |
| `RATE_LIMIT_REPORT_MAX` | No | Report polls per IP per window, default 300 |

## Migration 0002 (frozen)

`migrations/0002_instant_report_and_sheet_sync.sql`, additive only. Frozen 2026-12-17:
sha256 `2fb64a771e6fe154097ddfe890f363d9d961c56f55353c0a9e9824ac890113b0`. Do not edit it after it
has been applied anywhere; the migrator refuses a changed applied file.

## Deploy order (not done; needs owner approval)

1. Neon: create a branch of production, run `npm run db:migrate` against it, check `/readyz` on a
   preview service pointed at it.
2. Install `hvacAuditDedupe.gs` in the Apps Script (new version of the same deployment) before
   setting `LEAD_SHEET_WEBHOOK_URL`.
3. Production: `npm run db:migrate` with `MIGRATION_DATABASE_URL`, then **deploy immediately**.
   Between the two steps the old code's `/readyz` is 503 (it does not know 0002) while submissions
   keep working; deploying the code before the migration would make every submission fail.
4. Check `GET /readyz` returns 200.
5. Only then point the website at the API, and remove the website's direct Apps Script post for
   the audit form.
