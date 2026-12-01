import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { registerMongoTracing } from '../../src/observability/mongo-tracing';
import { runWithRequestContext } from '../../src/observability/context';
import { encryptedBlob } from '../helpers/fixtures';
import { createTestDatabase, type TestDatabase } from '../helpers/test-database';

/**
 * Week 4 deliverable: one trace id must follow a request into the database, so
 * an incident can be reconstructed from logs alone.
 */
let db: TestDatabase;

function captureLogger(level: 'debug' | 'info') {
  const lines: Array<Record<string, unknown>> = [];
  const logger = pino(
    { level, base: undefined, timestamp: false },
    { write: (line: string) => lines.push(JSON.parse(line) as Record<string, unknown>) },
  );
  return { logger, lines };
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.models.Tenant.create({
    _id: 'tenant-a',
    slug: 'tenant-a',
    name: 'Alpha Corp',
    status: 'active',
    plan: 'starter',
    keyReference: 'kms://tenant-a',
  });
  await db.models.UsageEvent.create({
    tenantId: 'tenant-a',
    source: 'tracing-test',
    metric: 'api_calls',
    idempotencyKey: 'trace-1',
    encryptedPayload: encryptedBlob('trace'),
    occurredAt: new Date('2026-01-15T10:00:00.000Z'),
    receivedAt: new Date(),
    status: 'accepted',
  });
});

afterAll(async () => {
  await db.close();
});

describe('mongo query tracing', () => {
  it('logs collection, operation, duration and the active trace id', async () => {
    const { logger, lines } = captureLogger('debug');
    registerMongoTracing(logger);

    await runWithRequestContext(
      { requestId: 'trace-abc-123', logger, roles: [], tenantId: 'tenant-a', userId: 'user-1' },
      async () => {
        await db.models.UsageEvent.findOne({ tenantId: 'tenant-a', idempotencyKey: 'trace-1' });
      },
    );

    const queryLog = lines.find((line) => line.msg === 'db.query');
    expect(queryLog).toBeDefined();
    expect(queryLog).toMatchObject({
      traceId: 'trace-abc-123',
      tenantId: 'tenant-a',
      userId: 'user-1',
      db: { collection: 'usage_events', op: 'findOne' },
    });
    const dbFields = queryLog?.db as Record<string, unknown> | undefined;
    expect(typeof dbFields?.durationMs).toBe('number');
  });

  it('stays free at info level so production pays nothing', async () => {
    const { logger, lines } = captureLogger('info');
    registerMongoTracing(logger);

    await runWithRequestContext({ requestId: 'trace-silent', logger, roles: [] }, async () => {
      await db.models.UsageEvent.countDocuments({ tenantId: 'tenant-a' });
    });

    expect(lines.filter((line) => line.msg === 'db.query')).toHaveLength(0);
  });

  it('labels queries that happen outside a request as background work', async () => {
    const { logger, lines } = captureLogger('debug');
    registerMongoTracing(logger);

    await db.models.UsageEvent.countDocuments({ tenantId: 'tenant-a' });

    const queryLog = lines.find((line) => line.msg === 'db.query');
    expect(queryLog).toMatchObject({ traceId: 'background' });
  });
});
