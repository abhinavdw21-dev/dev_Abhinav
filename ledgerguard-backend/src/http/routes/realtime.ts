import { Router } from 'express';

import type { Repositories } from '../../db/repositories';
import { AppError } from '../../errors';
import type { PresenceTracker } from '../../realtime/presence';
import { toEnvelope } from '../../realtime/contracts';
import { asyncHandler } from '../async-handler';
import { requireRole } from '../middleware/auth';
import { replayQuerySchema } from '../schemas';

interface RealtimeRouterDependencies {
  repositories: Repositories;
  presence: PresenceTracker;
}

export function createRealtimeRouter(deps: RealtimeRouterDependencies): Router {
  const router = Router();

  /**
   * Durable catch-up for clients that were offline past the replay limit or
   * cannot hold a socket (for example a server-rendered dashboard).
   */
  router.get(
    '/events',
    requireRole('reader', 'writer', 'admin'),
    asyncHandler(async (req, res) => {
      if (!req.auth) throw AppError.unauthorized();
      const query = replayQuerySchema.parse(req.query);

      const events = await deps.repositories.realtimeEvents.listAfter(
        req.auth.tenantId,
        query.sinceSeq,
        query.limit,
      );

      res.json({
        data: events.map(toEnvelope),
        count: events.length,
        lastEventSeq: events.at(-1)?.seq ?? query.sinceSeq,
      });
    }),
  );

  router.get(
    '/presence',
    requireRole('admin'),
    asyncHandler(async (req, res) => {
      if (!req.auth) throw AppError.unauthorized();
      const sessions = await deps.presence.list(req.auth.tenantId);
      res.json({ data: { sessions, count: sessions.length } });
    }),
  );

  return router;
}
