import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GENESIS_HASH, computeEntryHash } from '../../src/db/repositories/ledger.repository';
import { createTestDatabase, type TestDatabase } from '../helpers/test-database';
import { encryptedBlob } from '../helpers/fixtures';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.close();
});

describe('append-only ledger', () => {
  it('chains entries with sequential hashes starting from genesis', async () => {
    const first = await db.repositories.ledger.append({
      tenantId: 'ledger-tenant',
      type: 'invoice.issued',
      reference: 'INV-1',
      encryptedAmount: encryptedBlob('c'),
    });
    const second = await db.repositories.ledger.append({
      tenantId: 'ledger-tenant',
      type: 'payment.recorded',
      reference: 'PAY-1',
      encryptedAmount: encryptedBlob('d'),
    });

    expect(first.seq).toBe(1);
    expect(first.prevHash).toBe(GENESIS_HASH);
    expect(second.seq).toBe(2);
    expect(second.prevHash).toBe(first.hash);

    const integrity = await db.repositories.ledger.verifyChain('ledger-tenant');
    expect(integrity).toEqual({ ok: true, entries: 2 });
  });

  it('keeps chains independent per tenant', async () => {
    const entry = await db.repositories.ledger.append({
      tenantId: 'ledger-other',
      type: 'credit.adjustment',
      reference: 'ADJ-1',
    });

    expect(entry.seq).toBe(1);
    expect(entry.prevHash).toBe(GENESIS_HASH);
  });

  it('serialises concurrent appends into one intact chain', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_value, index) =>
        db.repositories.ledger.append({
          tenantId: 'concurrent-tenant',
          type: 'payment.recorded',
          reference: `PAY-${index}`,
        }),
      ),
    );

    const sequences = results.map((entry) => entry.seq).sort((a, b) => a - b);
    expect(sequences).toEqual(Array.from({ length: 20 }, (_v, index) => index + 1));

    const integrity = await db.repositories.ledger.verifyChain('concurrent-tenant');
    expect(integrity.ok).toBe(true);
    expect(integrity.entries).toBe(20);
  });

  it('detects an out-of-band edit of a stored entry', async () => {
    await db.repositories.ledger.append({
      tenantId: 'tamper-tenant',
      type: 'invoice.issued',
      reference: 'INV-ORIGINAL',
    });

    // Simulates someone editing MongoDB directly, bypassing the API.
    await db.models.LedgerEntry.updateOne(
      { tenantId: 'tamper-tenant', seq: 1 },
      { $set: { reference: 'INV-TAMPERED' } },
    );

    const integrity = await db.repositories.ledger.verifyChain('tamper-tenant');
    expect(integrity.ok).toBe(false);
    expect(integrity.reason).toBe('hash_mismatch');
    expect(integrity.brokenAtSeq).toBe(1);
  });

  it('detects a deleted middle entry through the sequence gap', async () => {
    for (const reference of ['A', 'B', 'C']) {
      await db.repositories.ledger.append({
        tenantId: 'gap-tenant',
        type: 'payment.recorded',
        reference,
      });
    }

    await db.models.LedgerEntry.deleteOne({ tenantId: 'gap-tenant', seq: 2 });

    const integrity = await db.repositories.ledger.verifyChain('gap-tenant');
    expect(integrity.ok).toBe(false);
    expect(integrity.reason).toBe('sequence_gap');
  });
});

describe('computeEntryHash', () => {
  const base = {
    tenantId: 'tenant-a',
    seq: 1,
    type: 'invoice.issued' as const,
    reference: 'INV-1',
    prevHash: GENESIS_HASH,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };

  it('is deterministic', () => {
    expect(computeEntryHash(base)).toBe(computeEntryHash({ ...base }));
  });

  it('changes when the commitment changes', () => {
    const withCommitment = computeEntryHash({ ...base, encryptedAmount: encryptedBlob('e') });
    expect(withCommitment).not.toBe(computeEntryHash(base));
  });

  it('changes when any field changes', () => {
    expect(computeEntryHash({ ...base, reference: 'INV-2' })).not.toBe(computeEntryHash(base));
    expect(computeEntryHash({ ...base, tenantId: 'tenant-b' })).not.toBe(computeEntryHash(base));
  });
});
