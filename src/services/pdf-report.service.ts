/**
 * Unified HVAC Audit PDF Report Generator (PDFKit).
 *
 * Generates ONE downloadable multi-page PDF combining:
 *   1. Cover page
 *   2. Executive summary (with initial vs reviewed comparison when available)
 *   3. Instant audit baseline
 *   4. Reviewed audit (when available; otherwise clearly labeled PROVISIONAL)
 *   5. Website technical audit
 *   6. Google Business Profile
 *   7. AI visibility (OpenAI, Gemini, Perplexity)
 *   8. Competitor analysis
 *   9. Recommendations
 *  10. Evidence & diagnostics
 *
 * Never exposes internal database IDs, authentication tokens, secrets, or lead PII.
 */
import type { Pool } from 'pg';
import PDFDocument from 'pdfkit';

import { aggregateAiAnswers, computeAiScore } from '../hvac-audit/scoring';
import { findAiAnswersByAuditId, type AiAnswerDbRow } from '../repositories/ai-answers.repository';
import { findForCollectionById, type AuditCollectRow } from '../repositories/audit.repository';
import type { GrowthReportService } from './growth/growth-report.service';
import { findReportsForPdfByTokenHash, type PdfReportBundleRow } from '../repositories/report.repository';
import { findRivalsByAuditId, type RivalRow } from '../repositories/rivals.repository';
import { hashReportToken } from '../utils/crypto';
import { LruCache } from '../utils/lru-cache';
import { AppError, ConflictError, NotFoundError } from '../utils/errors';
import type { PublicSnapshot, ReportItem } from './report-snapshot';
import type { ReviewedFixItem, ReviewedReportSnapshot } from './reviewed-report.service';

export interface GeneratedPdf {
  filename: string;
  buffer: Buffer;
}

export interface PdfReportService {
  generateByToken(token: string): Promise<GeneratedPdf>;
}

const MAX_TEXT = 1000;

