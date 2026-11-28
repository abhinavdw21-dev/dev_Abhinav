import { Router, type RequestHandler } from 'express';

import type { Repositories } from '../../db/repositories';
import { AppError } from '../../errors';
import type { UsageService } from '../../services/usage.service';
import { asyncHandler } from '../async-handler';
import { usageBucketDto, usageEventDto } from '../dto';
import { requireRole } from '../middleware/auth';
import { usageAggregateQuerySchema, usageEventBodySchema, usageListQuerySchema } from '../schemas';

interface UsageRouterDependencies {
  service: UsageService;
  repositories: Repositories;
  rateLimit: RequestHandler;
}

export function createUsageRouter(deps: UsageRouterDependencies): Router {
  const router = Router();

  /**
   * Ingest one encrypted usage event. `Idempotency-Key` header takes precedence
   * over the body field so retrying clients can stay generic.
   */
  router.post(
    '/',
    requireRole('writer', 'admin'),
    deps.rateLimit,
    asyncHandler(async (req, res) => {
      if (!req.auth) throw AppError.unauthorized();

      const body = usageEventBodySchema.parse(req.body);
      const headerKey = req.header('idempotency-key')?.trim();
      if (headerKey && headerKey !== body.idempotencyKey) {
        throw AppError.badRequest('Idempotency-Key header does not match the body idempotencyKey');
      }

      const result = await deps.service.ingest({
        tenantId: req.auth.tenantId,
        requestId: req.requestId,
        source: body.source,
        metric: body.metric,
        idempotencyKey: headerKey ?? body.idempotencyKey,
        occurredAt: body.occurredAt,
        encryptedPayload: body.encryptedPayload,
      });

      res
        .status(result.created ? 201 : 200)
        .location(`/api/v1/usage-events/${String(result.event._id)}`)
        .json({ data: usageEventDto(result.event), duplicate: !result.created });
    }),
  );

  router.get(
    '/',
    requireRole('reader', 'writer', 'admin'),
    asyncHandler(async (req, res) => {
      if (!req.auth) throw AppError.unauthorized();
      const query = usageListQuerySchema.parse(req.query);

      const events = await deps.repositories.usageEvents.list(req.auth.tenantId, {
        limit: query.limit,
        metric: query.metric,
        before: query.before,
      });

      res.json({ data: events.map(usageEventDto), count: events.length });
    }),
  );

  /**
   * Time series for the dashboard: hourly, daily or monthly counts computed by
   * MongoDB (`$dateTrunc`), never by loading raw events into Node.
   * Declared before `/:id` so "aggregate" is not parsed as an event id.
   */
  router.get(
    '/aggregate',
    requireRole('reader', 'writer', 'admin'),
    asyncHandler(async (req, res) => {
      if (!req.auth) throw AppError.unauthorized();
      const query = usageAggregateQuerySchema.parse(req.query);

      const buckets = await deps.repositories.usageEvents.aggregate(req.auth.tenantId, {
        from: query.from,
        to: query.to,
        granularity: query.granularity,
        metric: query.metric,
      });

      res.json({
        data: {
          granularity: query.granularity,
          from: query.from.toISOString(),
          to: query.to.toISOString(),
          metric: query.metric ?? null,
          total: buckets.reduce((sum, bucket) => sum + bucket.count, 0),
          buckets: buckets.map(usageBucketDto),
        },
      });
    }),
  );

  router.get(
    '/:id',
    requireRole('reader', 'writer', 'admin'),
    asyncHandler(async (req, res) => {
      if (!req.auth) throw AppError.unauthorized();
      const event = await deps.repositories.usageEvents.findById(req.auth.tenantId, req.params.id);
      if (!event) throw AppError.notFound('Usage event not found');
      res.json({ data: usageEventDto(event) });
    }),
  );

  return router;
}
