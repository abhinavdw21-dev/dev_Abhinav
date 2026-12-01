import type { Logger } from '../logger';
import type { RedisClient } from './redis';
import type { RedisKeys } from './redis-keys';

const DEFAULT_TTL_SECONDS = 24 * 60 * 60;

/**
 * Fast-path dedupe for ingestion retries. This is an optimisation only: the
 * unique index on (tenantId, idempotencyKey) is the source of truth, so a Redis
 * outage (fail-open below) can never create a duplicate row.
 */
export class IdempotencyStore {
  constructor(
    private readonly redis: RedisClient,
    private readonly keys: RedisKeys,
    private readonly logger: Logger,
  ) {}

  async claim(tenantId: string, key: string, ttlSeconds = DEFAULT_TTL_SECONDS): Promise<boolean> {
    try {
      const result = await this.redis.set(
        this.keys.idempotency(tenantId, key),
        '1',
        'EX',
        ttlSeconds,
        'NX',
      );
      return result === 'OK';
    } catch (error) {
      this.logger.warn(
        { err: error, tenantId },
        'idempotency cache unavailable, falling back to mongo',
      );
      return true;
    }
  }

  async release(tenantId: string, key: string): Promise<void> {
    try {
      await this.redis.del(this.keys.idempotency(tenantId, key));
    } catch (error) {
      this.logger.debug({ err: error, tenantId }, 'idempotency release failed');
    }
  }
}
