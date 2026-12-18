/**
 * Central error handling. Every error response has the same shape:
 *   { success: false, message, errors?, requestId }
 * Unexpected errors are logged with the request id and answered with a generic message.
 * Stack traces and internal messages are never sent in production.
 */
import type { ErrorRequestHandler, RequestHandler } from 'express';

import { AppError } from '../utils/errors';
import type { Logger } from '../utils/logger';

export const notFound: RequestHandler = (_req, _res, next) => {
  next(new AppError(404, 'Not found.', 'not_found'));
};

interface BodyParserError extends Error {
  type?: string;
  status?: number;
}

export function errorHandler(logger: Logger, opts: { exposeErrors: boolean }): ErrorRequestHandler {
  return (err: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const requestId = res.locals.requestId as string | undefined;

    if (err instanceof AppError) {
      res.status(err.status).json({
        success: false,
        message: err.message,
        error: { code: err.code, message: err.message },
        ...(err.errors ? { errors: err.errors } : {}),
        requestId,
      });
      return;
    }

    const bp = err as BodyParserError;
    if (bp?.type === 'entity.parse.failed') {
      const msg = 'Request body is not valid JSON.';
      res.status(400).json({ success: false, message: msg, error: { code: 'invalid_json', message: msg }, requestId });
      return;
    }
    if (bp?.type === 'entity.too.large') {
      const msg = 'Request body is too large.';
      res.status(413).json({ success: false, message: msg, error: { code: 'payload_too_large', message: msg }, requestId });
      return;
    }
    if (bp?.type && typeof bp.status === 'number' && bp.status >= 400 && bp.status < 500) {
      const msg = 'The request could not be read.';
      res.status(bp.status).json({ success: false, message: msg, error: { code: 'bad_request', message: msg }, requestId });
      return;
    }

    logger.error('unhandled error', { requestId, err });
    const msg = 'Something went wrong on our side. Please try again.';
    res.status(500).json({
      success: false,
      message: msg,
      error: { code: 'internal_error', message: msg },
      requestId,
      ...(opts.exposeErrors && err instanceof Error ? { debug: { name: err.name, message: err.message, stack: err.stack } } : {}),
    });
  };
}

/** POST bodies must be JSON. */
export const requireJson: RequestHandler = (req, _res, next) => {
  if (req.method === 'POST' && !req.is('application/json')) {
    next(new AppError(415, 'Content-Type must be application/json.', 'unsupported_media_type'));
    return;
  }
  next();
};

/** Allows empty-body POSTs, or requires application/json when a body is present. */
export const optionalJson: RequestHandler = (req, _res, next) => {
  if (req.method !== 'POST') {
    next();
    return;
  }
  const contentLength = req.headers['content-length'];
  const hasBody = (contentLength !== undefined && contentLength !== '0') || req.headers['transfer-encoding'] !== undefined;
  if (hasBody && !req.is('application/json')) {
    next(new AppError(415, 'Content-Type must be application/json.', 'unsupported_media_type'));
    return;
  }
  next();
};
