import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';

import type { AppConfig } from '../config/env';
import type { RedisClient } from '../db/redis';
import type { RedisKeys } from '../db/redis-keys';
import type { Repositories } from '../db/repositories';
import { AppError } from '../errors';
import type { Logger } from '../logger';
import type { Metrics } from '../metrics';
import type { PresenceTracker } from '../realtime/presence';
import type { RealtimePublisher } from '../realtime/publisher';
import type { InvoiceService } from '../services/invoice.service';
import type { UsageService } from '../services/usage.service';
import { asyncHandler } from './async-handler';
import { createAuthMiddleware } from './middleware/auth';
import { createErrorHandler } from './middleware/error';
import { createRateLimitMiddleware } from './middleware/rate-limit';
import { requestContextMiddleware } from './middleware/request-context';
import { createHealthRouter, type HealthChecks } from './routes/health';
import { createInvoiceRouter } from './routes/invoices';
import { createLedgerRouter } from './routes/ledger';
import { createRealtimeRouter } from './routes/realtime';
import { createUsageRouter } from './routes/usage';

export interface AppDependencies {
  config: AppConfig;
  logger: Logger;
  metrics: Metrics;
  repositories: Repositories;
  usageService: UsageService;
  invoiceService: InvoiceService;
  publisher: RealtimePublisher;
  presence: PresenceTracker;
  redis: RedisClient;
  keys: RedisKeys;
  healthChecks: HealthChecks;
}

export function createApp(deps: AppDependencies): Express {
  const { config, logger, metrics } = deps;
  const app = express();

  app.disable('x-powered-by');
  if (config.trustProxy) {
    // Render/Railway terminate TLS in front of us; trust exactly one hop so
    // req.ip is the client, not the proxy.
    app.set('trust proxy', 1);
  }

  app.use(helmet());
  app.use(
    cors({
      origin: config.corsOrigins,
      credentials: true,
      exposedHeaders: ['x-request-id', 'x-ratelimit-limit', 'x-ratelimit-remaining'],
    }),
  );
  app.use(express.json({ limit: config.usageEventMaxBytes }));
  app.use(requestContextMiddleware(logger, metrics));

  app.use('/health', createHealthRouter(deps.healthChecks));

  if (config.metricsEnabled) {
    app.get(
      '/metrics',
      asyncHandler(async (_req, res) => {
        res.setHeader('content-type', metrics.registry.contentType);
        res.send(await metrics.registry.metrics());
      }),
    );
  }

  app.get('/', (_req, res) => {
    res.json({
      service: config.serviceName,
      status: 'ok',
      realtime: config.socketPath,
      timestamp: new Date().toISOString(),
    });
  });

  const authenticate = createAuthMiddleware(config);
  app.use('/api/v1', authenticate);

  const usageRateLimit = createRateLimitMiddleware({
    redis: deps.redis,
    keys: deps.keys,
    logger,
    bucket: 'usage-ingest',
    limit: config.ingestRateLimitPerMinute,
    windowSeconds: 60,
  });

  app.use(
    '/api/v1/usage-events',
    createUsageRouter({
      service: deps.usageService,
      repositories: deps.repositories,
      rateLimit: usageRateLimit,
    }),
  );
  app.use(
    '/api/v1/invoices',
    createInvoiceRouter({ service: deps.invoiceService, repositories: deps.repositories }),
  );
  app.use('/api/v1/ledger', createLedgerRouter(deps.repositories));
  app.use(
    '/api/v1/realtime',
    createRealtimeRouter({ repositories: deps.repositories, presence: deps.presence }),
  );

  app.get('/api/v1/me', (req, res) => {
    res.json({
      data: {
        userId: req.auth?.sub,
        tenantId: req.auth?.tenantId,
        roles: req.auth?.roles ?? [],
        requestId: req.requestId,
      },
    });
  });

  app.use((_req, _res, next) => {
    next(AppError.notFound('Route not found'));
  });

  app.use(createErrorHandler(logger));

  return app;
}
