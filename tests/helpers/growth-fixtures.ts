/** Builders for growth report inputs, plus a small text/link reader for generated PDFs. */
import { inflateSync } from 'node:zlib';

import { loadCatalogue, loadReportRules, scoreCheck, type CheckInput } from '../../src/hvac-audit/scoring';
import type { GrowthInputs } from '../../src/services/growth/build';
import type { RivalFacts } from '../../src/services/growth/competitors';
import type { CheckRow } from '../../src/services/growth/findings';
import { SERVICE_KEYS, SERVICE_LABELS, type ServiceKey, type ServiceStatus, type WebsiteProfile } from '../../src/services/website-audit/profile';

export const BRANDING = { bookingUrl: 'https://www.rytsensetech.com/hvac/book-a-demo/', websiteUrl: 'https://www.rytsensetech.com', contactEmail: 'team@rytsense.example', contactPhone: '+1 (555) 010-0199' };

export function profile(over: Partial<WebsiteProfile> = {}, services: Partial<Record<ServiceKey, ServiceStatus>> = {}): WebsiteProfile {
  const status = { ac_repair: 'mentioned', hvac_installation: 'mentioned', emergency_hvac: 'mentioned', heating_cooling: 'dedicated_page', ac_maintenance: 'dedicated_page', commercial_hvac: 'not_found', ...services } as Record<ServiceKey, ServiceStatus>;
  return {
    version: 1, url: 'https://northside.example/', collectedAt: '2026-12-20T10:00:00.000Z', readable: true, failure: null, businessCategory: 'hvac', pagesChecked: 8, inventoryComplete: true,
    services: SERVICE_KEYS.map((key) => ({ key, label: SERVICE_LABELS[key], status: status[key], url: status[key] === 'dedicated_page' ? `https://northside.example/${key}/` : null })),
    locationPages: ['https://northside.example/service-areas/dublin/'], serviceAreas: ['Columbus', 'Dublin', 'Westerville', 'Hilliard'], areasWithPage: ['Dublin'],
    phones: ['6145550142'], tapToCallPages: 8, onlineBooking: false, requestForm: true, shortestForm: 7, requestCta: true, chat: false, emergencyMessage: '24/7',
    trust: { licence: true, insurance: true, reviews: false, guarantee: false }, financing: false, freeEstimate: true, https: true, mobileReady: true,
    ...over,
  };
}

const NUMERIC_NOTE = 'Measured during the audit.';
export function row(id: string, input: CheckInput, source: CheckRow['source'] = 'crawler', note = NUMERIC_NOTE, evidence: Record<string, unknown> = {}): CheckRow {
  const check = loadCatalogue().checks.find((c) => c.id === id)!;
  const r = scoreCheck(check, { values: { [id]: input } }, loadReportRules());
  return {
    audit_id: 'a', catalogue_version: loadCatalogue().version, check_id: id, raw_value: r.value, status: r.status, factor: r.factor === null ? null : String(r.factor),
    earned: String(r.earned), assessed: String(r.assessed), lost: String(r.lost), source, evidence: { note, ...evidence }, updated_by: 'test', updated_at: new Date('2026-12-20T10:01:00Z'),
  };
}

export const websiteRows = (): CheckRow[] => [
  row('F13', 0.75, 'crawler', '6 of 8 pages we checked have both a page title and a description for Google.'),
  row('F14', 'Pass', 'crawler', 'Main heading on your homepage: "Heating and Air Conditioning Repair in Columbus".'),
  row('F15', 0.4, 'crawler', '2 of 5 HVAC services mentioned on your website have their own page. No separate page was found for AC repair, HVAC installation and Emergency HVAC repair.'),
  row('F16', 0.25, 'crawler', 'Your website names 4 service areas and 1 of them has its own page. No separate page was found for Columbus, Westerville and Hilliard.'),
  row('F21', 41, 'api', 'Mobile speed score: 41/100.'),
  row('F22', 'Pass', 'crawler', 'Secure (HTTPS); has a mobile viewport setting.'),
  row('F23', 'Partial', 'crawler', 'x', { hasRobots: true, hasSitemap: true, hasCanonical: false }),
  row('F24', 'Partial', 'crawler', 'x'),
  row('C01', 'Pass', 'crawler', 'A tap-to-call link is at the top of 8 of 8 pages we checked.'),
  row('C05', 'Partial', 'crawler', 'A request form was found, but no self-serve booking calendar.'),
  row('C06', 7, 'crawler', 'Your shortest quote or contact form has 7 fields.'),
  row('C09', 'Partial', 'crawler', 'Both a call link and a book or schedule button appear on 3 of 8 pages we checked.'),
  row('C10', 'Partial', 'crawler', 'Shown on your site: licence, insurance.'),
  row('C13', 'Pass', 'crawler', 'After-hours promise found: "24/7".'),
];
export const googleRows = (): CheckRow[] => [
  // Google's API has no HVAC place type (it reports "General Contractor"), so only a reviewer
  // who has seen the Business Profile can record the main category.
  row('F02', 'Pass', 'reviewer', 'Reviewer confirmed the main category in the Business Profile is "HVAC contractor".'),
  row('F08', 0.35, 'api'),
  row('F09', 4.6, 'api'),
  row('F29', 30, 'ai_run', 'AI visibility score: 30/100', { named: 9, answers: 30 }),
];

