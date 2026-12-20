/**
 * Explicit CORS allowlist (FRONTEND_ORIGINS). A browser request from any other origin is
 * refused with 403 before it reaches a route, and gets no Access-Control-Allow-Origin
 * header. Requests without an Origin header (curl, Render health checks, server-to-server)
 * are not browser cross-origin requests and pass through; CORS is not authentication.
 */
import cors from 'cors';
import type { RequestHandler } from 'express';

import { AppError } from '../utils/errors';

export function corsAllowlist(origins: readonly string[]): RequestHandler[] {
  const allowed = new Set(origins);
  const guard: RequestHandler = (req, _res, next) => {
    const origin = req.get('origin');
    if (origin !== undefined && !allowed.has(origin)) {
      next(new AppError(403, 'Origin not allowed.', 'origin_not_allowed'));
      return;
    }
    next();
  };
  const headers = cors({
    origin: (origin, cb) => cb(null, origin !== undefined && allowed.has(origin)),
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Idempotency-Key', 'Authorization', 'X-Request-Id', 'CF-Turnstile-Response'],
    exposedHeaders: ['X-Request-Id', 'RateLimit', 'RateLimit-Policy', 'Retry-After'],
    credentials: false,
    maxAge: 600,
  });
  return [guard, headers];
}
