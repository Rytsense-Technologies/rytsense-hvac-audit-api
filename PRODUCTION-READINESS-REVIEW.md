# Production Readiness Review: HVAC Growth Audit

Review date: December 20, 2026. Backend branch `feat/instant-website-report` (HEAD `7574ce1` plus uncommitted work); frontend branch `main` (uncommitted work).

This was a read-only review. No application code was changed, and nothing was committed, pushed, deployed or migrated. This file is the only addition to the repository.

## 1. Executive Summary

**Decision: NOT READY FOR PRODUCTION.**

The engineering base is sound: the migration, access control, job handling, score arithmetic and PDF generation passed the checks in this review. The **content of the report is not yet accurate enough to send to a real HVAC business.** Three live audits of real companies each produced at least one false statement. The automated tests did not catch this because their sample data assumes Google answers that Google does not give.

The four release blockers:

| # | Problem | Seen in |
|---|---|---|
| R1 | The report tells HVAC companies that their main Google category is wrong, labelled "Verified". Google's API has no HVAC category, so it cannot support that claim. | 3 of 3 live audits; 0 of 60 sampled businesses could pass |
| R2 | Some HVAC companies are compared with general construction companies, described as HVAC businesses. | 2 of 3 live audits |
| R3 | Text fragments and, apparently, people's names are reported as service areas, for example "Add location pages, starting with Columbus and Beyond We". | 2 of 3 live audits; 12 of 22 sampled sites that listed areas |
| R4 | One slow page load removes the whole website section, and the overall score is then built from three checks. One company received 27/100 this way, on a site that loads normally. | 1 of 3 live audits |

All four fixes are small and local. Repeat the live audits afterwards (section 12).

**Evidence used**

- Full automated test suites for both projects
- Live, read-only Google Places and PageSpeed calls
- Three complete live audits on a temporary local database
- A readability check of 40 real HVAC websites
- Migration upgrade and rollback tests on a local database
- 14 scoring and PDF edge cases, plus security probes

## 2. Repository Change Audit

**Backend:** 25 modified files (+477/-47) and 14 untracked paths. No deleted files. `package.json` and its lock file are unchanged, and the scoring catalogue in `src/hvac-audit` is untouched. All changes relate to this feature. TypeScript reports no broken imports.

**Nothing is committed.** Render deploys from Git, so none of this work would be deployed today. The new files under `assets/`, `migrations/`, `src/services/growth/`, `src/jobs/` and `src/repositories/` must all be in the commit.

**Frontend:** the feature touches `GrowthReport.jsx`, `ReportClient.jsx`, `report.css`, `auditClient.js` and two tests. The same working tree holds many other staged and unstaged changes (91 entries), including an admin page, two zip archives (`docs/hvac-audit(1).zip`, `lib/hvac-audit.zip`) and unrelated documents. `ReportClient.jsx`, `report.css` and `auditClient.js` mix this feature with other work. See R13.

**Regression introduced by this work:** check F02 previously accepted any "contractor" category. The new rule fails it (R1).

## 3. Database Review

Migration `0004_growth_reports.sql` was tested on local PostgreSQL 18.7, starting from migrations 0001-0003 with existing rows.

| Test | Result |
|---|---|
| Upgrade with existing data | Applied in 19 ms. The existing audit's core fields and its competitor were unchanged |
| Second run | No change |
| Forced failure halfway | Fully rolled back; 0004 still listed as pending |
| Old code after 0004 | Submissions, report reads and competitor writes work. `/readyz` returns 503; `/healthz` returns 200 |
| New code before 0004 | Submissions and report reads work; `/readyz` returns 503. By code review, storing competitors fails until 0004 is applied |
| Old audits after the upgrade | Still readable, without a growth section |
| Old worker with a growth job | Leaves it queued |

By inspection, foreign keys, checks, defaults and JSONB types are consistent. `UNIQUE (audit_id, version)` prevents duplicate versions and provides the lookup index. `CREATE TABLE` has no `IF NOT EXISTS`, but the tracked, transactional runner makes that safe.

