import type { AppConfig } from '../../src/config/env';
import { loadConfig } from '../../src/config/env';

export const TEST_JWT_SECRET = 'test-secret-value-that-is-at-least-32-characters-long';

/**
 * Builds a real AppConfig through the production validator, so a schema change
 * that would break boot also breaks the tests.
 */
export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    MONGO_URI: 'mongodb://127.0.0.1:27017/ledgerguard_test',
    REDIS_URL: 'redis://127.0.0.1:6379',
    JWT_SECRET: TEST_JWT_SECRET,
    REALTIME_REDIS_ADAPTER: 'false',
    REALTIME_DISPATCH_INTERVAL_MS: '100',
    METRICS_ENABLED: 'true',
    INGEST_RATE_LIMIT_PER_MINUTE: '1000',
    ...overrides,
  });
}
