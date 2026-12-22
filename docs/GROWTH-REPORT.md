# HVAC Growth Audit Report

The customer report: a stored, versioned result built from the evidence the audit already collects, shown on the report page and as a PDF.

## Flow

```
POST /api/v1/audits -> jobs audit.website + audit.collect
  each, when it finishes or fails for good -> job report.growth
report.growth: wait for the other collector (about 4 minutes at most)
  -> read competitor websites -> build -> store version -> render and store PDF
GET /api/v1/reports/current -> data.growth      GET /api/v1/reports/pdf -> PDF
```

Code: `src/services/growth/` (`findings`, `competitors`, `opportunities`, `build`, `pdf`, `growth-report.service`), `src/jobs/growth-report.handler.ts`, `src/services/website-audit/profile.ts`.

## Rules

- **Score**: points come only from the existing 45-check engine. Score = earned / assessed points of completed checks. Not Checked earns nothing and costs nothing, and is counted separately. A category with fewer than five completed checks is Not Scored. The overall score also needs at least 12 completed checks, a score in both categories and at least one completed Google Business Profile check (F01-F12); otherwise it is Not Scored and the report says why. The homepage is retried once (15-second limit) after a timeout, network error or HTTP 408/429/5xx.
- **Evidence**: each finding stores check ID, category, status, evidence, source, verification type, time and, when missing, the reason. *Verified* = from Google for this business, the owner or a reviewer. *Automated Observation* = our crawler, a speed test or AI answers.
- **Missing pages** are claimed only when the site's complete sitemap was read.
- **Not checked is not missing**: a robots.txt or sitemap that could not be fetched (time limit, blocked) is reported as not checked, never as missing. Location-page counts are capped at 50 and shown as "50+" at the cap. Review widgets (Trustindex, Birdeye, NiceJob and similar) count as reviews shown; Cloudflare's `/cdn-cgi/` links are not link-checked.
- **Competitors**: always searched as "HVAC contractor" in the prospect's city, whatever the business is called. Up to three open businesses within 50 km, those within 25 km first, never the prospect itself (same domain, same name or same street address); established listings (10 or more reviews) are preferred. Google's Places API has no HVAC category (HVAC companies are usually "General Contractor"), so a result is kept only when its Google category, name or web address shows HVAC work (heating, cooling, air conditioning, HVAC, furnace, heat pump and similar). No competitor is shown rather than an unrelated one. Fewer than two is stated as a limitation.
- **Google category (F02)**: Not Checked unless Google itself reports an HVAC category or a reviewer records it. The API label ("General Contractor") is not the category chosen in the Business Profile, so it is never called wrong and is not printed in the PDF.
- **Service areas (F16)**: taken from structured data (`areaServed`) and from visible "Service areas: ..." lists outside menus and page headers. A list stops at the first item that is not a town name; "City, ST" pairs, state names, regions and codes such as `US-OH` are handled. Two-town lists count only when clean; otherwise three towns are needed. With fewer than two areas F16 is Not Checked.
- **Google Maps rankings are never shown.** No location-based ranking source is connected.
- **Opportunities and actions** are fixed templates that appear only for confirmed findings. No AI writes report text.

## When a source fails

| Failure | Result |
|---|---|
| No `GOOGLE_PLACES_API_KEY`, listing not found, Google down | Google checks Not Checked, competitors unavailable, report still created |
| Competitor logo missing or not PNG/JPEG, site blocked or slow | Letter tile instead of the logo |
| No `GOOGLE_STATIC_MAPS_API_KEY`, or Maps Static API not enabled | No map card; the competitor list and table are unchanged |
| Website blocked or down | Website checks Not Checked, Google part still reported |
| Competitor website unreadable | That competitor is compared on Google data only |
| PageSpeed or AI providers fail | Those checks Not Checked |
| PDF rendering fails | Content is kept; only the PDF is retried, by the job or the next download |

## Versions

The same evidence is never generated twice (`inputs_hash`). New evidence, an approved review or `POST /api/v1/admin/audits/:id/growth-report` creates the next version; earlier ones stay. A review correction of a *numeric* check carries no new measurement, so that check becomes Not Checked.

## Not measured yet

Map and organic rankings (F18 to F20, F26) need a ranking provider such as DataForSEO. Call answering, response times and follow-up need a person. Google does not return the full profile description or attributes, so F04 stays Not Checked.

## Preview sample PDFs (no database or network)

```powershell
npx tsx tests/helpers/sample-growth-report.ts .\sample-reports
```

## PDF design and images

The PDF uses the rytsensetech.com brand: blue `#2748C9`, navy `#0B2559`, page `#F3F6FF`, Plus Jakarta Sans for
headings and DM Sans for text (`assets/fonts`, SIL Open Font License), and the site logo (`assets/rytsense-logo-full.png`).

Before the PDF is drawn, `src/services/growth/pdf-assets.ts` fetches, all optional:
- each business's logo from its own homepage (touch icon, large PNG icon, then share image), through `safeFetch`;
- a Google static map of the business (Y) and its competitors (1, 2, 3), only when `GOOGLE_STATIC_MAPS_API_KEY` is set.
  The key is sent only to Google; the PDF holds the image, never the URL or key. Google's map image includes its own
  attribution. The stored PDF therefore contains the map image: confirm this fits the Google Maps Platform terms
  before enabling it in production.
