import { AsyncLocalStorage } from 'node:async_hooks';

import type { Logger } from '../logger';

/**
 * Per-request trace context, stored in AsyncLocalStorage so every layer (HTTP,
 * services, repositories, the Mongo driver hooks) can attach the same trace id
 * without threading it through every function signature.
 *
 * This module is deliberately framework-agnostic: the HTTP middleware opens the
 * context, but the database layer reads it too.
 */
export interface RequestContext {
  /** Correlates every log line and error response of one request. */
  requestId: string;
  logger: Logger;
  tenantId?: string;
  userId?: string;
  roles: string[];
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentContext(): RequestContext | undefined {
  return storage.getStore();
}

export function currentLogger(fallback: Logger): Logger {
  return storage.getStore()?.logger ?? fallback;
}

/** A stable, low-cardinality correlation id for log lines outside a request. */
export function currentTraceId(fallback = 'background'): string {
  return storage.getStore()?.requestId ?? fallback;
}
