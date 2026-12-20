/**
 * Reviewed (final) report generation and retrieval service.
 *
 * Aggregates verified audit metadata, `check_results`, `rivals`, `ai_answers`,
 * `directory_status`, and preserved `instant_preview` technical findings/strengths
 * from PostgreSQL, recomputes scores via Milestone 1 `scoreAudit()` + `computeOverallScore()`,
 * and stores an independent `kind = 'reviewed'` snapshot without overwriting `instant_preview`.
 */
import type { Pool } from 'pg';

import { withTransaction } from '../db/pool';
import {
  aggregateAiAnswers,
  computeAiScore,
  loadCatalogue,
  loadReportRules,
  scoreAudit,
  type CheckInput,
} from '../hvac-audit/scoring';
import { findForCollectionById, updateStatus } from '../repositories/audit.repository';
import { findAiAnswersByAuditId } from '../repositories/ai-answers.repository';
import { findCheckResultsByAuditId } from '../repositories/check-results.repository';
import { findPreviewByAuditId, findReviewedByTokenHash, upsertReviewedReport } from '../repositories/report.repository';
import { findRivalsByAuditId } from '../repositories/rivals.repository';
import type { AuditStatus } from '../types/audit';
import { hashReportToken, newToken } from '../utils/crypto';
import { ConflictError, NotFoundError } from '../utils/errors';
import { computeOverallScore } from './overall-score';
import { computeEstimatedScoreGain, extractActionSteps } from './recommendations';
import {
  CLAUDE_REVIEW_PROMPT_TEMPLATE,
  validateClaudeReviewPayload,
  type ClaudeReviewPayload,
  type ClaudeTokenUsage,
} from './claude-review.service';

export interface ReviewedFixItem {
  checkId: string;
  title: string;
  name: string;
  score: 'Found' | 'Catch';
  status: 'Pass' | 'Partial' | 'Fail' | 'Not checked';
  priority: number;
  priorityLevel: 'high' | 'medium' | 'low';
  impact: string | null;
  effort: string | null;
  estimatedScoreGain: number | null;
  explanation: string;
  steps: string[];
  evidence: Record<string, unknown>;
}

export interface ReviewedAiProviderStatus {
  provider: 'openai' | 'gemini' | 'perplexity';
  status: 'completed' | 'partial' | 'failed' | 'not_configured';
  promptsAttempted: number;
  answersCollected: number;
  mentions: number;
  error?: string;
}

export interface ReviewedReportSnapshot {
  version: 1;
  reportType: 'reviewed';
  reportStatus: 'completed' | 'partial' | 'in_review';
  auditStatus: 'in_review' | 'approved' | 'sent';
  generatedAt: string;
  approvedAt: string | null;
  summary: {
    overallScore: number | null;
    overallGrade: string | null;
    checked: number;
    total: number;
  };
  business: {
    name: string | null;
    address: string | null;
    phone: string | null;
    website: string | null;
    rating: number | null;
    reviewCount: number | null;
    primaryType: string | null;
    types: string[];
    openingHours: unknown;
    location: { latitude: number; longitude: number } | null;
    placeId: string | null;
    city: string | null;
    zip: string | null;
    neighborhood: string | null;
  };
  scores: {
    overall: { score: number | null; grade: string | null; earned: number; assessed: number; coverage: number; checked: number; total: number };
    found: { score: number | null; grade: string | null; earned: number; assessed: number; coverage: number; checked: number; total: number };
    catch: { score: number | null; grade: string | null; earned: number; assessed: number; coverage: number; checked: number; total: number };
    ai: { score: number; coverage: number; shareOfVoice: number; position: number; accuracy: number } | null;
  };
  areas: { name: string; score: 'Found' | 'Catch'; result: number | null; checked: number; passed: number }[];
  technical: unknown[];
  technicalFindings: unknown[];
  strengths: string[];
  aiVisibility: {
    status: 'completed' | 'partial' | 'failed' | 'not_configured' | 'not_collected';
    score: number | null;
    coverage: number | null;
    shareOfVoice: number | null;
    position: number | null;
    accuracy: number | null;
    promptsChecked: number;
    answersCollected: number;
    providers: ReviewedAiProviderStatus[];
  };
  competitors: {
    status: 'completed' | 'no_results_found' | 'not_configured' | 'failed' | 'not_collected';
    items: { rank: number; name: string; placeId: string | null; rating: number | null; reviewCount: number | null; mapPosition: number | null }[];
    rivals: { rank: number; name: string; placeId: string | null; rating: number | null; reviewCount: number | null; mapPosition: number | null }[];
    reviewRatio: number | null;
  };
  topFixes: ReviewedFixItem[];
  nextFixes: ReviewedFixItem[];
  directories: { directoryName: string; status: string; reviewCount: number | null }[];
  evidence: { checkId: string; status: string; source: string; evidence: Record<string, unknown> }[];
  notices: string[];
  claudeReview?: {
    reviewerModel: string;
    reviewedAt: string;
    actor: string;
    businessCategory: string;
    executiveSummary: string;
    appliedCorrections: {
      checkId: string;
      automatedStatus: string;
      reviewedStatus: string;
      reason: string;
      evidence: string | null;
      evidenceUrl: string | null;
    }[];
    verifiedFindings: ClaudeReviewPayload['verifiedFindings'];
    recommendations: ClaudeReviewPayload['recommendations'];
    untestedVerificationNotes: ClaudeReviewPayload['untestedVerificationNotes'];
    tokenUsage?: ClaudeTokenUsage | null;
  } | null;
}