function safeText(value: unknown, fallback = 'Not available'): string {
  if (value === null || value === undefined) return fallback;
  const s = String(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return fallback;
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}...` : s;
}

export function sanitizePdfFilename(rawName: string | null | undefined): string {
  const base = (rawName ?? 'hvac-audit')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
  return `rytsense-audit-${base || 'report'}.pdf`;
}

function formatScore(score: number | null | undefined, grade?: string | null): string {
  if (score === null || score === undefined) return 'Not checked';
  return grade ? `${score}/100 (${grade})` : `${score}/100`;
}

function formatOpeningHours(hours: unknown): string {
  if (!hours) return 'Not collected';
  if (typeof hours === 'string') return safeText(hours);
  if (typeof hours === 'object') {
    const obj = hours as { weekdayDescriptions?: unknown; openNow?: unknown };
    if (Array.isArray(obj.weekdayDescriptions) && obj.weekdayDescriptions.length) {
      return obj.weekdayDescriptions.map((d) => safeText(d)).join(' | ');
    }
    if (typeof obj.openNow === 'boolean') {
      return obj.openNow ? 'Currently open (detailed schedule not provided)' : 'Currently closed (detailed schedule not provided)';
    }
  }
  return 'Available on Google Business Profile';
}

export function renderAuditPdfBuffer(input: {
  instant: PublicSnapshot | null;
  reviewed: ReviewedReportSnapshot | null;
  audit: AuditCollectRow | null;
  rivals?: RivalRow[];
  aiAnswers?: AiAnswerDbRow[];
  generatedAt?: Date;
}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'LETTER',
      margins: { top: 56, bottom: 56, left: 50, right: 50 },
      bufferPages: true,
      info: {
        Title: 'Rytsense HVAC SEO & AI Visibility Audit Report',
        Author: 'Rytsense',
        Creator: 'rytsense-hvac-audit-api',
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', (err) => reject(err));

    const reviewed = input.reviewed;
    const instant = input.instant;
    const primary = reviewed ?? instant;
    if (!primary) {
      reject(new Error('No report data available to render PDF'));
      return;
    }

    const nowStr = (input.generatedAt ?? new Date()).toISOString().slice(0, 10);
    const businessName = reviewed?.business.name ?? input.audit?.business_name ?? null;
    const website = reviewed?.business.website ?? instant?.business.website ?? input.audit?.website ?? 'Not provided';
    const isProvisional = !reviewed;
    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    const M = doc.page.margins.left;
    const COL = {
      navy: '#0B2559',
      brand: '#2748C9',
      brandDark: '#1B3BA6',
      ink: '#0D1324',
      muted: '#485466',
      line: '#D9E0EE',
      bg: '#F3F6FF',
      white: '#FFFFFF',
      okBg: '#E3F5EC',
      okText: '#127A4B',
      okBorder: '#CDEBDC',
      okCard: '#F2FBF6',
      warnBg: '#FFF3D6',
      warnText: '#9A5B00',
      badBg: '#FDE2E0',
      badText: '#B42318',
      ntBg: '#EEF1F6',
      ntText: '#4F5B6E',
      provBg: '#FFD66B',
      provText: '#3A2A00',
    };

    const ensureSpace = (neededHeight: number) => {
      if (doc.y + neededHeight > doc.page.height - doc.page.margins.bottom) {
        doc.addPage();
      }
    };

    const statusStyle = (raw: string | null | undefined): { bg: string; fg: string; label: string } => {
      const s = String(raw ?? 'Not checked');
      if (/^(Pass|Good|ok|completed|Measured)$/i.test(s)) return { bg: COL.okBg, fg: COL.okText, label: s };
      if (/^(Partial|Warning|Needs attention|partial)$/i.test(s)) return { bg: COL.warnBg, fg: COL.warnText, label: s };
      if (/^(Fail|Fix now|failed|unavailable)$/i.test(s)) return { bg: COL.badBg, fg: COL.badText, label: s };
      return { bg: COL.ntBg, fg: COL.ntText, label: s };
    };

    const drawPill = (text: string, x: number, y: number, bg: string, fg: string): number => {
      doc.font('Helvetica-Bold').fontSize(7.5);
      const w = Math.min(180, doc.widthOfString(text) + 14);
      doc.roundedRect(x, y, w, 15, 7.5).fill(bg);
      doc.fillColor(fg).text(text, x + 7, y + 3.8, { width: w - 14, lineBreak: false });
      return w;
    };

    const sectionHeading = (title: string, subtitle?: string) => {
      ensureSpace(48);
      doc.moveDown(0.7);
      doc.font('Helvetica-Bold').fontSize(13).fillColor(COL.navy).text(title, M, doc.y, { width: pageWidth });
      if (subtitle) {
        doc.font('Helvetica').fontSize(8.5).fillColor(COL.muted).text(subtitle, M, doc.y + 2, { width: pageWidth });
      }
      doc.moveDown(0.35);
    };

    const drawCardBox = (x: number, y: number, w: number, h: number, fill = COL.white, stroke = COL.line, r = 10) => {
      doc.roundedRect(x, y, w, h, r).fillAndStroke(fill, stroke);
    };

    const keyValue = (label: string, val: string) => {
      ensureSpace(18);
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor(COL.navy).text(`${label}: `, M + 12, doc.y, {
        width: pageWidth - 24,
        continued: true,
      });
      doc.font('Helvetica').fontSize(8.5).fillColor(COL.ink).text(val);
    };

    const bullet = (text: string) => {
      ensureSpace(16);
      doc.font('Helvetica').fontSize(8.5).fillColor(COL.ink).text(`• ${safeText(text)}`, M + 12, doc.y, {
        width: pageWidth - 24,
      });
    };

    const hostLabel = (() => {
      try {
        return new URL(website).host.replace(/^www\./, '');
      } catch {
        return website;
      }
    })();
    const dateDisplay = safeText(reviewed?.generatedAt ?? instant?.generatedAt ?? nowStr).slice(0, 10);

    // ---------------------------------------------------------------- 1. Hero Header Banner (matches .r-head)
    const heroY = doc.y;
    const heroSubtitle = isProvisional
      ? safeText(instant?.preliminaryNote, 'Provisional score from an automatic check of your public website.')
      : `Authoritative reviewed report${reviewed?.approvedAt ? ` (approved ${safeText(reviewed.approvedAt).slice(0, 10)})` : ''}.`;
    doc.font('Helvetica').fontSize(8.5);
    const subH = doc.heightOfString(heroSubtitle, { width: pageWidth - 40 });
    const heroH = 92 + subH;
    doc.roundedRect(M, heroY, pageWidth, heroH, 14).fill(COL.navy);

    doc.font('Helvetica-Bold').fontSize(8).fillColor('#C9D6FF').text('RYTSENSE SEO & AI VISIBILITY AUDIT', M + 20, heroY + 16);
    doc.font('Helvetica-Bold').fontSize(18).fillColor(COL.white).text(
      `Your audit for ${safeText(businessName ?? hostLabel)}`,
      M + 20,
      heroY + 30,
      { width: pageWidth - 40 },
    );

    let pillX = M + 20;
    const pillY = heroY + 56;
    pillX += drawPill(isProvisional ? 'PROVISIONAL' : 'REVIEWED', pillX, pillY, isProvisional ? COL.provBg : COL.okBg, isProvisional ? COL.provText : COL.okText) + 6;
    pillX += drawPill(`Data checked ${dateDisplay}`, pillX, pillY, '#24418A', '#EAF0FF') + 6;
    drawPill(safeText(hostLabel), pillX, pillY, '#24418A', '#EAF0FF');

    doc.font('Helvetica').fontSize(8.5).fillColor('#DCE6FF').text(heroSubtitle, M + 20, heroY + 78, { width: pageWidth - 40 });
    doc.y = heroY + heroH + 14;

    // ---------------------------------------------------------------- 2. 3-Column Score Cards (matches .r-scores)
    const authScores = reviewed?.scores ?? instant!.scores;
    const scoreCards = [
      {
        title: 'Overall Score',
        q: 'How your online presence performs overall',
        data: authScores.overall,
      },
      {
        title: 'Found Score',
        q: 'Can customers find you?',
        data: authScores.found,
      },
      {
        title: 'Catch Score',
        q: 'When they reach you, do you win the job?',
        data: authScores.catch,
      },
    ];
    ensureSpace(125);
    const cardGap = 10;
    const cardW = (pageWidth - cardGap * 2) / 3;
    const cardsY = doc.y;
    const cardH = 98;
    scoreCards.forEach((sc, idx) => {
      const cx = M + idx * (cardW + cardGap);
      drawCardBox(cx, cardsY, cardW, cardH, COL.white, COL.line, 10);
      doc.font('Helvetica-Bold').fontSize(10).fillColor(COL.navy).text(sc.title, cx + 12, cardsY + 10, { width: cardW - 24 });
      doc.font('Helvetica').fontSize(7.5).fillColor(COL.muted).text(sc.q, cx + 12, cardsY + 23, { width: cardW - 24 });
      const valStr = sc.data.score !== null && sc.data.score !== undefined ? String(sc.data.score) : 'Not scored';
      doc.font('Helvetica-Bold').fontSize(22).fillColor(COL.brand).text(valStr, cx + 12, cardsY + 42, { width: cardW - 24, lineBreak: false });
      const gradeStr = sc.data.grade ? ` ${sc.data.grade}` : '';
      if (gradeStr) {
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor(COL.navy).text(gradeStr, cx + 52, cardsY + 51, { width: cardW - 64, lineBreak: false });
      }
      doc.font('Helvetica').fontSize(7.5).fillColor(COL.muted).text(
        `${sc.data.checked} of ${sc.data.total} items checked`,
        cx + 12,
        cardsY + 74,
        { width: cardW - 24 },
      );
    });
    doc.y = cardsY + cardH + 6;
    doc.font('Helvetica').fontSize(7.5).fillColor(COL.muted).text(
      'Under 40 Critical  ·  40 to 59 Weak  ·  60 to 79 Fair  ·  80 to 100 Strong',
      M,
      doc.y,
      { width: pageWidth, align: 'center' },
    );
    doc.moveDown(0.5);

    if (instant && reviewed) {
      ensureSpace(46);
      const cmpY = doc.y;
      drawCardBox(M, cmpY, pageWidth, 38, COL.bg, COL.line, 8);
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor(COL.navy).text('Initial Instant vs. Reviewed Comparison', M + 12, cmpY + 7);
      doc.font('Helvetica').fontSize(8).fillColor(COL.ink).text(
        `Instant: Overall ${formatScore(instant.scores.overall.score, instant.scores.overall.grade)} (Found ${formatScore(instant.scores.found.score)} / Catch ${formatScore(instant.scores.catch.score)})   →   Reviewed: Overall ${formatScore(reviewed.scores.overall.score, reviewed.scores.overall.grade)} (Found ${formatScore(reviewed.scores.found.score)} / Catch ${formatScore(reviewed.scores.catch.score)})`,
        M + 12,
        cmpY + 20,
        { width: pageWidth - 24 },
      );
      doc.y = cmpY + 46;
    }

    // ---------------------------------------------------------------- 3. Strengths (matches .r-strengths)
    const strengths = reviewed?.strengths?.length ? reviewed.strengths : instant?.strengths ?? [];
    if (strengths.length) {
      sectionHeading('What is already working well');
      const colW = (pageWidth - 10) / 2;
      for (let i = 0; i < strengths.length; i += 2) {
        ensureSpace(34);
        const rowY = doc.y;
        const leftTxt = safeText(strengths[i]);
        const rightTxt = i + 1 < strengths.length ? safeText(strengths[i + 1]) : null;
        doc.font('Helvetica-Bold').fontSize(8.5);
        const hL = Math.max(28, doc.heightOfString(leftTxt, { width: colW - 28 }) + 14);
        const hR = rightTxt ? Math.max(28, doc.heightOfString(rightTxt, { width: colW - 28 }) + 14) : 0;
        const boxH = Math.max(hL, hR);
        drawCardBox(M, rowY, colW, boxH, COL.okCard, COL.okBorder, 8);
        doc.font('Helvetica-Bold').fontSize(9).fillColor(COL.okText).text('✓', M + 10, rowY + 8);
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor(COL.navy).text(leftTxt, M + 24, rowY + 8, { width: colW - 32 });
        if (rightTxt) {
          const rx = M + colW + 10;
          drawCardBox(rx, rowY, colW, boxH, COL.okCard, COL.okBorder, 8);
          doc.font('Helvetica-Bold').fontSize(9).fillColor(COL.okText).text('✓', rx + 10, rowY + 8);
          doc.font('Helvetica-Bold').fontSize(8.5).fillColor(COL.navy).text(rightTxt, rx + 24, rowY + 8, { width: colW - 32 });
        }
        doc.y = rowY + boxH + 6;
      }
    }

    // ---------------------------------------------------------------- 4. Fix These First (matches .r-fixes)
    const fixes: Array<ReviewedFixItem | ReportItem> = [
      ...(reviewed ? [...reviewed.topFixes, ...reviewed.nextFixes] : instant ? [...instant.topFixes, ...instant.nextFixes] : []),
    ];
    sectionHeading('Fix these first', 'Prioritized improvements ordered by impact.');
    if (fixes.length) {
      fixes.slice(0, 10).forEach((f, idx) => {
        const title = safeText('title' in f ? f.title : f.name);
        const explanation = safeText(f.explanation ?? ('found' in f ? f.found : ''));
        const steps = safeText(f.steps?.length ? f.steps.join(' ') : 'todo' in f ? f.todo.text : '');
        const chipLabel = 'label' in f && f.label ? f.label : 'status' in f && f.status ? f.status : 'Needs attention';
        const st = statusStyle(chipLabel);
        doc.font('Helvetica').fontSize(8.5);
        const estH = 38 + doc.heightOfString(`We found: ${explanation}`, { width: pageWidth - 52 }) + doc.heightOfString(`What to do: ${steps}`, { width: pageWidth - 52 });
        ensureSpace(Math.min(160, estH + 14));
        const fy = doc.y;
        const cardHeight = Math.max(64, estH + 12);
        drawCardBox(M, fy, pageWidth, cardHeight, COL.white, COL.line, 10);
        // Rank circle
        doc.circle(M + 20, fy + 18, 10).fill(COL.brand);
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor(COL.white).text(String(f.priority ?? idx + 1), M + 10, fy + 13.5, { width: 20, align: 'center' });
        // Title & Status pill
        doc.font('Helvetica-Bold').fontSize(10).fillColor(COL.navy).text(title, M + 38, fy + 12, { width: pageWidth - 150 });
        drawPill(st.label, M + pageWidth - 105, fy + 11, st.bg, st.fg);
        // Details
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor(COL.navy).text('We found: ', M + 38, fy + 30, { continued: true, width: pageWidth - 52 });
        doc.font('Helvetica').fontSize(8.5).fillColor(COL.muted).text(explanation);
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor(COL.navy).text('What to do: ', M + 38, doc.y + 2, { continued: true, width: pageWidth - 52 });
        doc.font('Helvetica').fontSize(8.5).fillColor(COL.ink).text(steps);
        doc.y = Math.max(doc.y + 10, fy + cardHeight + 8);
      });
    } else {
      bullet('No failing or partial checks recorded to recommend.');
    }

    // ---------------------------------------------------------------- 5. Every Area We Looked At (matches .r-areas)
    const areasList = (reviewed?.areas?.length ? reviewed.areas : instant?.areas ?? []) as Array<{
      name: string;
      score?: string;
      result?: number | null;
      finding?: string;
      checked?: number;
      passed?: number;
      items?: ReportItem[];
    }>;
    if (areasList.length) {
      sectionHeading('Every area we looked at');
      for (const a of areasList) {
        const items = Array.isArray(a.items) ? a.items : [];
        ensureSpace(56);
        const ay = doc.y;
        const headerH = 38;
        drawCardBox(M, ay, pageWidth, headerH, COL.bg, COL.line, 8);
        doc.font('Helvetica-Bold').fontSize(10).fillColor(COL.navy).text(safeText(a.name), M + 12, ay + 8, { width: pageWidth - 120 });
        const scoreBadge = a.result !== null && a.result !== undefined ? `${a.result}/100` : 'Not checked';
        drawPill(scoreBadge, M + pageWidth - 88, ay + 7, a.result !== null && a.result !== undefined ? COL.okBg : COL.ntBg, a.result !== null && a.result !== undefined ? COL.okText : COL.ntText);
        const summaryLine = a.finding ?? (a.checked !== undefined ? `${a.passed ?? 0} of ${a.checked} checks passed` : '');
        doc.font('Helvetica').fontSize(8).fillColor(COL.muted).text(safeText(summaryLine, ''), M + 12, ay + 22, { width: pageWidth - 24 });
        doc.y = ay + headerH + 4;

        for (const it of items) {
          ensureSpace(26);
          const iy = doc.y;
          const st = statusStyle(it.label ?? it.status);
          drawPill(st.label, M + 8, iy + 2, st.bg, st.fg);
          doc.font('Helvetica-Bold').fontSize(8.5).fillColor(COL.navy).text(safeText(it.name), M + 96, iy + 2, { width: pageWidth - 104 });
          doc.font('Helvetica').fontSize(8).fillColor(COL.muted).text(safeText(it.found), M + 96, doc.y + 1, { width: pageWidth - 104 });
          doc.y += 4;
        }
        doc.moveDown(0.3);
      }
    }

    // ---------------------------------------------------------------- 6. Google Business Profile
    sectionHeading('Google Business Profile');
    const gbp = reviewed?.business ?? instant?.business;
    const hasGbp = Boolean(gbp && ('name' in gbp || 'placeId' in gbp || input.audit?.place_id));
    if (hasGbp) {
      ensureSpace(110);
      const gy = doc.y;
      const gbpLines: Array<[string, string]> = [
        ['Business Name', safeText(reviewed?.business.name ?? (gbp as { name?: string })?.name ?? input.audit?.business_name, 'Not collected')],
        // A reviewer's category is shown as given. Google's own label is shown only when it names
        // an HVAC category: its API reports most HVAC companies as "General Contractor".
        ['Primary Category', safeText(reviewed?.business.primaryType ?? hvacGoogleCategory((gbp as { primaryType?: string })?.primaryType ?? input.audit?.gbp_primary_type), 'Not checked')],
        ['Address', safeText(reviewed?.business.address ?? (gbp as { address?: string })?.address ?? input.audit?.gbp_address, 'Not collected')],
        ['Phone', safeText(reviewed?.business.phone ?? (gbp as { phone?: string })?.phone ?? input.audit?.gbp_phone, 'Not collected')],
        ['Website', safeText(reviewed?.business.website ?? (gbp as { website?: string })?.website ?? input.audit?.gbp_website ?? website, 'Not collected')],
        [
          'Rating & Reviews',
          (() => {
            const rating = reviewed?.business.rating ?? (gbp as { rating?: number })?.rating ?? (input.audit?.gbp_rating != null ? Number(input.audit.gbp_rating) : null);
            const revCount = reviewed?.business.reviewCount ?? (gbp as { reviewCount?: number })?.reviewCount ?? input.audit?.gbp_review_count ?? null;
            return rating !== null ? `${rating}/5 (${revCount ?? 0} reviews)` : 'Not collected';
          })(),
        ],
        ['Opening Hours', formatOpeningHours(reviewed?.business.openingHours ?? (gbp as { openingHours?: unknown })?.openingHours ?? input.audit?.gbp_opening_hours)],
      ];
      drawCardBox(M, gy, pageWidth, gbpLines.length * 15 + 16, COL.white, COL.line, 10);
      doc.y = gy + 10;
      for (const [k, v] of gbpLines) keyValue(k, v);
      doc.y = gy + gbpLines.length * 15 + 22;
    } else {
      bullet('Google Business Profile details: Not collected.');
    }

    // ---------------------------------------------------------------- 7. AI Search Visibility
    sectionHeading('AI search visibility');
    const diag = (input.audit?.collection_diagnostics ?? null) as {
      aiStatus?: string;
      aiEngines?: Array<{ provider: string; status: string; promptsAttempted?: number; answersCollected?: number; mentions?: number; error?: string }>;
      rivalsStatus?: string;
      rivalsError?: string;
    } | null;
    const dbAiAnswers = input.aiAnswers ?? [];
    const ai = reviewed?.aiVisibility ?? (dbAiAnswers.length
      ? (() => {
          const agg = aggregateAiAnswers(dbAiAnswers.map((a) => ({
            named: a.named,
            position: a.position,
            accurate: Boolean(a.accurate),
            rival1_named: a.rival1_named,
            rival2_named: a.rival2_named,
            rival3_named: a.rival3_named,
          })));
          const s = computeAiScore(agg);
          return {
            status: diag?.aiStatus ?? 'completed',
            score: s?.ai_score ?? null,
            promptsChecked: agg.answers,
            answersCollected: agg.answers,
            providers: diag?.aiEngines ?? [],
          };
        })()
      : diag?.aiStatus
        ? { status: diag.aiStatus, score: null, providers: diag.aiEngines ?? [] }
        : instant?.aiVisibility);

    const providersList = (ai && Array.isArray(ai.providers) ? ai.providers : []) as Array<{
      provider?: string;
      status?: string;
      promptsAttempted?: number;
      answersCollected?: number;
      mentions?: number;
      error?: string;
    }>;
    if (ai && ai.status !== 'not_collected') {
      keyValue('Collection Status', safeText(ai.status === 'not_configured' ? 'NOT CONFIGURED' : ai.status).toUpperCase());
      if (ai.status === 'not_configured') {
        bullet('AI visibility checks (OpenAI, Gemini, Perplexity): Not configured (provider API keys are not set).');
      } else {
        keyValue('AI Visibility Score', ai.score !== null ? `${ai.score}/100` : 'Not available');
        if ('promptsChecked' in ai) {
          keyValue('Prompts Checked / Answers Collected', `${ai.promptsChecked} / ${ai.answersCollected}`);
        }
        for (const p of providersList) {
          const st = statusStyle(p.status);
          ensureSpace(24);
          const py = doc.y;
          drawPill(st.label, M + 8, py, st.bg, st.fg);
          doc.font('Helvetica-Bold').fontSize(8.5).fillColor(COL.navy).text(
            `${String(p.provider ?? 'provider').toUpperCase()}: `,
            M + 96,
            py + 2,
            { continued: true },
          );
          doc.font('Helvetica').fontSize(8.5).fillColor(COL.ink).text(
            `${p.answersCollected ?? 0}/${p.promptsAttempted ?? 0} answers, ${p.mentions ?? 0} mentions${p.error ? ` (${p.error})` : ''}`,
          );
          doc.y += 4;
        }
      }
    } else {
      bullet('AI visibility checks (OpenAI, Gemini, Perplexity): Not collected yet.');
    }

    // ---------------------------------------------------------------- 8. Local Competitors
    sectionHeading('Local competitors');
    const dbRivals = input.rivals ?? [];
    const comp = reviewed?.competitors ?? (dbRivals.length
      ? {
          status: diag?.rivalsStatus ?? 'completed',
          items: dbRivals.map((r) => ({
            rank: r.rank,
            name: r.name,
            placeId: r.place_id,
            rating: r.rating !== null ? Number(r.rating) : null,
            reviewCount: r.review_count,
            mapPosition: r.map_position,
          })),
        }
      : diag?.rivalsStatus
        ? { status: diag.rivalsStatus, items: [] }
        : instant?.competitors);
    const rivalItems = (comp && Array.isArray(comp.items) ? comp.items : []) as Array<{
      rank?: number;
      name?: string;
      rating?: number | null;
      reviewCount?: number | null;
      mapPosition?: number | null;
    }>;
    if (comp && comp.status !== 'not_collected') {
      if (rivalItems.length) {
        for (const r of rivalItems) {
          ensureSpace(34);
          const ry = doc.y;
          drawCardBox(M, ry, pageWidth, 28, COL.white, COL.line, 8);
          doc.font('Helvetica-Bold').fontSize(9).fillColor(COL.navy).text(`#${r.rank ?? '?'} ${safeText(r.name)}`, M + 12, ry + 8, { width: pageWidth - 200 });
          doc.font('Helvetica').fontSize(8).fillColor(COL.muted).text(
            `Rating: ${r.rating ?? 'N/A'}  ·  Reviews: ${r.reviewCount ?? 'N/A'}  ·  Map Pos: ${r.mapPosition ?? 'N/A'}`,
            M + pageWidth - 210,
            ry + 9,
            { width: 198, align: 'right' },
          );
          doc.y = ry + 34;
        }
      } else if (comp.status === 'not_configured') {
        bullet('Competitor discovery: Not configured (Google Places API key not set).');
      } else {
        bullet(`No local competitors found${diag?.rivalsError ? ` (${diag.rivalsError})` : '.'}`);
      }
    } else {
      bullet('Local competitors: Not collected yet.');
    }

    // ---------------------------------------------------------------- 9. Website Performance (PageSpeed Insights)
    if (instant?.pageSpeed) {
      sectionHeading('Website performance (PageSpeed Insights)', 'Lighthouse lab measurements for Mobile and Desktop (separate from CrUX field data).');
      const strategies = [instant.pageSpeed.mobile, instant.pageSpeed.desktop].filter(Boolean);
      ensureSpace(95);
      const psiY = doc.y;
      const halfW = (pageWidth - 10) / 2;
      const psiH = 82;
      strategies.forEach((strat, idx) => {
        if (!strat) return;
        const sx = M + idx * (halfW + 10);
        const label = strat.strategy === 'mobile' ? 'Mobile' : 'Desktop';
        drawCardBox(sx, psiY, halfW, psiH, COL.white, COL.line, 10);
        doc.font('Helvetica-Bold').fontSize(10).fillColor(COL.navy).text(label, sx + 12, psiY + 10);
        const st = statusStyle(strat.status === 'ok' ? 'Measured' : strat.reason);
        drawPill(st.label, sx + halfW - 86, psiY + 9, st.bg, st.fg);
        if (strat.status === 'ok') {
          doc.font('Helvetica').fontSize(8).fillColor(COL.ink).text(
            `Perf: ${strat.scores.performance ?? 'N/A'}  ·  A11y: ${strat.scores.accessibility ?? 'N/A'}  ·  BP: ${strat.scores.bestPractices ?? 'N/A'}  ·  SEO: ${strat.scores.seo ?? 'N/A'}`,
            sx + 12,
            psiY + 32,
            { width: halfW - 24 },
          );
          doc.font('Helvetica').fontSize(7.5).fillColor(COL.muted).text(
            `LCP: ${strat.coreWebVitals.lcp ?? 'N/A'} · INP: ${strat.coreWebVitals.inp ?? 'N/A'} · CLS: ${strat.coreWebVitals.cls ?? 'N/A'} · FCP: ${strat.coreWebVitals.fcp ?? 'N/A'} · TTFB: ${strat.coreWebVitals.ttfb ?? 'N/A'}`,
            sx + 12,
            psiY + 50,
            { width: halfW - 24 },
          );
        } else {
          doc.font('Helvetica').fontSize(8).fillColor(COL.muted).text(
            `PageSpeed metrics were unavailable (${safeText(strat.reason, 'api_error')}).`,
            sx + 12,
            psiY + 34,
            { width: halfW - 24 },
          );
        }
      });
      doc.y = psiY + psiH + 8;

      const opps = instant.pageSpeed.mobile?.opportunities?.length
        ? instant.pageSpeed.mobile.opportunities
        : instant.pageSpeed.desktop?.opportunities ?? [];
      if (opps.length) {
        doc.font('Helvetica-Bold').fontSize(9).fillColor(COL.navy).text('Performance opportunities:', M, doc.y);
        doc.moveDown(0.2);
        for (const op of opps.slice(0, 5)) {
          bullet(`${safeText(op.title)}${op.displayValue ? ` (${safeText(op.displayValue)})` : ''}`);
        }
      }
    }

    // ---------------------------------------------------------------- 10. Technical Website Checks
    sectionHeading('Technical website checks');
    const techList = ((reviewed?.technicalFindings?.length ? reviewed.technicalFindings : reviewed?.technical) ??
      instant?.technical ??
      []) as Array<{ category?: string; name?: string; status?: string; finding?: string; fix?: string; evidence?: string | null }>;
    if (techList.length) {
      for (const t of techList.slice(0, 30)) {
        ensureSpace(32);
        const ty = doc.y;
        const st = statusStyle(t.status ?? 'Not tested');
        drawPill(st.label, M, ty + 1, st.bg, st.fg);
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor(COL.navy).text(
          `${safeText(t.name)} (${safeText(t.category, 'Technical')})`,
          M + 86,
          ty + 1,
          { width: pageWidth - 90 },
        );
        doc.font('Helvetica').fontSize(8).fillColor(COL.muted).text(
          `${safeText(t.finding)}${t.evidence ? ` · Evidence: ${safeText(t.evidence)}` : ''}`,
          M + 86,
          doc.y + 1,
          { width: pageWidth - 90 },
        );
        doc.y += 4;
      }
    } else {
      bullet('No technical website findings were collected.');
    }

    // ---------------------------------------------------------------- 11. Independent Claude Review (if present)
    if (reviewed?.claudeReview) {
      const cr = reviewed.claudeReview;
      sectionHeading('Independent Claude Review');
      keyValue('Reviewer Model', safeText(cr.reviewerModel));
      keyValue('Review Timestamp', safeText(cr.reviewedAt));
      keyValue('Classified Business Category', safeText(cr.businessCategory));
      if (cr.tokenUsage) {
        keyValue(
          'API Token Usage',
          `${cr.tokenUsage.inputTokens} input / ${cr.tokenUsage.outputTokens} output tokens (Est. \$${cr.tokenUsage.estimatedCostUsd.toFixed(4)})`,
        );
      }
      doc.moveDown(0.2);
      doc.font('Helvetica').fontSize(8.5).fillColor(COL.ink).text(safeText(cr.executiveSummary), M + 12, doc.y, { width: pageWidth - 24 });
      for (const c of cr.appliedCorrections) {
        bullet(`${c.checkId}: ${c.automatedStatus} -> ${c.reviewedStatus} — ${safeText(c.reason)}`);
      }
    }

    // ---------------------------------------------------------------- 12. Evidence & Notices
    const notices = reviewed?.notices?.length ? reviewed.notices : instant?.notices ?? [];
    if (notices.length || reviewed?.evidence?.length) {
      sectionHeading('Evidence & notices');
      keyValue('Checks Tested', `${authScores.overall.checked} of ${authScores.overall.total}`);
      for (const n of notices) bullet(n);
      for (const e of (reviewed?.evidence ?? []).slice(0, 15)) {
        const note = typeof e.evidence?.note === 'string' ? e.evidence.note : '';
        bullet(`${e.checkId} (${e.status}, source: ${e.source})${note ? ` — ${note}` : ''}`);
      }
    }

    // Add consistent headers and page numbers across all pages after page 1.
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(i);
      if (i > 0) {
        doc
          .font('Helvetica')
          .fontSize(8)
          .fillColor(COL.muted)
          .text(`Rytsense SEO Audit — ${safeText(businessName ?? hostLabel)}`, M, 28, { width: pageWidth * 0.7, align: 'left' });
        doc.text(isProvisional ? 'PROVISIONAL' : 'REVIEWED', M, 28, { width: pageWidth, align: 'right' });
      }
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor(COL.muted)
        .text(`Page ${i + 1} of ${range.count}`, M, doc.page.height - 36, { width: pageWidth, align: 'center' });
    }

    doc.end();
  });
}

