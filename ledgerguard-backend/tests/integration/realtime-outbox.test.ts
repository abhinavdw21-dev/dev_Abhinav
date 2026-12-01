import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppError } from '../../src/errors';
import { RealtimeDispatcher } from '../../src/realtime/dispatcher';
import { invoiceRoom, SOCKET_EVENTS, tenantRoom } from '../../src/realtime/contracts';
import { RealtimePublisher } from '../../src/realtime/publisher';
import { silentLogger } from '../../src/logger';
import { createMetrics } from '../../src/metrics';
import { testConfig } from '../helpers/test-config';
import { createTestDatabase, type TestDatabase } from '../helpers/test-database';

let db: TestDatabase;
let publisher: RealtimePublisher;

beforeAll(async () => {
  db = await createTestDatabase();
  publisher = new RealtimePublisher({
    config: testConfig(),
    events: db.repositories.realtimeEvents,
    sequences: db.repositories.sequences,
    logger: silentLogger(),
    metrics: createMetrics({ collectDefaults: false }),
  });
});

afterAll(async () => {
  await db.close();
});

describe('realtime outbox', () => {
  it('keeps an event pending until a socket server is attached', async () => {
    const envelope = await publisher.publish({
      tenantId: 'outbox-tenant',
      type: 'usage.received',
      payload: { metric: 'api_calls', status: 'accepted' },
    });

    expect(envelope.seq).toBe(1);
    expect(await db.repositories.realtimeEvents.pending(10)).toHaveLength(1);
  });

  it('delivers pending events to every recorded room, then marks them dispatched', async () => {
    const emitted: Array<{ room: string; event: string; seq: number }> = [];

    publisher.attach({
      emitToRoom: (room, event, envelope) => {
        emitted.push({ room, event, seq: envelope.seq });
      },
    });

    const delivered = await publisher.deliverPending();
    expect(delivered).toBe(1);
    expect(emitted).toEqual([
      { room: tenantRoom('outbox-tenant'), event: SOCKET_EVENTS.event, seq: 1 },
    ]);
    expect(await db.repositories.realtimeEvents.pending(10)).toHaveLength(0);
  });

  it('emits immediately once attached and does not redeliver', async () => {
    const rooms: string[] = [];
    publisher.attach({ emitToRoom: (room) => rooms.push(room) });

    await publisher.publish({
      tenantId: 'outbox-tenant',
      type: 'invoice.issued',
      payload: { invoiceId: 'abc' },
      rooms: [invoiceRoom('outbox-tenant', 'abc')],
    });

    expect(rooms).toEqual([tenantRoom('outbox-tenant'), invoiceRoom('outbox-tenant', 'abc')]);
    expect(await publisher.deliverPending()).toBe(0);
  });
});

describe('publisher guards', () => {
  it('rejects plaintext monetary fields before they reach the log', async () => {
    await expect(
      publisher.publish({
        tenantId: 'outbox-tenant',
        type: 'invoice.issued',
        payload: { amount: 12_500, currency: 'USD' },
      }),
    ).rejects.toBeInstanceOf(AppError);

    expect(await db.repositories.realtimeEvents.countForTenant('outbox-tenant')).toBe(2);
  });

  it('rejects rooms that belong to another tenant', async () => {
    await expect(
      publisher.publish({
        tenantId: 'outbox-tenant',
        type: 'invoice.issued',
        payload: { invoiceId: 'abc' },
        rooms: [tenantRoom('someone-else')],
      }),
    ).rejects.toBeInstanceOf(AppError);

    expect(await db.repositories.realtimeEvents.countForTenant('outbox-tenant')).toBe(2);
  });

  it('allocates sequences per tenant for replay ordering', async () => {
    await publisher.publish({
      tenantId: 'other-outbox',
      type: 'usage.received',
      payload: { metric: 'api_calls' },
    });
    await publisher.publish({
      tenantId: 'other-outbox',
      type: 'usage.received',
      payload: { metric: 'api_calls' },
    });

    expect(await db.repositories.realtimeEvents.latestSeq('other-outbox')).toBe(2);
    expect(await db.repositories.realtimeEvents.latestSeq('outbox-tenant')).toBe(2);
    expect(await db.repositories.realtimeEvents.listAfter('other-outbox', 1, 10)).toHaveLength(1);
  });
});

describe('dispatcher', () => {
  it('drains the outbox on a tick and stops once empty', async () => {
    const outboxPublisher = new RealtimePublisher({
      config: testConfig(),
      events: db.repositories.realtimeEvents,
      sequences: db.repositories.sequences,
      logger: silentLogger(),
      metrics: createMetrics({ collectDefaults: false }),
    });

    // No emitter attached: publish persists the row and leaves it pending.
    await outboxPublisher.publish({
      tenantId: 'dispatcher-tenant',
      type: 'usage.received',
      payload: { metric: 'api_calls' },
    });

    const delivered: number[] = [];
    const dispatcher = new RealtimeDispatcher({
      publisher: outboxPublisher,
      logger: silentLogger(),
      intervalMs: 10,
    });

    expect(await dispatcher.tick()).toBe(0);

    outboxPublisher.attach({
      emitToRoom: (_room, _event, envelope) => {
        delivered.push(envelope.seq);
      },
    });

    expect(await dispatcher.tick()).toBe(1);
    expect(await dispatcher.tick()).toBe(0);
    expect(delivered).toEqual([1]);
  });

  it('start/stop is idempotent and never throws during shutdown', () => {
    const dispatcher = new RealtimeDispatcher({
      publisher,
      logger: silentLogger(),
      intervalMs: 10,
    });

    dispatcher.start();
    dispatcher.start();
    dispatcher.stop();
    dispatcher.stop();
  });
});
