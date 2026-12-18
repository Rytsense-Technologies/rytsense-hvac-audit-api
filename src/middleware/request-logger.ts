import type { RequestHandler } from 'express';

import { TOKEN_SEGMENT_RE } from '../utils/crypto';
import type { Logger } from '../utils/logger';

/** Path for logs: no query string, and any segment shaped like an issued token masked. */
export function loggablePath(originalUrl: string): string {
  return (originalUrl.split('?')[0] ?? '').replace(TOKEN_SEGMENT_RE, '$1:token');
}

/**
 * One line per request: method, path (no query string, token-shaped segments masked),
 * status, duration. No bodies, no headers (so no Authorization), no IPs.
 */
export function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
      logger[level]('request', {
        requestId: res.locals.requestId,
        method: req.method,
        path: loggablePath(req.originalUrl),
        status: res.statusCode,
        durationMs: Math.round(durationMs * 10) / 10,
      });
    });
    next();
  };
}
