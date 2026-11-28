import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { TestApplication } from '../helpers/test-application';
import { createTestApplication } from '../helpers/test-application';
import { encryptedBlob } from '../helpers/fixtures';

let ctx: TestApplication;

function usageBody(idempotencyKey: string) {
  return {
    source: 'api-gateway',
    metric: 'api_calls',
    idempotencyKey,
    occurredAt: '2026-01-15T10:00:00.000Z',
    encryptedPayload: encryptedBlob('a'),
  };
}

function invoiceBody(month: number) {
  return {
    invoiceNumber: `INV-2026-${String(month).padStart(2, '0')}`,
    periodStart: new Date(Date.UTC(2026, month, 1)).toISOString(),
    periodEnd: new Date(Date.UTC(2026, month + 1, 1)).toISOString(),
    encryptedTotals: encryptedBlob('b'),
    lineItemCount: 4,
  };
}

beforeAll(async () => {
  ctx = await createTestApplication();
  await ctx.database.repositories.tenants.create({
    id: 'tenant-a',
    slug: 'alpha',
    name: 'Alpha Corp',
    keyReference: 'kms://alpha',
  });
  await ctx.database.repositories.tenants.create({
    id: 'tenant-b',
    slug: 'beta',
    name: 'Beta Corp',
    keyReference: 'kms://beta',
  });
});

afterAll(async () => {
  await ctx.close();
});

describe('operational endpoints', () => {
  it('reports liveness without touching dependencies', async () => {
    const response = await request(ctx.baseUrl).get('/health/live').expect(200);
    expect(response.body.status).toBe('live');
  });

  it('reports readiness only when mongo and redis respond', async () => {
    const response = await request(ctx.baseUrl).get('/health/ready').expect(200);
    expect(response.body).toMatchObject({ status: 'ready', checks: { mongo: 'up', redis: 'up' } });
  });

  it('exposes prometheus metrics', async () => {
    const response = await request(ctx.baseUrl).get('/metrics').expect(200);
    expect(response.text).toContain('ledgerguard_http_requests_total');
  });

  it('returns a correlated 404 for unknown routes', async () => {
    const response = await request(ctx.baseUrl).get('/does-not-exist').expect(404);
    expect(response.body.error.code).toBe('not_found');
    expect(response.headers['x-request-id']).toBeTruthy();
  });
});

describe('authentication and validation', () => {
  it('rejects requests without a bearer token', async () => {
    const response = await request(ctx.baseUrl).get('/api/v1/usage-events').expect(401);
    expect(response.body.error.code).toBe('unauthorized');
  });

  it('rejects a malformed token', async () => {
    await request(ctx.baseUrl)
      .get('/api/v1/usage-events')
      .set('authorization', 'Bearer not-a-jwt')
      .expect(401);
  });

  it('rejects an ingest body with a missing ciphertext', async () => {
    const body = usageBody('validation-1');
    // @ts-expect-error deliberately broken payload
    delete body.encryptedPayload.ciphertext;

    const response = await request(ctx.baseUrl)
      .post('/api/v1/usage-events')
      .set('authorization', `Bearer ${ctx.tokenFor()}`)
      .send(body)
      .expect(400);

    expect(response.body.error.code).toBe('validation_error');
    expect(response.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'encryptedPayload.ciphertext' })]),
    );
  });

  it('requires a write role for ingestion', async () => {
    const token = ctx.tokenFor({ roles: ['reader'] });
    const response = await request(ctx.baseUrl)
      .post('/api/v1/usage-events')
      .set('authorization', `Bearer ${token}`)
      .send(usageBody('reader-attempt'))
      .expect(403);

    expect(response.body.error.code).toBe('forbidden');
  });
});

