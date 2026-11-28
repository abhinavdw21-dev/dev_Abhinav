import Redis, { type RedisOptions } from 'ioredis';

import type { AppConfig } from '../config/env';
import type { Logger } from '../logger';

export type RedisClient = Redis;

export interface RedisHandle {
  /** General-purpose commands (cache, counters, presence). */
  client: RedisClient;
  /** Dedicated connection for the Socket.io Redis adapter. */
  publisher: RedisClient;
  subscriber: RedisClient;
  ping: () => Promise<void>;
  close: () => Promise<void>;
}

/**
 * ioredis is used everywhere: it speaks plain `redis://` and Upstash's
 * `rediss://` (TLS) URLs, and it exposes the pub/sub primitives the Socket.io
 * adapter needs to fan out events across instances.
 */
export function createRedis(
  config: AppConfig,
  logger: Logger,
  url: string = config.redisUrl,
): RedisHandle {
  const options: RedisOptions = {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    connectTimeout: 10_000,
    retryStrategy: (attempt) => Math.min(attempt * 250, 3_000),
  };

  const client = new Redis(url, options);
  const publisher = new Redis(url, options);
  const subscriber = new Redis(url, options);

  for (const [role, connection] of Object.entries({ client, publisher, subscriber })) {
    connection.on('error', (error: Error) => logger.error({ err: error, role }, 'redis error'));
    connection.on('ready', () => logger.debug({ role }, 'redis ready'));
    connection.on('reconnecting', () => logger.warn({ role }, 'redis reconnecting'));
  }

  return {
    client,
    publisher,
    subscriber,
    ping: async () => {
      await client.ping();
    },
    close: async () => {
      await Promise.allSettled([client.quit(), publisher.quit(), subscriber.quit()]);
      client.disconnect();
      publisher.disconnect();
      subscriber.disconnect();
    },
  };
}
