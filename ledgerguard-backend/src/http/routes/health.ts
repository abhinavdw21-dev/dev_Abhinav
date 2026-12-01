import { Router } from 'express';

import { asyncHandler } from '../async-handler';

export interface HealthChecks {
  mongo: () => Promise<void>;
  redis: () => Promise<void>;
}

const CHECK_TIMEOUT_MS = 2_000;

async function withTimeout(check: () => Promise<void>): Promise<'up' | 'down'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      check(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('health check timed out')), CHECK_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
    return 'up';
  } catch {
    return 'down';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createHealthRouter(checks: HealthChecks): Router {
  const router = Router();

  // Liveness: is the process alive? Never touches dependencies, so a dependency
  // outage does not cause the orchestrator to restart a healthy pod.
  router.get('/live', (_req, res) => {
    res.json({ status: 'live', uptimeSeconds: Math.round(process.uptime()) });
  });

  // Readiness: should this instance receive traffic?
  router.get(
    '/ready',
    asyncHandler(async (_req, res) => {
      const [mongo, redis] = await Promise.all([
        withTimeout(checks.mongo),
        withTimeout(checks.redis),
      ]);

      const ready = mongo === 'up' && redis === 'up';
      res.status(ready ? 200 : 503).json({
        status: ready ? 'ready' : 'not_ready',
        checks: { mongo, redis },
        uptimeSeconds: Math.round(process.uptime()),
      });
    }),
  );

  return router;
}
