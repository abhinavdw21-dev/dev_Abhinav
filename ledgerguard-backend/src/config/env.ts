import { z } from 'zod';

/**
 * Every value the service reads from the environment is declared here.
 * Nothing else in the codebase is allowed to touch `process.env`, so a missing
 * or malformed variable fails at boot instead of at 2am in production.
 */
const booleanString = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  SERVICE_NAME: z.string().min(1).default('ledgerguard-api'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  MONGO_URI: z.string().min(1, 'MONGO_URI is required'),
  MONGO_DB_NAME: z.string().min(1).default('ledgerguard'),

  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  REDIS_KEY_PREFIX: z.string().min(1).default('ledgerguard'),

  // Access tokens are shared with the API and the Socket.io handshake.
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_ISSUER: z.string().min(1).default('ledgerguard'),
  JWT_AUDIENCE: z.string().min(1).default('ledgerguard-api'),

  CORS_ORIGINS: z.string().default('http://localhost:3000'),
  TRUST_PROXY: booleanString.default(false),

  SOCKET_PATH: z.string().regex(/^\//, 'SOCKET_PATH must start with "/"').default('/realtime'),
  REALTIME_REDIS_ADAPTER: booleanString.default(true),
  REALTIME_MAX_CONNECTIONS_PER_TENANT: z.coerce.number().int().positive().default(500),
  REALTIME_REPLAY_LIMIT: z.coerce.number().int().min(1).max(1_000).default(200),
  REALTIME_DISPATCH_INTERVAL_MS: z.coerce.number().int().min(100).default(2_000),
  REALTIME_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(7),

  USAGE_EVENT_MAX_BYTES: z.coerce.number().int().min(1_024).default(65_536),
  INGEST_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(600),

  METRICS_ENABLED: booleanString.default(true),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(15_000),
});

export type AppConfig = {
  nodeEnv: 'development' | 'test' | 'production';
  serviceName: string;
  port: number;
  logLevel: z.infer<typeof envSchema>['LOG_LEVEL'];
  mongoUri: string;
  mongoDbName: string;
  redisUrl: string;
  redisKeyPrefix: string;
  jwtSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
  corsOrigins: string[];
  trustProxy: boolean;
  socketPath: string;
  realtimeRedisAdapter: boolean;
  realtimeMaxConnectionsPerTenant: number;
  realtimeReplayLimit: number;
  realtimeDispatchIntervalMs: number;
  realtimeRetentionDays: number;
  usageEventMaxBytes: number;
  ingestRateLimitPerMinute: number;
  metricsEnabled: boolean;
  shutdownTimeoutMs: number;
};

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration -> ${details}`);
  }

  const env = parsed.data;

  return {
    nodeEnv: env.NODE_ENV,
    serviceName: env.SERVICE_NAME,
    port: env.PORT,
    logLevel: env.LOG_LEVEL,
    mongoUri: env.MONGO_URI,
    mongoDbName: env.MONGO_DB_NAME,
    redisUrl: env.REDIS_URL,
    redisKeyPrefix: env.REDIS_KEY_PREFIX,
    jwtSecret: env.JWT_SECRET,
    jwtIssuer: env.JWT_ISSUER,
    jwtAudience: env.JWT_AUDIENCE,
    corsOrigins: env.CORS_ORIGINS.split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    trustProxy: env.TRUST_PROXY,
    socketPath: env.SOCKET_PATH,
    realtimeRedisAdapter: env.REALTIME_REDIS_ADAPTER,
    realtimeMaxConnectionsPerTenant: env.REALTIME_MAX_CONNECTIONS_PER_TENANT,
    realtimeReplayLimit: env.REALTIME_REPLAY_LIMIT,
    realtimeDispatchIntervalMs: env.REALTIME_DISPATCH_INTERVAL_MS,
    realtimeRetentionDays: env.REALTIME_RETENTION_DAYS,
    usageEventMaxBytes: env.USAGE_EVENT_MAX_BYTES,
    ingestRateLimitPerMinute: env.INGEST_RATE_LIMIT_PER_MINUTE,
    metricsEnabled: env.METRICS_ENABLED,
    shutdownTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  };
}
