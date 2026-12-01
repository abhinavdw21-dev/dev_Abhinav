import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TenantScopeError } from '../../src/errors';
import { createTestDatabase, type TestDatabase } from '../helpers/test-database';
import { invoiceInput, usageEventInput } from '../helpers/fixtures';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.repositories.tenants.create({
    id: 'tenant-a',
    slug: 'alpha',
    name: 'Alpha Corp',
    keyReference: 'kms://alpha',
  });
  await db.repositories.tenants.create({
    id: 'tenant-b',
    slug: 'beta',
    name: 'Beta Corp',
    keyReference: 'kms://beta',
  });
});

afterAll(async () => {
  await db.close();
});

describe('tenant isolation', () => {
  it('never returns another tenant rows', async () => {
    await db.repositories.usageEvents.create(usageEventInput('tenant-a', 'a-1'));
    await db.repositories.usageEvents.create(usageEventInput('tenant-b', 'b-1'));

    const alphaEvents = await db.repositories.usageEvents.list('tenant-a');
    const betaEvents = await db.repositories.usageEvents.list('tenant-b');

    expect(alphaEvents).toHaveLength(1);
    expect(betaEvents).toHaveLength(1);
    expect(alphaEvents[0]?.tenantId).toBe('tenant-a');
    expect(betaEvents[0]?.tenantId).toBe('tenant-b');
  });

  it('cannot fetch another tenant invoice by id', async () => {
    const invoice = await db.repositories.invoices.create(invoiceInput('tenant-a', 'INV-0001'));

    expect(await db.repositories.invoices.findById('tenant-b', String(invoice._id))).toBeNull();
    expect(await db.repositories.invoices.findById('tenant-a', String(invoice._id))).not.toBeNull();
  });

  it('fails closed when a query is missing its tenant id', async () => {
    await expect(db.repositories.usageEvents.list('')).rejects.toBeInstanceOf(TenantScopeError);
    await expect(
      db.repositories.ledger.append({ tenantId: '', type: 'payment.recorded', reference: 'x' }),
    ).rejects.toBeInstanceOf(TenantScopeError);
  });
});

describe('idempotent usage ingestion', () => {
  it('rejects a second write with the same tenant + idempotency key', async () => {
    const first = await db.repositories.usageEvents.create(usageEventInput('tenant-a', 'a-2'));
    const stored = await db.repositories.usageEvents.findByIdempotencyKey('tenant-a', 'a-2');

    expect(stored?._id.toString()).toBe(first._id.toString());

    await expect(
      db.repositories.usageEvents.create(usageEventInput('tenant-a', 'a-2')),
    ).rejects.toMatchObject({ code: 11_000 });

    expect(await db.repositories.usageEvents.countForTenant('tenant-a')).toBeGreaterThan(0);
  });

  it('allows the same idempotency key for a different tenant', async () => {
    await expect(
      db.repositories.usageEvents.create(usageEventInput('tenant-b', 'a-2')),
    ).resolves.toBeDefined();
  });
});

describe('invoice constraints', () => {
  it('enforces invoice numbers per tenant, not globally', async () => {
    await db.repositories.invoices.create(invoiceInput('tenant-a', 'INV-SHARED', 3));
    await expect(
      db.repositories.invoices.create(invoiceInput('tenant-a', 'INV-SHARED', 4)),
    ).rejects.toMatchObject({ code: 11_000 });

    await expect(
      db.repositories.invoices.create(invoiceInput('tenant-b', 'INV-SHARED', 3)),
    ).resolves.toBeDefined();
  });
});

describe('sequences', () => {
  it('allocates independent monotonic sequences per tenant', async () => {
    const a1 = await db.repositories.sequences.next('tenant-a', 'realtime');
    const a2 = await db.repositories.sequences.next('tenant-a', 'realtime');
    const b1 = await db.repositories.sequences.next('tenant-b', 'realtime');

    expect(a2).toBe(a1 + 1);
    expect(b1).toBe(1);
  });

  it('allocates under concurrency without gaps or duplicates', async () => {
    const values = await Promise.all(
      Array.from({ length: 25 }, () => db.repositories.sequences.next('tenant-b', 'concurrent')),
    );
    expect(new Set(values).size).toBe(25);
    expect(Math.max(...values)).toBe(25);
  });
});
