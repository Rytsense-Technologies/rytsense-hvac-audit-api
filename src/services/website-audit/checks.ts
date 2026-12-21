/**
 * Crawl signals -> inputs for the Milestone 1 scoring engine (catalogue checks), plus
 * unscored technical findings.
 *
 * Only catalogue checks the page HTML can measure are filled in; everything else is left
 * out, which the scoring engine treats as "Not checked" (never a fail). The bands
 * (pass_at / partial_at) stay in checks.json: numeric checks pass the measured number,
 * pick checks pass a status chosen by the rule text quoted next to each mapping.
 *
 * Absence is only scored as Fail for crawler-only checks on static HTML. Checks the catalogue
 * marks crawler+reviewer are scored only from positive evidence; when nothing is found they
 * stay "Not checked" for a reviewer, never "Fail".
 */
import type { CheckInput } from '../../hvac-audit/scoring';
import { isMobileViewport, type PageSignals } from './analyze';
import type { CrawlResult, FetchFailureKind } from './crawler';

export interface MeasuredCheck {
  input: CheckInput;
  /** Plain-English measurement shown as evidence. */
  finding: string;
  evidence: Record<string, unknown>;
  notApplicable?: boolean;
}

export type TechStatus = 'Pass' | 'Warning' | 'Fail' | 'Not tested';

export interface TechnicalFinding {
  id: string;
  category: 'Crawl and indexing' | 'On-page' | 'Mobile and security' | 'Performance';
  name: string;
  status: TechStatus;
  finding: string;
  impact: string;
  fix: string;
  evidence: string | null;
  tested: boolean;
}

export type BusinessCategory = 'hvac' | 'home_services' | 'software_it' | 'professional_services' | 'other';

export interface MeasureWebsiteOptions {
  businessType?: string | null;
  gbpPrimaryType?: string | null;
}

export interface WebsiteMeasurement {
  values: Record<string, MeasuredCheck>;
  technical: TechnicalFinding[];
  notices: string[];
  businessCategory: BusinessCategory;
}

/** Pages whose visible text is this short are probably rendered by JavaScript. */
const MIN_TEXT = 200;
const HVAC_TERM = /hvac|heating|cooling|air condition|a\/c\b|\bac\b|furnace|heat pump|ductless|mini[- ]split|plumbing|mechanical|refrigeration/i;
const HOME_SERVICE_TERM = /\b(plumb|electric|roofing|handyman|landscap|pest control|cleaning service|contractor|remodel|home service)\b/i;
const SOFTWARE_IT_TERM = /\b(software|ai development|artificial intelligence|saas|cloud computing|machine learning|it consulting|web development|mobile app|devops|data engineering|technology company|digital agency)\b/i;
const PRO_SERVICE_TERM = /\b(law firm|attorney|accounting|cpa|consulting|marketing agency|medical|dental|clinic|real estate)\b/i;
const BUSINESS_TYPES = /^(LocalBusiness|HVACBusiness|HomeAndConstructionBusiness|Plumber|Electrician|GeneralContractor|RoofingContractor|ProfessionalService|Organization|Corporation|SoftwareApplication)$/;
const SERVICE_TYPES = /^(Service|OfferCatalog|Offer)$/;

export function classifyBusinessCategory(pages: PageSignals[], options: MeasureWebsiteOptions = {}): BusinessCategory {
  const home = pages[0];
  const primarySignal = [
    options.businessType ?? '',
    options.gbpPrimaryType ?? '',
    home?.title ?? '',
    ...(home?.h1s ?? []),
  ].join(' ');

  if (HVAC_TERM.test(primarySignal)) return 'hvac';
  if (HOME_SERVICE_TERM.test(primarySignal)) return 'home_services';
  if (SOFTWARE_IT_TERM.test(primarySignal)) return 'software_it';
  if (PRO_SERVICE_TERM.test(primarySignal)) return 'professional_services';

  const bodySample = [
    ...(home?.h2s ?? []).slice(0, 4),
    (home?.text ?? '').slice(0, 2000),
  ].join(' ');
  if (SOFTWARE_IT_TERM.test(bodySample)) return 'software_it';
  if (HVAC_TERM.test(bodySample)) return 'hvac';
  if (HOME_SERVICE_TERM.test(bodySample)) return 'home_services';
  if (PRO_SERVICE_TERM.test(bodySample)) return 'professional_services';
  return 'other';
}

function pageHeadingText(p: PageSignals): string {
  return [p.title ?? '', ...p.h1s, ...(p.h2s ?? [])].join(' ');
}

/** Share as a fraction 0..1 (3 decimals), the unit of the catalogue's pass_at / partial_at. */
export const fraction = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 1000 : 0);

/**
 * Phrase patterns for the crawler+reviewer text checks (matched against lower-cased visible
 * text only). Kept narrow on purpose: a menu link such as "Reviews", a coupon price or a
 * "reply within 24 hours" promise is not evidence of the item the catalogue asks about.
 */
