/**
 * Renders the customer-facing HVAC Growth Audit Report (US Letter, pdfkit, standard fonts).
 *
 * Everything printed comes from the stored GrowthReport. Internal identifiers, provider errors
 * and raw evidence are never printed. Blocks are measured before they are drawn, so a heading,
 * table row or card is never split across pages and no blank page is produced.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';

import type { BrandingConfig } from '../../config/env';
import { findProjectRoot } from '../../db/migrator';
import type { CategoryScore, GrowthFinding, GrowthReport, GrowthStatus } from './types';

const C = {
  brand: '#002699', // the logo's own blue, so the logo sits flush on it
  ink: '#101828',
  body: '#344054',
  muted: '#5B6575',
  line: '#D9DEE8',
  panel: '#F4F6FB',
  white: '#FFFFFF',
};
const STATUS_STYLE: Record<GrowthStatus, { label: string; fg: string; bg: string }> = {
  good: { label: 'Good', fg: '#17633E', bg: '#E3F4EA' },
  needs_improvement: { label: 'Needs Improvement', fg: '#7A4D00', bg: '#FFF1D2' },
  needs_attention: { label: 'Needs Attention', fg: '#A1231B', bg: '#FCE6E4' },
  not_checked: { label: 'Not Checked', fg: '#5B6575', bg: '#E9EDF4' },
};
const LEVEL_STYLE = { High: STATUS_STYLE.needs_attention, Medium: STATUS_STYLE.needs_improvement, Low: STATUS_STYLE.not_checked };
const REGULAR = 'Helvetica';
const BOLD = 'Helvetica-Bold';

const M = 50;
const TOP = 78;
const BOTTOM = 60;

/** Characters the standard PDF fonts (WinAnsi) can draw, beyond Latin-1. */
const WIN_ANSI_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');

/** Plain printable text: control characters removed, anything the font lacks transliterated or dropped. */
export function pdfText(value: unknown, max = 600): string {
  let out = '';
  for (const ch of String(value ?? '').normalize('NFC')) {
    const code = ch.codePointAt(0)!;
    if (code < 0x20 || (code >= 0x7f && code < 0xa0) || code === 0xad) out += ' ';
    else if (code <= 0xff || WIN_ANSI_EXTRA.has(ch)) out += ch;
    else out += ch.normalize('NFKD').replace(/[^\x20-\x7e]/g, '');
  }
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > max ? `${out.slice(0, max - 1).trimEnd()}…` : out;
}

