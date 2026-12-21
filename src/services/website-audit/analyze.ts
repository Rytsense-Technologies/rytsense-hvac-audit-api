/**
 * Page analysis for the instant website audit: one fetched HTML page -> measured signals.
 *
 * Pure functions, no I/O. Only what is present in the HTML the server returned is measured;
 * content injected later by JavaScript is invisible here, so callers must treat "not found"
 * as "not found in the page HTML", never as proof that something is missing on the live site.
 */
import { NodeType, parse, type HTMLElement, type Node } from 'node-html-parser';

export interface FormSignal {
  /** Visible fields a visitor fills in (input except hidden/submit/button/reset/image, select, textarea). */
  fieldCount: number;
  /** Has an email, phone or name field: a lead (quote/contact) form, not a search box. */
  isLeadForm: boolean;
}

export interface PageSignals {
  url: string;
  statusCode: number;
  https: boolean;
  bytes: number;
  /** Visible text length; a near-empty page usually means content is rendered by JavaScript. */
  textLength: number;
  wordCount?: number;
  title: string | null;
  metaDescription: string | null;
  canonical: string | null;
  robotsMeta: string | null;
  xRobotsTag: string | null;
  lang: string | null;
  viewport: string | null;
  h1s: string[];
  h2s?: string[];
  headingLevels: number[];
  images: number;
  imagesWithAlt: number;
  missingAltSrcs: string[];
  ogTitle: boolean;
  ogImage: boolean;
  jsonLdTypes: string[];
  jsonLdTotal: number;
  jsonLdInvalid: number;
  microdataTypes: string[];
  telLinks: { total: number; inHeader: number; inFooter: number };
  smsLinks: number;
  forms: FormSignal[];
  bookingProviders: string[];
  /** Embedded customer-review widgets (loaded by script, so their text is not in the HTML). Absent in older stored profiles. */
  reviewWidgets?: string[];
  chatProviders: string[];
  /** Providers that also offer two-way SMS from the website widget. */
  smsProviders: string[];
  hasTagManager: boolean;
  bookingCtas: number;
  mixedContent: number;
  favicon: boolean;
  internalLinks: string[];
  /** Phone numbers in tel: links and structured data, as 10-digit US numbers. */
  phones?: string[];
  /** Places named in structured data (areaServed) or in a visible "service areas: A, B" list. */
  areasServed?: string[];
  /** Links or buttons asking for a quote, estimate or service request. */
  requestCtas?: number;
  /** Lower-cased visible text (capped), for phrase checks. */
  text: string;
  headers: { cacheControl: string | null; hsts: boolean; contentTypeOptions: boolean; frameProtection: boolean; csp: boolean };
}

const TEXT_CAP = 200_000;

