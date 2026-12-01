import { describe, expect, it } from 'vitest';

import { assertNoPlaintextPayload, assertPayloadSize } from '../../src/realtime/payload-guard';

describe('realtime payload guard', () => {
  it('accepts metadata-only payloads', () => {
    expect(() =>
      assertNoPlaintextPayload({
        usageEventId: '65f000000000000000000000',
        metric: 'api_calls',
        occurredAt: '2026-01-01T00:00:00.000Z',
        commitment: 'a'.repeat(64),
      }),
    ).not.toThrow();
  });

  it('rejects a plaintext monetary field', () => {
    expect(() => assertNoPlaintextPayload({ invoiceId: 'x', amount: 4200 })).toThrow(
      /must not contain plaintext field "amount"/,
    );
  });

  it('rejects plaintext hidden inside nested objects and arrays', () => {
    expect(() =>
      assertNoPlaintextPayload({ lines: [{ description: 'ok' }, { total: 99 }] }),
    ).toThrow(/plaintext field "total"/);
  });

  it('rejects camelCase and snake_case variants of sensitive keys', () => {
    expect(() => assertNoPlaintextPayload({ amount_minor: 10 })).toThrow(/amount_minor/);
    expect(() => assertNoPlaintextPayload({ privateKey: 'pem' })).toThrow(/privateKey/);
  });

  it('allows ciphertext fields even though they mention amounts', () => {
    expect(() =>
      assertNoPlaintextPayload({
        encryptedAmount: { ciphertext: 'abc', commitment: 'd'.repeat(64) },
      }),
    ).not.toThrow();
  });

  it('rejects absurd nesting to avoid stack abuse', () => {
    let payload: Record<string, unknown> = {};
    for (let depth = 0; depth < 10; depth += 1) payload = { nested: payload };
    expect(() => assertNoPlaintextPayload(payload)).toThrow(/nested too deeply/);
  });

  it('enforces a byte budget', () => {
    expect(() => assertPayloadSize({ blob: 'x'.repeat(200) }, 50)).toThrow(/too large/);
    expect(() => assertPayloadSize({ ok: true }, 50)).not.toThrow();
  });
});