export const rival = (over: Partial<RivalFacts> = {}, p: WebsiteProfile | null = profile({ url: 'https://rival.example/', onlineBooking: true, locationPages: ['a', 'b', 'c', 'd', 'e', 'f'] }, { ac_repair: 'dedicated_page', hvac_installation: 'dedicated_page', emergency_hvac: 'dedicated_page' })): RivalFacts => ({
  name: 'Capital City Heating & Cooling', website: 'https://rival.example/', address: 'Columbus, OH', rating: 4.8, reviewCount: 512, profile: p, ...over,
});

export function inputs(over: { audit?: Partial<GrowthInputs['audit']> } & Partial<Omit<GrowthInputs, 'audit'>> = {}): GrowthInputs {
  const { audit, ...rest } = over;
  return {
    audit: {
      website: 'https://northside.example/', submittedAt: new Date('2026-12-20T09:59:00Z'), noGbp: false, submittedCompany: null, businessName: 'Northside Heating & Cooling', placeId: 'ChIJNorthside12345',
      city: 'Columbus', address: '123 Main St, Columbus, OH 43215, USA', phone: '(614) 555-0142', googleWebsite: 'https://www.northside.example/', rating: 4.6, reviewCount: 120, googleCategory: null,
      hasHours: true, rivalsStatus: 'completed', googleCollectedAt: '2026-12-20T10:01:00.000Z', ...audit,
    },
    profile: profile(), rows: [...websiteRows(), ...googleRows()], corrections: [],
    rivals: [rival(), rival({ name: 'Buckeye Comfort Services', website: 'https://buckeye.example/', rating: 4.7, reviewCount: 298 }, profile({ url: 'https://buckeye.example/' })), rival({ name: 'Franklin Air Pros', website: null, rating: 4.4, reviewCount: 221 }, null)],
    ...rest,
  };
}

/** No Google data at all (key missing, listing not found or API down). */
export const NO_GOOGLE: Partial<GrowthInputs['audit']> = { businessName: null, placeId: null, city: null, address: null, phone: null, googleWebsite: null, rating: null, reviewCount: null, googleCategory: null, hasHours: false, rivalsStatus: null, googleCollectedAt: null };

const WIN: Record<number, string> = { 0x85: '…', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—' };
/** Glyph code to text, from a font's ToUnicode CMap (bfchar and bfrange entries). */
function parseToUnicode(cmap: string): Map<number, string> {
  const map = new Map<number, string>();
  // pdfkit writes multi-character entries (ligatures) as <0066 0069>, with spaces inside.
  const uni = (hex: string) => String.fromCodePoint(...(hex.replace(/\s+/g, '').match(/.{4}/g) ?? []).map((h) => Number.parseInt(h, 16)));
  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1]!.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>/gi)) map.set(Number.parseInt(m[1]!, 16), uni(m[2]!));
  }
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1]!.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*(\[[^\]]*\]|<[0-9a-f]+>)/gi)) {
      const lo = Number.parseInt(m[1]!, 16);
      const hi = Number.parseInt(m[2]!, 16);
      if (m[3]!.startsWith('[')) [...m[3]!.matchAll(/<([0-9a-f\s]+)>/gi)].forEach((d, i) => map.set(lo + i, uni(d[1]!)));
      else {
        const base = Number.parseInt(m[3]!.slice(1, -1), 16);
        for (let c = lo; c <= hi; c += 1) map.set(c, String.fromCodePoint(base + c - lo));
      }
    }
  }
  return map;
}

