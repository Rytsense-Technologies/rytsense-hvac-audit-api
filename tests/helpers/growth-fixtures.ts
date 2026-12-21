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
/** Text (page by page), link targets and page count of a pdfkit document using standard fonts. */
export function readPdf(pdf: Buffer): { pages: string[]; text: string; links: string[] } {
  const raw = pdf.toString('latin1');
  const pages: string[] = [];
  for (const m of raw.matchAll(/stream\r?\n/g)) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    let body: string;
    try {
      body = inflateSync(pdf.subarray(start, end)).toString('latin1');
    } catch {
      continue;
    }
    if (!/\bBT\b/.test(body)) continue;
    const parts = [...body.matchAll(/\[((?:<[0-9a-f]*>|[\s\d.-])*)\]\s*TJ/gi)].map((t) =>
      [...t[1]!.matchAll(/<([0-9a-f]*)>/gi)].map((h) => [...Buffer.from(h[1]!, 'hex')].map((c) => WIN[c] ?? String.fromCharCode(c)).join('')).join(''),
    );
    pages.push(parts.join(' ').replace(/\s+/g, ' '));
  }
  const links = [...raw.matchAll(/\/URI \(((?:\\.|[^)\\])*)\)/g)].map((l) => l[1]!.replace(/\\(.)/g, '$1'));
  return { pages, text: pages.join(' '), links };
}
