# HVAC Growth Audit: fix report for the four production blockers

Branch `feat/instant-website-report`, uncommitted working tree on top of 7574ce1. Nothing was committed, pushed, deployed or migrated. The production Neon database was not used. Every live test ran on a temporary local PostgreSQL database (`growth_fix_test`).

Live evidence is in [HVAC-LIVE-AUDIT-VALIDATION.md](HVAC-LIVE-AUDIT-VALIDATION.md).

## Summary

| Blocker | Problem | Status |
|---|---|---|
| R1 | Real HVAC companies were told their Google category was wrong, because Google lists them as "General Contractor" | Fixed |
| R2 | The competitor search was built from the business name, so it returned software and unrelated companies | Fixed |
| R3 | Menu items, headings and phrases were reported as service areas | Fixed |
| R4 | One homepage timeout gave a low overall score from very little evidence | Fixed |

The live validation also found 15 further inaccuracies. All 15 were fixed and have regression tests (see "Extra fixes" below).

## R1: no false Google category warning

**Cause.** The Google Places API has no HVAC place type. Real HVAC companies come back as `general_contractor`, `plumber` and similar types. F02 compared that type with an HVAC list and returned Fail. The "Fix your Google category" opportunity and the PDF's "Google category" row then repeated the error.

**Fix.**
- [src/jobs/audit-collect.handler.ts](src/jobs/audit-collect.handler.ts): F02 passes when Google's primary type is itself an HVAC type and related secondary types exist. Otherwise F02 is **Not Checked**, with the reason "Only visible to the manager of the Google Business Profile" ([check-map.ts](src/services/growth/check-map.ts)). The automated check never fails it. `aiBusinessCategory()` no longer guesses the business category from the name.
- [src/services/growth/opportunities.ts](src/services/growth/opportunities.ts): the category opportunity is `humanOnly`, so only a reviewer's or owner's finding can raise it. Its title is now neutral: "Review the main category on your Google profile".
- [src/services/growth/pdf.ts](src/services/growth/pdf.ts): removed the "Google category" fact row.
- [growth-report.service.ts](src/services/growth/growth-report.service.ts): `googleCategory` is kept only when it is an HVAC type.
- [pdf-report.service.ts](src/services/pdf-report.service.ts) (older layout): shows the reviewer's value, otherwise an HVAC Google type, otherwise "Not checked".

**Fixtures.** [tests/helpers/growth-fixtures.ts](tests/helpers/growth-fixtures.ts): F02 Pass now comes from a reviewer, and `googleCategory` is null.

**Existing test changed (stated openly).** In [tests/unit/growth-google-checks.test.ts](tests/unit/growth-google-checks.test.ts), 'fails an HVAC business listed under another category' asserted the R1 bug itself: a General Contractor listing gave F02 Fail. It was replaced with 'does not fail an HVAC business that Google lists as General Contractor'. No other existing test was changed.

## R2: relevant local competitors only

**Fix.** [src/services/places.service.ts](src/services/places.service.ts) and [audit-collect.handler.ts](src/jobs/audit-collect.handler.ts):
- **Search.** The query is always `HVAC contractor in <city>` (`RIVAL_CATEGORY_QUERY`) and is never built from the business name.
- **Relevance.** `isRelevantRival` keeps a result only if all of these hold:
  - it is OPERATIONAL;
  - it is not the prospect (same domain, same normalised name, or same street address);
  - it is no more than 50 km away;
  - it has HVAC evidence in its Google type, name or domain.

  The HVAC pattern recognises "Air Conditioning", "A/C", "heat pump", "ductless" and "mini-split". "Tech", "Cloud" and "Air" on their own do not count. The old "keep it when Google gives no type" path was removed.
- **Ranking.** Up to 3 results, ranked in this order:
  1. within 25 km;
  2. established (at least 10 reviews);
  3. Google's own order.

  Branches that share a website are counted once.
- **No match.** When nothing passes, the report has no competitors, and the status is `no_results_found`. An unrelated business is never shown.

## R3: real service areas only

