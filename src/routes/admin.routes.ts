/**
 * Internal reviewer/admin routes, protected by `ADMIN_API_KEY` Bearer token.
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { Pool } from 'pg';

import { JOB_TYPES, enqueueJob, hasActiveJob } from '../jobs/queue';
import { findForCollectionById } from '../repositories/audit.repository';
import { listGrowthReports } from '../repositories/growth-report.repository';
import type { AnthropicReviewClient } from '../services/claude-review.service';
import { assertReportNotApproved, type ReviewedReportService } from '../services/reviewed-report.service';
import { hexDigestsEqual, sha256Hex } from '../utils/crypto';
import { AppError, ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from '../utils/errors';
import { parseAuditId } from '../validators/audit.validator';

function extractBearer(header: string | undefined): string | null {
  const m = /^Bearer\s+(.+)$/i.exec(header?.trim() ?? '');
  return m?.[1]?.trim() || null;
}

export function adminRoutes(deps: {
  reviewedReports: ReviewedReportService;
  pool?: Pool;
  adminApiKey?: string;
  anthropicClient?: AnthropicReviewClient;
}): Router {
  const router = Router();

  const requireAdmin: RequestHandler = (req, res, next) => {
    if (!deps.adminApiKey) {
      next(new ServiceUnavailableError('Admin API is not configured.'));
      return;
    }
    const token = extractBearer(req.get('authorization'));
    if (!token) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      next(new AppError(401, 'Admin Bearer token is required.', 'unauthorized'));
      return;
    }
    if (!hexDigestsEqual(sha256Hex(token), sha256Hex(deps.adminApiKey))) {
      next(new AppError(403, 'Invalid admin token.', 'forbidden'));
      return;
    }
    next();
  };

  /** An approved review can change check results, so the customer's growth report is rebuilt. */
  const refreshGrowthReport = async (auditId: string): Promise<void> => {
    if (!deps.pool) return;
    // The review is already saved: a queue problem must not turn it into an error.
    await enqueueJob(deps.pool, { type: JOB_TYPES.growthReport, auditId, payload: { auditId, requestedBy: 'review:approved' }, dedupeKey: `${JOB_TYPES.growthReport}:${auditId}:review`, maxAttempts: 4 }).catch(() => null);
  };

  router.get('/admin/claude-review/status', requireAdmin, (_req: Request, res: Response) => {
    const status = deps.anthropicClient?.getStatus() ?? {
      configured: false,
      model: 'claude-sonnet-4-20250514',
      maxTokens: 2500,
      timeoutMs: 45_000,
    };
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, message: 'Claude review status.', data: status });
  });

  if (deps.pool) {
    const dbPool = deps.pool;
    router.get('/admin/audits', requireAdmin, async (_req: Request, res: Response) => {
      const { rows } = await dbPool.query<{
        id: string;
        website: string;
        business_name: string | null;
        status: string;
        created_at: Date;
        has_claude_review: boolean;
      }>(
        `SELECT a.id, a.website, a.business_name, a.status, a.created_at,
                COALESCE((r.snapshot->'claudeReview') IS NOT NULL AND (r.snapshot->>'claudeReview') <> 'null', false) AS has_claude_review
         FROM audits a
         LEFT JOIN reports r ON r.audit_id = a.id AND r.kind = 'reviewed'
         ORDER BY a.created_at DESC
         LIMIT 25`,
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        message: 'Recent audits.',
        data: {
          audits: rows.map((row) => ({
            id: row.id,
            website: row.website,
            businessName: row.business_name,
            status: row.status,
            createdAt: row.created_at.toISOString(),
            hasClaudeReview: Boolean(row.has_claude_review),
          })),
        },
      });
    });
  }

  router.post('/admin/audits/:id/claude-review', requireAdmin, async (req: Request, res: Response) => {
    const id = parseAuditId(req.params.id);
    if (!id.ok) throw new ValidationError(id.errors, 'Invalid audit id.');
    if (!deps.anthropicClient) {
      throw new ServiceUnavailableError('Anthropic client is not configured.');
    }
    if (!deps.reviewedReports.exportReviewInput) {
      throw new ServiceUnavailableError('Review input export is not enabled.');
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      approve?: unknown;
      actor?: unknown;
      force?: unknown;
      rotateToken?: unknown;
    };
    const approve = body.approve === true;
    const force = body.force === true;
    const rotateToken = body.rotateToken === true;
    const actor = typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim().slice(0, 100) : 'admin:claude-api';

    if (deps.pool && !force) {
      const existing = await deps.pool.query<{ has_claude: boolean }>(
        `SELECT ((snapshot->'claudeReview') IS NOT NULL AND (snapshot->>'claudeReview') <> 'null') AS has_claude
         FROM reports WHERE audit_id = $1 AND kind = 'reviewed'`,
        [id.value],
      );
      if (existing.rows[0]?.has_claude) {
        throw new ConflictError(
          'Claude review already exists for this audit. Pass force: true to re-run and incur additional API usage.',
          'claude_review_already_exists',
        );
      }
    }
    if (deps.pool) {
      // Refuse before the paid Claude call, not after it.
      const audit = await findForCollectionById(deps.pool, id.value);
      if (!audit) throw new NotFoundError('Audit not found.');
      assertReportNotApproved(audit.status);
    }

    const exported = await deps.reviewedReports.exportReviewInput(id.value);
    const existingStatuses = new Map(exported.checks.map((c) => [c.id, c.automatedStatus]));
    const { review, usage } = await deps.anthropicClient.runReview({
      reviewInput: exported,
      existingStatuses,
    });

    const result = await deps.reviewedReports.generate({
      auditId: id.value,
      actor,
      approve,
      review,
      tokenUsage: usage,
      rotateToken,
    });
    if (approve) await refreshGrowthReport(id.value);

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      message: 'Automated Claude review completed.',
      data: {
        ...result,
        tokenUsage: usage,
      },
    });
  });

  router.get('/admin/audits/:id/review-input', requireAdmin, async (req: Request, res: Response) => {
    const id = parseAuditId(req.params.id);
    if (!id.ok) throw new ValidationError(id.errors, 'Invalid audit id.');
    if (!deps.reviewedReports.exportReviewInput) {
      throw new ServiceUnavailableError('Review input export is not enabled.');
    }

    const exported = await deps.reviewedReports.exportReviewInput(id.value);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      message: 'Review input exported.',
      data: exported,
    });
  });

  router.post('/admin/audits/:id/reviewed-report', requireAdmin, async (req: Request, res: Response) => {
    const id = parseAuditId(req.params.id);
    if (!id.ok) throw new ValidationError(id.errors, 'Invalid audit id.');

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      approve?: unknown;
      actor?: unknown;
      review?: unknown;
      rotateToken?: unknown;
    };
    const approve = body.approve === true;
    const actor = typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim().slice(0, 100) : 'admin:api';

    const result = await deps.reviewedReports.generate({
      auditId: id.value,
      actor,
      approve,
      rotateToken: body.rotateToken === true,
      ...(body.review !== undefined ? { review: body.review } : {}),
    });
    if (approve) await refreshGrowthReport(id.value);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      message: result.reportToken ? 'Reviewed report generated.' : 'Reviewed report regenerated; the existing report link still works.',
      data: result,
    });
  });

  if (deps.pool) {
    const dbPool = deps.pool;
    router.post('/admin/audits/:id/re-enrich', requireAdmin, async (req: Request, res: Response) => {
      const id = parseAuditId(req.params.id);
      if (!id.ok) throw new ValidationError(id.errors, 'Invalid audit id.');

      const audit = await findForCollectionById(dbPool, id.value);
      if (!audit) throw new NotFoundError('Audit not found.');

      // A `collecting` audit whose collect job is gone (failed or given up) can be re-run;
      // while one is queued or running, a second would only race it.
      const collectActive = audit.status === 'new' || (audit.status === 'collecting' && (await hasActiveJob(dbPool, { auditId: id.value, type: JOB_TYPES.auditCollect })));
      if (collectActive) {
        throw new ConflictError(
          `Cannot re-enrich an audit in status ${audit.status}; initial collection is still pending or in progress.`,
          'collection_in_progress',
        );
      }

      if (audit.status === 'approved' || audit.status === 'sent') {
        throw new ConflictError(`Cannot re-enrich an audit in status ${audit.status}.`, 'invalid_status_transition');
      }

      const job = await enqueueJob(dbPool, {
        type: JOB_TYPES.auditCollect,
        auditId: id.value,
        payload: { auditId: id.value, force: true },
        dedupeKey: `${JOB_TYPES.auditCollect}:re-enrich:${id.value}`,
      });

      res.setHeader('Cache-Control', 'no-store');
      res.status(202).json({
        success: true,
        message: job ? 'Re-enrichment job queued.' : 'Re-enrichment job is already queued or running.',
        data: { auditId: id.value, jobId: job?.id ?? null, queued: Boolean(job) },
      });
    });

    /** Build a new version of the growth report and PDF from the evidence already stored. */
    router.post('/admin/audits/:id/growth-report', requireAdmin, async (req: Request, res: Response) => {
      const id = parseAuditId(req.params.id);
      if (!id.ok) throw new ValidationError(id.errors, 'Invalid audit id.');
      if (!(await findForCollectionById(dbPool, id.value))) throw new NotFoundError('Audit not found.');

      const job = await enqueueJob(dbPool, {
        type: JOB_TYPES.growthReport,
        auditId: id.value,
        payload: { auditId: id.value, force: true, requestedBy: 'admin:api' },
        dedupeKey: `${JOB_TYPES.growthReport}:${id.value}:regenerate`,
        maxAttempts: 4,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(202).json({
        success: true,
        message: job ? 'Growth report regeneration queued.' : 'A regeneration is already queued or running.',
        data: { auditId: id.value, jobId: job?.id ?? null, queued: Boolean(job) },
      });
    });

    /** Version history with generation and PDF status. No report content or file bytes. */
    router.get('/admin/audits/:id/growth-reports', requireAdmin, async (req: Request, res: Response) => {
      const id = parseAuditId(req.params.id);
      if (!id.ok) throw new ValidationError(id.errors, 'Invalid audit id.');
      if (!(await findForCollectionById(dbPool, id.value))) throw new NotFoundError('Audit not found.');
      const rows = await listGrowthReports(dbPool, id.value);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        message: 'Growth report history.',
        data: {
          auditId: id.value,
          versions: rows.map((r) => ({
            version: r.version,
            status: r.status,
            pdfStatus: r.pdf_status,
            pdfAttempts: r.pdf_attempts,
            pdfBytes: r.pdf_bytes,
            requestedBy: r.requested_by,
            scores: { overall: r.overall_score, localSearch: r.local_search_score, website: r.website_score },
            checks: { completed: r.checks_completed, notChecked: r.checks_not_checked, applicable: r.checks_applicable },
            lastError: r.last_error,
            generatedAt: r.generated_at?.toISOString() ?? null,
            createdAt: r.created_at.toISOString(),
          })),
        },
      });
    });
  }

  return router;
}
