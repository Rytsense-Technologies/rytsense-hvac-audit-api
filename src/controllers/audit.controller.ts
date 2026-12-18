/** HTTP layer for audits: parse and validate, call the service, shape the response. */
import type { Request, Response } from 'express';

import { SUBMITTED_MESSAGE, THANK_YOU } from '../config/content';
import type { AuditService } from '../services/audit.service';
import { AppError, ValidationError } from '../utils/errors';
import { parseAuditId, parseAuditSubmission, parseBearerToken, parseIdempotencyKey } from '../validators/audit.validator';

export function createAuditController(service: AuditService) {
  return {
    /** POST /api/v1/audits */
    async submit(req: Request, res: Response): Promise<void> {
      const key = parseIdempotencyKey(req.headers['idempotency-key']);
      if (!key.ok) throw new ValidationError(key.errors);
      const parsed = parseAuditSubmission(req.body);
      if (!parsed.ok) throw new ValidationError(parsed.errors);

      const result = await service.submit(parsed.value, {
        idempotencyKey: key.value,
        ip: req.ip ?? null,
        userAgent: req.get('user-agent') ?? null,
      });

      // Only what the landing page needs: no check ids, weights, scores or timings.
      res.status(result.duplicate ? 200 : 201).json({
        success: true,
        message: SUBMITTED_MESSAGE,
        data: {
          auditId: result.auditId,
          status: result.status,
          duplicate: result.duplicate,
          ...(result.statusToken ? { statusToken: result.statusToken } : {}),
          ...(result.reportToken ? { reportToken: result.reportToken } : {}),
          thankYou: THANK_YOU,
        },
      });
    },

    /** GET /api/v1/audits/:id/status  (Authorization: Bearer <statusToken>) */
    async status(req: Request, res: Response): Promise<void> {
      const id = parseAuditId(req.params.id);
      if (!id.ok) throw new ValidationError(id.errors, 'Invalid audit id.');
      const token = parseBearerToken(req.get('authorization'));
      if (!token) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        throw new AppError(401, 'A valid status token is required.', 'unauthorized');
      }
      const status = await service.getPublicStatus(id.value, token);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, message: 'Audit status.', data: status });
    },
  };
}