export interface ReviewInputExport {
  auditId: string;
  catalogueVersion: string;
  auditStatus: string;
  website: string;
  business: ReviewedReportSnapshot['business'];
  automatedBaseline: {
    scores: unknown;
    summary: unknown;
    strengths: unknown[];
    technical: unknown[];
    notices: unknown[];
  } | null;
  checks: {
    id: string;
    score: 'Found' | 'Catch';
    area: string;
    name: string;
    weight: number;
    kind: string;
    rule: string;
    automatedStatus: string;
    automatedValue: unknown;
    source: string | null;
    evidence: Record<string, unknown>;
  }[];
  untestedCheckIds: string[];
  aiVisibility: {
    status: string;
    score: number | null;
    providers: ReviewedAiProviderStatus[];
    answers: {
      promptNo: number;
      intent: string;
      engine: string;
      named: boolean;
      position: number | null;
      accurate: boolean;
      rival1Named: boolean;
      rival2Named: boolean;
      rival3Named: boolean;
    }[];
  };
  competitors: {
    status: string;
    rivals: { rank: number; name: string; placeId: string | null; rating: number | null; reviewCount: number | null; mapPosition: number | null }[];
  };
  promptTemplate: string;
}

export interface ReviewedReportService {
  exportReviewInput?(auditId: string): Promise<ReviewInputExport>;
  generate(params: {
    auditId: string;
    actor: string;
    approve?: boolean;
    review?: unknown;
    tokenUsage?: ClaudeTokenUsage | null;
    /** Issue a new report token, ending the old link. Default: keep the existing token. */
    rotateToken?: boolean;
  }): Promise<{
    auditId: string;
    /** Set when a token was issued (first generation or rotateToken). Null: the existing link still works. */
    reportToken: string | null;
    reportTokenReused?: boolean;
    report: ReviewedReportSnapshot;
  }>;
  getByToken(token: string): Promise<{ status: 'ready'; report: ReviewedReportSnapshot }>;
}

const STRENGTH_ITEMS: [string, string][] = [
  ['C05', 'Online booking in place'],
  ['C01', 'Tap-to-call on every page'],
  ['F22', 'Secure, phone-friendly website'],
  ['C10', 'Licences and guarantees shown'],
  ['F15', 'A page for every service'],
  ['C13', 'Clear emergency message'],
];

const approvedReportConflict = (status: string) =>
  new ConflictError(
    `This audit is already ${status}: its reviewed report is what the client sees, so it cannot be regenerated.`,
    'report_already_approved',
  );

