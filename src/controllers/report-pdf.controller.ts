/** HTTP controller for downloading the unified HVAC Audit PDF report. */
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';

import type { PdfReportService } from '../services/pdf-report.service';
import { AppError } from '../utils/errors';
import { parseBearerToken } from '../validators/audit.validator';

export function createReportPdfController(service: PdfReportService) {
  return {
    /** GET /api/v1/reports/pdf  (Authorization: Bearer <reportToken>) */
    async download(req: Request, res: Response): Promise<void> {
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      res.setHeader('Referrer-Policy', 'no-referrer');

      const token = parseBearerToken(req.get('authorization'));
      if (!token) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        throw new AppError(401, 'A valid report token is required.', 'unauthorized');
      }

      const { filename, buffer } = await service.generateByToken(token);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Length', String(buffer.byteLength));

      await new Promise<void>((resolve, reject) => {
        const stream = Readable.from(buffer);
        stream.on('error', reject);
        res.on('finish', resolve);
        res.on('error', reject);
        stream.pipe(res);
      });
    },
  };
}