/** Text (page by page), link targets and page count of a pdfkit document (standard or embedded fonts). */
export function readPdf(pdf: Buffer): { pages: string[]; text: string; links: string[] } {
  const raw = pdf.toString('latin1');
  const objects = new Map<number, { dict: string; stream: string | null }>();
  for (const m of raw.matchAll(/(\d+) 0 obj\b([\s\S]*?)endobj/g)) {
    const body = m[2]!;
    const at = body.search(/stream\r?\n/);
    let stream: string | null = null;
    if (at >= 0) {
      const head = body.slice(at).match(/^stream\r?\n/)![0];
      const start = m.index + m[0].indexOf(body) + at + head.length;
      const end = raw.indexOf('endstream', start);
      const bytes = pdf.subarray(start, end);
      try {
        stream = /FlateDecode/.test(body.slice(0, at)) ? inflateSync(bytes).toString('latin1') : bytes.toString('latin1');
      } catch {
        stream = null;
      }
    }
    objects.set(Number(m[1]), { dict: at >= 0 ? body.slice(0, at) : body, stream });
  }
  const ref = (s: string | undefined) => (s ? Number(s) : NaN);
  const cmaps = new Map<number, Map<number, string> | null>();
  const fontMap = (fontObj: number) => {
    if (!cmaps.has(fontObj)) {
      const tu = objects.get(fontObj)?.dict.match(/\/ToUnicode (\d+) 0 R/);
      const cm = tu ? objects.get(ref(tu[1]))?.stream : null;
      cmaps.set(fontObj, cm ? parseToUnicode(cm) : null);
    }
    return cmaps.get(fontObj)!;
  };
  const decode = (hex: string, cmap: Map<number, string> | null) => {
    const bytes = Buffer.from(hex, 'hex');
    if (!cmap) return [...bytes].map((c) => WIN[c] ?? String.fromCharCode(c)).join('');
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) out += cmap.get(bytes.readUInt16BE(i)) ?? '';
    return out;
  };
  const pagesObj = [...objects.values()].find((o) => /\/Type \/Pages\b/.test(o.dict));
  const kids = [...(pagesObj?.dict.match(/\/Kids \[([^\]]*)\]/)?.[1] ?? '').matchAll(/(\d+) 0 R/g)].map((k) => Number(k[1]));
  const pages = kids.map((id) => {
    const page = objects.get(id)?.dict ?? '';
    const resRef = page.match(/\/Resources (\d+) 0 R/);
    const resources = resRef ? objects.get(ref(resRef[1]))?.dict ?? '' : page;
    const fonts = new Map([...(resources.match(/\/Font\s*<<([\s\S]*?)>>/)?.[1] ?? '').matchAll(/\/(\w+) (\d+) 0 R/g)].map((f) => [f[1]!, Number(f[2])]));
    const contentRefs = [...(page.match(/\/Contents (\[[^\]]*\]|\d+ 0 R)/)?.[1] ?? '').matchAll(/(\d+) 0 R/g)].map((c) => Number(c[1]));
    const content = contentRefs.map((c) => objects.get(c)?.stream ?? '').join('\n');
    let cmap: Map<number, string> | null = null;
    const parts: string[] = [];
    for (const t of content.matchAll(/\/(\w+) [\d.]+ Tf|\[((?:<[0-9a-f]*>|[\s\d.-])*)\]\s*TJ/gi)) {
      if (t[1] !== undefined) {
        const f = fonts.get(t[1]);
        cmap = f === undefined ? null : fontMap(f);
      } else parts.push([...t[2]!.matchAll(/<([0-9a-f]*)>/gi)].map((h) => decode(h[1]!, cmap)).join(''));
    }
    return parts.join(' ').replace(/\s+/g, ' ');
  });
  const links = [...raw.matchAll(/\/URI \(((?:\\.|[^)\\])*)\)/g)].map((l) => l[1]!.replace(/\\(.)/g, '$1'));
  return { pages, text: pages.join(' '), links };
}
