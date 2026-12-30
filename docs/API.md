# API reference

Base URL: local `http://localhost:4311`; production to be decided at deployment (Render URL or a custom domain such as `api.rytsensetech.com`).

Interactive OpenAPI documentation (Swagger UI) is available at `/api-docs` (for example `http://localhost:4311/api-docs`), and the generated OpenAPI 3.0 JSON specification is served at `/api-docs.json`.

All responses are JSON. Success: `{ "success": true, "message": "...", "data": { ... } }`. Error: `{ "success": false, "message": "...", "errors"?: [{ "field", "message" }], "requestId": "..." }`. Every response carries an `X-Request-Id` header; quote it when reporting a problem.

## GET /healthz

The process is running. No database call. `200 { success: true, message: "OK", data: { status: "ok", uptimeSeconds } }`.

## GET /readyz

`200` when the database answers, every migration is applied and the bundled catalogue version is seeded. Otherwise `503` with which check failed:

```json
{ "success": false, "message": "Not ready.", "data": { "checks": { "database": "ok", "migrations": "ok", "catalogue": "failed" } } }
```

## POST /api/v1/audits

Landing page form submission. Headers: `Content-Type: application/json` (required, else 415). `Idempotency-Key: <8-200 chars of A-Z a-z 0-9 - _ : .>` (optional; send a new UUID per form submission and reuse it on retries).

### Body (field names exactly as on the landing page)

| Field | Step | Rules |
|---|---|---|
| `gbp_link` | 1 | Required unless `no_gbp` is true; must be empty when `no_gbp` is true. Google Maps / Business Profile link: `google.<tld>/maps...` (www. or maps. allowed), `maps.app.goo.gl/...`, `goo.gl/maps...`, `g.page/...`, `share.google/...`. Scheme optional |
| `no_gbp` | 1 | Checkbox: `true`/`false`, or `"on"`/`"true"`/`"false"`. Default false |
| `website` | 1 | Required. Domain with alphabetic TLD, scheme optional (`yourcompany.com`). No IPs, localhost or credentials. Stored as `https://yourcompany.com/` |
| `name` | 2 | Required, 1-200 characters, must contain a letter |
| `email` | 2 | Required, valid address, max 254 |
| `phone` | 2 | Required, US number (10 digits, or 11 starting with 1; any common formatting) |
| `consent` | 2 | Must be `true` (or `"on"`). Covers email and calls only |
| `source` | hidden | Optional; if sent must be `"free audit"` |
| `company` | hidden | Optional; must be empty. The business name comes from Google later |

Any other field is rejected. The stored consent wording is the server's copy: "I agree Rytsense may email and call me about my audit. See our privacy policy."

### Responses

| Status | When | Body `data` |
|---|---|---|
| 201 | Audit created | `auditId`, `status: "new"`, `duplicate: false`, `statusToken`, `reportToken`, `thankYou { heading, message }` |
| 200 | Replay with the same Idempotency-Key and body | Same `auditId`, `duplicate: true`, **new** `statusToken` and `reportToken` (the earlier ones stop working) |
| 200 | Identical submission without a key inside the duplicate window | Same `auditId`, `duplicate: true`, no tokens |
| 400 | Validation failed / malformed JSON / bad Idempotency-Key | `errors[]` with `field` and `message` |
| 403 | `Origin` not in the allowlist | |
| 409 | Idempotency-Key reused with a different body | |
| 413 | Body over 10 KB | |
| 415 | Not `application/json` | |
| 429 | Rate limit (default 5 submissions / 15 min / IP; 100 API calls / 15 min / IP; report polls have their own 300 / 15 min) | `RateLimit`, `RateLimit-Policy` headers |
| 503 | Catalogue not seeded / database unavailable | |

Show `data.thankYou.heading` and `data.thankYou.message` on success (200 or 201). Never show a delivery time.

### Validation messages

| Field | Message |
|---|---|
| gbp_link | Please add your Google Business Profile link, or tick "I don't have a Google Business Profile yet". / Please paste a Google Maps or Google Business Profile share link. / Leave the Google Business Profile link empty when "I don't have a Google Business Profile yet" is ticked. |
| website | Please add your website. / Please enter a valid website address, like yourcompany.com. |
| name | Please enter your full name. / Please enter your full name using letters. |
| email | Please enter your email address. / Please enter a valid email address. |
| phone | Please enter your phone number. / Please enter a valid US phone number. |
| consent | Please tick the consent box so we can email and call you about your audit. |

