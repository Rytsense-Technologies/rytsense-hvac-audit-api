import { Router, type RequestHandler } from 'express';

import { createAuditController } from '../controllers/audit.controller';
import type { AuditService } from '../services/audit.service';

export function auditRoutes(service: AuditService, limits: { submit: RequestHandler; verifyHuman?: RequestHandler }): Router {
  const controller = createAuditController(service);
  const router = Router();
  // Express 5 forwards rejected promises from async handlers to the error handler.
  // Rate limit first (cheap), then the optional Turnstile check, then the paid work.
  router.post('/audits', limits.submit, ...(limits.verifyHuman ? [limits.verifyHuman] : []), controller.submit);
  router.get('/audits/:id/status', controller.status);
  return router;
}
