/**
 * Local competitor comparison from stored Google data and website profiles.
 *
 * Only measured facts are compared. A website that could not be read, or a rating Google did
 * not return, leaves that cell "Not available" and out of the result. Google Maps positions
 * are never shown: no location-based ranking source is connected.
 */
import { LOCATION_PAGE_CAP, type WebsiteProfile } from '../website-audit/profile';
import type { CompareOutcome, ComparisonRow, CompetitorComparison, CompetitorEntity } from './types';

export interface RivalFacts {
  name: string;
  website: string | null;
  address: string | null;
  rating: number | null;
  reviewCount: number | null;
  profile: WebsiteProfile | null;
}

export const MAPS_NOTE = "Google Maps positions were not measured. They change with the searcher's location and need a location-based ranking tool.";
const NA = 'Not available';

export function siteFacts(p: WebsiteProfile | null): CompetitorEntity['site'] {
  if (!p?.readable) return null;
  const covered = p.services.filter((s) => s.status !== 'not_found');
  return {
    pagesChecked: p.pagesChecked,
    inventoryComplete: p.inventoryComplete,
    services: p.services.map(({ key, label, status }) => ({ key, label, status })),
    servicesCovered: covered.length,
    servicePages: covered.filter((s) => s.status === 'dedicated_page').length,
    locationPages: p.locationPages.length,
    tapToCall: p.tapToCallPages > 0,
    onlineBooking: p.onlineBooking,
    requestForm: p.requestForm,
    emergencyMessage: p.emergencyMessage !== null,
    trustSignals: Object.values(p.trust).filter(Boolean).length,
    secureAndMobile: p.https && p.mobileReady,
    collectedAt: p.collectedAt,
  };
}

type Site = NonNullable<CompetitorEntity['site']>;

interface Metric {
  key: string;
  label: string;
  value: (e: CompetitorEntity) => number | null;
  show: (v: number) => string;
  /** Differences up to this size count as level. */
  tolerance?: number;
  aheadText: (self: number, rival: number) => string;
  behindText: (self: number, rival: number, rivalName: string) => string;
}

const site = (f: (s: Site) => number | boolean) => (e: CompetitorEntity) => (e.site ? Number(f(e.site)) : null);
/** Absence is worded as "Not found": only a few pages of each website are read. */
const yesNo = (v: number) => (v ? 'Yes' : 'Not found');
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const num = (n: number) => n.toLocaleString('en-US');

const feature = (key: string, label: string, noun: string, f: (s: Site) => boolean): Metric => ({
  key,
  label,
  value: site(f),
  show: yesNo,
  aheadText: () => `Your website shows ${noun}. We did not find that on the competitor websites we checked.`,
  behindText: (_s, _r, name) => `${name} shows ${noun} on its website. We did not find that on yours.`,
});

const METRICS: Metric[] = [
  {
    key: 'rating', label: 'Google rating', value: (e) => e.rating, show: (v) => `${v.toFixed(1)} / 5`, tolerance: 0.05,
    aheadText: (s, r) => `Your ${s.toFixed(1)} Google rating is higher than the best competitor rating of ${r.toFixed(1)}.`,
    behindText: (s, r, n) => `${n} has a ${r.toFixed(1)} Google rating. Yours is ${s.toFixed(1)}.`,
  },
  {
    key: 'reviews', label: 'Google reviews', value: (e) => e.reviewCount, show: num,
    aheadText: (s, r) => `You have ${num(s)} Google reviews. The closest competitor has ${num(r)}.`,
    behindText: (s, r, n) => `${n} has ${num(r)} Google reviews. You have ${num(s)}.`,
  },
  {
    key: 'services', label: 'HVAC services named', value: site((s) => s.servicesCovered), show: (v) => `${v} of 6`,
    aheadText: (s, r) => `Your website names ${s} of the 6 HVAC services we looked for. The closest competitor names ${r}.`,
    behindText: (s, r, n) => `${n} names ${r} of the 6 HVAC services we looked for. Your website names ${s}.`,
  },
  {
    key: 'service_pages', label: 'Separate service pages', value: site((s) => s.servicePages), show: (v) => `${v} of 6`,
    aheadText: (s, r) => `You have separate pages for ${s} of 6 core HVAC services. The closest competitor has ${r}.`,
    behindText: (s, r, n) => `${n} has separate pages for ${r} of 6 core HVAC services. We found ${s} on your website.`,
  },
  {
    // The profile keeps at most LOCATION_PAGE_CAP pages, so a count at the cap means "at least".
    key: 'location_pages', label: 'Location pages found', value: site((s) => Math.min(s.locationPages, LOCATION_PAGE_CAP)),
    show: (v) => (v >= LOCATION_PAGE_CAP ? `${LOCATION_PAGE_CAP}+` : String(v)),
    aheadText: (s, r) => `You have ${s >= LOCATION_PAGE_CAP ? `${LOCATION_PAGE_CAP} or more location pages` : plural(s, 'location page')}. The closest competitor has ${r}.`,
    behindText: (s, r, n) => `${n} has ${r >= LOCATION_PAGE_CAP ? `${LOCATION_PAGE_CAP} or more location pages` : plural(r, 'location page')}. We found ${s} on your website.`,
  },
  feature('tap_to_call', 'Tap-to-call link', 'a tap-to-call phone link', (s) => s.tapToCall),
  feature('booking', 'Online booking', 'online booking', (s) => s.onlineBooking),
  feature('form', 'Enquiry form', 'an enquiry form', (s) => s.requestForm),
  feature('emergency', 'Emergency service message', 'an emergency or after-hours service message', (s) => s.emergencyMessage),
  {
    key: 'trust', label: 'Trust signals shown', value: site((s) => s.trustSignals), show: (v) => `${v} of 4`,
    aheadText: (s, r) => `Your website shows ${s} of 4 trust signals (licence, insurance, reviews, guarantee). The closest competitor shows ${r}.`,
    behindText: (s, r, n) => `${n} shows ${r} of 4 trust signals (licence, insurance, reviews, guarantee). We found ${s} on your website.`,
  },
  feature('secure_mobile', 'Secure and mobile-ready', 'a secure, mobile-ready setup', (s) => s.secureAndMobile),
];

