import type { RedisClient } from '../db/redis';
import type { RedisKeys } from '../db/redis-keys';
import type { Logger } from '../logger';

export interface PresenceEntry {
  socketId: string;
  userId: string;
}

interface PresenceDependencies {
  redis: RedisClient;
  keys: RedisKeys;
  maxConnectionsPerTenant: number;
  logger: Logger;
}

/**
 * Approximate per-tenant connection accounting in Redis, so a tenant cannot
 * exhaust the socket server by opening thousands of tabs, even across several
 * API instances. Entries expire on their own if a process dies without
 * cleaning up.
 */
export class PresenceTracker {
  constructor(private readonly deps: PresenceDependencies) {}

  async register(
    tenantId: string,
    entry: PresenceEntry,
    ttlSeconds = 120,
  ): Promise<{ allowed: boolean; count: number }> {
    const { redis, keys, maxConnectionsPerTenant: max, logger } = this.deps;
    const key = keys.presence(tenantId);
    const now = Date.now();

    try {
      await redis.zremrangebyscore(key, '-inf', now);
      const count = await redis.zcard(key);

      if (count >= max) {
        return { allowed: false, count };
      }

      await redis.zadd(key, now + ttlSeconds * 1_000, this.encode(entry));
      await redis.expire(key, ttlSeconds * 2);
      return { allowed: true, count: count + 1 };
    } catch (error) {
      // Presence is a safety limit, not a correctness requirement: degrade open
      // rather than refusing every socket during a Redis blip.
      logger.warn({ err: error, tenantId }, 'presence check failed, allowing connection');
      return { allowed: true, count: 0 };
    }
  }

  async heartbeat(tenantId: string, entry: PresenceEntry, ttlSeconds = 120): Promise<void> {
    try {
      await this.deps.redis.zadd(
        this.deps.keys.presence(tenantId),
        Date.now() + ttlSeconds * 1_000,
        this.encode(entry),
      );
    } catch (error) {
      this.deps.logger.debug({ err: error, tenantId }, 'presence heartbeat failed');
    }
  }

  async unregister(tenantId: string, entry: PresenceEntry): Promise<void> {
    try {
      await this.deps.redis.zrem(this.deps.keys.presence(tenantId), this.encode(entry));
    } catch (error) {
      this.deps.logger.debug({ err: error, tenantId }, 'presence removal failed');
    }
  }

  async list(tenantId: string): Promise<PresenceEntry[]> {
    const key = this.deps.keys.presence(tenantId);
    try {
      await this.deps.redis.zremrangebyscore(key, '-inf', Date.now());
      const members = await this.deps.redis.zrangebyscore(key, Date.now(), '+inf');
      return members.map((member) => this.decode(member)).filter((entry) => entry !== null);
    } catch (error) {
      this.deps.logger.debug({ err: error, tenantId }, 'presence list failed');
      return [];
    }
  }

  private encode(entry: PresenceEntry): string {
    return `${entry.socketId}|${entry.userId}`;
  }

  private decode(member: string): PresenceEntry | null {
    const separator = member.indexOf('|');
    if (separator <= 0) return null;
    return {
      socketId: member.slice(0, separator),
      userId: member.slice(separator + 1),
    };
  }
}
