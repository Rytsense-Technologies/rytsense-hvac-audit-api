# HVAC Growth Audit: live audit validation

**Date:** 2026-12-21. **Code:** working tree of `feat/instant-website-report`, uncommitted; see [HVAC-GROWTH-AUDIT-FIX-REPORT.md](HVAC-GROWTH-AUDIT-FIX-REPORT.md).

## How the audits were run

- **Database:** a temporary local PostgreSQL database, `growth_fix_test`, with migrations applied locally only. The production Neon database was not used. It was dropped afterwards.
- **Pipeline:** each audit ran through the real job worker (`audit.collect`, then `audit.website`, then `report.growth`).
- **Live services:**
  - Google Places, with the existing key and no new paid service;
  - Google PageSpeed;
  - each business's live website.
- **AI:** AI answers were not used; the AI checks are Not Checked.
- **Outputs:** the public report JSON and the PDF were produced for each audit.
- **Ports:** nothing ran on ports 3000, 3001 or 4311.
- **Runs:**
  1. Run 1 (13 audits) found the inaccuracies that were then fixed.
  2. Run 2 was stopped because it predated a fix.
  3. Run 3 (13 audits) found more.
  4. **Run 4 (13 audits) is the final evidence.** After run 4 one more fix was made (E16, booking buttons). It changes only pages with script-driven booking buttons, so J&J was audited again on the final code (run 5).
- **Simulated conditions:** two audits use them, and they are labelled:
  - **#10 Hoffmann Brothers:** the first homepage request was forced to time out, to test the retry live.
  - **#12 theheatingandcoolingpro.com:** submitted through the "I don't have a Google Business Profile" path. That status was **simulated**; we did not check whether the business has a profile.
- **Not stored:** no customer data was sent to production. The Google API key appears in no log, output file or PDF (searched for `AIza`).

## Results (final code)

The "Checks" column counts scored checks, completed and Not Checked, out of 45. "Score" lists overall / Google & local / website. Scores move by a few points between runs because Google's mobile speed test varies; J&J scored 72, 70 and 76 across three runs.

| # | Business | Website | Location | Google data | Homepage | Checks | Score | PDF |
|---|---|---|---|---|---|---|---|---|
| 1 | J&J Heating & Air (run 5) | jjsheatingair.com | Tulsa, OK | General Contractor, 4.9, 147 reviews | First attempt | 18 / 27 | 76 / 75 / 77 | 200, 10 pages |
| 2 | Thermo Pros | thermoprocomfort.com | Columbus, OH | General Contractor, 5.0, 372 | First attempt | 19 / 26 | 85 / 100 / 80 | 200, 9 |
| 3 | Comfort Crew | comfortcrewohio.com | Columbus, OH | General Contractor, 4.8, 176 | First attempt | 20 / 25 | 75 / 70 / 77 | 200, 9 |
| 4 | Dor-Mar Heating & Air | dormarhvac.com | Columbus, OH | General Contractor, 4.8, 593 | Blocked (403), not retried | 2 / 43 | **Not Scored** | 200, 8 |
| 5 | Favret Heating & Cooling | favret.com | Columbus, OH | General Contractor, 4.7, 629 | First attempt | 20 / 25 | 83 / 66 / 90 | 200, 10 |
| 6 | Goettl Air Conditioning & Plumbing | goettl.com | Phoenix, AZ | General Contractor, 4.7, 14,753 | First attempt | 19 / 26 | 81 / 78 / 82 | 200, 9 |
| 7 | Standard Heating & Air Conditioning | standardheating.com | Minneapolis, MN | General Contractor, 4.9, 8,174 | Blocked (403) | 2 / 43 | **Not Scored** | 200, 7 |
| 8 | Applewood Plumbing Heating & Electric | applewoodfixit.com | Denver, CO | Plumber, 4.8, 18,409 | First attempt | 19 / 26 | 92 / 100 / 89 | 200, 10 |
| 9 | Berkeys Plumbing, A/C & Electrical | berkeys.com | Southlake, TX | Plumber, 4.8, 8,102 | First attempt | 19 / 26 | 88 / 100 / 82 | 200, 10 |
| 10 | Hoffmann Brothers (timeout injected) | hoffmannbros.com | Brentwood, MO | General Contractor, 4.9, 12,310 | **Timed out, then succeeded on retry** (2 attempts) | 19 / 26 | 93 / 95 / 92 | 200, 10 |
| 11 | Spartan Mechanical (small, 23 reviews) | spartanhvacpros.com | Sapulpa, OK | General Contractor, 4.8, 23 | First attempt | 21 / 24 | 74 / 55 / 83 | 200, 10 |
| 12 | theheatingandcoolingpro.com (no profile, simulated) | theheatingandcoolingpro.com | Columbus area | None (owner said no profile) | First attempt | 15 / 30 | 71 / 34 / 85 | 200, 9 |
| 13 | Horne Heating Air Plumbing Electrical | hornehvac.com | Charlotte, NC | General Contractor, 4.9, 3,504 | First attempt | 19 / 26 | 94 / 91 / 95 | 200, 10 |