function compare(metric: Metric, self: CompetitorEntity, rivals: CompetitorEntity[]): ComparisonRow {
  const own = metric.value(self);
  const values = rivals.map((r) => metric.value(r));
  const known = values.flatMap((v, i) => (v === null ? [] : [{ v, name: rivals[i]!.name }]));
  let outcome: CompareOutcome | null = null;
  let detail: string | null = null;
  if (own !== null && known.length) {
    const best = known.reduce((a, b) => (b.v > a.v ? b : a));
    const diff = own - best.v;
    const tol = metric.tolerance ?? 0;
    outcome = diff > tol ? 'ahead' : diff < -tol ? 'behind' : 'level';
    if (outcome === 'ahead') detail = metric.aheadText(own, best.v);
    if (outcome === 'behind') detail = metric.behindText(own, best.v, best.name.length > 60 ? `${best.name.slice(0, 59).trimEnd()}…` : best.name);
  }
  const cell = (v: number | null) => (v === null ? NA : metric.show(v));
  return { key: metric.key, label: metric.label, self: cell(own), competitors: values.map(cell), outcome, detail };
}

export function buildComparison(input: { self: CompetitorEntity; rivals: RivalFacts[]; unavailableReason?: string | null }): CompetitorComparison {
  const competitors = input.rivals.slice(0, 3).map((r): CompetitorEntity => ({
    name: r.name, website: r.website, address: r.address, rating: r.rating, reviewCount: r.reviewCount, onGoogle: true, site: siteFacts(r.profile),
  }));
  const mapsRankings = { measured: false as const, note: MAPS_NOTE };
  if (!competitors.length) {
    const limitation = input.unavailableReason ?? 'We could not confirm any HVAC competitor in your service area from Google data, so no comparison is shown.';
    return {
      status: 'unavailable', limitation, mapsRankings, self: input.self, competitors, rows: [], competitorsAhead: [], prospectAhead: [],
      position: { label: 'Not Checked', ahead: 0, level: 0, behind: 0, compared: 0, summary: limitation },
    };
  }
  const rows = METRICS.map((m) => compare(m, input.self, competitors));
  const count = (o: CompareOutcome) => rows.filter((r) => r.outcome === o).length;
  const [ahead, level, behind] = [count('ahead'), count('level'), count('behind')];
  const compared = ahead + level + behind;
  const label = !compared ? 'Not Checked' : behind > ahead ? 'Room to catch up' : ahead > behind ? 'Ahead in more areas' : 'Closely matched';
  const limits: string[] = [];
  if (competitors.length < 2) limits.push('Only one relevant HVAC competitor could be confirmed in your service area, so this comparison is limited.');
  // Say "no website" only when Google lists none; a listed site we failed to read is a different fact.
  const noSite = competitors.filter((c) => !c.site && !c.website).map((c) => c.name);
  const unread = competitors.filter((c) => !c.site && c.website).map((c) => c.name);
  if (noSite.length) limits.push(`Google lists no website for ${noSite.join(' or ')}, so only Google data is compared for ${noSite.length === 1 ? 'that business' : 'those businesses'}.`);
  if (unread.length) limits.push(`We could not read the website of ${unread.join(' or ')}, so only Google data is compared for ${unread.length === 1 ? 'that business' : 'those businesses'}.`);
  if (!input.self.website) limits.push('No website was found for your business, so website features are not compared.');
  else if (!input.self.site) limits.push('Your own website could not be read, so website features are not compared.');
  const who = competitors.length === 1 ? 'the local competitor' : `the strongest of ${competitors.length} local competitors`;
  return {
    status: limits.length ? 'limited' : 'complete',
    limitation: limits.length ? limits.join(' ') : null,
    mapsRankings,
    self: input.self,
    competitors,
    rows,
    competitorsAhead: rows.flatMap((r) => (r.outcome === 'behind' && r.detail ? [r.detail] : [])),
    prospectAhead: rows.flatMap((r) => (r.outcome === 'ahead' && r.detail ? [r.detail] : [])),
    position: {
      label, ahead, level, behind, compared,
      summary: compared
        ? `Measured against ${who} in each area, you are ahead in ${ahead}, level in ${level} and behind in ${behind} of the ${compared} areas compared.`
        : 'There was not enough matching data to compare your business with local competitors.',
    },
  };
}
