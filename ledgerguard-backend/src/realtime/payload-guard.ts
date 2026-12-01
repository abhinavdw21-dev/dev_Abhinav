import { AppError } from '../errors';

/**
 * Zero-knowledge boundary for realtime payloads.
 *
 * Realtime messages are fan-out metadata, not a second billing database. If a
 * plaintext monetary field or a raw key shows up here, it would be broadcast to
 * every dashboard session of the tenant and likely end up in browser logs. We
 * reject those payloads before they are stored or emitted.
 */
const FORBIDDEN_KEYS = new Set([
  'amount',
  'amountminor',
  'amountmajor',
  'total',
  'subtotal',
  'unitprice',
  'price',
  'balance',
  'plaintext',
  'decrypted',
  'pan',
  'cardnumber',
  'cvv',
  'ssn',
  'password',
  'secret',
  'privatekey',
  'dek',
  'kek',
  'apikey',
  'token',
]);

const MAX_DEPTH = 6;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function assertNoPlaintextPayload(payload: unknown, path = 'payload', depth = 0): void {
  if (depth > MAX_DEPTH) {
    throw AppError.badRequest('Realtime payload is nested too deeply');
  }

  if (Array.isArray(payload)) {
    payload.forEach((item, index) =>
      assertNoPlaintextPayload(item, `${path}[${index}]`, depth + 1),
    );
    return;
  }

  if (payload === null || typeof payload !== 'object') return;

  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(normalizeKey(key))) {
      throw new AppError(
        `Realtime payload must not contain plaintext field "${key}" - send an encrypted reference instead`,
        {
          status: 400,
          code: 'plaintext_payload_rejected',
          details: { path: `${path}.${key}` },
        },
      );
    }
    assertNoPlaintextPayload(value, `${path}.${key}`, depth + 1);
  }
}

export function assertPayloadSize(payload: unknown, maxBytes: number): void {
  const size = Buffer.byteLength(JSON.stringify(payload ?? {}), 'utf8');
  if (size > maxBytes) {
    throw new AppError('Realtime payload is too large', {
      status: 413,
      code: 'payload_too_large',
      details: { size, maxBytes },
    });
  }
}
