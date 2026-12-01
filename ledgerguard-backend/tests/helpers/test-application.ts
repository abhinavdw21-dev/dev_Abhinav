import { randomUUID } from 'node:crypto';

import { createApplication, type Application } from '../../src/application';
import type { AuthClaims } from '../../src/auth/tokens';
import { signAccessToken, type Role } from '../../src/auth/tokens';
import type { AppConfig } from '../../src/config/env';
import { createRedisKeys } from '../../src/db/redis-keys';
import { silentLogger } from '../../src/logger';
import { createMetrics } from '../../src/metrics';
import { createTestDatabase, type TestDatabase } from './test-database';
import { createMockRedisHandle } from './test-redis';
import { testConfig } from './test-config';

export interface TestApplication {
  application: Application;
  database: TestDatabase;
  config: AppConfig;
  baseUrl: string;
  port: number;
  tokenFor: (claims?: Partial<AuthClaims>) => string;
  close: () => Promise<void>;
}

export async function createTestApplication(
  overrides: Record<string, string> = {},
): Promise<TestApplication> {
  const database = await createTestDatabase();
  const config = testConfig({
    // Each application gets its own Redis namespace; the mock shares one store
    // per process, so a shared prefix would leak rate-limit windows between tests.
    REDIS_KEY_PREFIX: `test-${randomUUID().slice(0, 8)}`,
    ...overrides,
  });
  const redis = createMockRedisHandle();

  const application = createApplication({
    config,
    logger: silentLogger(),
    metrics: createMetrics({ collectDefaults: false }),
    mongo: database.mongo,
    redis,
    keys: createRedisKeys(config.redisKeyPrefix),
  });

  const { port } = await application.listen(0);

  return {
    application,
    database,
    config,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    tokenFor: (claims = {}) =>
      signAccessToken(
        {
          sub: claims.sub ?? 'user-1',
          tenantId: claims.tenantId ?? 'tenant-a',
          roles: claims.roles ?? (['admin', 'writer', 'reader'] as Role[]),
        },
        config,
      ),
    close: async () => {
      // application.close() owns the mongo/redis handles and drops the database.
      await application.close();
    },
  };
}
