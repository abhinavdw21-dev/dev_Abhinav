import { randomUUID } from 'node:crypto';

import type { NextFunction, Request, RequestHandler, Response } from 'express';

import type { Logger } from '../../logger';
import type { Metrics } from '../../metrics';
import { runWithRequestContext } from '../context';

const IGNORED_PATHS = new Set(['/health/live', '/health/ready', '/metrics']);

/**
 * Assigns a correlation id, opens the async logging context, and records the
 * request metrics exactly once when the response finishes.
 */
export function requestContextMiddleware(logger: Logger, metrics: Metrics): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const headerId = req.header('x-request-id');
    const requestId =
      headerId && headerId.length > 0 && headerId.length <= 128 ? headerId : randomUUID();

    req.requestId = requestId;
    res.setHeader('x-request-id', requestId);

    const childLogger = logger.child({ requestId });
    const startedAt = process.hrtime.bigint();

    runWithRequestContext({ requestId, logger: childLogger, roles: [] }, () => {
      res.on('finish', () => {
        const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
        const route = req.route?.path
          ? `${req.baseUrl ?? ''}${String(req.route.path)}`
          : 'unmatched';

        metrics.httpRequestsTotal.inc({
          method: req.method,
          route,
          status: String(res.statusCode),
        });
        metrics.httpRequestDuration.observe(
          { method: req.method, route, status: String(res.statusCode) },
          durationSeconds,
        );

        if (!IGNORED_PATHS.has(req.path)) {
          childLogger.info(
            {
              method: req.method,
              url: req.originalUrl,
              status: res.statusCode,
              durationMs: Math.round(durationSeconds * 1_000),
            },
            'request completed',
          );
        }
      });

      next();
    });
  };
}