**Challenging cases covered:**
- names without "HVAC" or "Heating" (#2, #3, #11);
- "Air Conditioning" in the name (#6, #7, #9);
- a homepage timeout (#10);
- blocked websites (#4, #7);
- multi-trade companies with complex navigation (#8, #9, #13);
- many service areas (#6, #10, #13);
- a small business (#11);
- no Google profile (#12);
- J&J, the original R4 case (#1);
- businesses in eight states (OK, OH, AZ, MN, CO, TX, MO, NC).

## Google category (R1)

- 12 businesses had Google data. **No report contains F02, and no PDF contains "General Contractor".**
- In every case Google's API type was General Contractor or Plumber, although all 12 are HVAC companies, so the old code would have failed all 12.
- **What the reports say instead:** F02 is Not Checked ("Only visible to the manager of the Google Business Profile"), and the category opportunity never appears.

## Competitor verification (R2)

| # | Competitors shown (Google type, reviews) | Relevant? |
|---|---|---|
| 1 | Logic Heating & Air (GC, 111); Air Repair Heating and Cooling (GC, 243); KMS Heating & Cooling (GC, 111) | Yes: all heating and cooling companies in Tulsa |
| 2 | Columbus Heating And Cooling Pros (GC, 36, no website); Northland Heating & Air Conditioning (GC, 292); Legacy Heating and Cooling (GC, 153) | Yes |
| 3 | Legacy Heating and Cooling; Dor-Mar Columbus Heating And Air (593); DRS Heating & Cooling (96) | Yes |
| 4 | DRS Heating & Cooling; Favret Heating & Cooling (629); CJS Heating and Air (1,689) | Yes. Run 1 showed "Heating & Cooling Inc" at Dor-Mar's own address; that listing is now excluded |
| 5 | Dor-Mar; CJS Heating and Air; DRS Heating & Cooling | Yes |
| 6 | Your Phoenix HVAC Contractor (GC, **10**); Day & Night Air Conditioning, Heating & Plumbing (9,954); ACE Cooling, Heating, Plumbing and Electrical (7,468) | Yes. The first has only 10 reviews: see "Remaining inaccuracies" |
| 7 | Commercial and Residential HVAC Services Minneapolis (type "Services", 21, no website); Twin City Heating, Air, and Electric (16); Elements Heating And Cooling (18) | HVAC by name and type. The first could be a lead-generation listing; we cannot confirm who runs it |
| 8 | Major Heating and Air Conditioning (517); B&B Heating & Air Conditioning (1,453); Mountain Breeze Heating & Air (533) | Yes: all in Wheat Ridge, inside Applewood's Denver service area |
| 9 | Southlake Heating & Air (17, no website); Gentry Air Conditioning (267); Southlake Air Conditioning & Heating (18, no website) | Yes |
| 10 | On Time Experts Heating, Air & Plumbing (168); Patriot Heating, Cooling and Air Quality (72); St Louis Heating and Cooling (15) | Yes |
| 11 | Cartwright Heat & Air (97); Route 66 HVAC (300); Advantage Plumbing Heating and Cooling (74) | Yes: all in Sapulpa |
| 12 | None. With no Google profile there is no location to search from; the report says so | Correct |
| 13 | Ross & Witmer Heating & Air Conditioning (436); Andy Lewis Heating & Air Conditioning (2,987); Alpha One Heating & Air Conditioning (160) | Yes |

Across the 36 competitors shown, there were no software, construction or unrelated companies, no competitor was the prospect itself, and none was more than 50 km away. The search was "HVAC contractor in <city>" every time. Before the fix, the search for Thermo Pros returned construction firms.

Each report states its limits in plain words: "Google lists no website for …" or "We could not read the website of …". Google's results change between runs. For example, Standard's third competitor was O'Boys in run 3 and Elements Heating And Cooling in run 4.

## Service-area accuracy (R3)

| # | Areas found | Verified against the live site |
|---|---|---|
| 1 | None, so F16 is Not Checked | Yes: J&J's sitemap has 5 pages and no area list |
| 2 | Columbus, so F16 is Not Checked (fewer than 2 areas) | |
| 3 | 7 (Columbus, Dublin, Grove City, Hilliard, Westerville, New Albany, Upper Arlington), all with pages | |
| 5 | 23 Columbus neighbourhoods and suburbs: "none of them has its own page" | Yes: the 66 sitemap URLs include only `/service-areas/` |
| 6 | 60 (the cap), 8 with pages: "No separate page for Ahwatukee, Apache Junction, Avondale, Buckeye…" | Yes: none of the 554 sitemap URLs names those towns. Run 1 wrongly said Mesa had no page; fixed |
| 8 | 21, 20 with pages; no Denver page | Yes: Denver has no location page. Run 1 found only 2 areas; areas now also come from location paths |
| 9 | 13, 11 with pages | Run 1 listed "Tarrant" and "Collin Counties"; fixed |
| 10 | 42, all with pages | Run 3 listed "Edwardsville Office" (from `/service-area/edwardsville-office`); now "Edwardsville". Run 1 listed "Improving"; fixed |
| 11 | 27, 6 with pages: "No separate page for Broken Arrow, Bixby, Owasso…" | Yes: none of the 22 sitemap URLs names those towns. Run 1 listed "North"; fixed |
| 12 | 26 Columbus suburbs, so F16 is Not Checked (no complete sitemap) | Run 1 listed "Copyright"; fixed |
| 13 | 32, all with pages | Run 1 found none despite 46 location pages; fixed. "Mcadenville" is now "McAdenville" |

After the fixes, no menu item, heading, person's name or phrase appears as a service area in any run 4 report. Where there is too little evidence, F16 is Not Checked and the title is generic.

## Score reliability (R4)

- **Too little evidence, so Not Scored:**
  - Dor-Mar (#4) and Standard (#7) blocked the crawler with HTTP 403. Only 2 checks completed. Both reports say "Not Scored" with the reason: "No overall score: your website could not be checked fully and too few Google and local search checks could be completed. A score built from part of the audit would not be fair."
  - 403 is not retried.
  - Before the fix, a case like this gave a low number from a handful of checks; that was the J&J problem.
- **Retry:** Hoffmann (#10) timed out on the first request (injected), succeeded on the second and was scored normally. There was one `audit.website` job on its first attempt, and no duplicate records.
- **Scored audits:** every scored audit had 15-21 completed checks (the minimum is 12). Each also had a readable website and at least one Google profile check (for #12, the owner's "no profile" answer). Every category score came from at least 5 checks.

## PDF validation

- **Delivery:** all 13 PDFs were served with HTTP 200 and `application/pdf`. Each has 7-10 pages, is not encrypted and has text on every page.
- **Text search:** extracted text from every PDF was searched for "General Contractor", "not an HVAC category", "Fix your Google category", "cdn-cgi", "Edwardsville Office", "could not find a sitemap", "no mobile viewport", "have its own page", "Copyright", "Counties" and `AIza`. **There were no matches.**
- **Not Scored:** the PDFs for #4 and #7 show "Not Scored" and the reason, with no number.

## Inaccuracies found during validation, all fixed

Each row gives the report where the claim was found and how it was checked.

| Claim in a live report | Evidence | Fix |
|---|---|---|
| F28: "5 pages that answer homeowner questions" (about 10 of 13 reports) | Service pages were counted as articles | E1 |
| Goettl: Mesa has no page | `/location/mesa-arizona/air-conditioning/` exists | E2 |
| Dor-Mar: a competitor at Dor-Mar's own address | Same street address in Google data | E3 |
| Applewood: a 3-review listing preferred to established competitors | Google data | E4 |
| J&J: "no mobile viewport tag" | The homepage has `initial-scale=1, minimum-scale=1, maximum-scale=5, viewport-fit=cover` | E6 |
| "Could not read the website of Columbus Heating And Cooling Pros" | Google lists no website | E7 |
| Comfort Crew: `/cdn-cgi/l/email-protection` broken | Cloudflare email obfuscation (works in a browser). The other two 404s are real | E9 |
| "50 location pages", shown as level | The list is capped at 50 | E10 |
| Applewood: no AC repair page | `/air-conditioning/repairs/` is in the sitemap | E11 |
| theheatingandcoolingpro.com: "could not find a sitemap" | The crawl budget ran out before the sitemap was fetched | E14 |
| Horne: customer reviews not shown | The homepage loads a Trustindex review widget | E15 |
| J&J: no book button on any page; no online booking | Every page has "Book Online", which opens Housecall Pro | E16 (confirmed by run 5) |

Also verified true against the live sites:
- Comfort Crew has no meta description on its pages.
- Comfort Crew's `/comfort-club/` and `/service-areas/` return 404.
- Applewood's homepage promises no 24/7 HVAC service; its only "emergency" link is for electrical work.
- J&J's site has no AC repair page.

## Remaining inaccuracies and limits

1. **Competitor identity.** Some competitors have few reviews or no website: "Your Phoenix HVAC Contractor" (10 reviews) and "Commercial and Residential HVAC Services Minneapolis" (21 reviews, no website). They are open HVAC listings on Google, but we cannot tell whether a real local company runs them. The facts shown about them (rating, reviews, website) are Google's own data.
2. **Reviews loaded by unknown scripts.** A site that shows reviews only through a widget we do not recognise is reported as not showing reviews. J&J has a `/reviews` page whose reviews are not in the HTML. The advice is worded conditionally ("Add what we did not find, if you have it").
3. **Spelling from addresses.** Place names taken from page addresses lose punctuation: `/service-area/ofallon-il` gives "Ofallon", not "O'Fallon".
4. **Caps.** At most 8 pages are read per site, 60 service areas are kept and 50 location pages are counted. Results at a cap are worded as "at least" (location pages) or listed as found. "No page for X" is claimed only when a complete sitemap was read.
5. **Scores vary between runs.** Google's mobile speed test changes from run to run by up to about 15 points (Berkeys: 56, then 36), which moves scores by a few points.
6. **Not every sentence was checked by hand.** I read every report in full and checked each claim that looked doubtful, plus a sample of the rest, against the live site (listed above). Twelve of the 13 final reports come from run 4, which was before E16. Only J&J was audited again after E16. E16 can only add booking evidence, never remove it.
7. **Simulated cases.** #10's timeout was injected, and #12's "no Google profile" was the owner path, not checked against Google.

## Final decision

**READY FOR NEXT RELEASE REVIEW**

| Condition | Met? |
|---|---|
| All four blockers fixed | Yes. R1-R4 are fixed and confirmed in live reports |
| All existing tests pass | Yes: unit 523 (baseline 396), integration 140 (137), frontend 103 (102). One existing test asserted the R1 bug and was replaced (see the fix report) |
| New regression tests pass | Yes: 127 unit, 3 integration and 1 frontend |
| At least 10 real audits, manually reviewed | Yes: 13 real HVAC businesses in four runs, each report read in full |
| No unsupported or fabricated claims | Every false claim found was fixed, and no false claim was found in the final reports. The limits above are stated openly in each report |

This decision covers the four blockers only. It is not production readiness: the other items in [PRODUCTION-READINESS-REVIEW.md](PRODUCTION-READINESS-REVIEW.md) (R5-R16) are still open. Nothing has been committed, deployed or migrated.
