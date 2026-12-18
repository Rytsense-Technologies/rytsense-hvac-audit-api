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
  chatProviders: string[];
  /** Providers that also offer two-way SMS from the website widget. */
  smsProviders: string[];
  hasTagManager: boolean;
  bookingCtas: number;
  mixedContent: number;
  favicon: boolean;
  internalLinks: string[];
  /** Lower-cased visible text (capped), for phrase checks. */
  text: string;
  headers: { cacheControl: string | null; hsts: boolean; contentTypeOptions: boolean; frameProtection: boolean; csp: boolean };
}

const TEXT_CAP = 200_000;

/** Known online-booking widgets (self-serve slot booking). Matched against the raw HTML. */
export const BOOKING_SIGNATURES: [string, RegExp][] = [
  ['ServiceTitan', /servicetitan\.com\/(?:scheduler|webscheduler)|scheduler\.servicetitan|st-scheduler|stwidgetwebscheduler/i],
  ['Housecall Pro', /book\.housecallpro\.com|housecallpro\.com\/(?:book|online-booking)|hcp-booking|housecall-pro-booking/i],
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
  const ldScripts = root.querySelectorAll('script[type="application/ld+json"]');
  const jsonLdTotal = ldScripts.length;
  let jsonLdInvalid = 0;
  for (const s of ldScripts) {
    try {
      collectLdTypes(JSON.parse(s.textContent || ''), jsonLdTypes);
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
  const internal = new Set<string>();
  for (const a of root.querySelectorAll('a[href]')) {
    const href = (a.getAttribute('href') ?? '').trim();
    const lower = href.toLowerCase();
    if (lower.startsWith('tel:')) {
      tel.total += 1;
      if (within(a, 'header')) tel.inHeader += 1;
      else if (within(a, 'footer')) tel.inFooter += 1;
      continue;
    }
    if (lower.startsWith('sms:')) {
      smsLinks += 1;
      continue;
    }
    if (BOOK_CTA.test(a.textContent || '') || BOOK_CTA.test(a.getAttribute('aria-label') ?? '')) bookingCtas += 1;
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
  for (const b of root.querySelectorAll('button')) if (BOOK_CTA.test(b.textContent || '')) bookingCtas += 1;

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
    chatProviders: CHAT_SIGNATURES.filter(([, re]) => re.test(html)).map(([n]) => n),
    smsProviders: CHAT_SIGNATURES.filter(([, re, sms]) => sms && re.test(html)).map(([n]) => n),
    hasTagManager: TAG_MANAGER.test(html),
    bookingCtas,
    mixedContent,
    favicon: !!root.querySelector('link[rel~="icon" i], link[rel="shortcut icon" i], link[rel="apple-touch-icon" i]'),
    internalLinks: [...internal],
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
