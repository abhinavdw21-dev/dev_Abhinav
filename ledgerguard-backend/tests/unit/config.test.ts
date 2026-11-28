import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/env';
import { TEST_JWT_SECRET, testConfig } from '../helpers/test-config';

describe('loadConfig', () => {
  it('applies safe defaults and parses lists and booleans', () => {
    const config = testConfig({ CORS_ORIGINS: 'https://a.example, https://b.example' });

    expect(config.port).toBe(4000);
    expect(config.socketPath).toBe('/realtime');
    expect(config.corsOrigins).toEqual(['https://a.example', 'https://b.example']);
    expect(config.realtimeRedisAdapter).toBe(false);
  });

  it('fails fast when a required secret is missing', () => {
    expect(() =>
      loadConfig({
        MONGO_URI: 'mongodb://localhost:27017/x',
        REDIS_URL: 'redis://localhost:6379',
      }),
    ).toThrow(/JWT_SECRET/);
  });

  it('rejects a short JWT secret instead of booting insecurely', () => {
    expect(() => testConfig({ JWT_SECRET: 'too-short' })).toThrow(/at least 32 characters/);
  });

  it('rejects a socket path without a leading slash', () => {
    expect(() => testConfig({ SOCKET_PATH: 'realtime' })).toThrow(/must start with/);
  });

  it('parses the secret verbatim', () => {
    expect(testConfig().jwtSecret).toBe(TEST_JWT_SECRET);
  });
});