describe('usage ingestion', () => {
  it('accepts an encrypted event and returns it back', async () => {
    const response = await request(ctx.baseUrl)
      .post('/api/v1/usage-events')
      .set('authorization', `Bearer ${ctx.tokenFor()}`)
      .send(usageBody('evt-1'))
      .expect(201);

    expect(response.body.duplicate).toBe(false);
    expect(response.body.data).toMatchObject({
      tenantId: 'tenant-a',
      metric: 'api_calls',
      status: 'accepted',
    });
    expect(response.body.data.encryptedPayload.ciphertext).toBeTruthy();
  });

  it('is idempotent for a retried request', async () => {
    const token = ctx.tokenFor();
    const first = await request(ctx.baseUrl)
      .post('/api/v1/usage-events')
      .set('authorization', `Bearer ${token}`)
      .send(usageBody('evt-2'))
      .expect(201);

    const retry = await request(ctx.baseUrl)
      .post('/api/v1/usage-events')
      .set('authorization', `Bearer ${token}`)
      .send(usageBody('evt-2'))
      .expect(200);

    expect(retry.body.duplicate).toBe(true);
    expect(retry.body.data.id).toBe(first.body.data.id);
    expect(await ctx.database.repositories.usageEvents.countForTenant('tenant-a')).toBe(2);
  });

  it('never shows tenant A events to tenant B', async () => {
    const response = await request(ctx.baseUrl)
      .get('/api/v1/usage-events')
      .set('authorization', `Bearer ${ctx.tokenFor({ tenantId: 'tenant-b' })}`)
      .expect(200);

    expect(response.body.data).toHaveLength(0);
  });

  it('blocks writes for a suspended tenant', async () => {
    await ctx.database.repositories.tenants.setStatus('tenant-b', 'suspended');

    const response = await request(ctx.baseUrl)
      .post('/api/v1/usage-events')
      .set('authorization', `Bearer ${ctx.tokenFor({ tenantId: 'tenant-b' })}`)
      .send(usageBody('suspended-1'))
      .expect(403);

    expect(response.body.error.message).toMatch(/suspended/i);
  });
});

describe('invoices and ledger', () => {
  it('creates a draft, issues it once, and appends exactly one ledger entry', async () => {
    const token = ctx.tokenFor();

    const created = await request(ctx.baseUrl)
      .post('/api/v1/invoices')
      .set('authorization', `Bearer ${token}`)
      .send(invoiceBody(0))
      .expect(201);

    expect(created.body.data.status).toBe('draft');
    const invoiceId = created.body.data.id as string;

    const issued = await request(ctx.baseUrl)
      .post(`/api/v1/invoices/${invoiceId}/issue`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    expect(issued.body.data.invoice.status).toBe('issued');
    expect(issued.body.data.ledgerEntry).toMatchObject({
      seq: 1,
      type: 'invoice.issued',
      reference: 'INV-2026-00',
    });
    expect(issued.body.data.realtime.type).toBe('invoice.issued');

    const duplicateIssue = await request(ctx.baseUrl)
      .post(`/api/v1/invoices/${invoiceId}/issue`)
      .set('authorization', `Bearer ${token}`)
      .expect(409);
    expect(duplicateIssue.body.error.code).toBe('conflict');

    const ledger = await request(ctx.baseUrl)
      .get('/api/v1/ledger')
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(ledger.body.data).toHaveLength(1);

    const integrity = await request(ctx.baseUrl)
      .get('/api/v1/ledger/verify')
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(integrity.body.data).toMatchObject({ ok: true, entries: 1 });
  });

  it('lists no invoices for another tenant', async () => {
    const betaToken = ctx.tokenFor({ tenantId: 'tenant-b', roles: ['admin'] });
    // tenant B is suspended, so reads are still allowed (only mutations blocked)
    const list = await request(ctx.baseUrl)
      .get('/api/v1/invoices')
      .set('authorization', `Bearer ${betaToken}`)
      .expect(200);

    expect(list.body.data).toHaveLength(0);
  });
});

describe('rate limiting', () => {
  let limited: TestApplication;

  beforeAll(async () => {
    limited = await createTestApplication({ INGEST_RATE_LIMIT_PER_MINUTE: '2' });
    await limited.database.repositories.tenants.create({
      id: 'tenant-a',
      slug: 'alpha',
      name: 'Alpha Corp',
      keyReference: 'kms://alpha',
    });
  });

  afterAll(async () => {
    await limited.close();
  });

  it('returns 429 once the per-tenant window is exhausted', async () => {
    const token = limited.tokenFor();

    await request(limited.baseUrl)
      .post('/api/v1/usage-events')
      .set('authorization', `Bearer ${token}`)
      .send(usageBody('rl-1'))
      .expect(201);

    await request(limited.baseUrl)
      .post('/api/v1/usage-events')
      .set('authorization', `Bearer ${token}`)
      .send(usageBody('rl-2'))
      .expect(201);

    const blocked = await request(limited.baseUrl)
      .post('/api/v1/usage-events')
      .set('authorization', `Bearer ${token}`)
      .send(usageBody('rl-3'))
      .expect(429);

    expect(blocked.body.error.code).toBe('rate_limited');
    expect(blocked.headers['retry-after']).toBeTruthy();
  });
});
