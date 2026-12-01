/**
 * Central key layout. A prefix per environment means staging and production can
 * share an Upstash database without collisions, and every key is inspectable.
 */
export interface RedisKeys {
  presence: (tenantId: string) => string;
  idempotency: (tenantId: string, idempotencyKey: string) => string;
  rateLimit: (tenantId: string, bucket: string) => string;
}

export function createRedisKeys(prefix: string): RedisKeys {
  const root = `${prefix}:`;
  return {
    presence: (tenantId) => `${root}presence:${tenantId}`,
    idempotency: (tenantId, idempotencyKey) => `${root}idem:${tenantId}:${idempotencyKey}`,
    rateLimit: (tenantId, bucket) => `${root}rl:${tenantId}:${bucket}`,
  };
}
