import { Router, type RequestHandler, type Request, type Response } from 'express';

import { createReportPdfController } from '../controllers/report-pdf.controller';
import type { PdfReportService } from '../services/pdf-report.service';
import type { ReportService } from '../services/report.service';
import type { ReviewedReportService } from '../services/reviewed-report.service';
import { AppError } from '../utils/errors';
import { parseBearerToken } from '../validators/audit.validator';

/**
 * GET /api/v1/reports/current   (Authorization: Bearer <reportToken>)
 * GET /api/v1/reports/reviewed  (Authorization: Bearer <reviewedReportToken>)
 * GET /api/v1/reports/pdf       (Authorization: Bearer <reportToken>)
 */
export function reportRoutes(
  service: ReportService,
  limits: { poll: RequestHandler; pdf?: RequestHandler },
  reviewedService?: ReviewedReportService,
  pdfService?: PdfReportService,
): Router {
  const router = Router();
  router.get('/reports/current', limits.poll, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const token = parseBearerToken(req.get('authorization'));
    if (!token) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      throw new AppError(401, 'A valid report token is required.', 'unauthorized');
    }
    const result = await service.getCurrent(token);
    if (result.status === 'pending') res.setHeader('Retry-After', String(result.retryAfterSeconds));
    res.json({ success: true, message: 'Report.', data: result });
  });

  if (reviewedService) {
    router.get('/reports/reviewed', limits.poll, async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const token = parseBearerToken(req.get('authorization'));
      if (!token) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        throw new AppError(401, 'A valid report token is required.', 'unauthorized');
      }
      const result = await reviewedService.getByToken(token);
      res.json({ success: true, message: 'Reviewed report.', data: result });
    });
  }

  if (pdfService) {
    const pdfController = createReportPdfController(pdfService);
    router.get('/reports/pdf', limits.pdf ?? limits.poll, pdfController.download);
  }

  return router;
}