**Storage:** the live PDFs were 57-68 KB each, stored in PostgreSQL and removed when the instant report expires (at most 30 days). Audits with a reviewed report keep theirs.

**Not verified:** the migration on Neon, the PostgreSQL version used there, and which migrations production has. `docs/DATABASE.md` says 0002 is not applied to production, but a running local process reports its migrations as current (R7). Check with `npm run db:migrate:status`.

## 4. Integration Review

| Integration | Live result |
|---|---|
| Places text search and details (New) | Works: HTTP 200 and correct parsing of ratings, reviews, address, phone and website. **The category is not usable as designed (R1)** |
| Competitor selection | Never more than 3, excludes the business itself. **Search term wrong for some companies (R2)** |
| PageSpeed v5 | Works: HTTP 200 in 6-17 seconds; real mobile scores of 72 and 100 stored |
| Website crawler | 31 of 40 real sites readable. 6 refused our crawler (HTTP 403) and 3 timed out |
| OpenAI, Gemini | Keys accepted (free model-list call only). **No prompts were run** |
| Perplexity | Not tested |
| Google Sheet, CRM | Not configured locally; not tested |

- Google's documentation lists no HVAC place type. All 60 sampled HVAC businesses came back as General Contractor (51), Services (7) or Plumber (2).
- Places calls use a 5-second timeout and a 256 KB response limit. Rate limits and server errors are retried.
- The API key did not appear in application logs or stored reports during the live audits.
- `maxResultCount` still works, but Google has deprecated it in favour of `pageSize` (R14).
- Competitors are the first three relevant search results, not the strongest or nearest. In one Columbus search, two of the three had only 4 and 2 reviews, which makes the review comparison flattering (R9).

**Crawler security (code review):**

- Private and reserved addresses, local hostnames, embedded credentials, unusual ports and IPv6 are refused.
- The connection is pinned to the validated address, which addresses DNS rebinding.
- Every redirect is validated again, HTTPS-to-HTTP redirects are refused, and requests stay on the submitted site.
- Response size, time and content type are limited, and robots.txt is obeyed.

## 5. Scoring Review

Score = points earned / points available in completed checks. Not Checked items count neither way.

| Case | Overall | Completed | Result |
|---|---|---|---|
| All 45 checks passed | 100 | 45/45 | Correct |
| All 45 failed | 0 | 45/45 | Correct |
| Some Not Checked | 50 | 18/45 | Correct |
| No Google data | 55 | 14/45 | Google items Not Checked |
| No competitors | 54 | 17/45 | Comparison stated as unavailable |
| Partial crawl | 54 | 15/45 | Correct |
| All services failed | Not scored | 0/45 | No false score |
| Zero applicable checks | Not scored | 0/0 | No division by zero |
| One competitor | 50 | 18/45 | Limitation stated |
| Three or five competitors | 50 | 18/45 | Limited to three |
| Invalid or missing business details | 50 | 18/45 | Report still created |
| Zero reviews, no rating | 50 | 18/45 | No invalid numbers |

**Concerns**

- Three completed checks are enough for an overall score (R4).
- The two sub-scores cover 44 checks. The 45th, F20 (share of Maps spots), counts only towards the overall score.

## 6. Evidence Review

**Good:** each finding stores its source, evidence, verification label and collection time. Report text comes from fixed templates, not AI. Google Maps rankings are never invented. No wording promising leads, traffic, revenue or rankings was found. In every edge case, action plan items referred to real findings.

**Problems found in live reports**

| Report statement | Reality |
|---|---|
| "Your main Google category is 'General Contractor', not an HVAC category." (Verified) | An API limitation, not a fact about the profile (R1) |
| "How Thermo Pros compares with HVAC businesses Google lists in the same area" | The three businesses were construction and remodelling firms (R2) |
| "You have 370 Google reviews. The 3 local competitors we compared average 60." (Good) | Full marks earned against the wrong competitors (R2) |
| "Your website names 11 service areas", including "OH View All" and "OH Company About" | Menu text read as place names (R3) |
| "We found 5 pages that answer homeowner questions" | Ordinary service pages; 7 were counted but 5 reported (R8) |

## 7. PDF Review

