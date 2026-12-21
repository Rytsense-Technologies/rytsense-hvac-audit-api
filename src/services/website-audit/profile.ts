/**
 * Crawl -> a compact, factual profile of an HVAC website: which services have their own page,
 * which areas are covered, and how a customer can call, book or ask for service.
 *
 * The same function profiles the prospect and the competitors, so the comparison is like for
 * like. Nothing is inferred: every item is either seen in visible content, seen as a page
 * address (a link or the sitemap), or reported as not found / not known.
 */
import type { MeasuredCheck } from './checks';
import { C11_PATTERNS, C13_PATTERNS, TRUST_PATTERNS, classifyBusinessCategory, fraction, type BusinessCategory } from './checks';
import { areaFromLocationPath, isMobileViewport, type PageSignals } from './analyze';
import type { CrawlResult } from './crawler';

export const SERVICE_KEYS = ['ac_repair', 'hvac_installation', 'emergency_hvac', 'heating_cooling', 'ac_maintenance', 'commercial_hvac'] as const;
export type ServiceKey = (typeof SERVICE_KEYS)[number];

export const SERVICE_LABELS: Record<ServiceKey, string> = {
  ac_repair: 'AC repair',
  hvac_installation: 'HVAC installation',
  emergency_hvac: 'Emergency HVAC repair',
  heating_cooling: 'Heating and cooling service',
  ac_maintenance: 'AC maintenance',
  commercial_hvac: 'Commercial HVAC',
};

const COOL = '(?:ac|a\\/c|a c|air condition(?:ing|ers?)?|cooling)';
const ANY_SYSTEM = `(?:hvac|${COOL}|heating|furnace|heat pump|boiler|mini split|ductless)`;
const SERVICE_PATTERNS: Record<ServiceKey, RegExp> = {
  ac_repair: new RegExp(`\\b${COOL}\\b(?: (?:system|unit|and|&|heating|furnace)){0,3} repairs?\\b|\\brepair (?:your )?(?:ac|air condition(?:er|ing))\\b`),
  hvac_installation: new RegExp(`\\b${ANY_SYSTEM}\\b(?: (?:system|unit|and|&|${ANY_SYSTEM}|repair)){0,3} (?:install(?:ation|ations|s|ers?)?|replacements?)\\b`),
  emergency_hvac: new RegExp(`\\b(?:emergency|24 ?7|24 hour|after hours)\\b(?: (?:service|and|&)){0,2} (?:${ANY_SYSTEM}|repairs?|service)\\b`),
  heating_cooling: /\bheating\b(?: (?:and|&))? (?:cooling|air|services?|repairs?)\b|\bfurnace (?:repairs?|services?)\b/,
  ac_maintenance: new RegExp(`\\b${ANY_SYSTEM}\\b(?: (?:system|unit|and|&)){0,2} (?:maintenance|tune ?ups?)\\b|\\bmaintenance (?:plans?|agreements?|memberships?)\\b`),
  commercial_hvac: new RegExp(`\\bcommercial\\b(?: (?:and|&|industrial|refrigeration)){0,2} (?:${ANY_SYSTEM}|air|refrigeration|services?)\\b`),
};

export type ServiceStatus = 'dedicated_page' | 'mentioned' | 'not_found';

export interface ServiceCoverage {
  key: ServiceKey;
  label: string;
  status: ServiceStatus;
  url: string | null;
}

export interface WebsiteProfile {
  version: 1;
  url: string;
  collectedAt: string;
  /** The homepage loaded and had readable text. When false every other fact is unknown. */
  readable: boolean;
  failure: string | null;
  businessCategory: BusinessCategory;
  pagesChecked: number;
  /** The site's own full page list was read, so "no page for X" is a finding, not a guess. */
  inventoryComplete: boolean;
  services: ServiceCoverage[];
  locationPages: string[];
  serviceAreas: string[];
  areasWithPage: string[];
  phones: string[];
  tapToCallPages: number;
  onlineBooking: boolean;
  requestForm: boolean;
  shortestForm: number | null;
  requestCta: boolean;
  chat: boolean;
  emergencyMessage: string | null;
  trust: { licence: boolean; insurance: boolean; reviews: boolean; guarantee: boolean };
  financing: boolean;
  freeEstimate: boolean;
  https: boolean;
  mobileReady: boolean;
}

const MIN_TEXT = 200;
const ARTICLE_PATH = /\/(?:blog|news|articles?|resources|posts?|tag|category|author)(?:\/|$)|\/\d{4}\/\d{2}\//i;
const LOCATION_PATH = /\/(?:service-areas?|areas?-(?:we-)?served?|areas-we-serve|locations?|cities)(?:\/|$)/i;

const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9&/]+/g, ' ').replace(/\s+/g, ' ').trim();

