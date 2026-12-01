import type { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { ZodError } from 'zod';

import { AppError, isDuplicateKeyError } from '../../errors';
import type { Logger } from '../../logger';

interface ErrorBody {
  code: string;
  message: string;
  requestId: string;
  details?: unknown;
}

/**
 * Single exit point for failures. 5xx are logged with stack traces; 4xx are
 * logged at debug level so a client sending bad JSON cannot flood the logs.
 */
export function createErrorHandler(logger: Logger) {
  return (error: unknown, req: Request, res: Response, _next: NextFunction): void => {
    let status = 500;
    let code = 'internal_error';
    let message = 'Unexpected error';
    let details: unknown;

    if (error instanceof ZodError) {
      status = 400;
      code = 'validation_error';
      message = 'Request validation failed';
      details = error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      }));
    } else if (error instanceof AppError) {
      status = error.status;
      code = error.code;
      message = error.message;
      details = error.details;
    } else if (isDuplicateKeyError(error)) {
      status = 409;
      code = 'duplicate_resource';
      message = 'Resource already exists for this tenant';
    } else if (error instanceof mongoose.Error.CastError) {
      status = 400;
      code = 'invalid_identifier';
      message = 'Malformed identifier';
    } else if (
      typeof error === 'object' &&
      error !== null &&
      (error as { type?: string }).type === 'entity.too.large'
    ) {
      status = 413;
      code = 'payload_too_large';
      message = 'Request body is too large';
    } else if (error instanceof SyntaxError && 'body' in error) {
      status = 400;
      code = 'invalid_json';
      message = 'Request body is not valid JSON';
    }

    const requestId = req.requestId ?? 'unknown';

    if (status >= 500) {
      logger.error({ err: error, requestId, status, code }, 'request failed');
    } else {
      logger.debug({ requestId, status, code }, 'request rejected');
    }

    const body: ErrorBody = { code, message, requestId };
    if (details !== undefined) body.details = details;

    res.status(status).json({ error: body });
  };
}
