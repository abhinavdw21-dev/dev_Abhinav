/**
 * A small, typed error taxonomy. Routes throw these and the error middleware
 * turns them into consistent JSON bodies with a correlation id.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly expose: boolean;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: string;
      details?: unknown;
      expose?: boolean;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.status = options.status ?? 500;
    this.code = options.code ?? 'internal_error';
    this.details = options.details;
    this.expose = options.expose ?? this.status < 500;
  }

  static badRequest(message: string, details?: unknown): AppError {
    return new AppError(message, { status: 400, code: 'bad_request', details });
  }

  static unauthorized(message = 'Authentication required'): AppError {
    return new AppError(message, { status: 401, code: 'unauthorized' });
  }

  static forbidden(message = 'Not allowed for this tenant'): AppError {
    return new AppError(message, { status: 403, code: 'forbidden' });
  }

  static notFound(message = 'Resource not found'): AppError {
    return new AppError(message, { status: 404, code: 'not_found' });
  }

  static conflict(message: string, details?: unknown): AppError {
    return new AppError(message, { status: 409, code: 'conflict', details });
  }

  static tooManyRequests(message = 'Rate limit exceeded'): AppError {
    return new AppError(message, { status: 429, code: 'rate_limited' });
  }

  static unavailable(message = 'Dependency unavailable'): AppError {
    return new AppError(message, { status: 503, code: 'unavailable' });
  }
}

/**
 * Thrown when code tries to read tenant-scoped data without a tenant.
 * This is the guard that makes "multi-tenant" a structural property rather than
 * a code-review convention.
 */
export class TenantScopeError extends Error {
  constructor(message = 'A tenant context is required for this data access') {
    super(message);
    this.name = 'TenantScopeError';
  }
}

export function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 11_000
  );
}
