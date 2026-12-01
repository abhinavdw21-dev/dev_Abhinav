import type { EncryptedBlob } from '../../src/domain/types';

/** A stand-in for real client-side AES-GCM output; the server never reads it. */
export function encryptedBlob(seed = 'a'): EncryptedBlob {
  const commitment = seed.repeat(64).slice(0, 64);
  return {
    alg: 'AES-256-GCM',
    ciphertext: Buffer.from(`ciphertext-${seed}`).toString('base64'),
    iv: Buffer.from(`iv-${seed}`).toString('base64'),
    tag: Buffer.from(`tag-${seed}`).toString('base64'),
    keyVersion: 'v1',
    commitment,
  };
}

export function usageEventInput(tenantId: string, idempotencyKey: string) {
  return {
    tenantId,
    source: 'api-gateway',
    metric: 'api_calls',
    idempotencyKey,
    encryptedPayload: encryptedBlob(idempotencyKey.slice(0, 1) || 'a'),
    occurredAt: new Date('2026-01-15T10:00:00.000Z'),
  };
}

export function invoiceInput(tenantId: string, invoiceNumber: string, monthOffset = 0) {
  return {
    tenantId,
    invoiceNumber,
    periodStart: new Date(Date.UTC(2026, monthOffset, 1)),
    periodEnd: new Date(Date.UTC(2026, monthOffset + 1, 1)),
    encryptedTotals: encryptedBlob('b'),
    lineItemCount: 3,
  };
}
