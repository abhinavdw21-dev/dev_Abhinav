import type { RequestHandler } from 'express';

import type { RedisClient } from '../../db/redis';
import type { RedisKeys } from '../../db/redis-keys';
import { AppError } from '../../errors';
import type { Logger } from '../../logger';
import { asyncHandler } from '../async-handler';

interface RateLimitOptions {
  redis: RedisClient;
  keys: RedisKeys;
  logger: Logger;
  /** Logical bucket name, e.g. "usage-ingest". */
  bucket: string;
  limit: number;
  windowSeconds?: number;
}

/**
 * Fixed-window per-tenant limit in Redis. Fixed windows allow a short burst at a
 * boundary, which is fine for ingestion protection; the important properties are
 * that it is shared by all instances and that it fails open if Redis is down
 * (Mongo remains the durable guard).
 */
export function createRateLimitMiddleware(options: RateLimitOptions): RequestHandler {
  const windowSeconds = options.windowSeconds ?? 60;

  return asyncHandler(async (req, res, next) => {
    const tenantId = req.auth?.tenantId;
    if (!tenantId) {
      next();
      return;
    }

    const key = options.keys.rateLimit(tenantId, options.bucket);

    try {
      const count = await options.redis.incr(key);
      if (count === 1) {
        await options.redis.expire(key, windowSeconds);
      }

      res.setHeader('x-ratelimit-limit', String(options.limit));
      res.setHeader('x-ratelimit-remaining', String(Math.max(0, options.limit - count)));

      if (count > options.limit) {
        const ttl = await options.redis.ttl(key);
        res.setHeader('retry-after', String(Math.max(ttl, 1)));
        throw AppError.tooManyRequests(
          `Rate limit of ${options.limit} requests per ${windowSeconds}s exceeded`,
        );
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      options.logger.warn(
        { err: error, tenantId, bucket: options.bucket },
        'rate limiter unavailable, allowing request',
      );
    }

    next();
  });
}