**Fix.** [src/services/website-audit/analyze.ts](src/services/website-audit/analyze.ts) and [profile.ts](src/services/website-audit/profile.ts):
- `classifyArea` accepts only place names: 1-3 capitalised words of 3-30 characters, with no digits and no stopwords. It handles "City, ST" and leading state codes. It skips states, regions ("Greater Columbus") and `US-OH` codes. It ends a list at menu words, phrases, people's names and "Copyright".
- `listedAreas` reads text only after an area trigger ("serving", "service areas", "proudly serve" and similar). It keeps "St. Louis" whole and stops at the end of the sentence or at a line break that starts new text. A list that mentions counties is dropped. A list is trusted only with 3 or more clean items, or with 2 when nothing had to be tidied.
- `areaText` skips `nav`, `header`, `role=navigation` and hidden elements, so menus are not read as places. Footers are still read.
- **Other sources.** Areas also come from location-page paths (`/locations/mesa-az/`, `/service-areas/highlands-ranch/`) and structured data.
- **F16.** F16 stays Not Checked when no area is found, and the opportunity title is then generic.
- **Page matching.** `areasWithPage` matches a town anywhere in the page path. Goettl's `/location/mesa-arizona/air-conditioning/` page was missed before this fix.

## R4: homepage retry and minimum evidence

**Retry.** [src/services/website-audit/crawler.ts](src/services/website-audit/crawler.ts):
- The first homepage attempt uses the existing 10 s timeout.
- Temporary failures are retried once, after a 1 s pause, with a 15 s timeout. Temporary means a timeout, a network error, or HTTP 408, 429 or 5xx.
- 403 and 404 are not retried. There is no retry if less than 5 s of the crawl budget is left.
- A success clears the earlier failure. The page is saved once, so there are no duplicate crawl records.

**Minimum evidence.** [src/services/growth/findings.ts](src/services/growth/findings.ts):
- A category score needs at least 5 completed checks (`MIN_CATEGORY_CHECKS`).
- The overall score needs all of these:
  - at least 12 completed checks (`MIN_OVERALL_CHECKS`);
  - a website that could be read;
  - at least one completed Google Business Profile check (F01-F12);
  - a scored Google and local search category.
- Otherwise the score is **Not Scored**, with a reason in plain words. For example: "No overall score: your website could not be checked fully. A score built from part of the audit would not be fair."
- The PDF gauge, the category sections and the web report ([GrowthReport.jsx](../rytsense-site-nextjs/app/(site)/hvac/free-seo-audit/report/GrowthReport.jsx)) all show "Not Scored" and the reason. Before this fix they showed a number or "Not Checked".

## Extra fixes found during live validation