17 PDFs were generated: 3 from live audits and 14 edge cases. Three were inspected page by page; the others were checked by text extraction.

**Passed:** branding, page numbers, links, title and author metadata, and file name. No text was clipped or overlapped with very long names, addresses or recommendations. No `undefined`, `null` or `NaN` text appeared. The file is served as `application/pdf`. No internal IDs were seen on the inspected pages.

**Issues**

- A list can leave one line alone on an otherwise empty page (page 8 of the Thermo Pros report) (R11).
- Names in scripts such as Hebrew, Arabic or Chinese are dropped, which can leave a competitor column without a name (R11).
- Google data is credited as "Google Business Profile". Google's policy asks for visible "Google Maps" attribution (R6).

## 8. Security Review

| Probe | Result |
|---|---|
| Admin endpoints without a key / wrong key | 401 / 403 |
| `ADMIN_API_KEY` not set | 503; endpoints closed |
| SQL injection and path traversal in the audit ID | 400 |
| Unknown audit | 404 |
| Invalid, very long or injected report token | 401 or 404 |
| Token or audit ID in the query string | Ignored; 401 |
| Expired report and PDF | 410 |
| Unlisted website origin | 403 |
| PDF request limit | 429 after the limit |
| Six simultaneous regeneration requests | One job |
| Report token, admin key or customer email in logs | Not found |
| Internal IDs, evidence or errors in the public report | Not found |

Customer endpoints take no audit ID; the secret token alone selects the report, so changing an ID cannot reveal another customer's report. Database queries in the reviewed code use parameters.

Remaining points: `/api-docs` is public in production and describes the admin endpoints (R12). Dependency results are in section 10.

## 9. Frontend Review

- The growth section was rendered with live data at 375 px width. Text wraps correctly, the page does not scroll sideways, and the comparison table scrolls inside its own box.
- Tests cover the preparing, ready, failed and expired states and the PDF "still preparing" (409) answer.
- No internal information was found in the public data.
- If the website job fails permanently, the page shows "We could not finish the automatic check" even when a growth report exists (R10).

**Not verified:** the full page in a browser against a running API, browser console errors, and Safari or Firefox. The full Next.js build was not run, because it could write to the `.next` folder used by the development server on port 3000.

## 10. Test Results

| Check | Result |
|---|---|
| Backend type check | Passed |
| Backend unit tests | 396 passed |
| Backend integration tests (local database) | 137 passed |
| Backend build (separate folder) | Passed |
| Frontend audit tests | 102 passed |
| Frontend lint (audit files) | Passed |
| Frontend full build | Not run |
| Backend dependency audit (production) | 3 moderate, through `swagger-jsdoc` |
| Frontend dependency audit | 60 across the whole site: 6 critical, 30 high, 22 moderate, 2 low. No dependency was added by this feature |
| Live audits | 3 completed; all 3 contained inaccurate content |

**Why passing tests missed the blockers:** the fixtures use "HVAC contractor" as Google's category, HVAC companies as competitors, and clean lists of towns.

## 11. Production Risks

### Release blockers

**R1. False "wrong Google category" finding**
- **Severity:** Critical
- **Location:** `src/jobs/audit-collect.handler.ts:120-148`; `src/services/growth/opportunities.ts` (`google_category`)
- **Problem:** F02 fails, or is marked partial, whenever Google's category does not contain an HVAC word. Google's API has no such category. The finding costs up to 4 points and adds "Set an HVAC category" to the action plan.
- **Business impact:** Owners can open their profile and see that the report is wrong. Following the advice could lead them to change a correct category.
- **Recommended fix:** For HVAC businesses, leave F02 Not Checked unless a reviewer confirms it. Remove "Google category" from the PDF's business details. Change the fixtures to `general_contractor`.

**R2. Wrong competitors**
- **Severity:** Critical
- **Location:** `src/jobs/audit-collect.handler.ts:44-62`; `src/services/places.service.ts:293`
- **Problem:** The search term is guessed from the business name, Google category and web address. Without a word such as "heating" or "HVAC", the search becomes "General Contractor" and the HVAC filter is skipped. "Air Conditioning" with a space is not recognised. A name containing "tech" or "cloud", such as "AirTech Services", leads to a search for software companies.
- **Business impact:** Customers are compared with businesses they do not compete with, and their review score is wrong.
- **Recommended fix:** Always search for "HVAC contractor" and always apply the HVAC filter in this product. Use another category only when a person has set it.

