import 'dotenv/config';

import { createApplication } from './application';
import { loadConfig } from './config/env';
import { connectMongo } from './db/mongo';
import { createRedis } from './db/redis';
import { createRedisKeys } from './db/redis-keys';
import { registerShutdownHandlers } from './lifecycle';
import { createLogger } from './logger';
import { createMetrics } from './metrics';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);
  const metrics = createMetrics();

  logger.info(
    { env: config.nodeEnv, version: process.env.npm_package_version },
    'starting LedgerGuard API',
  );

  const mongo = await connectMongo(config, logger);
  const redis = await createRedis(config, logger);

  const application = createApplication({
    config,
    logger,
    metrics,
    mongo,
    redis,
    keys: createRedisKeys(config.redisKeyPrefix),
  });

  const { port } = await application.listen();
  application.dispatcher.start();

  logger.info(
    { port, socketPath: config.socketPath, metrics: config.metricsEnabled },
    'LedgerGuard API listening',
  );

  registerShutdownHandlers({
    logger,
    timeoutMs: config.shutdownTimeoutMs,
    steps: [{ name: 'application', run: () => application.close() }],
  });
}

main().catch((error: unknown) => {
  // The logger may not exist yet if configuration failed, so use stderr.
  console.error('Failed to start LedgerGuard API:', error);
  process.exit(1);
});