| # | Inaccuracy seen in a live report | Fix |
|---|---|---|
| E1 | F28 said "5 pages that answer homeowner questions" in about 10 of 13 reports, because long service pages were counted | [checks.ts](src/services/website-audit/checks.ts): only article, guide, FAQ and blog pages count (by heading or URL path); the finding gives the real count ([findings.ts](src/services/growth/findings.ts)) |
| E2 | Goettl: "Mesa has no page", but one exists | Path matching in [profile.ts](src/services/website-audit/profile.ts) |
| E3 | Dor-Mar: a 4-review listing at Dor-Mar's own address was shown as a competitor | Same-address exclusion in [places.service.ts](src/services/places.service.ts) |
| E4 | Applewood: a 3-review listing was preferred to established competitors | The established-competitor preference |
| E5 | The F16 text said "have its own page" | Grammar fixed |
| E6 | J&J: "no mobile viewport tag" and "Mobile-ready: Not found", although the page has `initial-scale=1` | `isMobileViewport()` in [analyze.ts](src/services/website-audit/analyze.ts) is used by C12 ([audit-website.handler.ts](src/jobs/audit-website.handler.ts)), F22 and T16 ([checks.ts](src/services/website-audit/checks.ts)) and `mobileReady` ([profile.ts](src/services/website-audit/profile.ts)). When a tag exists but does not fit the page to phone screens, the report now says that instead of "no tag" |
| E7 | Thermo Pros and Berkeys: "We could not read the website of Columbus Heating And Cooling Pros", although Google lists no website for it | [competitors.ts](src/services/growth/competitors.ts) now says "Google lists no website for …" and keeps "could not read" for sites that exist but failed |
| E8 | J&J: "1 of 2 HVAC services … have their own page" | Grammar in F15 ([profile.ts](src/services/website-audit/profile.ts)) |
| E9 | Comfort Crew: `/cdn-cgi/l/email-protection` counted as a broken link. It is Cloudflare's email-obfuscation URL, which the browser rewrites into a mailto: link | `/cdn-cgi/` is skipped by link checks in [crawler.ts](src/services/website-audit/crawler.ts). The other two broken links (`/comfort-club/`, `/service-areas/`) were confirmed as real 404s |
| E10 | Goettl, Berkeys and Hoffmann: the location-page list is capped at 50, so "We found 50 pages" and "level" comparisons understated larger sites | `LOCATION_PAGE_CAP`: the count at the cap shows as "50+" or "at least 50" ([findings.ts](src/services/growth/findings.ts), [competitors.ts](src/services/growth/competitors.ts)) |
| E11 | Applewood: "No separate page was found for AC repair", although `/air-conditioning/repairs/` exists | Service pages are also matched by their last two path segments, excluding blog articles ([profile.ts](src/services/website-audit/profile.ts)) |
| E12 | Hoffmann: "Edwardsville Office" listed as a service area (from `/service-area/edwardsville-office`) | A trailing office, branch or location word is dropped from location paths ([analyze.ts](src/services/website-audit/analyze.ts)) |
| E13 | Horne: "Mcadenville" | "Mc" names are capitalised as McAdenville or McKinney |
| E14 | theheatingandcoolingpro.com: "We could not find a sitemap", although the sitemap was never fetched (the 45 s crawl budget ran out first) | F23 treats robots.txt and the sitemap as found, missing or not checked. An unchecked signal is never reported as missing, and F23 is Not Checked when it is the only open question ([checks.ts](src/services/website-audit/checks.ts)) |
| E15 | Horne: customer reviews reported as not shown, although the homepage embeds a Trustindex review widget | Known review widgets (Trustindex, Birdeye, NiceJob, Reviews on My Website, EmbedSocial, Grade.us) count as reviews shown in C10 and in the comparison ([analyze.ts](src/services/website-audit/analyze.ts), [checks.ts](src/services/website-audit/checks.ts), [profile.ts](src/services/website-audit/profile.ts)) |
| E16 | J&J: "Both a call link and a book or schedule button appear on 0 of 5 pages", and online booking not found, although every page has a "Book Online" button that opens Housecall Pro's booking widget (`<a onclick="HCPWidget.openModal()">`) | Booking text on script-driven links without an `href` and on `role="button"` elements now counts, and the Housecall Pro pattern recognises its widget ([analyze.ts](src/services/website-audit/analyze.ts)) |

## Files changed in this fix

**Backend source**
- [src/jobs/audit-collect.handler.ts](src/jobs/audit-collect.handler.ts)
- [src/jobs/audit-website.handler.ts](src/jobs/audit-website.handler.ts)
- [src/services/places.service.ts](src/services/places.service.ts)
- [src/services/pdf-report.service.ts](src/services/pdf-report.service.ts)
- [src/services/growth/check-map.ts](src/services/growth/check-map.ts)
- [src/services/growth/competitors.ts](src/services/growth/competitors.ts)
- [src/services/growth/findings.ts](src/services/growth/findings.ts)
- [src/services/growth/growth-report.service.ts](src/services/growth/growth-report.service.ts)
- [src/services/growth/opportunities.ts](src/services/growth/opportunities.ts)
- [src/services/growth/pdf.ts](src/services/growth/pdf.ts)
- [src/services/growth/types.ts](src/services/growth/types.ts)
- [src/services/website-audit/analyze.ts](src/services/website-audit/analyze.ts)
- [src/services/website-audit/checks.ts](src/services/website-audit/checks.ts)
- [src/services/website-audit/crawler.ts](src/services/website-audit/crawler.ts)
- [src/services/website-audit/profile.ts](src/services/website-audit/profile.ts)

