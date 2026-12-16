/**
 * Per-IP rate limits (express-rate-limit, in-memory store).
 *
 * The in-memory store is correct for a single API instance (the planned Render setup).
 * Running more than one instance needs a shared store (e.g. PostgreSQL or Redis); see
 * docs/SECURITY.md. Client IPs come from req.ip, so TRUST_PROXY must match the proxy hops
 * in front of the app (Render: 1) or every request appears to come from the proxy.
 */
import type { RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';

export function createRateLimiter(opts: { windowMinutes: number; max: number; message: string }): RequestHandler {
  return rateLimit({
    windowMs: opts.windowMinutes * 60_000,
    limit: opts.max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ success: false, message: opts.message, requestId: res.locals.requestId });
    },
  });
}
