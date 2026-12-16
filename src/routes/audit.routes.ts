import { Router, type RequestHandler } from 'express';

import { createAuditController } from '../controllers/audit.controller';
import type { AuditService } from '../services/audit.service';

export function auditRoutes(service: AuditService, limits: { submit: RequestHandler }): Router {
  const controller = createAuditController(service);
  const router = Router();
  // Express 5 forwards rejected promises from async handlers to the error handler.
  router.post('/audits', limits.submit, controller.submit);
  router.get('/audits/:id/status', controller.status);
  return router;
}