### Browser example (for wiring the landing page later)

```js
const res = await fetch('https://<api-host>/api/v1/audits', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
  body: JSON.stringify({ gbp_link, no_gbp, website, name, email, phone, consent }),
});
const json = await res.json();
if (json.success) showThankYou(json.data.thankYou); else showErrors(json.errors);
```

## GET /api/v1/audits/:id/status

Header `Authorization: Bearer <statusToken>` (the token from the 201 response).

| Status | When |
|---|---|
| 200 | `data: { auditId, status, submittedAt, statusChangedAt }`, `Cache-Control: no-store` |
| 400 | `:id` is not a UUID |
| 401 | Missing or malformed token |
| 404 | Unknown audit or wrong token (identical responses, so ids cannot be probed) |

Never returns lead details, check results, scores or internal notes. There is no public endpoint that changes status.

## Live landing page fields (Dec 2026)

`POST /api/v1/audits` also accepts these optional fields from rytsensetech.com/hvac/free-seo-audit/:
`company` (max 200, stored as `leads.submitted_company`), `business_type`, `monthly_calls`, `start_with`, `software` (max 200 each, stored in `leads.qualifiers`), `consent_version` (must equal `hvac-audit-v1-2026-12-17`, else 400 "This page is out of date"), `consent_at` (ISO UTC time of the tick, within -2/+1 days). `consent` is still required. The stored consent wording is the server copy: "I agree that Rytsense may contact me by email and phone about my free HVAC audit request."

A 201 response also returns `reportToken`. The website keeps it in the page URL **#fragment** (for example `/hvac/free-seo-audit/report/#<reportToken>`), which browsers never send to a server. Never put it in a path or query string.

## GET /api/v1/reports/current

Public instant preview report. Header `Authorization: Bearer <reportToken>` (256-bit; only its hash is stored, with a prefix different from status tokens). Own per-IP limit `RATE_LIMIT_REPORT_MAX` (default 300 / 15 min).

| Status | `data` |
|---|---|
| 200 | `{ status: "pending", retryAfterSeconds }` (also header `Retry-After`: 3 s for the first 20 s, then 5 s to 1 min, 10 s to 3 min, then 15 s), `{ status: "failed" }`, or `{ status: "ready", report, growth? }` |
| 401 | Missing or malformed token (`WWW-Authenticate: Bearer`) |
| 404 | Unknown token |
| 410 | `report_expired`: past `expires_at` (`REPORT_TTL_DAYS`, default and max 30) or purged |
| 429 | Too many polls from this IP |

`failed` means the website job used all its attempts, hit a permanent error, or was given up after a worker crash; it is never decided by elapsed time alone.