**Backend tests and docs**
- [tests/helpers/growth-fixtures.ts](tests/helpers/growth-fixtures.ts) (fixture made realistic)
- [tests/unit/growth-google-checks.test.ts](tests/unit/growth-google-checks.test.ts) (one test replaced, see R1)
- [tests/unit/growth-blockers.test.ts](tests/unit/growth-blockers.test.ts) (new)
- [tests/integration/growth-blockers.test.ts](tests/integration/growth-blockers.test.ts) (new)
- [docs/GROWTH-REPORT.md](docs/GROWTH-REPORT.md)

**Frontend** (rytsense-site-nextjs)
- `app/(site)/hvac/free-seo-audit/report/GrowthReport.jsx`
- `lib/hvac-audit/__tests__/reportClient.test.jsx`

The 45-check catalogue, the database schema, migrations, environment variables, ports and hosting were not changed.

## Regression tests

**[tests/unit/growth-blockers.test.ts](tests/unit/growth-blockers.test.ts): 127 tests**
- **R1:**
  - F02 for 7 real businesses whose Google type is General Contractor or Plumber;
  - an HVAC Google type passes;
  - an automated F02 Fail raises no opportunity, but a reviewer's finding can;
  - the PDF does not mention "General Contractor" or "not an HVAC category";
  - `aiBusinessCategory`.
- **R2:**
  - names without "HVAC" or "Heating" ("AirTech Services");
  - General Contractor, Air Conditioning, construction and software listings;
  - the prospect excluded by name, website and address;
  - an empty result when nothing is relevant;
  - a farther competitor used when nothing is nearby;
  - the established-competitor preference.
- **R3:**
  - 26 `listedAreas` cases, including the exact text from the problem report and from live sites;
  - `classifyArea` and `areaFromLocationPath`;
  - nav and header skipped, footer read;
  - JSON-LD `US-OH`;
  - Mesa and Highlands Ranch matched from paths;
  - F16 Not Checked with a generic title.
- **R4:**
  - first attempt;
  - a retry after a timeout, a network error, 502 or 503;
  - two failures;
  - 403 and 404 not retried;
  - a low time budget;
  - a partial crawl;
  - the J&J scenario (Google data but no website, so Not Scored);
  - a website but no Google data;
  - an owner who says there is no Business Profile;
  - very few checks;
  - a partial audit that is still scored;
  - all integrations failed;
  - the PDF showing "Not Scored".
- **E1-E16:** a test for each extra fix, each using the exact live evidence (J&J's viewport tag, Applewood's URL, Hoffmann's path, Horne's widget script, and so on).

**[tests/integration/growth-blockers.test.ts](tests/integration/growth-blockers.test.ts): 3 tests** run through the real worker and the local database:
- competitors are chosen from a mixed result list, and there is no F02;
- "AirTech Services" is searched as "HVAC contractor";
- with only irrelevant results there are no competitors and no F08.

**Frontend:** 'a score without enough evidence says Not Scored and why'.

## Actual results (final code, 2026-12-21)

| Check | Baseline | Result |
|---|---|---|
| Backend unit (`npx vitest run`) | 396 | **523 passed**, 31 files (396 existing + 127 new) |
| Backend integration (`npm run test:integration`, local database) | 137 | **140 passed**, 9 files |
| Frontend audit tests (`npx vitest run lib/hvac-audit`) | 102 | **103 passed**, 7 files |
| Backend typecheck (`tsc --noEmit`) | | passed (exit 0) |
| Backend build (`tsc` into a scratch folder, not `dist`) | | passed |
| Frontend ESLint on GrowthReport.jsx | | passed |
| Live audits on real HVAC businesses | | 13 run; see [HVAC-LIVE-AUDIT-VALIDATION.md](HVAC-LIVE-AUDIT-VALIDATION.md) |
