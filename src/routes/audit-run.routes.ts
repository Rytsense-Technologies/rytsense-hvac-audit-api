import { Router, type Request, type RequestHandler, type Response } from 'express';

import type { AuditRunService } from '../services/audit-run.service';
import { AppError, ValidationError } from '../utils/errors';
import { parseAuditRun, parseAuditRunUnlock } from '../validators/audit-run.validator';
import { parseBearerToken, parseIdempotencyKey } from '../validators/audit.validator';

function runToken(req: Request, res: Response): string {
  const token = parseBearerToken(req.get('authorization'));
  if (!token) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    throw new AppError(401, 'A valid run token is required.', 'unauthorized');
  }
  return token;
}

const privateResponse: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
};

/**
 * POST /api/v1/audit-runs          start an audit before any contact details are given
 * GET  /api/v1/audit-runs/current  (Authorization: Bearer <runToken>)  progress
 * POST /api/v1/audit-runs/unlock   (Authorization: Bearer <runToken>)  contact form -> report token
 */
export function auditRunRoutes(service: AuditRunService, limits: { create: RequestHandler; poll: RequestHandler; unlock: RequestHandler }, json: RequestHandler[]): Router {
  const router = Router();
  router.use('/audit-runs', privateResponse);

  router.post('/audit-runs', limits.create, ...json, async (req: Request, res: Response) => {
    const key = parseIdempotencyKey(req.headers['idempotency-key']);
    if (!key.ok) throw new ValidationError(key.errors);
    const parsed = parseAuditRun(req.body);
    if (!parsed.ok) throw new ValidationError(parsed.errors);
    const data = await service.create(parsed.value, { idempotencyKey: key.value });
    res.status(201).json({ success: true, message: 'Your audit is running.', data });
  });

  router.get('/audit-runs/current', limits.poll, async (req: Request, res: Response) => {
    const data = await service.progress(runToken(req, res));
    if (data.retryAfterSeconds > 0) res.setHeader('Retry-After', String(data.retryAfterSeconds));
    res.json({ success: true, message: 'Audit progress.', data });
  });

  router.post('/audit-runs/unlock', limits.unlock, ...json, async (req: Request, res: Response) => {
    const token = runToken(req, res);
    const parsed = parseAuditRunUnlock(req.body);
    if (!parsed.ok) throw new ValidationError(parsed.errors);
    const data = await service.unlock(token, parsed.value, { ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null });
    res.json({ success: true, message: 'Your report is unlocked.', data });
  });

  return router;
}