export const TRUST_PATTERNS = {
  licence: /\blicen[cs]ed\b|\blicen[cs]e\s*(?:#|no\.?|number)|\blic\.?\s*#/,
  insurance: /\b(?:fully |bonded (?:and|&) )?insured\b|\bliability insurance\b/,
  // A count or a rating shown on the page, not just the word "reviews".
  reviews: /\b\d[\d,]*\+?\s+(?:(?:five|5)[- ]star\s+|google\s+|verified\s+|customer\s+)?reviews\b|\b[1-5](?:\.\d)?\s*(?:out of 5|\/\s*5)\b|\b[1-5](?:\.\d)?[- ]stars?\s+(?:rating|rated|average)\b|\brated\s+[1-5](?:\.\d)?\b|what our customers say/,
  guarantee: /\bguarantee[sd]?\b|\bwarrant(?:y|ies)\b/,
};

export const C11_PATTERNS = {
  serviceArea: /service areas?\b|areas we serve|(?:cities|communities|locations|counties) we serve|proudly serving|serving (?:the )?(?:greater )?[a-z]+(?: [a-z]+)? (?:area|and surrounding)/,
  // A free estimate or an explicit pricing statement. A bare "$" amount (coupons) is not enough.
  pricing: /free (?:in-home )?(?:estimates?|quotes?|consultations?)|upfront pricing|flat[- ]rate pricing|transparent pricing|no[- ]cost estimates?|(?:prices?|pricing) start(?:s|ing)? at|starting at \$\d/,
  financing: /\bfinancing\b|finance options|0% apr|special financing|low monthly payments/,
};

export const C13_PATTERNS = {
  // A promise about service at any hour. "Within 24 hours" (reply time) does not count.
  emergency: /24\s*\/\s*7|24 hours a day|24-hour (?:emergency|service|hvac|ac|heating)|around the clock|after[- ]hours|nights (?:and|&) weekends|emergency (?:hvac |ac |a\/c |heating |furnace |cooling )?(?:service|repair)s?\b/,
  callUs: /call (?:us|now|today)/,
};
const list = (xs: string[], max = 3) => xs.slice(0, max).join(', ') + (xs.length > max ? ` and ${xs.length - max} more` : '');

function anyText(pages: PageSignals[], re: RegExp): string | null {
  for (const p of pages) {
    const m = p.text.match(re);
    if (m) return m[0];
  }
  return null;
}

const FAILURE_NOTICES: Partial<Record<FetchFailureKind, string>> = {
  blocked: 'Your website blocked our automated check, so the website items below are marked Not checked. We do not bypass security settings.',
  unsafe_url: 'We could not check this website address safely, so the website items below are marked Not checked.',
  off_site: 'Your website address sent us to a different website, so we did not check it and the website items below are marked Not checked.',
  robots_disallowed: 'Your robots.txt file asks automated tools not to visit your homepage. We respect that, so the website items below are marked Not checked.',
  robots_unreachable: 'We could not read your robots.txt file, so we did not visit your website and the website items below are marked Not checked.',
  network: 'We could not load your website when we ran this check, so the website items below are marked Not checked.',
};

export function measureWebsite(crawl: CrawlResult, options: MeasureWebsiteOptions = {}): WebsiteMeasurement {
  const values: Record<string, MeasuredCheck> = {};
  const technical: TechnicalFinding[] = [];
  const notices: string[] = [];

  if (crawl.homepageFailure || !crawl.pages.length) {
    const kind = crawl.homepageFailure?.kind ?? 'network';
    notices.push(FAILURE_NOTICES[kind] ?? FAILURE_NOTICES.network!);
    return { values, technical, notices, businessCategory: classifyBusinessCategory([], options) };
  }

  const pages = crawl.pages;
  const home = pages[0]!;
  const businessCategory = classifyBusinessCategory(pages, options);
  const readable = pages.filter((p) => p.textLength >= MIN_TEXT);
  const jsRendered = readable.length === 0;
  if (jsRendered) {
    notices.push('Your pages have very little text in their HTML, often because the content is built with JavaScript, which this instant check does not run. Content-based items are marked Not checked.');
  }
  if (crawl.budgetExhausted) notices.push('Your website responded slowly, so we checked fewer pages than usual.');
  if (crawl.robotsSkipped > 0) notices.push('Your robots.txt file asks automated tools to skip some pages, so we did not check those.');

  // F13 (crawler): "Pass >= 90% of key pages. Partial 60-89%. Fail < 60%."
  // The catalogue bands are fractions (pass_at 0.9, partial_at 0.6), so the input is a fraction.
  const withBoth = pages.filter((p) => p.title && p.metaDescription);
  values.F13 = {
    input: fraction(withBoth.length, pages.length),
    finding: `${withBoth.length} of ${pages.length} pages we checked have both a page title and a description for Google.`,
    evidence: { pagesChecked: pages.length, missing: pages.filter((p) => !(p.title && p.metaDescription)).map((p) => p.url).slice(0, 10) },
  };

  // F22 (crawler): "Pass = responsive + HTTPS. Partial = one issue. Fail = no SSL or not mobile-friendly."
  // The catalogue text is ambiguous for exactly one issue (Partial and Fail both match), so
  // until the owner settles the wording only the unambiguous cases are scored:
  //   both fine -> Pass; both missing -> Fail; one issue -> Not checked (no guess).
  // "Responsive" is approximated by the mobile viewport tag (width=device-width); a tag alone
  // does not prove the layout works on phones, which the finding text says plainly.
  const https = crawl.homepageUrl?.startsWith('https://') ?? false;
  const viewportOk = isMobileViewport(home.viewport);
  const f22Finding = `${https ? 'Secure (HTTPS)' : 'Not secure (no HTTPS)'}; ${viewportOk ? 'has a mobile viewport setting' : home.viewport ? 'its viewport setting does not fit the page to phone screens' : 'no mobile viewport setting found'}.`;
  if (https && viewportOk) {
    values.F22 = { input: 'Pass', finding: f22Finding, evidence: { url: crawl.homepageUrl, https, viewport: home.viewport } };
  } else if (!https && !viewportOk) {
    values.F22 = { input: 'Fail', finding: f22Finding, evidence: { url: crawl.homepageUrl, https, viewport: home.viewport } };
  }

  // F25 (crawler): "Pass = 0. Partial = 1-5. Fail = 6+." Only scored when every internal link
  // was checked, or when enough broken links were found that the band cannot change.
  const broken = crawl.links.broken.length;
  if (crawl.links.complete || broken >= 6) {
    values.F25 = {
      input: broken,
      finding: broken ? `${broken} broken link${broken === 1 ? '' : 's'} found on your site.` : `No broken links among ${crawl.links.checked} links checked.`,
      evidence: { checked: crawl.links.checked, uniqueInternal: crawl.links.uniqueInternal, broken: crawl.links.broken.slice(0, 10) },
    };
  }

  // F23 (Indexing & crawlability): measured from robots.txt, sitemap.xml, noindex, and canonical.
  const noindexPages = pages.filter((p) => /noindex/i.test(p.robotsMeta ?? '') || /noindex/i.test(p.xRobotsTag ?? ''));
  if (noindexPages.length > 0) {
    values.F23 = {
      input: 'Fail',
      finding: `${noindexPages.length} crawled page(s) block indexing with noindex.`,
      evidence: { noindex: noindexPages.map((p) => p.url).slice(0, 5) },
    };
  } else if (crawl.robotsTxt !== null || crawl.sitemapFound !== null) {
    // null = not checked (time budget ran out, or the request was blocked). A signal we did not
    // check is never reported as missing; if it is the only open question, F23 stays Not Checked.
    const hasRobots: boolean | null = crawl.robotsTxt === null ? null : Boolean(crawl.robotsTxt.found);
    const hasSitemap: boolean | null = crawl.sitemapFound;
    const hasCanonical = Boolean(home.canonical);
    const signals = [hasRobots, hasSitemap, hasCanonical];
    const state = (v: boolean | null, yes: string) => (v === null ? 'not checked' : v ? yes : 'missing');
    if (signals.every((v) => v === true)) {
      values.F23 = { input: 'Pass', finding: 'robots.txt, XML sitemap, and canonical tag are in place with no noindex blocks.', evidence: { hasRobots, hasSitemap, hasCanonical, noindexCount: 0 } };
    } else if (signals.some((v) => v === false)) {
      values.F23 = {
        input: 'Partial',
        finding: `Indexing signals partially configured (robots.txt: ${state(hasRobots, 'found')}, sitemap: ${state(hasSitemap, 'found')}, canonical: ${state(hasCanonical, 'present')}).`,
        evidence: { hasRobots, hasSitemap, hasCanonical, noindexCount: 0 },
      };
    }
  }

  if (!jsRendered) {
    // F24 (crawler): "Pass = LocalBusiness/HVACBusiness + Service (+FAQ). Partial = some. Fail = none."
    // Skipped for JavaScript-rendered sites, which often inject their schema at runtime.
    const ldTypes = [...new Set(pages.flatMap((p) => p.jsonLdTypes))];
    const mdTypes = [...new Set(pages.flatMap((p) => p.microdataTypes))];
    const hasBusiness = [...ldTypes, ...mdTypes].some((t) => BUSINESS_TYPES.test(t));
    const hasService = [...ldTypes, ...mdTypes].some((t) => SERVICE_TYPES.test(t));
    const anySchema = ldTypes.length + mdTypes.length > 0;
    values.F24 = {
      input: hasBusiness && hasService ? 'Pass' : anySchema ? 'Partial' : 'Fail',
      finding: anySchema ? `Business details coded for Google: ${list([...ldTypes, ...mdTypes], 5)}.` : 'No business details coded for Google (schema) found on the pages we checked.',
      evidence: { jsonLdTypes: ldTypes, microdataTypes: mdTypes, invalidJsonLdBlocks: pages.reduce((n, p) => n + p.jsonLdInvalid, 0) },
    };

    // C01 (crawler): "Pass = tappable, top of every page. Partial = only in footer. Fail = hidden or not tappable."
    const withTopCall = readable.filter((p) => p.telLinks.inHeader > 0).length;
    const anyTel = readable.some((p) => p.telLinks.total > 0);
    values.C01 = {
      input: withTopCall === readable.length ? 'Pass' : anyTel ? 'Partial' : 'Fail',
      finding: anyTel
        ? `A tap-to-call link is at the top of ${withTopCall} of ${readable.length} pages we checked.`
        : 'No tap-to-call phone link found on the pages we checked.',
      evidence: { pages: readable.map((p) => ({ url: p.url, top: p.telLinks.inHeader, footer: p.telLinks.inFooter, total: p.telLinks.total })) },
    };

    // ---- crawler+reviewer checks: only positive evidence is scored. ----------------------
    // Not finding something in at most a few pages of static HTML is not proof it is missing
    // (it may be on another page, in an image, or injected by JavaScript), so absence stays
    // Not checked for a reviewer to confirm. It is never scored as Fail here.

    // F14: "Pass = clear H1 with the page's target term. Partial = present but generic. Fail = missing."
    const h1 = home.h1s[0] ?? null;
    if (h1) {
      const h1Relevant = businessCategory === 'hvac' || businessCategory === 'home_services'
        ? HVAC_TERM.test(h1) || HOME_SERVICE_TERM.test(h1)
        : h1.length >= 10 && !/^(welcome|home|homepage|untitled)$/i.test(h1.trim());
      values.F14 = {
        input: h1Relevant ? 'Pass' : 'Partial',
        finding: `Main heading on your homepage: "${h1.slice(0, 120)}".`,
        evidence: { url: home.url, h1s: home.h1s.slice(0, 3), businessCategory },
      };
    }

    // F15: Service pages / services offered (only from actual crawled page content, never URL alone).
    const subpages = readable.filter((p) => p.url !== home.url);
    const servicePattern = businessCategory === 'hvac' || businessCategory === 'home_services'
      ? /\b(repair|install|installation|maintenance|tune[- ]?up|service|replacement|duct|furnace|heat pump|cooling|heating)\b/i
      : /\b(services?|solutions?|capabilities|development|consulting|engineering|products?|platform)\b/i;
    const servicePages = subpages.filter((p) => {
      const heading = pageHeadingText(p);
      return servicePattern.test(heading) && (p.wordCount ?? Math.round(p.textLength / 6)) >= 50;
    });
    if (readable.length >= 2 && servicePages.length > 0) {
      values.F15 = {
        input: servicePages.length >= 2 ? 1 : 0.5,
        finding: `${servicePages.length} dedicated service/solution page${servicePages.length === 1 ? '' : 's'} verified from crawled page content.`,
        evidence: { pages: servicePages.slice(0, 5).map((p) => p.url), pagesChecked: readable.length },
      };
    }

    // F16: City pages / areas served. Evaluate actual city/location pages first; for Software/IT
    // only mark Not applicable when no local service-area targeting exists.
    const cityHeadingPattern = /\b(areas? we serve|service areas?|locations?|serving\b)\b|\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?,\s*[A-Z]{2}\b/;
    const cityPages = readable.length >= 2
      ? subpages.filter((p) => cityHeadingPattern.test(pageHeadingText(p)) && (p.wordCount ?? Math.round(p.textLength / 6)) >= 50)
      : [];
    const hasLocalTargeting = Boolean(anyText(readable, C11_PATTERNS.serviceArea)) ||
      readable.some((p) => /\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?,\s*[A-Z]{2}\b/.test(pageHeadingText(p)));

    if (cityPages.length > 0) {
      values.F16 = {
        input: cityPages.length >= 2 ? 1 : 0.5,
        finding: `${cityPages.length} location/service-area page${cityPages.length === 1 ? '' : 's'} verified from crawled page content.`,
        evidence: { pages: cityPages.slice(0, 5).map((p) => p.url), pagesChecked: readable.length },
      };
    } else if (businessCategory === 'software_it' && !hasLocalTargeting) {
      values.F16 = {
        input: 'Not checked',
        notApplicable: true,
        finding: 'Local city service-area pages are not applicable for a Software / IT business without local service-area targeting.',
        evidence: { businessCategory, hasLocalTargeting },
      };
    }

    // F17: Content depth & internal linking (from actual crawled pages).
    if (readable.length >= 2) {
      const wordCounts = readable.map((p) => p.wordCount ?? Math.round(p.textLength / 6));
      const avgWords = Math.round(wordCounts.reduce((a, b) => a + b, 0) / wordCounts.length);
      const thinPages = wordCounts.filter((w) => w < 250).length;
      const internalCount = crawl.links.uniqueInternal;
      const f17Status = readable.length >= 3 && avgWords >= 400 && thinPages === 0 && internalCount >= 10
        ? 'Pass'
        : avgWords >= 200 && internalCount >= 5
          ? 'Partial'
          : readable.length >= 3 && avgWords < 200 && internalCount < 5
            ? 'Fail'
            : null;
      if (f17Status) {
        values.F17 = {
          input: f17Status,
          finding: `Average ${avgWords} words across ${readable.length} pages (${thinPages} thin) with ${internalCount} internal links discovered.`,
          evidence: { pagesChecked: readable.length, avgWords, thinPages, uniqueInternalLinks: internalCount },
        };
      }
    }

    // F28: Blog / topical coverage (verified from actual page content, not URL alone).
    if (readable.length >= 2) {
      const topicPattern = /\b(blog|articles?|guides?|how[- ]to|faq|frequently asked|insights|case stud(?:y|ies)|resources|tips|questions)\b/i;
      // Articles, guides and FAQs only, by their heading or their address. A long service page
      // with several subheadings is not "helpful articles and FAQs" (production review R8).
      const ARTICLE_URL = /\/(?:blog|news|articles?|resources|guides?|faqs?|tips|learning-center|expert-center|knowledge(?:-base)?)(?:\/|$|-)/i;
      const topicalPages = subpages.filter((p) => {
        const words = p.wordCount ?? Math.round(p.textLength / 6);
        let path = '';
        try {
          path = new URL(p.url).pathname;
        } catch {
          /* keep empty */
        }
        return words >= 250 && (topicPattern.test(pageHeadingText(p)) || ARTICLE_URL.test(path));
      });
      if (topicalPages.length > 0) {
        values.F28 = {
          input: topicalPages.length >= 2 ? 'Pass' : 'Partial',
          finding: `${topicalPages.length} educational/topical content page${topicalPages.length === 1 ? '' : 's'} verified from crawled content.`,
          evidence: { pages: topicalPages.slice(0, 5).map((p) => p.url), count: topicalPages.length },
        };
      }
    }

    // C05: "Pass = real self-serve slot booking. Partial = request form only. Fail = none."
    const booking = [...new Set(readable.flatMap((p) => p.bookingProviders))];
    const leadForm = readable.some((p) => p.forms.some((f) => f.isLeadForm));
    if (booking.length) {
      values.C05 = { input: 'Pass', finding: `Online booking found (${list(booking)}).`, evidence: { providers: booking } };
    } else if (leadForm) {
      values.C05 = { input: 'Partial', finding: 'A request form was found, but no self-serve booking calendar.', evidence: { providers: [] } };
    }

    // C06: form_length. "Pass = 1-5 fields. Partial = 6-8. Fail = 9+ or no form (enter 0)."
    // Shortest lead form found (the quickest way to ask for a quote). No form in the HTML is
    // not proof of no form, so that case stays Not checked (0 is never entered here).
    const leadForms = readable.flatMap((p) => p.forms.filter((f) => f.isLeadForm).map((f) => ({ url: p.url, n: f.fieldCount })));
    if (leadForms.length) {
      const best = leadForms.reduce((a, b) => (b.n < a.n ? b : a));
      values.C06 = { input: best.n, finding: `Your shortest quote or contact form has ${best.n} field${best.n === 1 ? '' : 's'}.`, evidence: { url: best.url, fields: best.n } };
    }

    // C07: "Pass = chat + SMS. Partial = chat only. Fail = none."
    const chat = [...new Set(readable.flatMap((p) => p.chatProviders))];
    const sms = readable.some((p) => p.smsLinks > 0 || p.smsProviders.length > 0);
    if (chat.length || sms) {
      values.C07 = {
        input: chat.length && sms ? 'Pass' : 'Partial',
        finding: chat.length ? `Chat found (${list(chat)})${sms ? ' with a text option' : ', but no text (SMS) option'}.` : 'A text (SMS) link was found, but no chat.',
        evidence: { chat, sms },
      };
    }

    // C09: "Pass = call + book on every page. Partial = present but weak. Fail = buried."
    const both = readable.filter((p) => p.telLinks.total > 0 && (p.bookingCtas > 0 || p.bookingProviders.length > 0)).length;
    const some = readable.some((p) => p.telLinks.total > 0 || p.bookingCtas > 0 || p.bookingProviders.length > 0);
    if (some) {
      values.C09 = {
        input: both === readable.length ? 'Pass' : 'Partial',
        finding: `Both a call link and a book or schedule button appear on ${both} of ${readable.length} pages we checked.`,
        evidence: { pages: readable.map((p) => ({ url: p.url, call: p.telLinks.total > 0, book: p.bookingCtas > 0 || p.bookingProviders.length > 0 })) },
      };
    }

    // C10: "Pass = licences, insurance, reviews, guarantees shown. Partial = some. Fail = none."
    const trust = {
      licence: anyText(readable, TRUST_PATTERNS.licence),
      insurance: anyText(readable, TRUST_PATTERNS.insurance),
      reviews: anyText(readable, TRUST_PATTERNS.reviews) || readable.some((p) => (p.reviewWidgets?.length ?? 0) > 0),
      guarantee: anyText(readable, TRUST_PATTERNS.guarantee),
    };
    const trustFound = Object.entries(trust).filter(([, v]) => v).map(([k]) => k);
    if (trustFound.length) {
      values.C10 = {
        input: trustFound.length === 4 ? 'Pass' : 'Partial',
        finding: `Shown on your site: ${trustFound.join(', ')}.`,
        evidence: trust,
      };
    }

    // C11: "Pass = areas listed + pricing or free estimate + financing. Partial = some. Fail = unclear."
    const c11 = {
      serviceArea: anyText(readable, C11_PATTERNS.serviceArea),
      pricing: anyText(readable, C11_PATTERNS.pricing),
      financing: anyText(readable, C11_PATTERNS.financing),
    };
    const c11Found = Object.entries(c11).filter(([, v]) => v).map(([k]) => k);
    if (c11Found.length) {
      values.C11 = {
        input: c11Found.length === 3 ? 'Pass' : 'Partial',
        finding: `Shown on your site: ${c11Found.map((k) => ({ serviceArea: 'service area', pricing: 'pricing or free estimate', financing: 'financing' })[k]).join(', ')}.`,
        evidence: c11,
      };
    }

    // C13: "Pass = clear 24/7 or after-hours promise. Partial = 'call us'. Fail = nothing."
    if (businessCategory === 'software_it') {
      values.C13 = {
        input: 'Not checked',
        notApplicable: true,
        finding: '24/7 emergency dispatch messaging is not applicable for a Software / IT business.',
        evidence: { businessCategory },
      };
    } else {
      const emergency = anyText(readable, C13_PATTERNS.emergency);
      const callUs = anyText(readable, C13_PATTERNS.callUs);
      if (emergency || callUs) {
        values.C13 = {
          input: emergency ? 'Pass' : 'Partial',
          finding: emergency ? `After-hours promise found: "${emergency}".` : 'Only a general "call us" message; no 24/7 or after-hours promise found.',
          evidence: { emergency, callUs },
        };
      }
    }
  }

  technical.push(...technicalFindings(crawl));
  return { values, technical, notices, businessCategory };
}

function tf(f: Omit<TechnicalFinding, 'tested'> & { tested?: boolean }): TechnicalFinding {
  return { tested: f.status !== 'Not tested', ...f };
}

function evaluateCacheControl(raw: string | null): { status: TechStatus; finding: string } {
  if (!raw || !raw.trim()) {
    return { status: 'Warning', finding: 'No Cache-Control header on the homepage.' };
  }
  const lower = raw.toLowerCase();
  if (/\bno-store\b|\bno-cache\b/.test(lower) || /\bmax-age\s*=\s*0\b/.test(lower)) {
    return { status: 'Warning', finding: `Cache-Control disables or bypasses browser caching: ${raw}.` };
  }
  const maxAge = /\b(?:s-)?max-age\s*=\s*(\d+)\b/.exec(lower);
  if (maxAge && Number(maxAge[1]) > 0) {
    return { status: 'Pass', finding: `Cache-Control: ${raw}.` };
  }
  return { status: 'Warning', finding: `Cache-Control does not set a positive max-age: ${raw}.` };
}

/** Unscored technical findings (the catalogue weights are not changed by these). */
export function technicalFindings(crawl: CrawlResult): TechnicalFinding[] {
  const pages = crawl.pages;
  const home = pages[0]!;
  const out: TechnicalFinding[] = [];
  const https = crawl.homepageUrl?.startsWith('https://') ?? false;

  out.push(tf({ id: 'T01', category: 'Crawl and indexing', name: 'Homepage loads', status: 'Pass', finding: `Your homepage answered with status ${home.statusCode}.`, impact: 'Google and customers can reach your site.', fix: 'Nothing to do.', evidence: crawl.homepageUrl }));
  out.push(tf({ id: 'T02', category: 'Mobile and security', name: 'Secure connection (HTTPS)', status: https ? 'Pass' : 'Fail', finding: https ? 'Your site uses HTTPS.' : 'Your site does not use HTTPS.', impact: 'Browsers mark non-HTTPS sites as "Not secure", which costs calls.', fix: https ? 'Nothing to do.' : 'Install an SSL certificate and redirect all pages to https://.', evidence: crawl.homepageUrl }));

  const hops = typeof crawl.homepageRedirectCount === 'number' ? crawl.homepageRedirectCount : (crawl.homepageRedirected ? 1 : 0);
  const t03Status: TechStatus = hops > 1 ? 'Warning' : 'Pass';
  const t03Finding = hops > 1
    ? `Your address uses a ${hops}-hop redirect chain to reach ${crawl.homepageUrl}.`
    : crawl.homepageRedirected
      ? `Your address redirects cleanly in 1 hop to ${crawl.homepageUrl}.`
      : 'Your address loads directly without a redirect.';
  out.push(tf({
    id: 'T03',
    category: 'Crawl and indexing',
    name: 'Redirect to the main address',
    status: t03Status,
    finding: t03Finding,
    impact: 'One consistent address keeps Google signals in one place.',
    fix: hops > 1 ? 'Consolidate redirects into a single direct hop to the canonical HTTPS URL.' : 'Nothing to do.',
    evidence: `${crawl.homepageUrl ?? crawl.startUrl} (${hops} redirect${hops === 1 ? '' : 's'})`,
  }));

  const noTitle = pages.filter((p) => !p.title).map((p) => p.url);
  out.push(tf({ id: 'T04', category: 'On-page', name: 'Page titles', status: noTitle.length ? 'Fail' : 'Pass', finding: noTitle.length ? `${noTitle.length} page(s) have no title.` : `All ${pages.length} pages checked have a title.`, impact: 'The title is the blue link people click in Google.', fix: 'Give every page a unique title with the service and city.', evidence: noTitle.slice(0, 5).join(', ') || null }));
  const noDesc = pages.filter((p) => !p.metaDescription).map((p) => p.url);
  out.push(tf({ id: 'T05', category: 'On-page', name: 'Meta descriptions', status: noDesc.length === 0 ? 'Pass' : noDesc.length < pages.length ? 'Warning' : 'Fail', finding: noDesc.length ? `${noDesc.length} of ${pages.length} pages have no description.` : 'Every page checked has a description.', impact: 'The description is the text under your link in Google.', fix: 'Write a one-sentence description for each page.', evidence: noDesc.slice(0, 5).join(', ') || null }));

  const titles = pages.map((p) => p.title).filter(Boolean) as string[];
  const dupTitles = [...new Set(titles.filter((t, i) => titles.indexOf(t) !== i))];
  out.push(tf({ id: 'T06', category: 'On-page', name: 'Duplicate titles', status: pages.length < 2 ? 'Not tested' : dupTitles.length ? 'Warning' : 'Pass', finding: pages.length < 2 ? 'Only one page could be checked.' : dupTitles.length ? `${dupTitles.length} title(s) are used on more than one page.` : 'No duplicate titles among the pages checked.', impact: 'Duplicate titles make pages compete with each other in Google.', fix: 'Make each title unique.', evidence: dupTitles.slice(0, 3).join(' | ') || null }));

  out.push(tf({ id: 'T07', category: 'On-page', name: 'Canonical tag', status: home.canonical ? 'Pass' : 'Warning', finding: home.canonical ? `Homepage canonical: ${home.canonical}.` : 'No canonical tag on the homepage.', impact: 'Tells Google which address is the main one.', fix: 'Add a self-referencing canonical tag to each page.', evidence: home.canonical }));
  const h1Count = home.h1s.length;
  out.push(tf({ id: 'T08', category: 'On-page', name: 'One main heading (H1)', status: h1Count === 1 ? 'Pass' : h1Count === 0 ? 'Fail' : 'Warning', finding: `Your homepage has ${h1Count} H1 heading(s).`, impact: 'One clear main heading tells Google and visitors what the page is about.', fix: 'Use exactly one H1 per page.', evidence: home.h1s.slice(0, 3).join(' | ') || null }));
  const skips = home.headingLevels.some((l, i) => i > 0 && l - home.headingLevels[i - 1]! > 1);
  out.push(tf({ id: 'T09', category: 'On-page', name: 'Heading order', status: home.headingLevels.length === 0 ? 'Fail' : skips ? 'Warning' : 'Pass', finding: skips ? 'Heading levels skip a step (for example H2 to H4).' : home.headingLevels.length ? 'Headings follow a clear order.' : 'No headings found.', impact: 'A clear outline helps screen readers and search engines.', fix: 'Do not skip heading levels.', evidence: home.headingLevels.slice(0, 15).map((l) => `H${l}`).join(' ') || null }));

  const imgs = pages.reduce((n, p) => n + p.images, 0);
  const alts = pages.reduce((n, p) => n + p.imagesWithAlt, 0);
  const missingAltSrcs = [...new Set(pages.flatMap((p) => p.missingAltSrcs ?? []))].slice(0, 5);
  out.push(tf({ id: 'T10', category: 'On-page', name: 'Image descriptions (alt text)', status: imgs === 0 ? 'Not tested' : alts / imgs >= 0.9 ? 'Pass' : alts / imgs >= 0.6 ? 'Warning' : 'Fail', finding: imgs ? `${alts} of ${imgs} images have alt text.` : 'No images found in the page HTML.', impact: 'Alt text helps image search and visitors using screen readers.', fix: 'Describe each meaningful image in a few words.', evidence: missingAltSrcs.length ? `Missing alt on: ${missingAltSrcs.join(', ')}` : imgs ? `${alts}/${imgs} images have alt` : null }));

  const noindex = pages.filter((p) => /noindex/i.test(p.robotsMeta ?? '') || /noindex/i.test(p.xRobotsTag ?? '')).map((p) => p.url);
  out.push(tf({ id: 'T11', category: 'Crawl and indexing', name: 'Pages allowed in Google', status: noindex.length ? 'Fail' : 'Pass', finding: noindex.length ? `${noindex.length} page(s) tell Google not to index them.` : 'No page checked blocks Google with "noindex".', impact: 'A noindex page cannot appear in Google at all.', fix: 'Remove "noindex" from pages you want customers to find.', evidence: noindex.slice(0, 5).join(', ') || null }));
  out.push(tf({ id: 'T12', category: 'Crawl and indexing', name: 'robots.txt', status: crawl.robotsTxt === null ? 'Not tested' : crawl.robotsTxt.found ? 'Pass' : 'Warning', finding: crawl.robotsTxt === null ? 'robots.txt could not be checked.' : crawl.robotsTxt.found ? 'robots.txt found.' : 'No robots.txt file.', impact: 'Guides search engines through your site.', fix: 'Add a simple robots.txt that links your sitemap.', evidence: null }));
  out.push(tf({ id: 'T13', category: 'Crawl and indexing', name: 'XML sitemap', status: crawl.sitemapFound === null ? 'Not tested' : crawl.sitemapFound ? 'Pass' : 'Warning', finding: crawl.sitemapFound === null ? 'The sitemap could not be checked.' : crawl.sitemapFound ? 'XML sitemap found.' : 'No XML sitemap found.', impact: 'Helps Google find every service and city page.', fix: 'Publish a sitemap.xml and submit it in Google Search Console.', evidence: crawl.robotsTxt?.sitemaps[0] ?? null }));
  out.push(tf({ id: 'T14', category: 'On-page', name: 'Social sharing preview', status: home.ogTitle && home.ogImage ? 'Pass' : home.ogTitle || home.ogImage ? 'Warning' : 'Fail', finding: `Open Graph title ${home.ogTitle ? 'found' : 'missing'}, image ${home.ogImage ? 'found' : 'missing'}.`, impact: 'Controls how your link looks when shared by text or on Facebook.', fix: 'Add og:title and og:image tags.', evidence: null }));
  const invalidLd = pages.reduce((n, p) => n + p.jsonLdInvalid, 0);
  const totalLd = pages.reduce((n, p) => n + (typeof p.jsonLdTotal === 'number' ? p.jsonLdTotal : p.jsonLdTypes.length + p.jsonLdInvalid), 0);
  const t15Status: TechStatus = invalidLd > 0 ? 'Fail' : totalLd > 0 ? 'Pass' : 'Not tested';
  const t15Finding = invalidLd > 0
    ? `${invalidLd} of ${totalLd} structured data block(s) could not be read.`
    : totalLd > 0
      ? `All ${totalLd} structured data block(s) found could be read.`
      : 'No JSON-LD structured data blocks were found to validate.';
  out.push(tf({ id: 'T15', category: 'On-page', name: 'Structured data is valid JSON', status: t15Status, finding: t15Finding, impact: 'Broken or missing structured data is ignored by Google.', fix: invalidLd > 0 ? 'Fix the JSON syntax in the broken blocks.' : 'Add valid JSON-LD structured data.', evidence: totalLd > 0 ? `${totalLd} JSON-LD block(s), ${invalidLd} invalid` : null }));
  out.push(tf({ id: 'T16', category: 'Mobile and security', name: 'Mobile viewport', status: isMobileViewport(home.viewport) ? 'Pass' : 'Fail', finding: home.viewport ? `Viewport: ${home.viewport}.` : 'No mobile viewport tag.', impact: 'Without it, phones show a shrunken desktop page.', fix: 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.', evidence: home.viewport }));
  out.push(tf({ id: 'T17', category: 'On-page', name: 'Page language', status: home.lang ? 'Pass' : 'Warning', finding: home.lang ? `Language set to "${home.lang}".` : 'No language set on the page.', impact: 'Helps browsers and screen readers.', fix: 'Add lang="en" to the <html> tag.', evidence: home.lang }));
  const mixed = pages.reduce((n, p) => n + p.mixedContent, 0);
  out.push(tf({ id: 'T18', category: 'Mobile and security', name: 'Mixed content', status: !https ? 'Not tested' : mixed ? 'Warning' : 'Pass', finding: !https ? 'Not applicable without HTTPS.' : mixed ? `${mixed} file(s) load over insecure http://.` : 'No insecure files found.', impact: 'Insecure files can break the padlock or be blocked by browsers.', fix: 'Load every image and script over https://.', evidence: null }));
  const kb = Math.round(home.bytes / 1024);
  out.push(tf({ id: 'T19', category: 'Performance', name: 'Homepage HTML size', status: kb <= 300 ? 'Pass' : kb <= 1000 ? 'Warning' : 'Fail', finding: `The homepage HTML is ${kb} KB.`, impact: 'Heavy pages load slowly on phones.', fix: 'Remove unused code and inline data.', evidence: `${kb} KB` }));
  const compStatus: TechStatus = crawl.compressionSupported === true ? 'Pass' : crawl.compressionSupported === false ? 'Warning' : 'Not tested';
  const compFinding = crawl.compressionSupported === true
    ? `Compression is enabled (${crawl.compressionEncoding ?? 'gzip/br'}).`
    : crawl.compressionSupported === false
      ? 'Server did not return gzip or Brotli Content-Encoding for compressed requests.'
      : 'Compression could not be measured for this site.';
  out.push(tf({
    id: 'T20',
    category: 'Performance',
    name: 'Compression',
    status: compStatus,
    finding: compFinding,
    impact: 'Compression makes pages load faster.',
    fix: crawl.compressionSupported === true ? 'Nothing to do.' : 'Enable gzip or Brotli compression on your web server or CDN.',
    evidence: crawl.compressionEncoding ?? (crawl.compressionSupported === false ? 'Content-Encoding: none' : null),
  }));

  const cacheEval = evaluateCacheControl(home.headers.cacheControl);
  out.push(tf({ id: 'T21', category: 'Performance', name: 'Browser caching', status: cacheEval.status, finding: cacheEval.finding, impact: 'Caching makes repeat visits faster.', fix: 'Set Cache-Control headers with a positive max-age for cacheable assets and pages.', evidence: home.headers.cacheControl }));

  const sec = home.headers;
  const secCount = [sec.hsts, sec.csp, sec.contentTypeOptions, sec.frameProtection].filter(Boolean).length;
  out.push(tf({
    id: 'T22',
    category: 'Mobile and security',
    name: 'Security headers',
    status: secCount === 4 ? 'Pass' : secCount ? 'Warning' : 'Fail',
    finding: `HSTS ${sec.hsts ? 'on' : 'off'}, CSP ${sec.csp ? 'on' : 'off'}, nosniff ${sec.contentTypeOptions ? 'on' : 'off'}, frame protection ${sec.frameProtection ? 'on' : 'off'}.`,
    impact: 'Protects visitors from common attacks.',
    fix: 'Ask your web host to add standard security headers (HSTS, CSP, X-Content-Type-Options, X-Frame-Options/frame-ancestors).',
    evidence: `HSTS=${sec.hsts ? 'on' : 'off'}, CSP=${sec.csp ? 'on' : 'off'}, nosniff=${sec.contentTypeOptions ? 'on' : 'off'}, frame=${sec.frameProtection ? 'on' : 'off'}`,
  }));
  const favicon = home.favicon || crawl.faviconFound === true;
  out.push(tf({ id: 'T23', category: 'On-page', name: 'Favicon', status: favicon ? 'Pass' : crawl.faviconFound === null ? 'Not tested' : 'Warning', finding: favicon ? 'Favicon found.' : crawl.faviconFound === null ? 'The favicon could not be checked.' : 'No favicon found.', impact: 'Shown next to your site in Google on phones.', fix: 'Add a square logo icon as the favicon.', evidence: null }));
  const broken = crawl.links.broken.length;
  const linkStatus: TechStatus = broken >= 6
    ? 'Fail'
    : broken > 0
      ? 'Warning'
      : crawl.links.complete
        ? 'Pass'
        : crawl.links.checked > 0
          ? 'Warning'
          : 'Not tested';
  const linkFinding = broken > 0
    ? `${broken} broken link(s) found across ${crawl.links.checked} of ${crawl.links.uniqueInternal} internal links checked.`
    : crawl.links.complete
      ? `${crawl.links.checked} of ${crawl.links.uniqueInternal} internal links checked, none broken.`
      : crawl.links.checked > 0
        ? `Checked ${crawl.links.checked} of ${crawl.links.uniqueInternal} internal links; none broken so far (partial coverage).`
        : 'No internal links could be checked.';
  out.push(tf({
    id: 'T24',
    category: 'Crawl and indexing',
    name: 'Internal links',
    status: linkStatus,
    finding: linkFinding,
    impact: 'Broken links lose visitors and waste Google crawling.',
    fix: broken > 0 ? 'Fix or remove broken links.' : crawl.links.complete ? 'Nothing to do.' : 'Review remaining internal links on larger sites.',
    evidence: `Checked ${crawl.links.checked}/${crawl.links.uniqueInternal} discovered, ${broken} broken${broken ? ` (${crawl.links.broken.slice(0, 3).join(', ')})` : ''}`,
  }));
  return out;
}
