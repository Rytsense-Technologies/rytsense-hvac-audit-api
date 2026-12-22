/**
 * Renders the customer-facing HVAC Growth Audit Report (US Letter, pdfkit, standard fonts).
 *
 * Layout: a dashboard of white cards on a light page. Page 1 is an overview (business card,
 * score banner, score breakdown, top competitors); later pages hold the findings, the
 * competitor table, opportunities, the action plan and the call to action.
 *
 * Everything printed comes from the stored GrowthReport. Internal identifiers, provider errors
 * and raw evidence are never printed. Blocks are measured before they are drawn, so a card is
 * never split across pages and no blank page is produced.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';

import type { BrandingConfig } from '../../config/env';
import { findProjectRoot } from '../../db/migrator';
import { imageKind, NO_ASSETS, type PdfAssets } from './pdf-assets';
import type { CategoryScore, CompetitorEntity, GrowthFinding, GrowthReport, GrowthStatus } from './types';

// Brand colours of rytsensetech.com (the HVAC report page: --brand, --navy, --bg, --ink).
const C = {
  brand: '#2748C9',
  navy: '#0B2559',
  accent: '#2748C9', // buttons and links
  accentSoft: '#EDF1FC',
  accentLine: '#D3DCF7',
  ink: '#0D1324',
  body: '#344054',
  muted: '#5F6B7D',
  line: '#E1E6F0',
  page: '#F3F6FF',
  panel: '#F7F9FC',
  white: '#FFFFFF',
  star: '#F5B300',
  starOff: '#D5DAE3',
};
const STATUS_STYLE: Record<GrowthStatus, { label: string; fg: string; bg: string }> = {
  good: { label: 'Good', fg: '#17633E', bg: '#E3F4EA' },
  needs_improvement: { label: 'Needs Improvement', fg: '#7A4D00', bg: '#FFF1D2' },
  needs_attention: { label: 'Needs Attention', fg: '#A1231B', bg: '#FCE6E4' },
  not_checked: { label: 'Not Checked', fg: '#5B6575', bg: '#E9EDF4' },
};
const LEVEL_STYLE = { High: STATUS_STYLE.needs_attention, Medium: STATUS_STYLE.needs_improvement, Low: STATUS_STYLE.not_checked };
// Site fonts: Plus Jakarta Sans for headings, DM Sans for text (assets/fonts, SIL Open Font License).
// Falls back to the standard PDF fonts when the files are missing.
const FONT_FILES = { head: 'PlusJakartaSans-Bold.ttf', headX: 'PlusJakartaSans-ExtraBold.ttf', body: 'DMSans-Regular.ttf', semi: 'DMSans-SemiBold.ttf' } as const;
const fontPaths = (() => {
  let cached: Record<keyof typeof FONT_FILES, string> | null | undefined;
  return () => {
    if (cached === undefined) {
      const dir = path.join(findProjectRoot(), 'assets', 'fonts');
      const entries = Object.entries(FONT_FILES).map(([k, f]) => [k, path.join(dir, f)] as const);
      cached = entries.every(([, f]) => existsSync(f)) ? (Object.fromEntries(entries) as Record<keyof typeof FONT_FILES, string>) : null;
    }
    return cached;
  };
})();
let REGULAR = 'Helvetica';
let BOLD = 'Helvetica-Bold';
let HEAVY = 'Helvetica-Bold';
let SEMI = 'Helvetica-Bold';

const M = 40;
const HEADER = 44;
const TOP = HEADER + 22;
const BOTTOM = 56;
const PAD = 16;
const GAP = 12;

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

/** The site's full logo (dark text, for a white header). */
const logoPath = (() => {
  let cached: string | null | undefined;
  return () => {
    if (cached === undefined) {
      const file = path.join(findProjectRoot(), 'assets', 'rytsense-logo-full.png');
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

/** One line of a card: its height and how to draw it at a given top. */
interface Row {
  h: number;
  draw: (top: number) => void;
}

export function renderGrowthPdf(report: GrowthReport, branding: BrandingConfig, assets: PdfAssets = NO_ASSETS): Promise<Buffer> {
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
    const fonts = fontPaths();
    if (fonts) {
      doc.registerFont('Head', fonts.head);
      doc.registerFont('HeadX', fonts.headX);
      doc.registerFont('Body', fonts.body);
      doc.registerFont('Semi', fonts.semi);
      [REGULAR, BOLD, HEAVY, SEMI] = ['Body', 'Head', 'HeadX', 'Semi'];
    } else {
      [REGULAR, BOLD, HEAVY, SEMI] = ['Helvetica', 'Helvetica-Bold', 'Helvetica-Bold', 'Helvetica-Bold'];
    }

    const W = doc.page.width;
    const H = doc.page.height;
    const CW = W - 2 * M;
    const LIMIT = H - BOTTOM;
    let y = TOP;

    const paintPage = () => doc.rect(0, 0, W, H).fill(C.page);
    paintPage();
    doc.on('pageAdded', paintPage);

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
        const left = o.align === 'center' ? x + (width - w) / 2 : o.align === 'right' ? x + width - w : x;
        doc.link(left, top, w, h, url);
      }
      return h;
    };
    const textWidth = (s: string, o: TextOpts) => {
      setFont(o);
      return doc.widthOfString(s);
    };
    const pillWidth = (label: string, size = 8) => textWidth(label, { font: SEMI, size }) + 14;
    const pill = (label: string, x: number, top: number, style: { fg: string; bg: string }, size = 8) => {
      const w = pillWidth(label, size);
      doc.roundedRect(x, top, w, size + 8, (size + 8) / 2).fill(style.bg);
      doc.font(SEMI).fontSize(size).fillColor(style.fg).text(label, x + 7, top + 3.5, { lineBreak: false });
      return w;
    };
    const card = (x: number, top: number, w: number, h: number, fill = C.white, border = C.line) => {
      doc.roundedRect(x, top, w, h, 10).lineWidth(0.8).fillAndStroke(fill, border);
    };
    /** A logo or photo in a rounded tile; false when the image cannot be drawn. */
    const imageTile = (img: Buffer | null | undefined, x: number, top: number, size: number) => {
      if (!imageKind(img)) return false;
      doc.save();
      try {
        doc.roundedRect(x, top, size, size, 6).fill(C.white);
        doc.roundedRect(x, top, size, size, 6).clip();
        doc.image(img!, x + 2, top + 2, { fit: [size - 4, size - 4], align: 'center', valign: 'center' });
      } catch {
        return false;
      } finally {
        doc.restore();
      }
      doc.roundedRect(x, top, size, size, 6).lineWidth(0.6).strokeColor(C.line).stroke();
      return true;
    };
    /** Draws a card sized to its rows. Returns its height. */
    const cardRows = (x: number, top: number, w: number, rows: Row[], o: { fill?: string; border?: string; pad?: number } = {}) => {
      const pad = o.pad ?? PAD;
      const h = rows.reduce((a, r) => a + r.h, 0) + 2 * pad;
      card(x, top, w, h, o.fill, o.border);
      let ty = top + pad;
      for (const r of rows) {
        r.draw(ty);
        ty += r.h;
      }
      return h;
    };
    const sparkle = (cx: number, cy: number, r: number, color: string) => {
      const k = r * 0.28;
      doc.polygon([cx, cy - r], [cx + k, cy - k], [cx + r, cy], [cx + k, cy + k], [cx, cy + r], [cx - k, cy + k], [cx - r, cy], [cx - k, cy - k]).fill(color);
    };
    /** Blue "Get In Touch" style button linking to the booking page. Returns its width. */
    const buttonWidth = (label: string, size = 8.5) => textWidth(label, { font: SEMI, size }) + 36;
    const button = (label: string, x: number, top: number, size = 8.5, h = 24) => {
      const w = buttonWidth(label, size);
      doc.roundedRect(x, top, w, h, 5).fill(C.accent);
      sparkle(x + 14, top + h / 2, 4.2, C.white);
      doc.font(SEMI).fontSize(size).fillColor(C.white).text(label, x + 24, top + (h - size) / 2 - 0.5, { lineBreak: false });
      const url = safeLink(branding.bookingUrl);
      if (url) doc.link(x, top, w, h, url);
      return w;
    };
    /** Small text link with a sparkle, as used at the top right of a card. */
    const touchLink = (rightX: number, top: number) => {
      const label = 'Get In Touch';
      const w = textWidth(label, { size: 8 });
      sparkle(rightX - w - 8, top + 4.5, 3.2, C.accent);
      put(label, rightX - w, top, w + 1, { size: 8, color: C.accent, link: branding.bookingUrl, oneLine: true });
    };
    /** Five stars, filled to the rating. Returns the width used. */
    const stars = (x: number, top: number, rating: number, size = 9) => {
      const star = (sx: number) => {
        const cx = sx + size / 2;
        const cy = top + size / 2 + 0.5;
        const pts: [number, number][] = [];
        for (let i = 0; i < 10; i += 1) {
          const r = i % 2 ? size * 0.22 : size * 0.52;
          const a = -Math.PI / 2 + (i * Math.PI) / 5;
          pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
        }
        return pts;
      };
      for (let i = 0; i < 5; i += 1) {
        const sx = x + i * (size + 1.5);
        const fill = Math.min(1, Math.max(0, rating - i));
        doc.polygon(...star(sx)).fill(C.starOff);
        if (fill > 0) {
          doc.save();
          doc.rect(sx - 1, top - 1, (size + 2) * fill, size + 2).clip();
          doc.polygon(...star(sx)).fill(C.star);
          doc.restore();
        }
      }
      return 5 * (size + 1.5);
    };
    const newPage = () => {
      doc.addPage();
      y = TOP;
    };
    const ensure = (h: number) => {
      if (y + h > LIMIT) newPage();
    };
    const subheading = (title: string, keepWith = 60) => {
      ensure(28 + keepWith);
      y += 6;
      y += put(title, M + 2, y, CW, { font: BOLD, size: 12, color: C.ink }) + 8;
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
      const stroke = Math.max(7, r * 0.2);
      arc(cx, cy, r, 1, C.line, stroke);
      if (s.score !== null) arc(cx, cy, r, s.score / 100, STATUS_STYLE[s.status].fg, stroke);
      if (s.score === null) {
        put('Not Scored', cx - r + 10, cy - 6, 2 * r - 20, { font: BOLD, size: 9, color: C.muted, align: 'center' });
      } else {
        const size = Math.round(r * 0.62);
        put(String(s.score), cx - r, cy - size * 0.66, 2 * r, { font: HEAVY, size, color: C.navy, align: 'center' });
        put('out of 100', cx - r, cy + size * 0.42, 2 * r, { size: 7, color: C.muted, align: 'center' });
      }
    };
    const completion = (s: CategoryScore) => `${s.completed} of ${s.applicable} checks completed, ${s.notChecked} Not Checked`;
    /** One score row: name, status, value and a bar. Height 50. */
    const scoreBar = (label: string, s: CategoryScore, x: number, top: number, width: number) => {
      const value = s.score === null ? 'Not scored' : `${s.score}/100`;
      put(label, x, top, width - 70, { font: BOLD, size: 10, color: C.ink, oneLine: true });
      put(value, x + width - 70, top, 70, { font: BOLD, size: 10, color: C.ink, align: 'right' });
      doc.roundedRect(x, top + 17, width, 6, 3).fill(C.line);
      if (s.score) doc.roundedRect(x, top + 17, Math.max(6, (width * s.score) / 100), 6, 3).fill(STATUS_STYLE[s.status].fg);
      const w = pill(STATUS_STYLE[s.status].label, x, top + 29, STATUS_STYLE[s.status], 7);
      put(completion(s), x + w + 8, top + 32, width - w - 8, { size: 7.5, color: C.muted, oneLine: true });
      return 50;
    };

    // ------------------------------------------------------------ 1. overview dashboard
    const b = report.business;
    const date = new Date(report.generatedAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
    const overall = report.scores.overall;
    const comp = report.competitors;
    doc.outline.addItem('Overview');

    put('HVAC Growth Audit Report', M + 2, y, CW - 160, { font: HEAVY, size: 18, color: C.navy, oneLine: true });
    put(date, M + CW - 160, y + 5, 158, { size: 9, color: C.muted, align: 'right', oneLine: true });
    y += 26;
    put(
      `How local customers find you on Google, how your website turns them into calls and bookings, and what to improve first${b.city ? ` in ${pdfText(b.city, 60)}` : ''}.`,
      M + 2, y, CW, { size: 9.5, color: C.muted },
    );
    y += 26;

    const inner = CW - 2 * PAD;
    const legend: [GrowthStatus, string][] = [
      ['good', 'Working well today.'],
      ['needs_improvement', 'In place, with room to win more customers.'],
      ['needs_attention', 'Likely costing you calls or visibility.'],
      ['not_checked', 'No reliable evidence, so no judgement and no effect on your score.'],
    ];
    /** The four statuses side by side. Returns its height (draws only when `draw`). */
    const legendStrip = (top: number, draw: boolean) => {
      const colW = inner / 4;
      const textH = Math.max(...legend.map(([, t]) => measure(t, colW - 12, { size: 7.5 })));
      const h = 2 * PAD - 4 + 18 + textH;
      if (!draw) return h;
      card(M, top, CW, h, C.panel);
      legend.forEach(([status, text], i) => {
        const x = M + PAD + i * colW;
        pill(STATUS_STYLE[status].label, x, top + PAD - 2, STATUS_STYLE[status], 7);
        put(text, x, top + PAD + 16, colW - 12, { size: 7.5, color: C.body });
      });
      return h;
    };

    // Row 1: the business, full width.
    {
      const selfLogo = imageKind(assets.selfLogo) ? assets.selfLogo : null;
      const logoW = selfLogo ? 52 : 0;
      const ratingW = b.rating !== null ? 132 : 0;
      const tx = M + PAD + logoW;
      const tw = inner - logoW - ratingW - (ratingW ? 12 : 0);
      const bizName = pdfText(name, 140);
      let nameSize = 14;
      while (nameSize > 9 && measure(bizName, tw, { font: BOLD, size: nameSize }) > nameSize * 2.7) nameSize -= 1;
      const nameH = measure(bizName, tw, { font: BOLD, size: nameSize });
      const where = b.address ? pdfText(b.address, 180) : b.city ? pdfText(b.city, 60) : null;
      const contact = [b.phone ? pdfText(b.phone, 40) : null].filter(Boolean).join('');
      const extras: [string, string][] = [
        ...(b.services.length ? [['Services on website', pdfText(b.services.join(', '), 200)] as [string, string]] : []),
        ...(b.serviceAreas.length ? [['Areas on website', pdfText(b.serviceAreas.slice(0, 8).join(', ') + (b.serviceAreas.length > 8 ? ` and ${b.serviceAreas.length - 8} more` : ''), 200)] as [string, string]] : []),
      ];
      const textH = nameH + 4 + (where ? 12 : 0) + 13 + extras.length * 12;
      const h = 2 * PAD + Math.max(textH, selfLogo ? 44 : 0, ratingW ? 44 : 0);
      card(M, y, CW, h);
      if (selfLogo) imageTile(selfLogo, M + PAD, y + PAD, 42);
      let ty = y + PAD;
      ty += put(bizName, tx, ty, tw, { font: BOLD, size: nameSize, color: C.ink }) + 4;
      if (where) ty += put(where, tx, ty, tw, { size: 8, color: C.muted, oneLine: true }) + 1;
      const site = displayUrl(pdfText(b.website, 200));
      let cx = tx;
      if (contact) {
        put(contact, cx, ty, 120, { size: 8, color: C.body, oneLine: true });
        cx += textWidth(contact, { size: 8 }) + 12;
      }
      put(site, cx, ty, tw - (cx - tx), { size: 8, color: C.accent, link: b.website, oneLine: true });
      ty += 13;
      for (const [label, value] of extras) {
        const lw = textWidth(`${label}: `, { font: SEMI, size: 7.5 });
        put(`${label}: `, tx, ty, lw + 1, { font: SEMI, size: 7.5, color: C.ink, oneLine: true });
        put(value, tx + lw, ty, tw - lw, { size: 7.5, color: C.muted, oneLine: true });
        ty += 12;
      }
      if (b.rating !== null) {
        const rx = M + CW - PAD - ratingW;
        const lbl = `${b.rating.toFixed(1)}/5`;
        put(lbl, rx, y + PAD, ratingW, { font: HEAVY, size: 18, color: C.navy, align: 'right', oneLine: true });
        stars(M + CW - PAD - 5 * 11.5, y + PAD + 26, b.rating, 10);
        if (b.reviewCount !== null) put(`${b.reviewCount.toLocaleString('en-US')} Google reviews`, rx, y + PAD + 40, ratingW, { size: 8, color: C.muted, align: 'right', oneLine: true });
      }
      y += h + GAP;
    }

    // Row 2: overall score and breakdown, side by side.
    {
      const half = (CW - GAP) / 2;
      const hi = half - 2 * PAD;
      const RX2 = M + half + GAP;
      const gr = 32;
      const textX = M + PAD + 2 * gr + 14;
      const textW = half - (textX - M) - PAD;
      const lead = pdfText(`We completed ${overall.completed} of ${overall.applicable} checks that apply to your business. The other ${overall.notChecked} are Not Checked and did not raise or lower your score.${overall.score === null && overall.notScoredReason ? ` ${overall.notScoredReason}` : overall.completed < overall.applicable / 2 ? ' Treat the scores as a first view until more checks are completed.' : ''}`, 500);
      const leftH = 2 * PAD + 18 + 22 + measure(lead, textW, { size: 7.5 }) + 10 + 24;
      const pos = comp.position;
      const rightH = 2 * PAD + 22 + 54 + 54 + (pos.compared ? 28 : 16);
      const h = Math.max(leftH, rightH, 2 * gr + 2 * PAD);
      card(M, y, half, h, C.accentSoft, C.accentLine);
      gauge(overall, M + PAD + gr, y + PAD + gr + 6, gr);
      let ty = y + PAD;
      ty += put('Overall Growth Score', textX, ty, textW, { font: BOLD, size: 12, color: C.ink, oneLine: true }) + 4;
      pill(STATUS_STYLE[overall.status].label, textX, ty, STATUS_STYLE[overall.status], 7.5);
      ty += 22;
      ty += put(lead, textX, ty, textW, { size: 7.5, color: C.body }) + 10;
      button('Get In Touch', textX, ty, 8.5, 24);

      card(RX2, y, half, h);
      ty = y + PAD;
      put('Score breakdown', RX2 + PAD, ty, hi, { font: BOLD, size: 11, color: C.ink, oneLine: true });
      ty += 22;
      ty += scoreBar('Google & Local Search Score', report.scores.localSearch, RX2 + PAD, ty, hi) + 4;
      ty += scoreBar('Website Conversion Score', report.scores.website, RX2 + PAD, ty, hi) + 4;
      put('Competitor positioning', RX2 + PAD, ty, hi * 0.55, { font: BOLD, size: 9.5, color: C.ink, oneLine: true });
      put(pos.compared ? pos.label : 'Not Checked', RX2 + PAD + hi * 0.55, ty, hi * 0.45, { font: BOLD, size: 9.5, color: C.accent, align: 'right', oneLine: true });
      if (pos.compared) put(`Ahead in ${pos.ahead}, level in ${pos.level}, behind in ${pos.behind} of ${pos.compared} areas compared`, RX2 + PAD, ty + 15, hi, { size: 7.5, color: C.muted, oneLine: true });
      y += h + GAP;
    }

    // Row 3: top competitors, with the map on the right when Google returned one.
    {
      const hasMap = comp.competitors.length > 0 && imageKind(assets.map) === 'png';
      const mapW = hasMap ? 236 : 0;
      const mapH = Math.round((mapW * 400) / 640);
      const listW = inner - (hasMap ? mapW + 18 : 0);
      const ROW = 50;
      const thumb = 38;
      const msg = comp.competitors.length ? null : pdfText(comp.limitation ?? 'We could not compare local competitors in this audit.', 400);
      const listH = msg ? measure(msg, inner, { size: 8.5 }) : comp.competitors.length * ROW;
      const note = hasMap ? 'HVAC businesses Google lists near you. Map: Y is you, numbers match the list.' : 'HVAC businesses Google lists near you. Full comparison on a later page.';
      const h = 2 * PAD + 26 + Math.max(listH, mapH) + (msg ? 0 : 14);
      ensure(h);
      card(M, y, CW, h);
      put('Top Competitors', M + PAD, y + PAD, inner - 100, { font: BOLD, size: 12, color: C.ink, oneLine: true });
      touchLink(M + CW - PAD, y + PAD + 2);
      const top = y + PAD + 26;
      if (msg) put(msg, M + PAD, top, inner, { size: 8.5, color: C.body });
      const tx = M + PAD + thumb + 12;
      const tw = listW - thumb - 12;
      comp.competitors.forEach((c: CompetitorEntity, i) => {
        const t = top + i * ROW;
        if (i > 0) doc.moveTo(M + PAD, t - 4).lineTo(M + PAD + listW, t - 4).lineWidth(0.6).strokeColor(C.line).stroke();
        if (!imageTile(assets.competitorLogos[i], M + PAD, t, thumb)) {
          doc.roundedRect(M + PAD, t, thumb, thumb, 6).fill(C.accentSoft);
          const initial = pdfText(c.name, 40).replace(/[^A-Za-z0-9]/g, '').charAt(0).toUpperCase() || '#';
          put(initial, M + PAD, t + 12, thumb, { font: BOLD, size: 14, color: C.accent, align: 'center' });
        }
        put(`#${i + 1} ${pdfText(c.name, 120)}`, tx, t + 1, tw, { font: BOLD, size: 10, color: C.ink, link: c.website, oneLine: true });
        const addr = c.address ? pdfText(c.address, 200) : c.website ? displayUrl(pdfText(c.website, 200)) : '';
        if (addr) put(addr, tx, t + 15, tw, { size: 8, color: C.muted, oneLine: true });
        if (c.rating !== null) {
          const lbl = c.rating.toFixed(1);
          put(lbl, tx, t + 28, 22, { font: SEMI, size: 8.5, color: C.ink, oneLine: true });
          const lw = textWidth(lbl, { font: SEMI, size: 8.5 });
          const sw = stars(tx + lw + 5, t + 28.5, c.rating, 8.5);
          if (c.reviewCount !== null) put(`(${c.reviewCount.toLocaleString('en-US')})`, tx + lw + 10 + sw, t + 28, 60, { size: 8, color: C.muted, oneLine: true });
        } else {
          put('No Google rating', tx, t + 28, tw, { size: 8, color: C.muted, oneLine: true });
        }
      });
      if (hasMap) {
        const mx = M + CW - PAD - mapW;
        doc.save();
        doc.roundedRect(mx, top, mapW, mapH, 8).clip();
        doc.image(assets.map!, mx, top, { width: mapW, height: mapH });
        doc.restore();
        doc.roundedRect(mx, top, mapW, mapH, 8).lineWidth(0.6).strokeColor(C.line).stroke();
      }
      if (!msg) put(note, M + PAD, top + Math.max(listH, mapH) + 2, inner, { size: 7, color: C.muted, oneLine: true });
      y += h + GAP;
    }

    // The status guide, if it fits on page 1; otherwise at the top of the first findings page.
    let legendShown = false;
    if (y + legendStrip(y, false) <= LIMIT) {
      y += legendStrip(y, true) + GAP;
      legendShown = true;
    }

    // ------------------------------------------------------------ sections
    const section = (title: string, intro: string, score?: { label: string; s: CategoryScore }) => {
      newPage();
      doc.outline.addItem(title);
      const introText = pdfText(intro, 600);
      const inner = CW - 2 * PAD;
      const rows: Row[] = [
        { h: measure(title, inner, { font: BOLD, size: 17 }) + 4, draw: (t) => put(title, M + PAD, t, inner, { font: BOLD, size: 17, color: C.ink }) },
        { h: measure(introText, inner, { size: 9.5 }), draw: (t) => put(introText, M + PAD, t, inner, { size: 9.5, color: C.body }) },
      ];
      if (score) {
        rows.push({ h: 14, draw: () => undefined });
        rows.push({ h: 46, draw: (t) => scoreBar(score.label, score.s, M + PAD, t, inner) });
        if (score.s.limitedData) {
          const why = pdfText(score.s.notScoredReason ?? 'Too few checks could be completed here to give a fair score.', 300);
          rows.push({ h: measure(why, inner, { size: 8.5 }) + 4, draw: (t) => put(why, M + PAD, t + 4, inner, { size: 8.5, color: C.muted }) });
        }
      }
      y += cardRows(M, y, CW, rows) + GAP + 4;
    };

    // ------------------------------------------------------------ 2 + 3. category sections
    const order: Record<GrowthStatus, number> = { needs_attention: 0, needs_improvement: 1, good: 2, not_checked: 3 };
    const findingCard = (f: GrowthFinding) => {
      const st = STATUS_STYLE[f.status];
      const tx = M + PAD + 118;
      const textW = CW - 2 * PAD - 118;
      const title = pdfText(f.title, 120);
      const body = pdfText(f.finding, 420);
      const meta = `${f.source.label}  |  ${f.verification === 'verified' ? 'Verified' : 'Automated observation'}${f.scored ? '' : '  |  Not part of the score'}`;
      const inner = measure(title, textW, { font: BOLD, size: 10 }) + 2 + measure(body, textW, { size: 9 }) + 3 + 10;
      const h = inner + 18;
      ensure(h);
      card(M, y, CW, h);
      pill(st.label, M + PAD, y + 9, st, 7);
      let ty = y + 9;
      ty += put(title, tx, ty, textW, { font: BOLD, size: 10, color: C.ink }) + 2;
      ty += put(body, tx, ty, textW, { size: 9, color: C.body }) + 3;
      put(meta, tx, ty, textW, { size: 7, color: C.muted, link: f.source.url, oneLine: true });
      y += h + 6;
    };
    const notCheckedBlock = (items: GrowthFinding[]) => {
      if (!items.length) return;
      subheading(`Not Checked (${items.length})`);
      const intro = 'We had no reliable evidence for these items. They are not counted for or against you.';
      const inner = CW - 2 * PAD;
      const groups = new Map<string, string[]>();
      for (const f of items) {
        const reason = f.unavailableReason ?? 'No evidence was available.';
        groups.set(reason, [...(groups.get(reason) ?? []), f.title]);
      }
      const groupRows: Row[] = [...groups].map(([reason, titles]) => {
        const why = pdfText(reason, 200);
        const line = pdfText(titles.join(', '), 900);
        return {
          h: measure(why, inner, { font: BOLD, size: 8.5 }) + measure(line, inner, { size: 8.5 }) + 8,
          draw: (t) => {
            const wh = put(why, M + PAD, t, inner, { font: BOLD, size: 8.5, color: C.ink });
            put(line, M + PAD, t + wh, inner, { size: 8.5, color: C.body });
          },
        };
      });
      const introRow: Row = { h: measure(intro, inner, { size: 8.5 }) + 8, draw: (t) => put(intro, M + PAD, t, inner, { size: 8.5, color: C.muted }) };
      const all = [introRow, ...groupRows];
      const total = all.reduce((a, r) => a + r.h, 0) + 2 * PAD;
      // One card when it fits on a page; otherwise one card per group.
      if (total <= LIMIT - TOP) {
        ensure(total);
        y += cardRows(M, y, CW, all) + GAP;
        return;
      }
      for (const r of all) {
        const h = r.h + 2 * PAD;
        ensure(h);
        y += cardRows(M, y, CW, [r]) + 8;
      }
    };
    const categorySection = (title: string, intro: string, scoreLabel: string, score: CategoryScore, items: GrowthFinding[]) => {
      section(title, intro, { label: scoreLabel, s: score });
      if (!legendShown) {
        // The status guide did not fit on page 1: show it once here.
        legendShown = true;
        y += legendStrip(y, true) + GAP;
      }
      const done = items.filter((f) => f.status !== 'not_checked').sort((a, z) => order[a.status] - order[z.status] || Number(z.scored) - Number(a.scored) || z.assessed - z.earned - (a.assessed - a.earned));
      if (done.length) {
        subheading('What we found');
        done.forEach(findingCard);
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

    // ------------------------------------------------------------ 4. competitors
    section('Local Competitor Comparison', comp.competitors.length ? `How ${name} compares with HVAC businesses Google lists in the same area.` : 'How your business compares with HVAC businesses in the same area.');
    if (!comp.competitors.length) {
      const msg = pdfText(comp.limitation ?? 'We could not compare local competitors in this audit.', 400);
      y += cardRows(M, y, CW, [{ h: measure(msg, CW - 2 * PAD, { size: 10 }), draw: (t) => put(msg, M + PAD, t, CW - 2 * PAD, { size: 10 }) }]) + GAP;
    } else {
      const inner = CW - 2 * PAD;
      const summary = pdfText(comp.position.summary, 400);
      const limitation = comp.limitation ? pdfText(comp.limitation, 400) : null;
      const sumRows: Row[] = [{ h: measure(summary, inner, { font: BOLD, size: 10.5 }), draw: (t) => put(summary, M + PAD, t, inner, { font: BOLD, size: 10.5, color: C.ink }) }];
      if (limitation) sumRows.push({ h: measure(limitation, inner, { size: 8.5 }) + 6, draw: (t) => put(limitation, M + PAD, t + 6, inner, { size: 8.5, color: C.muted }) });
      y += cardRows(M, y, CW, sumRows, { fill: C.accentSoft, border: C.accentLine }) + GAP;

      const n = comp.competitors.length;
      const TX = M + 10;
      const TW = CW - 20;
      const labelW = 118;
      const outW = 54;
      const cellW = (TW - labelW - outW) / (n + 1);
      const colX = (i: number) => TX + labelW + i * cellW;
      const entities = [comp.self, ...comp.competitors];
      const names = entities.map((e, i) => (i === 0 ? 'You' : pdfText(e.name, 44)));
      const headH = Math.max(...names.map((t) => measure(t, cellW - 10, { font: BOLD, size: 8.5 }))) + 24;
      const ROW = 22;
      const OUT = { ahead: { text: 'Ahead', st: STATUS_STYLE.good }, level: { text: 'Level', st: STATUS_STYLE.not_checked }, behind: { text: 'Behind', st: STATUS_STYLE.needs_attention } };
      const tableHead = () => {
        doc.roundedRect(TX, y, TW, headH, 6).fill(C.accentSoft);
        names.forEach((t, i) => {
          const nh = put(t, colX(i) + 5, y + 7, cellW - 10, { font: BOLD, size: 8.5, color: C.ink });
          const s = entities[i]!.website;
          if (s) put(displayUrl(pdfText(s, 200)), colX(i) + 5, y + 8 + nh, cellW - 10, { size: 6.5, color: C.accent, link: s, oneLine: true });
        });
        put('Result', colX(n + 1) + 4, y + 7, outW - 6, { font: BOLD, size: 8.5, color: C.ink, oneLine: true });
        y += headH;
      };
      // The table sits in one card; if it cannot fit on one page it is drawn without the card.
      const tableH = headH + comp.rows.length * ROW + 20;
      const fits = tableH <= LIMIT - TOP;
      if (fits) {
        ensure(tableH);
        card(M, y, CW, tableH);
      } else ensure(headH + ROW * 3 + 20);
      y += 10;
      tableHead();
      comp.rows.forEach((r, i) => {
        if (y + ROW > LIMIT) {
          newPage();
          tableHead();
        }
        if (i % 2) doc.rect(TX, y, TW, ROW).fill(C.panel);
        put(r.label, TX + 6, y + 7, labelW - 10, { font: BOLD, size: 8, color: C.ink, oneLine: true });
        [r.self, ...r.competitors].forEach((v, k) => put(pdfText(v, 40), colX(k) + 5, y + 7, cellW - 10, { size: 8.5, color: v === 'Not available' || v === 'Not found' ? C.muted : C.ink, font: k === 0 ? BOLD : REGULAR, oneLine: true }));
        if (r.outcome) pill(OUT[r.outcome].text, colX(n + 1) + 2, y + 4, OUT[r.outcome].st, 7);
        y += ROW;
      });
      y += 10 + GAP;
      const note = pdfText(`Website details come from a small number of public pages on each site, so "Not found" does not prove something is missing. ${comp.mapsRankings.note}`, 500);
      const noteH = measure(note, CW - 4, { size: 8 });
      ensure(noteH + 8);
      put(note, M + 2, y, CW - 4, { size: 8, color: C.muted });
      y += noteH + GAP;

      const bulletCard = (title: string, items: string[]) => {
        if (!items.length) return;
        const rows: Row[] = [{ h: 22, draw: (t) => put(title, M + PAD, t, inner, { font: BOLD, size: 11, color: C.ink, oneLine: true }) }];
        for (const raw of items) {
          const s = pdfText(raw, 300);
          rows.push({
            h: measure(s, inner - 14, { size: 9.5 }) + 5,
            draw: (t) => {
              doc.circle(M + PAD + 3, t + 5.5, 2).fill(C.accent);
              put(s, M + PAD + 14, t, inner - 14, { size: 9.5, color: C.body });
            },
          });
        }
        const h = rows.reduce((a, r) => a + r.h, 0) + 2 * PAD;
        ensure(h);
        y += cardRows(M, y, CW, rows) + GAP;
      };
      bulletCard('Where competitors are ahead', comp.competitorsAhead);
      bulletCard('Where you are ahead', comp.prospectAhead);
    }

    // ------------------------------------------------------------ 5. opportunities
    const ops = report.opportunities;
    section(ops.length ? `Your Top ${ops.length > 1 ? `${ops.length} ` : ''}Growth ${ops.length > 1 ? 'Opportunities' : 'Opportunity'}` : 'Growth Opportunities', ops.length ? 'Chosen from the findings we confirmed, starting with what is most likely to bring you more calls and bookings.' : 'We did not confirm any gap large enough to recommend in this audit. The items marked Not Checked are the best place to look next.');
    ops.forEach((o, i) => {
      const inner = CW - 2 * PAD;
      const title = pdfText(o.title, 140);
      const blocks: [string, string[]][] = [['What We Found', [pdfText(o.whatWeFound, 900)]], ['Why It Matters', [pdfText(o.whyItMatters, 500)]], ['What to Improve', o.whatToImprove.map((s) => pdfText(s, 300))]];
      const H_OPT = { font: BOLD, size: 8.5, color: C.accent };
      const bullet = (k: number) => (k === 2 ? 12 : 0);
      const titleH = Math.max(24, measure(title, inner - 36, { font: BOLD, size: 12.5 })) + 8;
      const h = 2 * PAD + titleH + blocks.reduce((sum, [head, lines], k) => sum + measure(head, inner, H_OPT) + 1 + lines.reduce((a, l) => a + measure(l, inner - bullet(k), { size: 9 }) + 1, 0) + 6, 0);
      ensure(h);
      card(M, y, CW, h);
      let ty = y + PAD;
      doc.circle(M + PAD + 12, ty + 12, 12).fill(C.accent);
      put(String(i + 1), M + PAD, ty + 6, 24, { font: BOLD, size: 11, color: C.white, align: 'center' });
      put(title, M + PAD + 36, ty + 5, inner - 36, { font: BOLD, size: 12.5, color: C.ink });
      ty += titleH;
      blocks.forEach(([head, lines], k) => {
        ty += put(head, M + PAD, ty, inner, H_OPT) + 1;
        for (const l of lines) {
          if (k === 2) doc.circle(M + PAD + 3, ty + 5.5, 1.8).fill(C.accent);
          ty += put(l, M + PAD + bullet(k), ty, inner - bullet(k), { size: 9, color: C.body }) + 1;
        }
        ty += 6;
      });
      y += h + GAP;
    });

    // ------------------------------------------------------------ 6. action plan
    if (report.actionPlan.length) {
      section('Recommended Action Plan', 'Work through these in order. Each step is based on something this audit found.');
      for (const a of report.actionPlan) {
        const x = M + PAD + 38;
        const tw = CW - 2 * PAD - 38;
        const title = pdfText(a.title, 140);
        const body = pdfText(`${a.explanation} ${a.impact}`, 500);
        const rel = pdfText(`Related finding: ${a.relatedFinding}`, 160);
        const levelLabel = `${a.level} priority`;
        const levelW = pillWidth(levelLabel, 7);
        const titleW = tw - levelW - 12;
        const h = measure(title, titleW, { font: BOLD, size: 11 }) + 3 + measure(body, tw, { size: 9.5 }) + 3 + measure(rel, tw, { size: 7.5, oneLine: true }) + 2 * 14;
        ensure(h);
        card(M, y, CW, h);
        doc.roundedRect(M + PAD, y + 14, 26, 26, 6).fill(C.accentSoft);
        put(String(a.priority), M + PAD, y + 20, 26, { font: BOLD, size: 13, color: C.accent, align: 'center' });
        pill(levelLabel, M + CW - PAD - levelW, y + 14, LEVEL_STYLE[a.level], 7);
        let ty = y + 14;
        ty += put(title, x, ty, titleW, { font: BOLD, size: 11, color: C.ink }) + 3;
        ty += put(body, x, ty, tw, { size: 9.5, color: C.body }) + 3;
        put(rel, x, ty, tw, { size: 7.5, color: C.muted, oneLine: true });
        y += h + 8;
      }
    }

    // ------------------------------------------------------------ 7. call to action
    const phoneDigits = branding.contactPhone?.replace(/[^\d+]/g, '') ?? null;
    const contacts: [string, string, string][] = [
      ...(branding.contactEmail ? [['Email', branding.contactEmail, `mailto:${branding.contactEmail}`] as [string, string, string]] : []),
      ...(branding.contactPhone && phoneDigits ? [['Phone', branding.contactPhone, `tel:${phoneDigits}`] as [string, string, string]] : []),
      ['Website', displayUrl(branding.websiteUrl), branding.websiteUrl],
    ];
    const ctaTitle = 'Turn More HVAC Searches Into Booked Jobs';
    const ctaText = "Your next customers are searching online for HVAC services. Let's identify opportunities to improve your visibility, attract more local customers and generate more service enquiries.";
    const ctaInner = CW - 60;
    const ctaH = 24 + measure(ctaTitle, ctaInner, { font: BOLD, size: 19 }) + 8 + measure(ctaText, ctaInner, { size: 10, gap: 3 }) + 16 + 34 + 14 + contacts.length * 16 + 16;
    if (y + 10 + ctaH > LIMIT) newPage();
    else y += 10;
    doc.outline.addItem('Next step');
    card(M, y, CW, ctaH, C.accentSoft, C.accentLine);
    let ty = y + 24;
    ty += put(ctaTitle, M + 30, ty, ctaInner, { font: BOLD, size: 19, color: C.ink }) + 8;
    ty += put(ctaText, M + 30, ty, ctaInner, { size: 10, color: C.body, gap: 3 }) + 16;
    button('Book Your Free Growth Consultation', M + 30, ty, 11, 34);
    ty += 34 + 14;
    for (const [label, value, link] of contacts) {
      put(label, M + 30, ty, 60, { size: 9.5, color: C.muted });
      put(pdfText(value, 120), M + 90, ty, CW - 120, { font: BOLD, size: 9.5, color: C.accent, link, oneLine: true });
      ty += 16;
    }

    // ------------------------------------------------------------ headers and footers
    const logo = logoPath();
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i += 1) {
      doc.switchToPage(range.start + i);
      doc.rect(0, 0, W, HEADER).fill(C.white);
      doc.rect(0, HEADER - 2, W, 2).fill(C.brand);
      if (logo) doc.image(logo, M, 11, { height: 21 });
      else put('Rytsense Technologies', M, 14, 200, { font: BOLD, size: 12, color: C.navy });
      put(name, W / 2, 16, W / 2 - M, { size: 9, color: C.muted, align: 'right', oneLine: true });
      doc.moveTo(M, H - 40).lineTo(W - M, H - 40).lineWidth(0.6).strokeColor(C.line).stroke();
      put(`HVAC Growth Audit Report, ${date}`, M, H - 30, CW / 2, { size: 8, color: C.muted, oneLine: true });
      put(`Page ${i + 1} of ${range.count}`, M + CW / 2, H - 30, CW / 2, { size: 8, color: C.muted, align: 'right', oneLine: true });
    }
    doc.end();
  });
}
