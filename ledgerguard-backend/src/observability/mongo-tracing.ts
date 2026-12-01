import { performance } from 'node:perf_hooks';

import type { Schema } from 'mongoose';

import type { Logger } from '../logger';
import { currentContext } from './context';

/**
 * End-to-end tracing: every Mongo query is logged with the request's trace id,
 * the tenant, the collection, the operation and how long it took. That gives
 * one continuous story in the logs:
 *
 *   "request started"  ->  "db.query"  ->  "db.query"  ->  "request completed"
 *
 * Logging is emitted at `debug` and skipped entirely when the level is higher,
 * so production pays almost nothing for it.
 */
let logger: Logger | undefined;

/** Must be called before models are compiled (i.e. before `createModels`). */
export function registerMongoTracing(appLogger: Logger): void {
  logger = appLogger;
}

/**
 * Every read and write path the API takes through mongoose. No trailing `\b`:
 * `findOne` / `countDocuments` must match the `find` / `count` prefixes too.
 */
const QUERY_OP_PATTERN = /^(find|count|distinct|update|delete|replaceOne|insertMany)/;

const startedAt = new WeakMap<object, number>();

interface Traceable {
  model?: { collection?: { name?: string }; modelName?: string };
  op?: string;
  options?: Record<string, unknown>;
}

function describe(query: unknown): { op: string; collection: string } {
  const traceable = query as Traceable;
  return {
    op: traceable.op ?? 'unknown',
    collection: traceable.model?.collection?.name ?? traceable.model?.modelName ?? 'unknown',
  };
}

export function mongoTracingPlugin(schema: Schema): void {
  schema.pre(QUERY_OP_PATTERN, function mongoQueryStart(this: unknown) {
    if (!logger?.isLevelEnabled('debug')) return;
    startedAt.set(this as object, performance.now());
  });

  schema.post(QUERY_OP_PATTERN, function mongoQueryEnd(this: unknown) {
    if (!logger?.isLevelEnabled('debug')) return;

    const query = this as unknown as object;
    const started = startedAt.get(query);
    startedAt.delete(query);
    if (started === undefined) return;

    const context = currentContext();
    const traceLogger = context?.logger ?? logger;
    const { op, collection } = describe(query);

    traceLogger.debug(
      {
        traceId: context?.requestId ?? 'background',
        tenantId: context?.tenantId,
        userId: context?.userId,
        db: { collection, op, durationMs: Number((performance.now() - started).toFixed(2)) },
      },
      'db.query',
    );
  });
}
