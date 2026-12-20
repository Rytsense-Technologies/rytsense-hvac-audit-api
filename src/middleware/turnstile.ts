/**
 * Optional Cloudflare Turnstile check on the public audit form (POST /api/v1/audits).
 *
 * Off unless TURNSTILE_SECRET_KEY is set: then the request behaves exactly as before. When it
 * is set, the browser must send the widget's token in the `CF-Turnstile-Response` header
 * (the JSON body schema is strict, so the token is not a body field). Turnstile tokens are
 * single-use, so a retried submission (same Idempotency-Key) needs a fresh token too.
 *
 * Fails closed: if Cloudflare cannot be reached, the submission is refused with 503 rather
 * than let through, because the check exists to stop unbounded paid API spend.
 */
import type { RequestHandler } from 'express';

import { AppError, ServiceUnavailableError } from '../utils/errors';
import type { Logger } from '../utils/logger';

export const TURNSTILE_HEADER = 'CF-Turnstile-Response';
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** Cloudflare's documented maximum token length. */
const MAX_TOKEN_LENGTH = 2048;

export interface TurnstileOptions {
  secretKey: string | undefined;
  logger: Logger;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const passThrough: RequestHandler = (_req, _res, next) => next();

export function turnstileGuard(opts: TurnstileOptions): RequestHandler {
  const secretKey = opts.secretKey;
  if (!secretKey) return passThrough;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const log = opts.logger.child({ component: 'turnstile' });

  return async (req, _res, next) => {
    const token = req.get(TURNSTILE_HEADER)?.trim();
    if (!token || token.length > MAX_TOKEN_LENGTH) {
      next(new AppError(403, 'Please complete the verification and try again.', 'turnstile_required'));
      return;
    }

    let outcome: { success?: boolean; 'error-codes'?: unknown };
    try {
      const body = new URLSearchParams({ secret: secretKey, response: token });
      if (req.ip) body.set('remoteip', req.ip);
      const res = await fetchImpl(SITEVERIFY_URL, { method: 'POST', body, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`siteverify HTTP ${res.status}`);
      outcome = (await res.json()) as typeof outcome;
    } catch (err) {
      log.error('turnstile verification unavailable; refusing submission', { error: err instanceof Error ? err.message : String(err) });
      next(new ServiceUnavailableError('Verification is temporarily unavailable. Please try again in a moment.'));
      return;
    }

    if (outcome.success !== true) {
      log.warn('turnstile verification failed', { errorCodes: Array.isArray(outcome['error-codes']) ? outcome['error-codes'] : [] });
      next(new AppError(403, 'Verification failed. Please refresh the page and try again.', 'turnstile_failed'));
      return;
    }
    next();
  };
}