export interface PdfCacheOptions {
  /** Rendered PDFs kept in memory (default 20). */
  maxEntries?: number;
  /** How long a rendered PDF is reused (default 10 minutes). */
  ttlMs?: number;
}

/**
 * Version of everything a PDF is rendered from. Both report rows bump updated_at on every
 * change, including the collector's in-place patch of the instant snapshot, so a new key
 * means new content; generated_at alone would miss those patches.
 */
export function pdfCacheKey(bundle: PdfReportBundleRow): string {
  const version = (d: Date | null | undefined) => (d ? d.toISOString() : '-');
  return [
    bundle.audit_id,
    version(bundle.instant_updated_at ?? bundle.instant_generated_at),
    version(bundle.reviewed_updated_at ?? bundle.reviewed_generated_at),
  ].join('|');
}

function hvacGoogleCategory(value: string | null | undefined): string | null {
  return value && /hvac|heating|cooling|air[ _-]?condition|furnace/i.test(value) ? value : null;
}

export function createPdfReportService(deps: { pool: Pool; growth?: Pick<GrowthReportService, 'getPdf'>; now?: () => Date; cache?: PdfCacheOptions }): PdfReportService {
  const now = deps.now ?? (() => new Date());
  // Holds the render promise, so concurrent downloads of one report share a single render.
  const rendered = new LruCache<Promise<GeneratedPdf>>(deps.cache?.maxEntries ?? 20, deps.cache?.ttlMs ?? 10 * 60_000);

  async function render(bundle: PdfReportBundleRow, instant: PublicSnapshot | null, reviewed: ReviewedReportSnapshot | null): Promise<GeneratedPdf> {
    const audit = await findForCollectionById(deps.pool, bundle.audit_id);
    const [rivals, aiAnswers] = reviewed
      ? [[], []]
      : await Promise.all([
          findRivalsByAuditId(deps.pool, bundle.audit_id).catch(() => []),
          findAiAnswersByAuditId(deps.pool, bundle.audit_id).catch(() => []),
        ]);
    const filename = sanitizePdfFilename(reviewed?.business.name ?? audit?.business_name ?? reviewed?.business.website ?? instant?.business.website);
    const buffer = await renderAuditPdfBuffer({ instant, reviewed, audit, rivals, aiAnswers, generatedAt: now() });
    return { filename, buffer };
  }

  return {
    async generateByToken(token) {
      const bundle: PdfReportBundleRow | null = await findReportsForPdfByTokenHash(deps.pool, hashReportToken(token));
      if (!bundle) {
        throw new NotFoundError('Report not found.');
      }

      const t = now().getTime();
      if (
        bundle.matched_kind === 'instant_preview' &&
        (bundle.matched_preview_status === 'expired' || (bundle.matched_expires_at && bundle.matched_expires_at.getTime() <= t))
      ) {
        throw new AppError(410, 'This report has expired.', 'report_expired');
      }

      // The HVAC Growth Audit Report is the customer PDF. The older layout below is only used
      // for audits that have no growth report.
      const growth = await deps.growth?.getPdf(bundle.audit_id);
      if (growth?.state === 'ready') return { filename: growth.filename, buffer: growth.buffer };
      if (growth?.state === 'preparing') throw new ConflictError('Your report is still being prepared. Please try again shortly.', 'report_pending');

      const instant = bundle.instant_snapshot;
      const reviewed = bundle.reviewed_snapshot as ReviewedReportSnapshot | null;

      if (!instant && !reviewed) {
        if (bundle.instant_preview_status === 'pending') {
          throw new ConflictError('Report is still being generated. Please try again shortly.', 'report_pending');
        }
        throw new NotFoundError('Report content is not available.');
      }

      // Access checks above run on every request; only the rendering is reused.
      const key = pdfCacheKey(bundle);
      const cached = rendered.get(key);
      if (cached) return cached;
      const pending = render(bundle, instant, reviewed);
      rendered.set(key, pending);
      pending.catch(() => rendered.delete(key));
      return pending;
    },
  };
}