/** Regenerating an approved or sent report would replace the client's copy with a draft. */
export function assertReportNotApproved(status: AuditStatus): void {
  if (status === 'approved' || status === 'sent') throw approvedReportConflict(status);
}

export function createReviewedReportService(deps: { pool: Pool; now?: () => Date }): ReviewedReportService {
  const now = deps.now ?? (() => new Date());

  return {
    async exportReviewInput(auditId) {
      const catalogue = loadCatalogue();
      const audit = await findForCollectionById(deps.pool, auditId);
      if (!audit) throw new NotFoundError('Audit not found.');

      const [storedChecks, rivals, aiRows, instantPreview] = await Promise.all([
        findCheckResultsByAuditId(deps.pool, auditId),
        findRivalsByAuditId(deps.pool, auditId),
        findAiAnswersByAuditId(deps.pool, auditId),
        findPreviewByAuditId(deps.pool, auditId),
      ]);

      const storedById = new Map(storedChecks.map((r) => [r.check_id, r]));
      const checks = catalogue.checks.map((c) => {
        const stored = storedById.get(c.id);
        return {
          id: c.id,
          score: c.score,
          area: c.area,
          name: c.internal_name,
          weight: c.weight,
          kind: c.kind,
          rule: c.rule,
          automatedStatus: stored?.status ?? 'Not checked',
          automatedValue: stored?.raw_value ?? null,
          source: stored?.source ?? null,
          evidence: stored?.evidence ?? {},
        };
      });

      const diag = (audit.collection_diagnostics ?? {}) as {
        rivalsStatus?: string;
        aiStatus?: string;
        aiEngines?: Array<{ provider: 'openai' | 'gemini' | 'perplexity'; status: 'completed' | 'partial' | 'failed' | 'not_configured'; promptsAttempted: number; answersCollected: number; error?: string }>;
      };
      const aiAgg = aiRows.length
        ? aggregateAiAnswers(
            aiRows.map((r) => ({
              named: r.named,
              position: r.position,
              accurate: Boolean(r.accurate),
              rival1_named: r.rival1_named,
              rival2_named: r.rival2_named,
              rival3_named: r.rival3_named,
            })),
          )
        : null;
      const aiScoreObj = aiAgg ? computeAiScore(aiAgg) : null;

      return {
        auditId,
        catalogueVersion: audit.catalogue_version,
        auditStatus: audit.status,
        website: audit.gbp_website ?? audit.website,
        business: {
          name: audit.business_name,
          address: audit.gbp_address ?? null,
          phone: audit.gbp_phone ?? null,
          website: audit.gbp_website ?? audit.website,
          rating: audit.gbp_rating !== undefined && audit.gbp_rating !== null ? Number(audit.gbp_rating) : null,
          reviewCount: audit.gbp_review_count ?? null,
          primaryType: audit.gbp_primary_type ?? null,
          types: audit.gbp_types ?? [],
          openingHours: audit.gbp_opening_hours ?? null,
          location: audit.gbp_location ?? null,
          placeId: audit.place_id,
          city: audit.city,
          zip: audit.zip,
          neighborhood: audit.neighborhood,
        },
        automatedBaseline: instantPreview?.snapshot
          ? {
              scores: instantPreview.snapshot.scores,
              summary: instantPreview.snapshot.summary,
              strengths: instantPreview.snapshot.strengths,
              technical: instantPreview.snapshot.technical,
              notices: instantPreview.snapshot.notices,
            }
          : null,
        checks,
        untestedCheckIds: checks.filter((c) => c.automatedStatus === 'Not checked').map((c) => c.id),
        aiVisibility: {
          status: diag.aiStatus ?? (aiRows.length > 0 ? 'completed' : 'not_collected'),
          score: aiScoreObj?.ai_score ?? null,
          providers: (['openai', 'gemini', 'perplexity'] as const).map((p) => {
            const fromDiag = diag.aiEngines?.find((e) => e.provider === p);
            const mentions = aiRows.filter((r) => (r.engine === 'ChatGPT' ? 'openai' : r.engine === 'Gemini' ? 'gemini' : 'perplexity') === p && r.named).length;
            return {
              provider: p,
              status: fromDiag?.status ?? 'not_configured',
              promptsAttempted: fromDiag?.promptsAttempted ?? 0,
              answersCollected: fromDiag?.answersCollected ?? 0,
              mentions,
              ...(fromDiag?.error ? { error: fromDiag.error } : {}),
            };
          }),
          answers: aiRows.map((r) => ({
            promptNo: r.prompt_no,
            intent: r.intent,
            engine: r.engine,
            named: r.named,
            position: r.position,
            accurate: Boolean(r.accurate),
            rival1Named: Boolean(r.rival1_named),
            rival2Named: Boolean(r.rival2_named),
            rival3Named: Boolean(r.rival3_named),
          })),
        },
        competitors: {
          status: diag.rivalsStatus ?? (rivals.length > 0 ? 'completed' : 'not_collected'),
          rivals: rivals.map((r) => ({
            rank: r.rank,
            name: r.name,
            placeId: r.place_id,
            rating: r.rating !== null ? Number(r.rating) : null,
            reviewCount: r.review_count,
            mapPosition: r.map_position,
          })),
        },
        promptTemplate: CLAUDE_REVIEW_PROMPT_TEMPLATE,
      };
    },

    async generate(params) {
      const catalogue = loadCatalogue();
      const rules = loadReportRules();
      const byId = new Map(catalogue.checks.map((c) => [c.id, c]));

      const audit = await findForCollectionById(deps.pool, params.auditId);
      if (!audit) throw new NotFoundError('Audit not found.');

      if (audit.catalogue_version !== catalogue.version) {
        throw new ConflictError(`Audit uses catalogue ${audit.catalogue_version}, expected ${catalogue.version}.`, 'catalogue_mismatch');
      }
      assertReportNotApproved(audit.status);

      const [storedChecks, rivals, aiRows, dirRes, instantPreview] = await Promise.all([
        findCheckResultsByAuditId(deps.pool, params.auditId),
        findRivalsByAuditId(deps.pool, params.auditId),
        findAiAnswersByAuditId(deps.pool, params.auditId),
        deps.pool.query<{ directory_name: string; status: string; review_count: number | null }>(
          'SELECT directory_name, status, review_count FROM directory_status WHERE audit_id = $1 ORDER BY directory_name',
          [params.auditId],
        ),
        findPreviewByAuditId(deps.pool, params.auditId),
      ]);

      const values: Record<string, CheckInput> = {};
      const storedById = new Map(storedChecks.map((r) => [r.check_id, r]));
      const existingStatuses = new Map<string, string>();
      for (const row of storedChecks) {
        existingStatuses.set(row.check_id, row.status);
        if (row.status === 'Not checked') continue;
        const check = byId.get(row.check_id);
        if (!check) continue;
        values[row.check_id] = check.kind === 'pick' ? row.status : (row.raw_value as number);
      }

      const validatedReview = params.review !== undefined
        ? validateClaudeReviewPayload(params.review, { catalogue, existingStatuses })
        : null;

      const notApplicableIds = new Set<string>();
      const appliedCorrections: NonNullable<ReviewedReportSnapshot['claudeReview']>['appliedCorrections'] = [];
      if (validatedReview) {
        for (const corr of validatedReview.checkCorrections) {
          const check = byId.get(corr.checkId)!;
          const automatedStatus = existingStatuses.get(corr.checkId) ?? 'Not checked';
          appliedCorrections.push({
            checkId: corr.checkId,
            automatedStatus,
            reviewedStatus: corr.status,
            reason: corr.reason,
            evidence: corr.evidence ?? null,
            evidenceUrl: corr.evidenceUrl ?? null,
          });
          if (corr.status === 'Not applicable') {
            notApplicableIds.add(corr.checkId);
            values[corr.checkId] = 'Not checked';
          } else if (corr.status === 'Not checked') {
            values[corr.checkId] = 'Not checked';
          } else {
            values[corr.checkId] = check.kind === 'pick' ? corr.status : (corr.rawValue as number);
          }
        }
      }

      const score = scoreAudit({ values }, catalogue, rules);
      const overall = computeOverallScore(score, rules);
      const applicableTotal = Math.max(0, overall.total - notApplicableIds.size);
      const resultById = new Map(score.checks.map((r) => [r.id, r]));

      const aiAgg = aiRows.length
        ? aggregateAiAnswers(
            aiRows.map((r) => ({
              named: r.named,
              position: r.position,
              accurate: Boolean(r.accurate),
              rival1_named: r.rival1_named,
              rival2_named: r.rival2_named,
              rival3_named: r.rival3_named,
            })),
          )
        : null;
      const aiScoreObj = aiAgg ? computeAiScore(aiAgg) : null;

      const engineMentions = new Map<string, { answersCollected: number; mentions: number }>();
      for (const r of aiRows) {
        const provider = r.engine === 'ChatGPT' ? 'openai' : r.engine === 'Gemini' ? 'gemini' : 'perplexity';
        const cur = engineMentions.get(provider) ?? { answersCollected: 0, mentions: 0 };
        cur.answersCollected += 1;
        if (r.named) cur.mentions += 1;
        engineMentions.set(provider, cur);
      }

      const diag = (audit.collection_diagnostics ?? {}) as {
        rivalsStatus?: 'completed' | 'no_results_found' | 'not_configured' | 'failed';
        aiStatus?: 'completed' | 'partial' | 'failed' | 'not_configured' | 'not_collected';
        aiEngines?: Array<{ provider: 'openai' | 'gemini' | 'perplexity'; status: 'completed' | 'partial' | 'failed' | 'not_configured'; promptsAttempted: number; answersCollected: number; error?: string }>;
      };

      const providers: ReviewedAiProviderStatus[] = (['openai', 'gemini', 'perplexity'] as const).map((p) => {
        const fromDiag = diag.aiEngines?.find((e) => e.provider === p);
        const fromRows = engineMentions.get(p);
        if (fromDiag) {
          return {
            provider: p,
            status: fromDiag.status,
            promptsAttempted: fromDiag.promptsAttempted,
            answersCollected: fromDiag.answersCollected,
            mentions: fromRows?.mentions ?? 0,
            ...(fromDiag.error ? { error: fromDiag.error } : {}),
          };
        }
        if (fromRows) {
          return {
            provider: p,
            status: 'completed',
            promptsAttempted: fromRows.answersCollected,
            answersCollected: fromRows.answersCollected,
            mentions: fromRows.mentions,
          };
        }
        return {
          provider: p,
          status: 'not_configured',
          promptsAttempted: 0,
          answersCollected: 0,
          mentions: 0,
        };
      });

      const aiVisibilityStatus: ReviewedReportSnapshot['aiVisibility']['status'] =
        diag.aiStatus ?? (aiRows.length > 0 ? 'completed' : 'not_collected');

      const competitorStatus: ReviewedReportSnapshot['competitors']['status'] =
        diag.rivalsStatus ?? (rivals.length > 0 ? 'completed' : 'not_collected');

      const generatedAt = now();
      const willApprove = Boolean(params.approve && audit.status === 'in_review');
      const approvedAt = willApprove ? generatedAt : null;
      const auditStatus: ReviewedReportSnapshot['auditStatus'] = willApprove ? 'approved' : 'in_review';

      const preservedTechnical = Array.isArray(instantPreview?.snapshot?.technical) ? instantPreview.snapshot.technical : [];
      const strengths: string[] = [];
      for (const a of score.areas) {
        if (a.result !== null && a.checked > 0 && a.result >= 0.9 && strengths.length < 4) {
          strengths.push(`${a.client_name}: ${Math.round(a.result * 100)}% in good shape`);
        }
      }
      for (const [id, text] of STRENGTH_ITEMS) {
        if (strengths.length < 4 && resultById.get(id)?.status === 'Pass') strengths.push(text);
      }
      if (!strengths.length && Array.isArray(instantPreview?.snapshot?.strengths)) {
        strengths.push(...instantPreview.snapshot.strengths.slice(0, 4));
      }

      const mapFix = (f: { id: string; lost: number }, priority: number): ReviewedFixItem => {
        const check = byId.get(f.id)!;
        const result = resultById.get(f.id)!;
        const stored = storedById.get(f.id);
        const assessedScope = check.score === 'Found' ? score.found.assessed : score.catch.assessed;
        const impactTag = f.lost >= 5 ? 'High impact' : f.lost >= 3 ? 'Medium impact' : 'Low impact';
        const priorityLevel = f.lost >= 5 ? 'high' : f.lost >= 3 ? 'medium' : 'low';
        return {
          checkId: f.id,
          title: check.client_name,
          name: check.client_name,
          score: check.score,
          status: result.status,
          priority,
          priorityLevel,
          impact: impactTag,
          effort: check.effort,
          estimatedScoreGain: computeEstimatedScoreGain(f.lost, assessedScope),
          explanation: typeof stored?.evidence?.note === 'string' && stored.evidence.note ? stored.evidence.note : check.rule,
          steps: extractActionSteps(check.client_fix),
          evidence: stored?.evidence ?? {},
        };
      };

      const countScore = (s: 'Found' | 'Catch') => {
        const rs = score.checks.filter((r) => r.score === s && !notApplicableIds.has(r.id));
        return { checked: rs.filter((r) => r.status !== 'Not checked').length, total: rs.length };
      };

      const f08Row = storedById.get('F08');
      const reviewRatioVal = typeof f08Row?.raw_value === 'number' ? f08Row.raw_value : null;

      const rivalItems = rivals.map((r) => ({
        rank: r.rank,
        name: r.name,
        placeId: r.place_id,
        rating: r.rating !== null ? Number(r.rating) : null,
        reviewCount: r.review_count,
        mapPosition: r.map_position,
      }));

      const reportStatus: ReviewedReportSnapshot['reportStatus'] =
        aiVisibilityStatus === 'partial' || aiVisibilityStatus === 'failed' || competitorStatus === 'failed'
          ? 'partial'
          : auditStatus === 'approved' || auditStatus === 'sent'
            ? 'completed'
            : 'in_review';

      const snapshot: ReviewedReportSnapshot = {
        version: 1,
        reportType: 'reviewed',
        reportStatus,
        auditStatus,
        generatedAt: generatedAt.toISOString(),
        approvedAt: approvedAt ? approvedAt.toISOString() : null,
        summary: {
          overallScore: overall.score,
          overallGrade: overall.grade,
          checked: overall.checked,
          total: applicableTotal,
        },
        business: {
          name: audit.business_name,
          address: audit.gbp_address ?? null,
          phone: audit.gbp_phone ?? null,
          website: audit.gbp_website ?? audit.website,
          rating: audit.gbp_rating !== undefined && audit.gbp_rating !== null ? Number(audit.gbp_rating) : null,
          reviewCount: audit.gbp_review_count ?? null,
          primaryType: audit.gbp_primary_type ?? null,
          types: audit.gbp_types ?? [],
          openingHours: audit.gbp_opening_hours ?? null,
          location: audit.gbp_location ?? null,
          placeId: audit.place_id,
          city: audit.city,
          zip: audit.zip,
          neighborhood: audit.neighborhood,
        },
        scores: {
          overall: {
            score: overall.score,
            grade: overall.grade,
            earned: overall.earned,
            assessed: overall.assessed,
            coverage: overall.coverage,
            checked: overall.checked,
            total: applicableTotal,
          },
          found: {
            score: score.found.score,
            grade: score.found.grade,
            earned: score.found.earned,
            assessed: score.found.assessed,
            coverage: score.found.coverage,
            ...countScore('Found'),
          },
          catch: {
            score: score.catch.score,
            grade: score.catch.grade,
            earned: score.catch.earned,
            assessed: score.catch.assessed,
            coverage: score.catch.coverage,
            ...countScore('Catch'),
          },
          ai: aiScoreObj
            ? {
                score: aiScoreObj.ai_score,
                coverage: aiScoreObj.coverage,
                shareOfVoice: aiScoreObj.share_of_voice,
                position: aiScoreObj.position,
                accuracy: aiScoreObj.accuracy,
              }
            : null,
        },
        areas: score.areas.map((a) => ({
          name: a.client_name,
          score: a.score,
          result: a.result === null ? null : Math.round(a.result * 100),
          checked: a.checked,
          passed: a.passed,
        })),
        technical: preservedTechnical,
        technicalFindings: preservedTechnical,
        strengths,
        aiVisibility: {
          status: aiVisibilityStatus,
          score: aiScoreObj?.ai_score ?? null,
          coverage: aiScoreObj?.coverage ?? null,
          shareOfVoice: aiScoreObj?.share_of_voice ?? null,
          position: aiScoreObj?.position ?? null,
          accuracy: aiScoreObj?.accuracy ?? null,
          promptsChecked: new Set(aiRows.map((r) => r.prompt_no)).size,
          answersCollected: aiRows.length,
          providers,
        },
        competitors: {
          status: competitorStatus,
          items: rivalItems,
          rivals: rivalItems,
          reviewRatio: reviewRatioVal,
        },
        topFixes: score.top_fixes.map((f, idx) => mapFix(f, idx + 1)),
        nextFixes: score.next_fixes.map((f, idx) => mapFix(f, score.top_fixes.length + idx + 1)),
        directories: dirRes.rows.map((d) => ({
          directoryName: d.directory_name,
          status: d.status,
          reviewCount: d.review_count,
        })),
        evidence: storedChecks.map((r) => ({
          checkId: r.check_id,
          status: r.status,
          source: r.source,
          evidence: r.evidence,
        })),
        notices: Array.isArray(instantPreview?.snapshot?.notices) ? instantPreview.snapshot.notices : [],
        claudeReview: validatedReview
          ? {
              reviewerModel: validatedReview.reviewerModel,
              reviewedAt: validatedReview.reviewedAt,
              actor: params.actor,
              businessCategory: validatedReview.businessCategory,
              executiveSummary: validatedReview.executiveSummary,
              appliedCorrections,
              verifiedFindings: validatedReview.verifiedFindings,
              recommendations: validatedReview.recommendations,
              untestedVerificationNotes: validatedReview.untestedVerificationNotes,
              ...(params.tokenUsage ? { tokenUsage: params.tokenUsage } : {}),
            }
          : null,
      };

      const reportToken = newToken();
      const { tokenIssued } = await withTransaction(deps.pool, async (client) => {
        if (willApprove) {
          await client.query("SELECT set_config('app.actor', $1, true)", [params.actor]);
          const ok = await updateStatus(client, params.auditId, 'in_review', 'approved', { approvedAt: true });
          if (!ok) throw new ConflictError('Audit status changed concurrently; reload and retry.', 'status_changed_concurrently');
        }

        const saved = await upsertReviewedReport(client, {
          auditId: params.auditId,
          tokenHash: hashReportToken(reportToken),
          rotateToken: params.rotateToken === true,
          score,
          aiScore: aiScoreObj?.ai_score ?? null,
          aiDiagnostics: snapshot.aiVisibility as unknown as Record<string, unknown>,
          snapshot: snapshot as unknown as Record<string, unknown>,
          strengths,
          directories: snapshot.directories,
          approvedBy: willApprove ? params.actor : null,
          approvedAt,
          generatedAt,
        });
        // Approved by someone else between our read and this write: never replace it.
        if (!saved.stored) throw approvedReportConflict('approved');
        return saved;
      });

      return tokenIssued
        ? { auditId: params.auditId, reportToken, report: snapshot }
        : { auditId: params.auditId, reportToken: null, reportTokenReused: true, report: snapshot };
    },

    async getByToken(token) {
      const row = await findReviewedByTokenHash(deps.pool, hashReportToken(token));
      if (!row || !row.snapshot) throw new NotFoundError('Reviewed report not found.');
      return { status: 'ready', report: row.snapshot as unknown as ReviewedReportSnapshot };
    },
  };
}
