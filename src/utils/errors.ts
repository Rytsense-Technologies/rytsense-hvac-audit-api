/** Errors that map to an HTTP response. Anything else becomes a generic 500. */

export interface FieldError {
  field: string;
  message: string;
}

export class AppError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string,
    public readonly errors?: FieldError[],
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export class ValidationError extends AppError {
  constructor(errors: FieldError[], message = 'Validation failed.') {
    super(400, message, 'validation_failed', errors);
    this.name = 'ValidationError';
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Not found.') {
    super(404, message, 'not_found');
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends AppError {
  constructor(message: string, code = 'conflict') {
    super(409, message, code);
    this.name = 'ConflictError';
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = 'The service is temporarily unavailable. Please try again later.') {
    super(503, message, 'service_unavailable');
    this.name = 'ServiceUnavailableError';
  }
}

/** node-postgres error shape (SQLSTATE code + constraint name). */
export interface PgError extends Error {
  code: string;
  constraint?: string;
}

export function isPgError(err: unknown, code?: string): err is PgError {
  return err instanceof Error && typeof (err as { code?: unknown }).code === 'string' && (code === undefined || (err as PgError).code === code);
}

export const PG = {
  uniqueViolation: '23505',
  foreignKeyViolation: '23503',
  restrictViolation: '23001',
  checkViolation: '23514',
  notNullViolation: '23502',
} as const;
