import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { TestApplication } from '../helpers/test-application';
import { createTestApplication } from '../helpers/test-application';
import { encryptedBlob } from '../helpers/fixtures';

/**
 * Week 3 deliverable: the analytics pipeline must bucket usage by hour, day and
 * month in MongoDB and never leak one tenant's numbers into another's chart.
 */
let ctx: TestApplication;

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';

const A_EVENTS = [
  { key: 'a-1', metric: 'api_calls', at: '2026-01-15T10:05:00.000Z' },
  { key: 'a-2', metric: 'api_calls', at: '2026-01-15T10:45:00.000Z' },
  { key: 'a-3', metric: 'storage_bytes', at: '2026-01-15T11:10:00.000Z' },
  { key: 'a-4', metric: 'api_calls', at: '2026-02-01T00:00:00.000Z' },
];

function aggregate(query: Record<string, string>, tenantId = TENANT_A) {
  return request(ctx.baseUrl)
    .get('/api/v1/usage-events/aggregate')
    .query(query)
    .set('authorization', `Bearer ${ctx.tokenFor({ tenantId })}`);
}

beforeAll(async () => {
  ctx = await createTestApplication();

  for (const tenant of [TENANT_A, TENANT_B]) {
    await ctx.database.repositories.tenants.create({
      id: tenant,
      slug: tenant,
      name: `${tenant} Corp`,
      keyReference: `kms://${tenant}`,
    });
  }

  await ctx.database.repositories.usageEvents.createMany(
    TENANT_A,
    A_EVENTS.map((event) => ({
      source: 'aggregation-test',
      metric: event.metric,
      idempotencyKey: event.key,
      occurredAt: new Date(event.at),
      encryptedPayload: encryptedBlob(event.key),
    })),
  );

  await ctx.database.repositories.usageEvents.createMany(TENANT_B, [
    {
      source: 'aggregation-test',
      metric: 'api_calls',
      idempotencyKey: 'b-1',
      occurredAt: new Date('2026-01-15T10:30:00.000Z'),
      encryptedPayload: encryptedBlob('b-1'),
    },
  ]);
});

afterAll(async () => {
  await ctx.close();
});

