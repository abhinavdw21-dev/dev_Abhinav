import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { TestApplication } from '../helpers/test-application';
import { createTestApplication } from '../helpers/test-application';
import { encryptedBlob } from '../helpers/fixtures';

/**
 * Week 2 deliverables: 50 identical parallel requests, and a mid-flight failure
 * that must leave no partial writes behind.
 */
const PARALLEL = 50;

let ctx: TestApplication;

function usageBody(idempotencyKey: string) {
  return {
    source: 'concurrency-test',
    metric: 'api_calls',
    idempotencyKey,
    occurredAt: '2026-01-15T10:00:00.000Z',
    encryptedPayload: encryptedBlob('parallel'),
  };
}

function invoiceBody() {
  return {
    invoiceNumber: 'INV-CONCURRENCY-1',
    periodStart: '2026-03-01T00:00:00.000Z',
    periodEnd: '2026-04-01T00:00:00.000Z',
    encryptedTotals: encryptedBlob('invoice'),
    lineItemCount: 2,
  };
}

beforeAll(async () => {
  // A high ingest limit keeps the rate limiter out of the concurrency signal.
  ctx = await createTestApplication({ INGEST_RATE_LIMIT_PER_MINUTE: '10000' });
  await ctx.database.repositories.tenants.create({
    id: 'tenant-a',
    slug: 'tenant-a',
    name: 'Alpha Corp',
    keyReference: 'kms://tenant-a',
  });
});

afterAll(async () => {
  await ctx.close();
});

describe('50 identical parallel requests', () => {
  it('creates exactly one usage event', async () => {
    const token = ctx.tokenFor();
    const body = usageBody('parallel-ingest-1');

    const responses = await Promise.all(
      Array.from({ length: PARALLEL }, () =>
        request(ctx.baseUrl)
          .post('/api/v1/usage-events')
          .set('authorization', `Bearer ${token}`)
          .send(body),
      ),
    );

    const statuses = responses.map((response) => response.status);
    const created = statuses.filter((status) => status === 201);
    const duplicates = statuses.filter((status) => status === 200);
    const conflicts = statuses.filter((status) => status === 409);

    // Exactly one request won the unique index; every other request either saw
    // the stored event or was told the key is still in flight.
    expect(created).toHaveLength(1);
    expect(duplicates.length + conflicts.length).toBe(PARALLEL - 1);
    expect(statuses.every((status) => [200, 201, 409].includes(status))).toBe(true);

    expect(await ctx.database.repositories.usageEvents.countForTenant('tenant-a')).toBe(1);
  });

  it('appends exactly one ledger entry for 50 parallel issue calls', async () => {
    const token = ctx.tokenFor();

    const created = await request(ctx.baseUrl)
      .post('/api/v1/invoices')
      .set('authorization', `Bearer ${token}`)
      .send(invoiceBody())
      .expect(201);

    const invoiceId = created.body.data.id as string;

    const responses = await Promise.all(
      Array.from({ length: PARALLEL }, () =>
        request(ctx.baseUrl)
          .post(`/api/v1/invoices/${invoiceId}/issue`)
          .set('authorization', `Bearer ${token}`),
      ),
    );

    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status === 409)).toHaveLength(PARALLEL - 1);

    const ledger = await ctx.database.repositories.ledger.list('tenant-a', { limit: 100 });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ seq: 1, type: 'invoice.issued' });

    const invoice = await ctx.database.repositories.invoices.findById('tenant-a', invoiceId);
    expect(invoice?.status).toBe('issued');
  });
});

describe('rollback when a step fails mid-flight', () => {
  it('leaves no issued invoice and no ledger entry when the append fails', async () => {
    const token = ctx.tokenFor();

    const created = await request(ctx.baseUrl)
      .post('/api/v1/invoices')
      .set('authorization', `Bearer ${token}`)
      .send({
        ...invoiceBody(),
        invoiceNumber: 'INV-ROLLBACK-1',
        periodStart: '2026-05-01T00:00:00.000Z',
        periodEnd: '2026-06-01T00:00:00.000Z',
      })
      .expect(201);

    const invoiceId = created.body.data.id as string;

    // Simulate the ledger write failing after the status transition succeeded.
    const append = vi
      .spyOn(ctx.application.repositories.ledger, 'append')
      .mockRejectedValueOnce(new Error('simulated ledger write failure'));

    try {
      const response = await request(ctx.baseUrl)
        .post(`/api/v1/invoices/${invoiceId}/issue`)
        .set('authorization', `Bearer ${token}`)
        .expect(500);

      expect(response.body.error.code).toBe('internal_error');
    } finally {
      append.mockRestore();
    }

    // The compensation ran: the invoice is back to draft, issuedAt cleared...
    const invoice = await ctx.database.repositories.invoices.findById('tenant-a', invoiceId);
    expect(invoice?.status).toBe('draft');
    expect(invoice?.issuedAt).toBeUndefined();

    // ...and nothing was written to the ledger.
    const ledger = await ctx.database.repositories.ledger.list('tenant-a', { limit: 100 });
    expect(ledger).toHaveLength(1); // only the entry from the previous describe block

    // Retrying after the fault is fixed must succeed exactly once.
    await request(ctx.baseUrl)
      .post(`/api/v1/invoices/${invoiceId}/issue`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    const afterRetry = await ctx.database.repositories.ledger.list('tenant-a', { limit: 100 });
    expect(afterRetry).toHaveLength(2);
    expect((await ctx.database.repositories.invoices.findById('tenant-a', invoiceId))?.status).toBe(
      'issued',
    );
  });
});