**R3. Invented service areas**
- **Severity:** High
- **Location:** `src/services/website-audit/analyze.ts:132-149`
- **Problem:** Any capitalised words after "serving" or "service areas" are accepted as places. State codes attach to the next town ("OH Dublin"), and menu text is included.
- **Business impact:** Visible nonsense in opportunity titles, and an unfair result for check F16 (4 points).
- **Recommended fix:** Handle "City, ST" pairs and codes such as "US-OH". Accept only names confirmed by structured data, a matching page address or a US place list. When unsure, leave F16 Not Checked and use the general title.

**R4. Low scores from very little data**
- **Severity:** High
- **Location:** `src/services/website-audit/crawler.ts:228`; `src/services/growth/findings.ts:46`
- **Problem:** The homepage is tried once, with a 10-second limit. If it fails, all website checks are lost, and three Google checks are enough for an overall score.
- **Business impact:** J&J Heating & Air (4.9 stars, 147 reviews) received 27/100. Its site loaded in 4 of 5 later attempts. About a quarter of sampled sites were unreadable, so this will be common.
- **Recommended fix:** Retry the homepage once after a timeout. Show no overall score unless both sections have enough checks, for example at least 10 completed checks in total.

### Fix before or at release

**R5. New work is uncommitted**
- **Severity:** High
- **Location:** Both repositories
- **Problem:** Render deploys from Git and would deploy the old version. New files are easy to miss.
- **Business impact:** A release without the feature, or a broken partial release.
- **Recommended fix:** Commit all files listed in section 2 through a reviewed pull request, then run the tests on a clean checkout.

**R6. Google Maps Platform terms**
- **Severity:** High (needs a business or legal decision)
- **Location:** `src/services/growth/pdf.ts`; `audits`, `rivals` and `growth_reports` tables
- **Problem:** Google restricts storing business names, addresses and reviews, and requires visible Google Maps attribution. We store this data and print it in PDFs with the label "Google Business Profile". Only the policies page was read, not the full service terms.
- **Business impact:** Possible breach of terms and loss of API access.
- **Recommended fix:** Have someone review the Service Specific Terms, add the required attribution, and set a retention period for Google data.

**R7. A local computer may be processing production jobs**
- **Severity:** High
- **Location:** Local process 28340 on port 4311; local `.env`
- **Problem:** This older copy of the API, with its job worker, has run since December 18. The local `.env` points to the Neon production database, so it is probably connected to production. After release it would take some jobs and process them with old code. The local `dist` folder has since been rebuilt, so a restart would run the new code before migration 0004.
- **Business impact:** Some customers would get no growth report, or old results.
- **Recommended fix:** Stop it before release. Use a development database in the local `.env`.

### Improve soon

**R8. "Helpful content" check is too generous**
- **Severity:** Medium
- **Location:** `src/services/website-audit/checks.ts:324-335`; `src/services/growth/findings.ts:115`
- **Problem:** Long service pages count as educational content, and the reported number stops at five.
- **Business impact:** Full marks for something the site may not have.
- **Recommended fix:** Exclude service pages and store the real count.

**R9. Competitors may be weak or unrepresentative**
- **Severity:** Medium
- **Location:** `src/services/places.service.ts` (`searchLocalRivals`)
- **Problem:** The first three relevant results are used, even with two reviews.
- **Business impact:** The comparison can look too favourable.
- **Recommended fix:** Prefer nearby companies with a minimum number of reviews, and state the rule in the report.

**R10. A finished report can be hidden**
- **Severity:** Medium
- **Location:** `src/services/report.service.ts:61-63`
- **Problem:** A failed website preview returns before the growth report is checked. Found by code review, not reproduced.
- **Business impact:** The customer sees an error although a report exists.
- **Recommended fix:** Return the growth report with the failed status and show it on the page.