/** The last path segment as words: "/services/ac-repair/" -> "ac repair". */
/** Words of the whole path: "/location/mesa-arizona/ac/" -> "location mesa arizona ac". */
function pathWords(url: string): string {
  try {
    return words(decodeURIComponent(new URL(url).pathname).replace(/\.(?:html?|php|aspx?)$/i, '').replace(/\//g, ' '));
  } catch {
    return '';
  }
}

function slugWords(url: string): string {
  try {
    const parts = decodeURIComponent(new URL(url).pathname).split('/').filter(Boolean);
    return words((parts.at(-1) ?? '').replace(/\.(?:html?|php|aspx?)$/i, ''));
  } catch {
    return '';
  }
}

/** The last two path segments as words: "/air-conditioning/repairs/" -> "air conditioning repairs". */
function lastTwoWords(url: string): string {
  try {
    const parts = decodeURIComponent(new URL(url).pathname).split('/').filter(Boolean);
    return words(parts.slice(-2).join(' ').replace(/\.(?:html?|php|aspx?)$/i, ''));
  } catch {
    return '';
  }
}

const isArticle = (url: string) => {
  try {
    return ARTICLE_PATH.test(new URL(url).pathname) || slugWords(url).split(' ').length > 7;
  } catch {
    return true;
  }
};

const isHome = (url: string, home: string) => {
  try {
    return new URL(url).pathname.replace(/\/+$/, '') === new URL(home).pathname.replace(/\/+$/, '');
  } catch {
    return false;
  }
};

const heading = (p: PageSignals) => words([p.title ?? '', ...p.h1s].join(' '));
const wordCount = (p: PageSignals) => p.wordCount ?? Math.round(p.textLength / 6);

/** At most this many location pages are kept, so a count at the cap means "at least this many". */
export const LOCATION_PAGE_CAP = 50;

export function buildWebsiteProfile(crawl: CrawlResult, opts: { collectedAt: Date; gbpPrimaryType?: string | null; city?: string | null }): WebsiteProfile {
  const readable = crawl.pages.filter((p) => p.textLength >= MIN_TEXT);
  const home = crawl.pages[0];
  const base: WebsiteProfile = {
    version: 1,
    url: crawl.homepageUrl ?? crawl.startUrl,
    collectedAt: opts.collectedAt.toISOString(),
    readable: false,
    failure: crawl.homepageFailure?.kind ?? (readable.length ? null : 'little_text'),
    businessCategory: classifyBusinessCategory(crawl.pages, { gbpPrimaryType: opts.gbpPrimaryType ?? null }),
    pagesChecked: crawl.pages.length,
    inventoryComplete: false,
    services: [],
    locationPages: [],
    serviceAreas: [],
    areasWithPage: [],
    phones: [...new Set(crawl.pages.flatMap((p) => p.phones ?? []))].slice(0, 10),
    tapToCallPages: 0,
    onlineBooking: false,
    requestForm: false,
    shortestForm: null,
    requestCta: false,
    chat: false,
    emergencyMessage: null,
    trust: { licence: false, insurance: false, reviews: false, guarantee: false },
    financing: false,
    freeEstimate: false,
    https: (crawl.homepageUrl ?? '').startsWith('https://'),
    mobileReady: isMobileViewport(home?.viewport),
  };
  if (crawl.homepageFailure || !home || !readable.length) return base;

  const homeUrl = crawl.homepageUrl ?? home.url;
  const broken = new Set(crawl.links.broken);
  // Every page address the site itself publishes: links on the pages we read, plus its sitemap.
  const addresses = [...new Set([...readable.map((p) => p.url), ...crawl.pages.flatMap((p) => p.internalLinks), ...(crawl.sitemapUrls ?? [])])]
    .filter((u) => !isHome(u, homeUrl) && !isArticle(u) && !broken.has(u));

  const textHas = (re: RegExp) => readable.some((p) => re.test(p.text));
  const firstText = (re: RegExp) => {
    for (const p of readable) {
      const m = p.text.match(re);
      if (m) return m[0];
    }
    return null;
  };

  const services = SERVICE_KEYS.map((key): ServiceCoverage => {
    const re = SERVICE_PATTERNS[key];
    const byContent = readable.find((p) => !isHome(p.url, homeUrl) && !isArticle(p.url) && re.test(heading(p)) && wordCount(p) >= 50);
    // A service page can be named by its folder: /air-conditioning/repairs/ is the AC repair page.
    const url = byContent?.url ?? addresses.find((u) => re.test(slugWords(u))) ?? addresses.find((u) => !isArticle(u) && re.test(lastTwoWords(u))) ?? null;
    const status: ServiceStatus = url ? 'dedicated_page' : readable.some((p) => re.test(words(p.text)) || re.test(heading(p))) ? 'mentioned' : 'not_found';
    return { key, label: SERVICE_LABELS[key], status, url };
  });

  const namedAreas = [...new Set(readable.flatMap((p) => p.areasServed ?? []))];
  const places = [...new Set([...namedAreas, ...(opts.city ? [opts.city] : [])])];
  const hasPlace = (text: string, place: string) => ` ${text} `.includes(` ${words(place)} `);
  const locationPages = addresses.filter((u) => {
    const path = new URL(u).pathname;
    // A child of /service-areas/, or a page named after a place the business says it serves.
    if (LOCATION_PATH.test(path) && path.split('/').filter(Boolean).length >= 2) return true;
    return places.some((p) => hasPlace(slugWords(u), p));
  });
  // Towns named by the site's own location pages (/locations/aurora/) are areas it serves too:
  // menus that list them are not read, and the page address is the more reliable source.
  const pathAreas = locationPages.flatMap((u) => areaFromLocationPath(new URL(u).pathname) ?? []);
  const serviceAreas: string[] = [];
  for (const a of [...namedAreas, ...pathAreas]) if (!serviceAreas.some((x) => x.toLowerCase() === a.toLowerCase())) serviceAreas.push(a);
  serviceAreas.splice(60);
  // The town can be anywhere in a location page's address: /location/mesa-arizona/air-conditioning/.
  const areasWithPage = serviceAreas.filter((a) => locationPages.some((u) => hasPlace(pathWords(u), a)));

  const forms = readable.flatMap((p) => p.forms.filter((f) => f.isLeadForm).map((f) => f.fieldCount));
  return {
    ...base,
    readable: true,
    failure: null,
    inventoryComplete: crawl.sitemapComplete === true && (crawl.sitemapUrls?.length ?? 0) >= 3,
    services,
    locationPages: locationPages.slice(0, LOCATION_PAGE_CAP),
    serviceAreas,
    areasWithPage,
    tapToCallPages: readable.filter((p) => p.telLinks.total > 0).length,
    onlineBooking: readable.some((p) => p.bookingProviders.length > 0),
    requestForm: forms.length > 0,
    shortestForm: forms.length ? Math.min(...forms) : null,
    requestCta: readable.some((p) => (p.requestCtas ?? 0) > 0 || p.bookingCtas > 0),
    chat: readable.some((p) => p.chatProviders.length > 0 || p.smsLinks > 0),
    emergencyMessage: firstText(C13_PATTERNS.emergency),
    trust: {
      licence: textHas(TRUST_PATTERNS.licence),
      insurance: textHas(TRUST_PATTERNS.insurance),
      reviews: textHas(TRUST_PATTERNS.reviews) || readable.some((p) => (p.reviewWidgets?.length ?? 0) > 0),
      guarantee: textHas(TRUST_PATTERNS.guarantee),
    },
    financing: textHas(C11_PATTERNS.financing),
    freeEstimate: textHas(C11_PATTERNS.pricing),
  };
}

const join = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/**
 * F15 and F16 for home-service businesses, measured as the catalogue defines them (a share),
 * replacing the page counts of measureWebsite:
 *   F15 = services the site talks about that have their own page
 *   F16 = named service areas that have their own page
 * A missing page is only claimed when the site's full page list was read. Otherwise the check
 * is dropped (Not checked) unless everything has a page.
 */
export function coverageChecks(profile: WebsiteProfile): { F15: MeasuredCheck | null; F16: MeasuredCheck | null } {
  if (!profile.readable) return { F15: null, F16: null };
  const offered = profile.services.filter((s) => s.status !== 'not_found');
  const withPage = offered.filter((s) => s.status === 'dedicated_page');
  const missing = offered.filter((s) => s.status === 'mentioned');
  let F15: MeasuredCheck | null = null;
  if (offered.length >= 2 && (profile.inventoryComplete || !missing.length)) {
    F15 = {
      input: fraction(withPage.length, offered.length),
      finding: missing.length
        ? `${withPage.length} of ${offered.length} HVAC services mentioned on your website ${withPage.length === 1 ? 'has its' : 'have their'} own page. No separate page was found for ${join(missing.map((s) => s.label))}.`
        : `All ${offered.length} HVAC services we looked for on your website have their own page.`,
      evidence: { services: offered, pagesListed: profile.inventoryComplete },
    };
  }
  const areas = profile.serviceAreas;
  const covered = profile.areasWithPage;
  let F16: MeasuredCheck | null = null;
  if (areas.length >= 2 && (profile.inventoryComplete || covered.length === areas.length)) {
    const without = areas.filter((a) => !covered.includes(a));
    F16 = {
      input: fraction(covered.length, areas.length),
      finding: without.length
        ? `We found ${areas.length} service areas named on your website, and ${covered.length ? `${covered.length} of them ${covered.length === 1 ? 'has its' : 'have their'}` : 'none of them has its'} own page. No separate page was found for ${join(without.slice(0, 4))}${without.length > 4 ? ` and ${without.length - 4} more` : ''}.`
        : `All ${areas.length} service areas named on your website have their own page.`,
      evidence: { serviceAreas: areas, withPage: covered },
    };
  }
  return { F15, F16 };
}