/** Known customer-review widgets, matched against the raw HTML. Each embeds real reviews on the page. */
export const REVIEW_WIDGET_SIGNATURES: [string, RegExp][] = [
  ['Trustindex', /cdn\.trustindex\.io|trustindex\.io\/loader/i],
  ['Birdeye', /birdeye\.com\/(?:embed|widget)|birdeye-widget/i],
  ['NiceJob', /nicejob\.(?:co|com)\/(?:widgets|reviews)|cdn\.nicejob/i],
  ['Reviews on My Website', /reviewsonmywebsite\.com/i],
  ['EmbedSocial', /embedsocial\.com\/(?:cdk|admin\/mini_reviews|api\/reviews)/i],
  ['Grade.us', /grade\.us\/[^"' ]*widget/i],
];

/** Known online-booking widgets (self-serve slot booking). Matched against the raw HTML. */
export const BOOKING_SIGNATURES: [string, RegExp][] = [
  ['ServiceTitan', /servicetitan\.com\/(?:scheduler|webscheduler)|scheduler\.servicetitan|st-scheduler|stwidgetwebscheduler/i],
  ['Housecall Pro', /book\.housecallpro\.com|housecallpro\.com\/(?:book|online-booking)|hcp-booking|housecall-pro-booking|HCPWidget\.openModal|housecallpro\.com\/website_builder\/api\/configurations\/online_booking/i],
  ['Jobber', /clienthub\.getjobber\.com\/(?:booking|hubs)|getjobber\.com\/booking|jobber-booking/i],
  ['Schedule Engine', /scheduleengine\.(?:net|com)|se-widget|schedule-engine/i],
  ['Calendly', /calendly\.com\//i],
  ['Acuity', /acuityscheduling\.com/i],
  ['Setmore', /setmore\.com/i],
  ['Workiz', /workiz\.com\/(?:online-booking|book)/i],
  ['FieldEdge', /fieldedge\.com\/(?:book|online)/i],
  ['Square Appointments', /squareup\.com\/appointments|square\.site\/book/i],
];

/** Known chat widgets. The third value marks widgets that continue the chat by text message. */
export const CHAT_SIGNATURES: [string, RegExp, boolean][] = [
  ['Podium', /podium\.com|connect\.podium/i, true],
  ['Birdeye', /birdeye\.com\/(?:embed|widget)|birdeye-widget/i, true],
  ['LeadConnector', /leadconnectorhq\.com|msgsndr\.com/i, true],
  ['Smith.ai', /smith\.ai/i, false],
  ['Intercom', /widget\.intercom\.io|intercomcdn/i, false],
  ['Drift', /js\.driftt\.com|drift\.com\/(?:include|widget)/i, false],
  ['LiveChat', /livechatinc\.com|cdn\.livechat/i, false],
  ['Tawk.to', /embed\.tawk\.to/i, false],
  ['Tidio', /code\.tidio\.co/i, false],
  ['Zendesk Chat', /static\.zdassets\.com|zopim/i, false],
  ['Crisp', /client\.crisp\.chat/i, false],
  ['Olark', /static\.olark\.com/i, false],
  ['HubSpot Chat', /js\.usemessages\.com/i, false],
  ['Ngage', /ngagelive\.com/i, false],
  ['ApexChat', /apexchat\.(?:com|net)/i, false],
];

const TAG_MANAGER = /googletagmanager\.com\/gtm\.js|gtm\.js\?id=|segment\.com\/analytics\.js/i;
const BOOK_CTA = /\b(book|schedule)\b/i;
const REQUEST_CTA = /\b(request|get|free)\b.{0,20}\b(quote|estimate|service|appointment|consultation)\b|\bcontact us\b/i;

/**
 * A viewport tag that fits the page to the phone's screen: width=device-width, or
 * initial-scale=1, which browsers treat the same way when no width is given.
 */
export function isMobileViewport(viewport: string | null | undefined): boolean {
  const v = viewport ?? '';
  return /width\s*=\s*device-width/i.test(v) || (!/(?:^|[\s,;])width\s*=\s*\d/i.test(v) && /initial-scale\s*=\s*1(?:\.0*)?(?![\d.])/i.test(v));
}

/** "+1 (614) 555-0142" -> "6145550142"; null when it is not a US number. */
export function usPhoneDigits(raw: string | null | undefined): string | null {
  const digits = (raw ?? '').replace(/(?:ext|x|;).*$/i, '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return /^[2-9]\d{9}$/.test(digits) ? digits : null;
}

/** telephone and areaServed values from JSON-LD. */
function collectLdFacts(node: unknown, phones: Set<string>, areas: Set<string>, depth = 0): void {
  if (depth > 6 || node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((n) => collectLdFacts(n, phones, areas, depth + 1));
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === 'telephone') {
      const p = typeof v === 'string' ? usPhoneDigits(v) : null;
      if (p) phones.add(p);
    } else if (k === 'areaServed') {
      for (const a of Array.isArray(v) ? v : [v]) {
        const name = typeof a === 'string' ? a : a && typeof a === 'object' ? (a as { name?: unknown }).name : null;
        if (typeof name === 'string') for (const part of name.split(',')) addArea(areas, part);
      }
    } else if (v && typeof v === 'object') collectLdFacts(v, phones, areas, depth + 1);
  }
}

// Whole states are not a city or area page target (New York and Washington are also cities).
const US_STATES = /^(?:Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming)$/i;
/** A state named inside a longer phrase: "Central Ohio", "Northern Kentucky". */
const STATE_WORD = /\b(?:Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|Ohio|Oklahoma|Oregon|Pennsylvania|Tennessee|Texas|Utah|Vermont|Virginia|Wisconsin|Wyoming)\b(?! City| Beach)/i;
const STATE_CODES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));
/**
 * Words that never belong to a place name in a list of service areas. They come from menus,
 * headings and sentences that run on after the list ("Columbus and Beyond. We ...",
 * "Tulsa, OK View All", "Dowd Heat & Air").
 */
const NOT_PLACE_WORDS = new Set(
  ('a about across all also an and any area areas at award awards beyond bill blog book business businesses call careers cities ' +
    'commercial communities community company contact cooling coupons custom customers estimate estimates faq financing for free ' +
    'furnace get heat heating home homes hvac in including install installation it learn local location locations login maintenance ' +
    'many menu more much nearby neighboring of offers on or other others our pay plumbing plus policy privacy proudly read ' +
    'recognition regions repair repairs request residential reviews schedule search serve served service services serving shop ' +
    'specials surrounding team terms testimonials the their these this those throughout to today us usa we why with you your ' +
    'ac air conditioning electrical emergency estimate who what where copyright rights reserved').split(' '),
);
/** Regions rather than towns: skipped without ending the list. */
const REGION = /^(?:Greater|Metro|Central|Northern|Southern|Eastern|Western|Upstate|Downstate) |^(?:Tri-State|Metro) Area$| Area$/;
const PLACE_WORD = /^(?:(?:St|Ft|Mt)\.|[A-Z][a-zA-Z'’-]*[a-z]|[A-Z]{4,})$/;

type AreaItem = { kind: 'place'; name: string } | { kind: 'skip' } | { kind: 'stop' };

const titleCase = (w: string) => (/^[A-Z]{4,}$/.test(w) ? w[0] + w.slice(1).toLowerCase() : w);

/** One list item -> a place name, a region or code to skip, or something that ends the list. */
export function classifyArea(raw: string): AreaItem {
  let name = raw.replace(/\s+/g, ' ').replace(/^[\s,.;:-]+|[\s,.;:]+$/g, '').trim();
  if (!name) return { kind: 'skip' };
  if (/^(?:US|USA)(?:-[A-Z]{2})?$/.test(name) || /^[A-Z]{2}-[A-Z]{2,3}$/.test(name)) return { kind: 'skip' }; // "US-OH"
  // "Columbus, OH Dublin, OH Powell": the state code of the previous town starts this item.
  const words = name.split(' ');
  while (words.length > 1 && STATE_CODES.has(words[0]!)) words.shift();
  if (words.length === 1 && STATE_CODES.has(words[0]!)) return { kind: 'skip' };
  name = words.join(' ');
  if (/\d/.test(name)) return { kind: 'stop' };
  if (US_STATES.test(name) || STATE_WORD.test(name) || REGION.test(name)) return { kind: 'skip' };
  if (words.length > 3 || name.length < 3 || name.length > 30) return { kind: 'stop' };
  // A direction on its own ("North", "Downtown") is part of a phrase, not a town.
  if (words.length === 1 && /^(?:North|South|East|West|Northeast|Northwest|Southeast|Southwest|Downtown|Uptown|Central)$/.test(words[0]!)) return { kind: 'stop' };
  if (!words.every((w) => PLACE_WORD.test(w) && !NOT_PLACE_WORDS.has(w.toLowerCase()))) return { kind: 'stop' };
  if (words.length === 1 && /^(?:St|Ft|Mt)\.$/.test(words[0]!)) return { kind: 'stop' };
  return { kind: 'place', name: words.map(titleCase).join(' ') };
}

const STATE_NAME_WORDS = 'alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming';
const SLUG_STATE_SUFFIX = new RegExp(`\\s(?:${[...STATE_CODES].map((c) => c.toLowerCase()).join('|')}|${STATE_NAME_WORDS})$`);

/**
 * The town in a location page's own address: "/locations/highlands-ranch/" -> "Highlands Ranch",
 * "/location/mesa-arizona/air-conditioning/" -> "Mesa", "/service-areas/dublin-oh/" -> "Dublin".
 * Null when the segment is not a clean place name ("/locations/hvac-services/").
 */
export function areaFromLocationPath(pathname: string): string | null {
  const parts = pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p).toLowerCase());
  const i = parts.findIndex((p) => /^(?:service-areas?|areas?-(?:we-)?served?|areas-we-serve|locations?|cities)$/.test(p));
  const seg = i >= 0 ? parts[i + 1] : undefined;
  if (!seg || !/^[a-z][a-z.'-]*$/.test(seg)) return null;
  let words = seg.replace(/[-_]+/g, ' ').trim();
  if (US_STATES.test(words)) return null; // a whole state: /locations/west-virginia/
  for (let n = 0; n < 2 && SLUG_STATE_SUFFIX.test(words); n += 1) words = words.replace(SLUG_STATE_SUFFIX, '').trim();
  // /service-area/edwardsville-office names the town, not a place called "Edwardsville Office".
  words = words.replace(/\s+(?:office|branch|location|showroom|shop|hq|headquarters)$/, '').trim();
  if (!words) return null;
  const cap = (w: string) => w[0]!.toUpperCase() + w.slice(1);
  // "mcadenville" -> "McAdenville", "mckinney" -> "McKinney".
  const name = words.split(' ').map((w) => (w === 'st' || w === 'ft' || w === 'mt' ? `${cap(w)}.` : /^mc[a-z]{3,}$/.test(w) ? `Mc${cap(w.slice(2))}` : cap(w))).join(' ');
  const item = classifyArea(name);
  return item.kind === 'place' ? item.name : null;
}

function addArea(areas: Set<string>, raw: string): void {
  const item = classifyArea(raw);
  if (item.kind === 'place' && ![...areas].some((a) => a.toLowerCase() === item.name.toLowerCase())) areas.add(item.name);
}

const AREA_TRIGGER = /\b(?:service areas?|areas (?:we )?serve[ds]?|areas served|cities (?:we )?serve[ds]?|communities (?:we )?serve[ds]?|proudly serving|we serve|serving)\b(?:\s+(?:the\s+)?(?:following\s+)?(?:areas|cities|communities|towns)\b(?:\s+of)?)?\s*[:\-–—]?\s*/gi;
const AREA_SEPARATOR = /(\s*\n\s*|\s*,\s*(?:and\s+|&\s*)?|\s+and\s+|\s*&\s*|\s*[|•·/]\s*|\s+-\s+)/;

/**
 * Places named in a "Service areas: Columbus, Dublin and Westerville." list. Each item must
 * look like a town name; the list ends at the first item that does not (a sentence, a menu
 * word, a person or a company). A list of two is accepted only when it ends cleanly and
 * neither item needed tidying; otherwise three or more towns are needed.
 */
export function listedAreas(text: string): string[] {
  const out = new Set<string>();
  // "St. Louis" must not end the sentence.
  const prepared = text.replace(/\b(St|Ft|Mt)\. (?=[A-Z])/g, '$1\u2024');
  for (const m of prepared.matchAll(AREA_TRIGGER)) {
    let segment = prepared.slice(m.index! + m[0].length, m.index! + m[0].length + 800);
    const end = segment.search(/[.!?:](?:\s|$)/);
    if (end >= 0) segment = segment.slice(0, end);
    const found: string[] = [];
    let tidied = false;
    let invalid = false;
    const parts = segment.split(AREA_SEPARATOR);
    for (let i = 0; i < parts.length; i += 2) {
      const piece = parts[i]!.replace(/\u2024/g, '. ').trim();
      const afterLineBreak = i > 0 && parts[i - 1]!.includes('\n');
      if (!piece) continue;
      // The capitalised start of the piece: "Ladue since 1990" -> "Ladue", then the list ends.
      const lead = piece.match(/^(?:(?:St|Ft|Mt)\. )?(?:[A-Z][A-Za-z'’.-]*)(?: [A-Z][A-Za-z'’.-]*)*/)?.[0] ?? '';
      if (!lead) { invalid = true; break; }
      // "Dallas, Tarrant, Denton & Collin Counties": the list was of counties, not towns.
      if (/ (?:Counties|Parishes|Regions)$/.test(lead)) { found.length = 0; invalid = true; break; }
      // A new line that reads on as a sentence ("Improving homes since 1914") is not a town.
      if (afterLineBreak && lead.length < piece.length) break;
      const item = classifyArea(lead);
      if (item.kind === 'stop') { invalid = true; break; }
      if (item.kind === 'skip') { tidied = true; continue; }
      if (item.name.toLowerCase() !== lead.toLowerCase()) tidied = true;
      found.push(item.name);
      if (lead.length < piece.length) break; // the sentence goes on in lower case: a clean end
    }
    const unique = [...new Set(found)];
    const trusted = unique.length >= 3 || (unique.length === 2 && !tidied && !invalid);
    if (trusted) for (const a of unique) addArea(out, a);
  }
  return out.size >= 2 ? [...out] : [];
}

const clean = (s: string | undefined | null) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t ? t : null;
};

function meta(root: HTMLElement, selector: string): string | null {
  return clean(root.querySelector(selector)?.getAttribute('content'));
}

function within(el: HTMLElement, tag: 'header' | 'footer'): boolean {
  for (let p: HTMLElement | null = el.parentNode; p && p.tagName; p = p.parentNode) {
    const name = p.tagName.toLowerCase();
    if (name === tag) return true;
    if (tag === 'header' && name === 'nav') return true;
    const cls = `${p.getAttribute('class') ?? ''} ${p.getAttribute('id') ?? ''}`.toLowerCase();
    if (cls.includes(tag) || (tag === 'header' && /\b(top-?bar|topbar|masthead|navbar)\b/.test(cls))) return true;
  }
  return false;
}

/** @type -> flat list of types (handles arrays, @graph and nested items). */
function collectLdTypes(node: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((n) => collectLdTypes(n, out, depth + 1));
    return;
  }
  const obj = node as Record<string, unknown>;
  const t = obj['@type'];
  if (typeof t === 'string') out.add(t);
  else if (Array.isArray(t)) t.forEach((x) => typeof x === 'string' && out.add(x));
  for (const [k, v] of Object.entries(obj)) {
    if (k !== '@type' && v && typeof v === 'object') collectLdTypes(v, out, depth + 1);
  }
}

/**
 * Page text for finding a list of service areas: element boundaries become line breaks, so a
 * town in one element never merges with a menu word or sentence in the next, and navigation
 * menus and page headers are skipped.
 */
export function areaText(node: Node): string {
  const parts: string[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === NodeType.TEXT_NODE) {
      parts.push(n.text);
      return;
    }
    if (n.nodeType !== NodeType.ELEMENT_NODE) return;
    const el = n as HTMLElement;
    const tag = (el.rawTagName ?? '').toLowerCase();
    if (HIDDEN_TEXT_TAGS.has(tag) || tag === 'nav' || tag === 'header' || el.getAttribute?.('role') === 'navigation') return;
    const inline = INLINE_TAGS.has(tag);
    if (!inline) parts.push('\n');
    for (const c of n.childNodes) walk(c);
    parts.push(inline ? '' : '\n');
  };
  walk(node);
  return parts.join('').replace(/[ \t\r\f\v\u00a0]+/g, ' ').replace(/ ?\n[\s]*/g, '\n').trim();
}
const INLINE_TAGS = new Set(['a', 'span', 'strong', 'b', 'em', 'i', 'u', 'small', 'abbr', 'mark', 'sup', 'sub', 'font', 'label']);