**R11. PDF layout details**
- **Severity:** Low
- **Location:** `src/services/growth/pdf.ts`
- **Problem:** Nearly empty pages, and unsupported scripts are dropped.
- **Business impact:** Looks less professional.
- **Recommended fix:** Keep lists together, and show the website address when a name cannot be printed.

**R12. Public API documentation**
- **Severity:** Low
- **Location:** `src/app.ts:83-91`
- **Problem:** Admin endpoints are described publicly. They remain protected.
- **Business impact:** Gives attackers useful information.
- **Recommended fix:** Disable it in production or require the admin key.

**R13. Mixed frontend changes**
- **Severity:** Medium
- **Location:** Frontend working tree
- **Problem:** This feature shares files with other unfinished work, and zip archives are staged.
- **Business impact:** Unrelated changes could go live.
- **Recommended fix:** Review each file and commit only what belongs to this release.

**R14. Deprecated Google field**
- **Severity:** Low
- **Location:** `src/services/places.service.ts:426, 515`
- **Problem:** `maxResultCount` is deprecated.
- **Business impact:** Competitor search could stop working in future.
- **Recommended fix:** Replace it with `pageSize`.

**R15. Deployment documents are out of date**
- **Severity:** Medium
- **Location:** `docs/DEPLOYMENT.md`, `docs/DATABASE.md`, `README.md`, `.env.example`
- **Problem:** See the list below.
- **Business impact:** A release mistake, or Google and AI checks missing in production.
- **Recommended fix:** Correct the documents before release.
  - `DEPLOYMENT.md` has two sections numbered 7, an old folder path, and expects only migration 0001.
  - It says not to set the API keys that this feature needs (`GOOGLE_PLACES_API_KEY`, PageSpeed, and `ADMIN_API_KEY` for admin access).
  - It does not say to stop older workers (R7).
  - `README.md` calls the Google keys "unused".
  - `.env.example` does not list the AI and admin keys.

**R16. Dependency vulnerabilities**
- **Severity:** Medium
- **Location:** Both `package-lock.json` files
- **Problem:** See section 10. These are tool-reported; whether they can be exploited here was not assessed.
- **Business impact:** Possible security exposure on the website.
- **Recommended fix:** Review the six critical frontend items first, as separate work.

### Deployment configuration

The build and start commands, Node 24, `/healthz` health check, `autoDeploy: false` and proxy setting are consistent. The four `RYTSENSE_*` settings are optional and validated; contact details are left out when not set. The default booking page is `https://www.rytsensetech.com/hvac/book-a-demo/`.

The order "back up, migrate, deploy the API, check, deploy the website" is correct. Add "stop older workers" before the migration.

## 12. Live Verification Requirements

**After fixing R1-R4, before deployment**

1. Repeat live audits for at least 10 HVAC companies in several cities. Include names without "HVAC" or "heating", a site that blocks crawlers, and a business without a Google profile. A person should check every statement against the website and Google profile.
2. Add tests that use real Google answers (`general_contractor`) and the problem text found in this review.
3. Run one audit with AI checks on, after approving the small cost.
4. Run the full frontend build in a clean copy, then test the page in a browser on a phone and a desktop.
5. Apply migration 0004 to a Neon branch, not production, and check the result.

**At release**

6. Run `npm run db:migrate:status` and confirm what production has.
7. Confirm the production API keys, their restrictions, quotas and billing alerts.
8. After deployment, check `/readyz`, submit one labelled test audit, and download its PDF.
9. Confirm the booking link and any contact details.
10. Check how Render's free plan behaves when idle. `render.yaml` notes that it spins down, which would pause report processing.

## 13. Final Release Decision

# NOT READY FOR PRODUCTION

The system is stable and the access controls passed every probe, but the report can make false statements to customers. In all three live audits it gave incorrect or unsupported information about the business, and some of it was labelled "Verified". For a report meant to win an HVAC owner's trust, that does more harm than a delayed release.

This is not a call for a rebuild. Fix R1-R4, resolve R5-R7, and complete steps 1-5 of section 12. If the repeated live audits are accurate, the release can be reconsidered.