describe('GET /api/v1/usage-events/aggregate', () => {
  it('buckets hourly with $dateTrunc and sums per metric', async () => {
    const response = await aggregate({
      from: '2026-01-15T10:00:00.000Z',
      to: '2026-01-15T12:00:00.000Z',
      granularity: 'hour',
    }).expect(200);

    expect(response.body.data).toMatchObject({
      granularity: 'hour',
      total: 3,
      metric: null,
    });
    expect(response.body.data.buckets).toEqual([
      { bucketStart: '2026-01-15T10:00:00.000Z', count: 2, metrics: { api_calls: 2 } },
      { bucketStart: '2026-01-15T11:00:00.000Z', count: 1, metrics: { storage_bytes: 1 } },
    ]);
  });

  it('buckets daily', async () => {
    const response = await aggregate({
      from: '2026-01-15T00:00:00.000Z',
      to: '2026-02-02T00:00:00.000Z',
      granularity: 'day',
    }).expect(200);

    expect(response.body.data.total).toBe(4);
    expect(response.body.data.buckets).toEqual([
      {
        bucketStart: '2026-01-15T00:00:00.000Z',
        count: 3,
        metrics: { api_calls: 2, storage_bytes: 1 },
      },
      { bucketStart: '2026-02-01T00:00:00.000Z', count: 1, metrics: { api_calls: 1 } },
    ]);
  });

  it('buckets monthly across period boundaries', async () => {
    const response = await aggregate({
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-03-01T00:00:00.000Z',
      granularity: 'month',
    }).expect(200);

    expect(response.body.data.total).toBe(4);
    expect(response.body.data.buckets).toEqual([
      {
        bucketStart: '2026-01-01T00:00:00.000Z',
        count: 3,
        metrics: { api_calls: 2, storage_bytes: 1 },
      },
      { bucketStart: '2026-02-01T00:00:00.000Z', count: 1, metrics: { api_calls: 1 } },
    ]);
  });

  it('filters by metric', async () => {
    const response = await aggregate({
      from: '2026-01-15T00:00:00.000Z',
      to: '2026-01-16T00:00:00.000Z',
      granularity: 'day',
      metric: 'storage_bytes',
    }).expect(200);

    expect(response.body.data.total).toBe(1);
    expect(response.body.data.buckets).toEqual([
      { bucketStart: '2026-01-15T00:00:00.000Z', count: 1, metrics: { storage_bytes: 1 } },
    ]);
  });

  it('returns an empty series for a window with no usage', async () => {
    const response = await aggregate({
      from: '2025-06-01T00:00:00.000Z',
      to: '2025-07-01T00:00:00.000Z',
      granularity: 'day',
    }).expect(200);

    expect(response.body.data.total).toBe(0);
    expect(response.body.data.buckets).toEqual([]);
  });

  it('never aggregates another tenant’s events', async () => {
    const query = {
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-03-01T00:00:00.000Z',
      granularity: 'month',
    };

    const beta = await aggregate(query, TENANT_B).expect(200);
    expect(beta.body.data.total).toBe(1);
    expect(beta.body.data.buckets).toEqual([
      { bucketStart: '2026-01-01T00:00:00.000Z', count: 1, metrics: { api_calls: 1 } },
    ]);

    // Tenant A's four events must be invisible to B, and vice versa.
    const alpha = await aggregate(query, TENANT_A).expect(200);
    expect(alpha.body.data.total).toBe(4);
  });

  it('validates the window and granularity', async () => {
    const missingFrom = await aggregate({ to: '2026-01-16T00:00:00.000Z' }).expect(400);
    expect(missingFrom.body.error.code).toBe('validation_error');

    const inverted = await aggregate({
      from: '2026-01-16T00:00:00.000Z',
      to: '2026-01-15T00:00:00.000Z',
    }).expect(400);
    expect(inverted.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'to' })]),
    );

    const badGranularity = await aggregate({
      from: '2026-01-15T00:00:00.000Z',
      to: '2026-01-16T00:00:00.000Z',
      granularity: 'minute',
    }).expect(400);
    expect(badGranularity.body.error.code).toBe('validation_error');

    const tooWide = await aggregate({
      from: '2024-01-01T00:00:00.000Z',
      to: '2026-01-01T00:00:00.000Z',
    }).expect(400);
    expect(tooWide.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'from' })]),
    );
  });

  it('requires authentication', async () => {
    await request(ctx.baseUrl)
      .get('/api/v1/usage-events/aggregate')
      .query({ from: '2026-01-15T00:00:00.000Z', to: '2026-01-16T00:00:00.000Z' })
      .expect(401);
  });
});

describe('aggregation query plan', () => {
  it('uses the tenant + occurredAt index instead of a collection scan', async () => {
    const explain = (await ctx.database.models.UsageEvent.find({
      tenantId: TENANT_A,
      occurredAt: {
        $gte: new Date('2026-01-01T00:00:00.000Z'),
        $lt: new Date('2026-03-01T00:00:00.000Z'),
      },
    })
      .sort({ occurredAt: -1 })
      .explain('executionStats')) as unknown as {
      queryPlanner: { winningPlan: unknown };
      executionStats: { totalDocsExamined: number };
    };

    const flat = JSON.stringify(explain.queryPlanner.winningPlan);

    expect(flat).toContain('IXSCAN');
    // Either tenant+time index is acceptable; both start with the same prefix.
    expect(flat).toContain('tenantId_1_occurredAt');
    // Only the handful of matching documents may be read, never the collection.
    expect(explain.executionStats.totalDocsExamined).toBeLessThanOrEqual(4);
  });
});