/** Only web, mail and phone links may become clickable. */
function safeLink(url: string | null | undefined): string | null {
  if (!url) return null;
  if (/^(mailto:[^\s]+@[^\s]+|tel:\+?[\d-]+)$/i.test(url)) return url;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

const displayUrl = (url: string) => url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');

const logoPath = (() => {
  let cached: string | null | undefined;
  return () => {
    if (cached === undefined) {
      const file = path.join(findProjectRoot(), 'assets', 'rytsense-logo.png');
      cached = existsSync(file) ? file : null;
    }
    return cached;
  };
})();

interface TextOpts {
  font?: string;
  size?: number;
  color?: string;
  gap?: number;
  align?: 'left' | 'center' | 'right';
  link?: string | null;
  /** Shrink to one line with an ellipsis. */
  oneLine?: boolean;
}

export function renderGrowthPdf(report: GrowthReport, branding: BrandingConfig): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const name = pdfText(report.business.name, 140) || 'Your HVAC business';
    const doc = new PDFDocument({
      size: 'LETTER',
      margins: { top: 0, bottom: 0, left: M, right: M },
      bufferPages: true,
      autoFirstPage: true,
      lang: 'en-US',
      displayTitle: true,
      info: { Title: `HVAC Growth Audit Report - ${name}`, Author: 'Rytsense', Subject: 'HVAC growth audit', CreationDate: new Date(report.generatedAt) },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const W = doc.page.width;
    const H = doc.page.height;
    const CW = W - 2 * M;
    const LIMIT = H - BOTTOM;
    let y = 0;

    // ------------------------------------------------------------ primitives
    const setFont = (o: TextOpts) => doc.font(o.font ?? REGULAR).fontSize(o.size ?? 10);
    const measure = (s: string, width: number, o: TextOpts = {}) => {
      setFont(o);
      return o.oneLine ? doc.currentLineHeight(true) : doc.heightOfString(s, { width, lineGap: o.gap ?? 2 });
    };
    /** Cut to one line. Width is measured, so long names and URLs never overflow. */
    const fit = (s: string, width: number, o: TextOpts) => {
      setFont(o);
      if (doc.widthOfString(s) <= width) return s;
      let t = s;
      while (t.length > 1 && doc.widthOfString(`${t}…`) > width) t = t.slice(0, -1);
      return `${t.trimEnd()}…`;
    };
    /** Draws text at a fixed place and returns its height. Never adds a page. */
    const put = (raw: string, x: number, top: number, width: number, o: TextOpts = {}) => {
      const s = o.oneLine ? fit(raw, width, o) : raw;
      const h = measure(s, width, o);
      setFont(o);
      doc.fillColor(o.color ?? C.body).text(s, x, top, { width, lineGap: o.gap ?? 2, align: o.align ?? 'left', ...(o.oneLine ? { lineBreak: false } : {}) });
      const url = safeLink(o.link);
      if (url) {
        const w = o.oneLine || doc.widthOfString(s) < width ? Math.min(width, doc.widthOfString(s)) : width;
        const left = o.align === 'center' ? x + (width - w) / 2 : x;
        doc.link(left, top, w, h, url);
      }
      return h;
    };
    const pillWidth = (label: string, size = 8) => {
      doc.font(BOLD).fontSize(size);
      return doc.widthOfString(label) + 14;
    };
    const pill = (label: string, x: number, top: number, style: { fg: string; bg: string }, size = 8) => {
      const w = pillWidth(label, size);
      doc.roundedRect(x, top, w, size + 8, (size + 8) / 2).fill(style.bg);
      doc.font(BOLD).fontSize(size).fillColor(style.fg).text(label, x + 7, top + 4.5, { lineBreak: false });
      return w;
    };
    const newPage = () => {
      doc.addPage();
      y = TOP;
    };
    const ensure = (h: number) => {
      if (y + h > LIMIT) newPage();
    };
    const para = (raw: string, o: TextOpts & { after?: number } = {}) => {
      const s = pdfText(raw, 1500);
      const h = measure(s, CW, o);
      ensure(h);
      put(s, M, y, CW, o);
      y += h + (o.after ?? 10);
    };
    const section = (title: string, intro: string) => {
      newPage();
      doc.outline.addItem(title);
      y += put(title, M, y, CW, { font: BOLD, size: 21, color: C.ink }) + 6;
      para(intro, { size: 10.5, after: 16 });
    };
    const subheading = (title: string, keepWith = 60) => {
      ensure(30 + keepWith);
      y += 14;
      y += put(title, M, y, CW, { font: BOLD, size: 12.5, color: C.ink }) + 6;
    };

    // ------------------------------------------------------------ score visuals
    const arc = (cx: number, cy: number, r: number, fraction: number, color: string, width: number) => {
      const f = Math.min(0.9999, Math.max(0, fraction));
      if (f === 0) return;
      const end = -Math.PI / 2 + f * 2 * Math.PI;
      const p = (a: number) => `${(cx + r * Math.cos(a)).toFixed(2)} ${(cy + r * Math.sin(a)).toFixed(2)}`;
      doc.path(`M ${p(-Math.PI / 2)} A ${r} ${r} 0 ${f > 0.5 ? 1 : 0} 1 ${p(end)}`).lineWidth(width).lineCap('butt').strokeColor(color).stroke();
    };
    const gauge = (s: CategoryScore, cx: number, cy: number, r: number) => {
      arc(cx, cy, r, 1, C.line, 12);
      if (s.score !== null) arc(cx, cy, r, s.score / 100, STATUS_STYLE[s.status].fg, 12);
      if (s.score === null) {
        put('Not Scored', cx - r + 16, cy - 8, 2 * r - 32, { font: BOLD, size: 10, color: C.muted, align: 'center' });
      } else {
        put(String(s.score), cx - r, cy - 22, 2 * r, { font: BOLD, size: 34, color: C.ink, align: 'center' });
        put('out of 100', cx - r, cy + 14, 2 * r, { size: 8.5, color: C.muted, align: 'center' });
      }
    };
    const completion = (s: CategoryScore) => `${s.completed} of ${s.applicable} checks completed, ${s.notChecked} Not Checked`;
    /** One score row: name, status, value and a bar. */
    const scoreBar = (label: string, s: CategoryScore, x: number, top: number, width: number) => {
      const value = s.score === null ? 'Not scored' : `${s.score}/100`;
      put(label, x, top, width - 70, { font: BOLD, size: 10.5, color: C.ink, oneLine: true });
      put(value, x + width - 70, top, 70, { font: BOLD, size: 10.5, color: C.ink, align: 'right' });
      doc.roundedRect(x, top + 17, width, 7, 3.5).fill(C.line);
      if (s.score) doc.roundedRect(x, top + 17, Math.max(7, (width * s.score) / 100), 7, 3.5).fill(STATUS_STYLE[s.status].fg);
      const w = pill(STATUS_STYLE[s.status].label, x, top + 30, STATUS_STYLE[s.status], 7.5);
      put(completion(s), x + w + 8, top + 33, width - w - 8, { size: 8, color: C.muted, oneLine: true });
      return 50;
    };

    // ------------------------------------------------------------ 1. cover
    const b = report.business;
    const date = new Date(report.generatedAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
    const coverH = 560;
    doc.rect(0, 0, W, coverH).fill(C.brand);
    const logo = logoPath();
    if (logo) doc.image(logo, M - 8, 44, { width: 170 });
    else put('Rytsense', M, 56, 200, { font: BOLD, size: 22, color: C.white });
    put('HVAC Growth Audit Report', M, 190, CW, { font: BOLD, size: 15, color: '#C9D6FF' });
    let nameSize = 36;
    while (nameSize > 18 && measure(name, CW, { font: BOLD, size: nameSize }) > 136) nameSize -= 2;
    const nameH = put(name, M, 216, CW, { font: BOLD, size: nameSize, color: C.white });
    put(
      `How local customers find you on Google, how your website turns them into calls and bookings, and what to improve first${b.city ? ` in ${pdfText(b.city, 60)}` : ''}.`,
      M, 216 + nameH + 14, CW - 90, { size: 12.5, color: '#E4EBFF', gap: 4 },
    );
    const coverFacts: [string, string, string | null][] = [
      ['Website', displayUrl(pdfText(b.website, 200)), b.website],
      ...(b.address || b.city ? [['Location', pdfText(b.address ?? b.city, 160), null] as [string, string, null]] : []),
      ['Report date', date, null],
    ];
    let cy = coverH + 36;
    for (const [label, value, link] of coverFacts) {
      put(label, M, cy, 100, { size: 10, color: C.muted });
      put(value, M + 100, cy, CW - 100, { font: BOLD, size: 10.5, color: link ? C.brand : C.ink, link, oneLine: true });
      cy += 24;
    }

    // ------------------------------------------------------------ 2. overview + overall score
    section('Your audit at a glance', `This report looks at ${name} the way a local homeowner does: searching on Google, comparing HVAC companies and deciding who to call.`);
    const colW = (CW - 24) / 2;
    const overall = report.scores.overall;
    const gaugeTop = y;
    doc.roundedRect(M, gaugeTop, CW, 178, 8).fill(C.panel);
    gauge(overall, M + 92, gaugeTop + 82, 54);
    put('Overall Growth Score', M + 22, gaugeTop + 150, 140, { font: BOLD, size: 10.5, color: C.ink, align: 'center' });
    const barsX = M + 190;
    const barsW = CW - 190 - 22;
    scoreBar('Google & Local Search Score', report.scores.localSearch, barsX, gaugeTop + 22, barsW);
    scoreBar('Website Conversion Score', report.scores.website, barsX, gaugeTop + 78, barsW);
    const pos = report.competitors.position;
    put('Competitor positioning', barsX, gaugeTop + 134, 130, { font: BOLD, size: 10.5, color: C.ink, oneLine: true });
    put(pos.compared ? pos.label : 'Not Checked', barsX + 130, gaugeTop + 134, barsW - 130, { font: BOLD, size: 10.5, color: C.brand, align: 'right', oneLine: true });
    if (pos.compared) put(`Ahead in ${pos.ahead}, level in ${pos.level}, behind in ${pos.behind} of ${pos.compared} areas compared`, barsX, gaugeTop + 150, barsW, { size: 8, color: C.muted, oneLine: true });
    y = gaugeTop + 178 + 16;

    para(
      `We completed ${overall.completed} of ${overall.applicable} checks that apply to your business. The other ${overall.notChecked} are marked Not Checked, and they did not raise or lower your score.${overall.score === null && overall.notScoredReason ? ` ${overall.notScoredReason}` : overall.completed < overall.applicable / 2 ? ' Treat the scores as a first view until more checks are completed.' : ''}`,
      { size: 10, after: 14 },
    );

    // Two columns: business information and how to read the report.
    const facts: [string, string, string | null][] = [
      ['Business', name, null],
      ['Website', displayUrl(pdfText(b.website, 200)), b.website],
      ...(b.address ? [['Address', pdfText(b.address, 160), null] as [string, string, null]] : b.city ? [['City', pdfText(b.city, 60), null] as [string, string, null]] : []),
      ...(b.phone ? [['Phone on Google', pdfText(b.phone, 40), null] as [string, string, null]] : []),
      // No "Google category" line: Google's API reports HVAC companies as "General Contractor" or
      // similar, which is not the category the owner chose in the Business Profile.
      ...(b.rating !== null ? [['Google rating', `${b.rating.toFixed(1)} / 5${b.reviewCount !== null ? ` from ${b.reviewCount.toLocaleString('en-US')} reviews` : ''}`, null] as [string, string, null]] : []),
      ...(b.serviceAreas.length ? [['Areas on website', pdfText(b.serviceAreas.slice(0, 8).join(', ') + (b.serviceAreas.length > 8 ? ` and ${b.serviceAreas.length - 8} more` : ''), 260), null] as [string, string, null]] : []),
      ...(b.services.length ? [['Services on website', pdfText(b.services.join(', '), 260), null] as [string, string, null]] : []),
    ];
    const factH = facts.map(([, v, link]) => (link ? 13 : measure(v, colW - 98, { size: 9 })) + 7);
    ensure(Math.max(factH.reduce((a, n) => a + n, 0), 190) + 26);
    const infoTop = y;
    let fy = infoTop + put('Business information', M, infoTop, colW, { font: BOLD, size: 12.5, color: C.ink }) + 8;
    facts.forEach(([label, value, link], i) => {
      put(label, M, fy, 94, { size: 9, color: C.muted });
      put(value, M + 98, fy, colW - 98, { size: 9, color: link ? C.brand : C.ink, link, oneLine: Boolean(link) });
      fy += factH[i]!;
    });
    const rx = M + colW + 24;
    let ry = infoTop + put('How to read this report', rx, infoTop, colW, { font: BOLD, size: 12.5, color: C.ink }) + 8;
    const legend: [GrowthStatus, string][] = [
      ['good', 'Working well today.'],
      ['needs_improvement', 'In place, with room to win more customers.'],
      ['needs_attention', 'Likely costing you calls or visibility.'],
      ['not_checked', 'No reliable evidence, so no judgement and no effect on your score.'],
    ];
    for (const [status, text] of legend) {
      const st = STATUS_STYLE[status];
      pill(st.label, rx, ry, st, 7.5);
      ry += Math.max(17, put(text, rx + 108, ry + 2, colW - 108, { size: 9 })) + 7;
    }
    ry += 4;
    ry += put('Verified means Google returned it for your business, or a person confirmed it. Automated observation means our tools saw it on the pages or answers they checked.', rx, ry, colW, { size: 8.5, color: C.muted });
    y = Math.max(fy, ry) + 12;

    // ------------------------------------------------------------ 3 + 4. category sections
    const order: Record<GrowthStatus, number> = { needs_attention: 0, needs_improvement: 1, good: 2, not_checked: 3 };
    const findingRow = (f: GrowthFinding) => {
      const st = STATUS_STYLE[f.status];
      const textW = CW - 124;
      const title = pdfText(f.title, 120);
      const body = pdfText(f.finding, 420);
      const meta = `${f.source.label}  |  ${f.verification === 'verified' ? 'Verified' : 'Automated observation'}${f.scored ? '' : '  |  Not part of the score'}`;
      const h = measure(title, textW, { font: BOLD, size: 10 }) + measure(body, textW, { size: 9.5 }) + 25;
      ensure(h);
      pill(st.label, M, y + 6, st, 7.5);
      let ty = y + 7;
      ty += put(title, M + 124, ty, textW, { font: BOLD, size: 10, color: C.ink }) + 1;
      ty += put(body, M + 124, ty, textW, { size: 9.5 }) + 1;
      put(meta, M + 124, ty, textW, { size: 7.5, color: C.muted, link: f.source.url, oneLine: true });
      y += h;
      doc.moveTo(M, y).lineTo(W - M, y).lineWidth(0.6).strokeColor(C.line).stroke();
    };
    const notCheckedBlock = (items: GrowthFinding[]) => {
      if (!items.length) return;
      subheading(`Not Checked (${items.length})`);
      para('We had no reliable evidence for these items. They are not counted for or against you.', { size: 9, color: C.muted, after: 6 });
      const groups = new Map<string, string[]>();
      for (const f of items) {
        const reason = f.unavailableReason ?? 'No evidence was available.';
        groups.set(reason, [...(groups.get(reason) ?? []), f.title]);
      }
      for (const [reason, titles] of groups) {
        const line = pdfText(titles.join(', '), 900);
        const why = pdfText(reason, 200);
        const h = measure(line, CW, { size: 9 }) + measure(why, CW, { font: BOLD, size: 9 }) + 8;
        ensure(h);
        let ty = y + put(why, M, y, CW, { font: BOLD, size: 9, color: C.ink });
        ty += put(line, M, ty, CW, { size: 9 });
        y += h;
      }
    };
    const categorySection = (title: string, intro: string, scoreLabel: string, score: CategoryScore, items: GrowthFinding[]) => {
      section(title, intro);
      y += scoreBar(scoreLabel, score, M, y, CW) + 10;
      if (score.limitedData) para(score.notScoredReason ?? 'Too few checks could be completed here to give a fair score.', { size: 9.5, color: C.muted });
      const done = items.filter((f) => f.status !== 'not_checked').sort((a, z) => order[a.status] - order[z.status] || Number(z.scored) - Number(a.scored) || z.assessed - z.earned - (a.assessed - a.earned));
      if (done.length) {
        subheading('What we found');
        done.forEach(findingRow);
      }
      notCheckedBlock(items.filter((f) => f.status === 'not_checked'));
    };
    const byCategory = (c: GrowthFinding['category']) => report.findings.filter((f) => f.category === c);
    const city = b.city ? pdfText(b.city, 60) : null;
    categorySection(
      'Google & Local Search Visibility',
      `How easily homeowners${city ? ` in ${city}` : ' near you'} can find ${name} when they search Google and Google Maps for AC repair, heating and other HVAC services.`,
      'Google & Local Search Score', report.scores.localSearch, byCategory('local_search'),
    );
    categorySection(
      'Website & Lead Conversion',
      'How well your website turns a visitor into a phone call, a booking or a service request.',
      'Website Conversion Score', report.scores.website, byCategory('website_conversion'),
    );

    // ------------------------------------------------------------ 5. competitors
    const comp = report.competitors;
    section('Local Competitor Comparison', comp.competitors.length ? `How ${name} compares with HVAC businesses Google lists in the same area.` : 'How your business compares with HVAC businesses in the same area.');
    if (!comp.competitors.length) {
      const msg = pdfText(comp.limitation ?? '', 400);
      const h = measure(msg, CW - 36, { size: 10.5 }) + 32;
      doc.roundedRect(M, y, CW, h, 8).fill(C.panel);
      put(msg, M + 18, y + 16, CW - 36, { size: 10.5 });
      y += h + 14;
    } else {
      para(comp.position.summary, { font: BOLD, size: 11, color: C.ink, after: 8 });
      if (comp.limitation) para(comp.limitation, { size: 9.5, color: C.muted, after: 10 });
      const n = comp.competitors.length;
      const labelW = 124;
      const outW = 52;
      const cellW = (CW - labelW - outW) / (n + 1);
      const colX = (i: number) => M + labelW + i * cellW;
      const entities = [comp.self, ...comp.competitors];
      const tableHead = () => {
        const names = entities.map((e, i) => (i === 0 ? 'You' : pdfText(e.name, 44)));
        const h = Math.max(...names.map((t) => measure(t, cellW - 10, { font: BOLD, size: 8.5 }))) + 26;
        doc.rect(M, y, CW, h).fill(C.brand);
        names.forEach((t, i) => {
          const nh = put(t, colX(i) + 5, y + 7, cellW - 10, { font: BOLD, size: 8.5, color: C.white });
          const site = entities[i]!.website;
          if (site) put(displayUrl(pdfText(site, 200)), colX(i) + 5, y + 8 + nh, cellW - 10, { size: 7, color: '#C9D6FF', link: site, oneLine: true });
        });
        put('Result', colX(n + 1) + 4, y + 7, outW - 6, { font: BOLD, size: 8.5, color: C.white, oneLine: true });
        y += h;
      };
      ensure(120);
      tableHead();
      const OUT = { ahead: { text: 'Ahead', st: STATUS_STYLE.good }, level: { text: 'Level', st: STATUS_STYLE.not_checked }, behind: { text: 'Behind', st: STATUS_STYLE.needs_attention } };
      comp.rows.forEach((r, i) => {
        if (y + 23 > LIMIT) {
          newPage();
          tableHead();
        }
        if (i % 2) doc.rect(M, y, CW, 23).fill(C.panel);
        put(r.label, M + 6, y + 7, labelW - 10, { font: BOLD, size: 8, color: C.ink, oneLine: true });
        [r.self, ...r.competitors].forEach((v, k) => put(pdfText(v, 40), colX(k) + 5, y + 7, cellW - 10, { size: 8.5, color: v === 'Not available' || v === 'Not found' ? C.muted : C.ink, font: k === 0 ? BOLD : REGULAR, oneLine: true }));
        if (r.outcome) pill(OUT[r.outcome].text, colX(n + 1) + 2, y + 4, OUT[r.outcome].st, 7);
        y += 23;
      });
      y += 10;
      para(`Website details come from a small number of public pages on each site, so "Not found" does not prove something is missing. ${comp.mapsRankings.note}`, { size: 8.5, color: C.muted, after: 12 });
      const bullets = (title: string, items: string[]) => {
        if (!items.length) return;
        subheading(title, 20);
        for (const raw of items) {
          const s = pdfText(raw, 300);
          const h = measure(s, CW - 14, { size: 10 }) + 5;
          ensure(h);
          doc.circle(M + 3, y + 5.5, 2).fill(C.brand);
          put(s, M + 14, y, CW - 14, { size: 10 });
          y += h;
        }
      };
      bullets('Where competitors are ahead', comp.competitorsAhead);
      bullets('Where you are ahead', comp.prospectAhead);
    }

    // ------------------------------------------------------------ 6. opportunities
    const ops = report.opportunities;
    section(ops.length ? `Your Top ${ops.length > 1 ? `${ops.length} ` : ''}Growth ${ops.length > 1 ? 'Opportunities' : 'Opportunity'}` : 'Growth Opportunities', ops.length ? 'Chosen from the findings we confirmed, starting with what is most likely to bring you more calls and bookings.' : 'We did not confirm any gap large enough to recommend in this audit. The items marked Not Checked are the best place to look next.');
    ops.forEach((o, i) => {
      const inner = CW - 36;
      const title = pdfText(o.title, 140);
      const blocks: [string, string[]][] = [['What We Found', [pdfText(o.whatWeFound, 900)]], ['Why It Matters', [pdfText(o.whyItMatters, 500)]], ['What to Improve', o.whatToImprove.map((s) => pdfText(s, 300))]];
      const H_OPT = { font: BOLD, size: 9, color: C.brand };
      const bullet = (k: number) => (k === 2 ? 12 : 0);
      const h = 24 + measure(title, inner - 34, { font: BOLD, size: 13 }) + blocks.reduce((sum, [head, lines], k) => sum + measure(head, inner, H_OPT) + lines.reduce((a, l) => a + measure(l, inner - bullet(k), { size: 9.5 }) + 1, 0) + 5, 0);
      ensure(h);
      doc.roundedRect(M, y, CW, h, 8).fill(C.panel);
      let ty = y + 12;
      doc.circle(M + 29, ty + 8, 11).fill(C.brand);
      put(String(i + 1), M + 18, ty + 3, 22, { font: BOLD, size: 11, color: C.white, align: 'center' });
      ty += put(title, M + 52, ty, inner - 34, { font: BOLD, size: 13, color: C.ink }) + 8;
      blocks.forEach(([head, lines], k) => {
        ty += put(head, M + 18, ty, inner, H_OPT);
        for (const l of lines) {
          if (k === 2) doc.circle(M + 21, ty + 5.5, 1.8).fill(C.brand);
          ty += put(l, M + 18 + bullet(k), ty, inner - bullet(k), { size: 9.5 }) + 1;
        }
        ty += 5;
      });
      y += h + 10;
    });

    // ------------------------------------------------------------ 7. action plan
    if (report.actionPlan.length) {
      section('Recommended Action Plan', 'Work through these in order. Each step is based on something this audit found.');
      for (const a of report.actionPlan) {
        const x = M + 44;
        const tw = CW - 44;
        const title = pdfText(a.title, 140);
        const body = pdfText(`${a.explanation} ${a.impact}`, 500);
        const rel = pdfText(`Related finding: ${a.relatedFinding}`, 160);
        const levelLabel = `${a.level} priority`;
        const levelW = pillWidth(levelLabel, 7.5);
        const titleW = tw - levelW - 12;
        const h = measure(title, titleW, { font: BOLD, size: 11.5 }) + measure(body, tw, { size: 10 }) + measure(rel, tw, { size: 8.5, oneLine: true }) + 22;
        ensure(h);
        put(String(a.priority), M, y + 5, 30, { font: BOLD, size: 22, color: C.brand });
        pill(levelLabel, W - M - levelW, y + 6, LEVEL_STYLE[a.level], 7.5);
        let ty = y + 7;
        ty += put(title, x, ty, titleW, { font: BOLD, size: 11.5, color: C.ink }) + 3;
        ty += put(body, x, ty, tw, { size: 10 }) + 3;
        put(rel, x, ty, tw, { size: 8.5, color: C.muted, oneLine: true });
        y += h;
        doc.moveTo(M, y).lineTo(W - M, y).lineWidth(0.6).strokeColor(C.line).stroke();
      }
    }

    // ------------------------------------------------------------ 8. call to action
    const phoneDigits = branding.contactPhone?.replace(/[^\d+]/g, '') ?? null;
    const contacts: [string, string, string][] = [
      ...(branding.contactEmail ? [['Email', branding.contactEmail, `mailto:${branding.contactEmail}`] as [string, string, string]] : []),
      ...(branding.contactPhone && phoneDigits ? [['Phone', branding.contactPhone, `tel:${phoneDigits}`] as [string, string, string]] : []),
      ['Website', displayUrl(branding.websiteUrl), branding.websiteUrl],
    ];
    const ctaH = 160 + contacts.length * 16;
    if (y + 22 + ctaH > LIMIT + 8) newPage();
    else y += 22;
    doc.outline.addItem('Next step');
    doc.roundedRect(M, y, CW, ctaH, 10).fill(C.brand);
    let ty = y + 22;
    ty += put('Turn More HVAC Searches Into Booked Jobs', M + 30, ty, CW - 60, { font: BOLD, size: 21, color: C.white }) + 7;
    ty += put("Your next customers are searching online for HVAC services. Let's identify opportunities to improve your visibility, attract more local customers and generate more service enquiries.", M + 30, ty, CW - 60, { size: 10.5, color: '#E4EBFF', gap: 3 }) + 14;
    const cta = 'Book Your Free Growth Consultation';
    doc.font(BOLD).fontSize(12.5);
    const ctaW = doc.widthOfString(cta) + 44;
    doc.roundedRect(M + 30, ty, ctaW, 36, 6).fill(C.white);
    doc.font(BOLD).fontSize(12.5).fillColor(C.brand).text(cta, M + 52, ty + 12.5, { lineBreak: false });
    const booking = safeLink(branding.bookingUrl);
    if (booking) doc.link(M + 30, ty, ctaW, 36, booking);
    ty += 48;
    for (const [label, value, link] of contacts) {
      put(label, M + 30, ty, 60, { size: 10, color: '#C9D6FF' });
      put(pdfText(value, 120), M + 90, ty, CW - 120, { font: BOLD, size: 10, color: C.white, link, oneLine: true });
      ty += 16;
    }

    // ------------------------------------------------------------ headers and footers
    const range = doc.bufferedPageRange();
    for (let i = 1; i < range.count; i += 1) {
      doc.switchToPage(range.start + i);
      doc.rect(0, 0, W, 44).fill(C.brand);
      if (logo) doc.image(logo, M - 4, 10, { width: 97 });
      else put('Rytsense', M, 15, 100, { font: BOLD, size: 12, color: C.white });
      put(name, W / 2, 17, W / 2 - M, { size: 9, color: C.white, align: 'right', oneLine: true });
      doc.moveTo(M, H - 42).lineTo(W - M, H - 42).lineWidth(0.6).strokeColor(C.line).stroke();
      put(`HVAC Growth Audit Report, ${date}`, M, H - 32, CW / 2, { size: 8, color: C.muted, oneLine: true });
      put(`Page ${i + 1} of ${range.count}`, M + CW / 2, H - 32, CW / 2, { size: 8, color: C.muted, align: 'right', oneLine: true });
    }
    doc.end();
  });
}
