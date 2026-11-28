import RedisMock from 'ioredis-mock';

import type { RedisClient, RedisHandle } from '../../src/db/redis';

function mockClient(): RedisClient {
  return new RedisMock() as unknown as RedisClient;
}

/**
 * In-memory Redis that implements the commands we use (SET NX/EX, INCR, sorted
 * sets). The interface is identical to ioredis, so production code is untouched.
 */
export function createMockRedisHandle(): RedisHandle {
  const client = mockClient();
  const publisher = mockClient();
  const subscriber = mockClient();

  return {
    client,
    publisher,
    subscriber,
    ping: async () => {
      await client.ping();
    },
    close: async () => {
      client.disconnect();
      publisher.disconnect();
      subscriber.disconnect();
    },
  };
}
