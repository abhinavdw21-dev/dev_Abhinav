import { createServer, type Server as HttpServer } from 'node:http';

import type { Express } from 'express';
import type { Server as SocketServer } from 'socket.io';

import type { AppConfig } from './config/env';
import { IdempotencyStore } from './db/idempotency';
import type { MongoHandle } from './db/mongo';
import { createModels, type Models } from './db/models';
import type { RedisHandle } from './db/redis';
import type { RedisKeys } from './db/redis-keys';
import { createRepositories, type Repositories } from './db/repositories';
import type { Logger } from './logger';
import type { Metrics } from './metrics';
import { createApp } from './http/app';
import { registerMongoTracing } from './observability/mongo-tracing';
import { RealtimeDispatcher } from './realtime/dispatcher';
import { PresenceTracker } from './realtime/presence';
import { RealtimePublisher } from './realtime/publisher';
import { createRealtimeServer } from './realtime/server';
import { InvoiceService } from './services/invoice.service';
import { UsageService } from './services/usage.service';

export interface ApplicationDependencies {
  config: AppConfig;
  logger: Logger;
  metrics: Metrics;
  mongo: MongoHandle;
  redis: RedisHandle;
  keys: RedisKeys;
}

export interface Application {
  config: AppConfig;
  logger: Logger;
  metrics: Metrics;
  models: Models;
  repositories: Repositories;
  app: Express;
  httpServer: HttpServer;
  io: SocketServer;
  publisher: RealtimePublisher;
  presence: PresenceTracker;
  dispatcher: RealtimeDispatcher;
  listen: (port?: number) => Promise<{ port: number }>;
  close: () => Promise<void>;
}

/**
 * Composition root. Everything is constructed explicitly (no import-time
 * singletons) so tests can assemble the same graph against in-memory MongoDB
 * and Redis, and so shutdown can be ordered.
 */
export function createApplication(deps: ApplicationDependencies): Application {
  const { config, logger, metrics } = deps;
  // Registered before models are compiled so the query hooks are attached.
  registerMongoTracing(logger);
  const models = createModels(deps.mongo.connection);
  const repositories = createRepositories(models);

  const publisher = new RealtimePublisher({
    config,
    events: repositories.realtimeEvents,
    sequences: repositories.sequences,
    logger,
    metrics,
  });

  const presence = new PresenceTracker({
    redis: deps.redis.client,
    keys: deps.keys,
    maxConnectionsPerTenant: config.realtimeMaxConnectionsPerTenant,
    logger,
  });

  const idempotency = new IdempotencyStore(deps.redis.client, deps.keys, logger);

  const usageService = new UsageService({
    config,
    repositories,
    idempotency,
    publisher,
    metrics,
    logger,
  });

  const invoiceService = new InvoiceService({
    config,
    repositories,
    publisher,
    metrics,
    logger,
  });

  const app = createApp({
    config,
    logger,
    metrics,
    repositories,
    usageService,
    invoiceService,
    publisher,
    presence,
    redis: deps.redis.client,
    keys: deps.keys,
    healthChecks: { mongo: deps.mongo.ping, redis: deps.redis.ping },
  });

  const httpServer = createServer(app);

  const realtime = createRealtimeServer(httpServer, {
    config,
    logger,
    metrics,
    repositories,
    redis: deps.redis,
    publisher,
    presence,
  });

  const dispatcher = new RealtimeDispatcher({
    publisher,
    logger,
    intervalMs: config.realtimeDispatchIntervalMs,
  });

  let closed = false;

  return {
    config,
    logger,
    metrics,
    models,
    repositories,
    app,
    httpServer,
    io: realtime.io,
    publisher,
    presence,
    dispatcher,
    listen: (port = config.port) =>
      new Promise<{ port: number }>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, '0.0.0.0', () => {
          httpServer.off('error', reject);
          const address = httpServer.address();
          const boundPort = typeof address === 'object' && address ? address.port : port;
          resolve({ port: boundPort });
        });
      }),
    close: async () => {
      if (closed) return;
      closed = true;

      dispatcher.stop();

      // Stop accepting HTTP and drop websockets before closing data stores.
      await realtime.io.close();
      if (httpServer.listening) {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }

      await deps.redis.close();
      await deps.mongo.close();
      logger.info('application closed');
    },
  };
}