/** Elements whose text is never shown to a visitor (code, styles, data, fallbacks, templates). */
const HIDDEN_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'head', 'iframe', 'object']);

/**
 * Text a visitor can read. Script (including JSON-LD), style, noscript, template and svg
 * content is skipped, so code and structured data never count as page wording.
 */
export function visibleText(node: Node): string {
  const parts: string[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === NodeType.TEXT_NODE) {
      parts.push(n.text);
      return;
    }
    if (n.nodeType !== NodeType.ELEMENT_NODE) return;
    const tag = ((n as HTMLElement).rawTagName ?? '').toLowerCase();
    if (HIDDEN_TEXT_TAGS.has(tag)) return;
    for (const c of n.childNodes) walk(c);
    // Block boundaries become spaces so words from neighbouring elements do not merge.
    parts.push(' ');
  };
  walk(node);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function sameSite(a: URL, b: URL): boolean {
  return a.hostname.replace(/^www\./, '') === b.hostname.replace(/^www\./, '');
}

export function analyzePage(input: { url: string; statusCode: number; headers: Record<string, string | string[] | undefined>; body: Buffer }): PageSignals {
  const html = input.body.toString('utf8');
  const pageUrl = new URL(input.url);
  const root = parse(html, { comment: false, blockTextElements: { script: true, style: true, noscript: true, pre: true } });
  const header = (k: string) => {
    const v = input.headers[k];
    return Array.isArray(v) ? v.join(', ') : v ?? null;
  };

  const jsonLdTypes = new Set<string>();
  const phones = new Set<string>();
  const areas = new Set<string>();
  const ldScripts = root.querySelectorAll('script[type="application/ld+json"]');
  const jsonLdTotal = ldScripts.length;
  let jsonLdInvalid = 0;
  for (const s of ldScripts) {
    try {
      const ld: unknown = JSON.parse(s.textContent || '');
      collectLdTypes(ld, jsonLdTypes);
      collectLdFacts(ld, phones, areas);
    } catch {
      jsonLdInvalid += 1;
    }
  }
  const microdataTypes = new Set<string>();
  for (const el of root.querySelectorAll('[itemtype]')) {
    const t = (el.getAttribute('itemtype') ?? '').split('/').pop();
    if (t) microdataTypes.add(t);
  }

  const tel = { total: 0, inHeader: 0, inFooter: 0 };
  let smsLinks = 0;
  let bookingCtas = 0;
  let requestCtas = 0;
  const internal = new Set<string>();
  for (const a of root.querySelectorAll('a[href]')) {
    const href = (a.getAttribute('href') ?? '').trim();
    const lower = href.toLowerCase();
    if (lower.startsWith('tel:')) {
      tel.total += 1;
      const p = usPhoneDigits(href.slice(4));
      if (p) phones.add(p);
      if (within(a, 'header')) tel.inHeader += 1;
      else if (within(a, 'footer')) tel.inFooter += 1;
      continue;
    }
    if (lower.startsWith('sms:')) {
      smsLinks += 1;
      continue;
    }
    if (BOOK_CTA.test(a.textContent || '') || BOOK_CTA.test(a.getAttribute('aria-label') ?? '')) bookingCtas += 1;
    if (REQUEST_CTA.test(a.textContent || '')) requestCtas += 1;
    if (lower.startsWith('#') || lower.startsWith('mailto:') || lower.startsWith('javascript:')) continue;
    try {
      const u = new URL(href, pageUrl);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && sameSite(u, pageUrl)) {
        u.hash = '';
        internal.add(u.toString());
      }
    } catch {
      /* ignore malformed links */
    }
  }
  // Script-driven buttons: <a onclick="HCPWidget.openModal()">Book Online</a> has no href.
  const scripted = [...root.querySelectorAll('a'), ...root.querySelectorAll('[role="button"]')].filter((el) => !el.hasAttribute('href') && el.tagName !== 'BUTTON');
  for (const b of [...root.querySelectorAll('button'), ...new Set(scripted)]) {
    if (BOOK_CTA.test(b.textContent || '')) bookingCtas += 1;
    if (REQUEST_CTA.test(b.textContent || '')) requestCtas += 1;
  }

  const forms: FormSignal[] = root.querySelectorAll('form').map((f) => {
    let count = 0;
    let lead = false;
    for (const el of f.querySelectorAll('input, select, textarea')) {
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (tag === 'input' && ['hidden', 'submit', 'button', 'reset', 'image'].includes(type)) continue;
      count += 1;
      const name = `${el.getAttribute('name') ?? ''} ${el.getAttribute('id') ?? ''} ${el.getAttribute('autocomplete') ?? ''}`.toLowerCase();
      if (type === 'email' || type === 'tel' || /e-?mail|phone|tel|name/.test(name)) lead = true;
    }
    return { fieldCount: count, isLeadForm: lead };
  });

  let mixedContent = 0;
  if (pageUrl.protocol === 'https:') {
    for (const el of root.querySelectorAll('img[src], script[src], iframe[src], link[href][rel~="stylesheet"], source[src], video[src], audio[src]')) {
      const v = (el.getAttribute('src') ?? el.getAttribute('href') ?? '').trim().toLowerCase();
      if (v.startsWith('http://')) mixedContent += 1;
    }
  }

  const imgs = root.querySelectorAll('img');
  const imagesWithAltList = imgs.filter((i) => (i.getAttribute('alt') ?? '').trim() !== '' || i.getAttribute('role') === 'presentation' || i.getAttribute('alt') === '');
  const missingAltSrcs = imgs
    .filter((i) => !imagesWithAltList.includes(i))
    .map((i) => clean(i.getAttribute('src') ?? i.getAttribute('data-src')) ?? '[inline/no-src]')
    .slice(0, 5);
  const headingLevels = root.querySelectorAll('h1, h2, h3, h4, h5, h6').map((h) => Number(h.tagName.slice(1)));
  const bodyText = visibleText(root.querySelector('body') ?? root);
  const bodyNode = root.querySelector('body') ?? root;
  for (const a of listedAreas(areaText(bodyNode).slice(0, TEXT_CAP))) addArea(areas, a);

  return {
    url: input.url,
    statusCode: input.statusCode,
    https: pageUrl.protocol === 'https:',
    bytes: input.body.length,
    textLength: bodyText.length,
    wordCount: bodyText ? bodyText.split(/\s+/).filter(Boolean).length : 0,
    title: clean(root.querySelector('title')?.textContent),
    metaDescription: meta(root, 'meta[name="description" i]'),
    canonical: clean(root.querySelector('link[rel="canonical" i]')?.getAttribute('href')),
    robotsMeta: meta(root, 'meta[name="robots" i]'),
    xRobotsTag: header('x-robots-tag'),
    lang: clean(root.querySelector('html')?.getAttribute('lang')),
    viewport: meta(root, 'meta[name="viewport" i]'),
    h1s: root.querySelectorAll('h1').map((h) => clean(h.textContent) ?? '').filter(Boolean),
    h2s: root.querySelectorAll('h2').map((h) => clean(h.textContent) ?? '').filter(Boolean).slice(0, 10),
    headingLevels,
    images: imgs.length,
    imagesWithAlt: imagesWithAltList.length,
    missingAltSrcs,
    ogTitle: !!meta(root, 'meta[property="og:title" i]'),
    ogImage: !!meta(root, 'meta[property="og:image" i]'),
    jsonLdTypes: [...jsonLdTypes],
    jsonLdTotal,
    jsonLdInvalid,
    microdataTypes: [...microdataTypes],
    telLinks: tel,
    smsLinks,
    forms,
    bookingProviders: BOOKING_SIGNATURES.filter(([, re]) => re.test(html)).map(([n]) => n),
    reviewWidgets: REVIEW_WIDGET_SIGNATURES.filter(([, re]) => re.test(html)).map(([n]) => n),
    chatProviders: CHAT_SIGNATURES.filter(([, re]) => re.test(html)).map(([n]) => n),
    smsProviders: CHAT_SIGNATURES.filter(([, re, sms]) => sms && re.test(html)).map(([n]) => n),
    hasTagManager: TAG_MANAGER.test(html),
    bookingCtas,
    mixedContent,
    favicon: !!root.querySelector('link[rel~="icon" i], link[rel="shortcut icon" i], link[rel="apple-touch-icon" i]'),
    internalLinks: [...internal],
    phones: [...phones],
    areasServed: [...areas].slice(0, 40),
    requestCtas,
    text: bodyText.toLowerCase().slice(0, TEXT_CAP),
    headers: {
      cacheControl: header('cache-control'),
      hsts: !!header('strict-transport-security'),
      contentTypeOptions: (header('x-content-type-options') ?? '').toLowerCase().includes('nosniff'),
      frameProtection: !!header('x-frame-options') || /frame-ancestors/i.test(header('content-security-policy') ?? ''),
      csp: !!header('content-security-policy'),
    },
  };
}