`report` never contains contact details, a business name, check IDs (F##, C##, T##), points, rule text or coverage. Shape: `version, kind, provisional (always true), provisionalLabel ("Provisional"), generatedAt, expiresAt, business { website }, scores { found, catch: { score, grade, checked, total } }, preliminaryNote, strengths[], topFixes[], nextFixes[], areas[{ name, score, result, finding, items[] }], technical[{ category, name, status, finding, impact, fix, evidence, tested }], notices[], attributions[], footer`. Each item: `name, score, status, label, found, todo { text, linkPhrase, linkUrl }, effort, impact, tested`. Show `provisionalLabel` prominently and every `attributions[]` line. See docs/INSTANT-REPORT.md.

`growth` is the HVAC Growth Audit Report (docs/GROWTH-REPORT.md). It is optional and additive: `{ status: "preparing" }`, or `{ status: "ready", pdfReady, bookingUrl, report }` with `report { generatedAt, business, scores { overall, localSearch, website }, findings[], competitors, opportunities[], actionPlan[], notices[] }`. Each score is `{ score|null, status, completed, notChecked, applicable, limitedData }`. `report.business.name` is Google's public name or the website host, never the name typed in the form.

## GET /api/v1/reports/pdf

Same Bearer token. Returns the growth report PDF as an attachment; 409 `report_pending` while it is being prepared. Audits without a growth report still get the earlier PDF layout.

## Admin: growth report

Header `Authorization: Bearer <ADMIN_API_KEY>`.

| Request | Answer |
|---|---|
| `POST /api/v1/admin/audits/:id/growth-report` | 202. Queues a new version from stored evidence. `queued: false` when one is already queued |
| `GET /api/v1/admin/audits/:id/growth-reports` | 200. Version history: status, PDF status and attempts, scores, check counts, last error |

## Audit page: business search (POST /api/v1/places/*)

For `/hvac/free-hvac-audit/`. JSON bodies, unknown fields rejected, `RATE_LIMIT_PLACES_MAX` per IP per minute (default 30). Without `GOOGLE_PLACES_API_KEY` every route answers `503`. A Google outage is also `503`; nothing found is `404` (lists come back empty instead). Results are cached in memory for 24 hours, except suggestions.

| Route | Body | `data` |
|---|---|---|
| `/places/suggest` | `{ q, session? }` | `{ items: [{ placeId, name, address, serviceArea }] }` |
| `/places/search` | `{ q }` | same |
| `/places/link` | `{ url }` (Google Maps or Business Profile link) | `{ place }` |
| `/places/details` | `{ place_id, session? }` | `{ place }` |
| `/places/area` | `{ q }` | `{ address, location: { lat, lng } }` |

`place`: `{ placeId, name, address, city, rating, reviewCount, category, website, phone, hours, location, serviceArea, mapsUrl, closed: 'permanent' | 'temporary' | null, hvac }`. Missing values are `null`. In suggestions `serviceArea` means Google returned no address line (Autocomplete has no such flag). Send the same `session` with every suggestion and the details call that ends it.

## Audit page: audit runs

The audit runs first and the contact form comes last. All responses are `no-store`.

### POST /api/v1/audit-runs

`{ place_id?, gbp_link?, business_name?, city?, website?, keywords: [1 to 3, up to 60 characters], center?: { lat, lng }, area_miles: 1 to 20 in steps of 0.5 }`. Needs `place_id` or `business_name`. Optional `Idempotency-Key`: the same key and body returns the same audit with a new token (the old one stops working); the same key with another body is `409`. Limit `RATE_LIMIT_RUN_MAX` (default 5 per window).

`201 { runToken }`. `404` unknown business, `422` permanently closed, `503` Google could not be read. No lead is stored. An audit nobody unlocks is deleted after 24 hours.

### GET /api/v1/audit-runs/current

`Authorization: Bearer <runToken>`. `data`: `{ state: 'running' | 'ready' | 'unlocked' | 'failed', steps: [{ key, state: 'waiting' | 'running' | 'done' | 'skipped' }], counts: { checks, spots, assistants, fixes }, retryAfterSeconds }`. Steps: `listing`, `grid`, `rivals`, `website`, `ai`, `scoring`. No scores. `404` unknown token, `410` expired.

### POST /api/v1/audit-runs/unlock

`Authorization: Bearer <runToken>`. `{ name, email, phone, consent: true, consent_version: 'hvac-audit-v2-2026-12-30', consent_at, company?, after_hours?: 'voicemail' | 'answering_service' | 'on_call' | 'ai_receptionist', reply_speed?: '5m' | '1h' | 'same_day' | 'next_day' }`. The phone must be a US number.

`200 { reportToken }`. Saves the lead with the server's copy of the consent wording, scores the two answers (after-hours calls, reply speed), and queues the Sheet mirror and the growth report. A repeat returns a new report token and no second lead. `409` while the audit is running or if it failed.

### GET /api/v1/reports/current: `data.local`

Present for audit runs once the report is ready. Shape: `PublicLocalReport` in `src/services/local-report.service.ts`. Anything not measured is `null` or left out. `rank` 21 means "not in the first 20 results".

### Grid settings

| Setting | Default | Meaning |
|---|---|---|
| `GRID_KEYWORDS` | 1 | Keywords scanned per audit (0 to 3), 49 Google searches each |
| `GRID_DAILY_SCAN_CAP` | 20 | Keyword grids per rolling 24 hours, all visitors; 0 = no new grids |

The same business, keyword, center and area within 24 hours reuses the stored grid without a search. When the cap is reached the audit still finishes; the Maps checks stay Not checked.
