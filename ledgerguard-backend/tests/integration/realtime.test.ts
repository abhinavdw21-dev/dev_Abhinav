import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  invoiceRoom,
  SOCKET_EVENTS,
  tenantRoom,
  type RealtimeEnvelope,
} from '../../src/realtime/contracts';
import type { TestApplication } from '../helpers/test-application';
import { createTestApplication } from '../helpers/test-application';
import { encryptedBlob } from '../helpers/fixtures';

let ctx: TestApplication;
const openSockets: Socket[] = [];

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Connects with autoConnect disabled so no `realtime:ready` can be missed. */
function openSocket(token?: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(ctx.baseUrl, {
      path: '/realtime',
      transports: ['websocket'],
      reconnection: false,
      autoConnect: false,
      auth: token ? { token } : {},
    });

    const timer = setTimeout(() => reject(new Error('socket connect timeout')), 5_000);

    socket.once('connect_error', (error) => {
      clearTimeout(timer);
      socket.close();
      reject(error);
    });

    socket.once(SOCKET_EVENTS.ready, () => {
      clearTimeout(timer);
      openSockets.push(socket);
      resolve(socket);
    });

    readyPayloads.set(socket, undefined);
    socket.once(SOCKET_EVENTS.ready, (ready) =>
      readyPayloads.set(socket, ready as Record<string, unknown>),
    );

    socket.connect();
  });
}

const readyPayloads = new WeakMap<Socket, Record<string, unknown> | undefined>();

function once<T>(socket: Socket, event: string, timeoutMs = 3_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function emitAck<T>(socket: Socket, event: string, payload: unknown): Promise<T> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (response: T) => resolve(response));
  });
}

async function ingest(token: string, idempotencyKey: string) {
  return request(ctx.baseUrl)
    .post('/api/v1/usage-events')
    .set('authorization', `Bearer ${token}`)
    .send({
      source: 'api-gateway',
      metric: 'api_calls',
      idempotencyKey,
      occurredAt: '2026-01-15T10:00:00.000Z',
      encryptedPayload: encryptedBlob('a'),
    });
}

beforeAll(async () => {
  ctx = await createTestApplication({ REALTIME_MAX_CONNECTIONS_PER_TENANT: '2' });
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
  for (const socket of openSockets) socket.close();
  await ctx.close();
});

describe('handshake', () => {
  it('refuses a connection without a token', async () => {
    await expect(openSocket()).rejects.toThrow(/unauthorized/i);
  });

  it('refuses a connection with a bad token', async () => {
    await expect(openSocket('definitely-not-a-jwt')).rejects.toThrow(/unauthorized/i);
  });

  it('announces the tenant and the current sequence on ready', async () => {
    const socket = await openSocket(ctx.tokenFor());
    expect(readyPayloads.get(socket)).toMatchObject({
      tenantId: 'tenant-a',
      userId: 'user-1',
      lastEventSeq: 0,
    });
    expect(tenantRoom('tenant-a')).toBe('tenant:tenant-a');
  });
});

describe('live fan-out', () => {
  it('delivers a usage event only to the owning tenant', async () => {
    const alpha = openSockets[0] as Socket;
    const beta = await openSocket(ctx.tokenFor({ tenantId: 'tenant-b' }));

    expect(readyPayloads.get(beta)?.lastEventSeq).toBe(0);

    const alphaEvent = once<RealtimeEnvelope>(alpha, SOCKET_EVENTS.event);
    const betaEvents: RealtimeEnvelope[] = [];
    beta.on(SOCKET_EVENTS.event, (event: RealtimeEnvelope) => betaEvents.push(event));

    await ingest(ctx.tokenFor(), 'rt-1');

    const delivered = await alphaEvent;
    expect(delivered).toMatchObject({
      tenantId: 'tenant-a',
      seq: 1,
      type: 'usage.received',
    });
    // The envelope carries routing metadata only; never the client ciphertext.
    expect(delivered.payload).toMatchObject({ metric: 'api_calls', status: 'accepted' });
    expect(delivered.payload).not.toHaveProperty('encryptedPayload');
    expect(delivered.payload).not.toHaveProperty('idempotencyKey');

    await wait(300);
    expect(betaEvents).toHaveLength(0);
  });

  it('replays missed events for a reconnecting client', async () => {
    const alpha = openSockets[0] as Socket;

    const second = once<RealtimeEnvelope>(alpha, SOCKET_EVENTS.event);
    await ingest(ctx.tokenFor(), 'rt-2');
    expect((await second).seq).toBe(2);

    const reconnected = await openSocket(ctx.tokenFor());
    const replayed: RealtimeEnvelope[] = [];
    reconnected.on(SOCKET_EVENTS.event, (event: RealtimeEnvelope) => replayed.push(event));

    const ack = await emitAck<{ ok: boolean; replayed: number; lastEventSeq: number }>(
      reconnected,
      SOCKET_EVENTS.subscribe,
      { lastEventSeq: 0 },
    );

    expect(ack).toEqual({ ok: true, replayed: 2, lastEventSeq: 2 });
    expect(replayed.map((event) => event.seq)).toEqual([1, 2]);
  });

  it('replays nothing when the client is already up to date', async () => {
    const alpha = openSockets[0] as Socket;

    const synced = once<{ replayed: number }>(alpha, SOCKET_EVENTS.synced);
    const ack = await emitAck<{ ok: boolean; replayed: number }>(alpha, SOCKET_EVENTS.subscribe, {
      lastEventSeq: 2,
    });

    expect(ack).toEqual({ ok: true, replayed: 0, lastEventSeq: 2 });
    expect((await synced).replayed).toBe(0);
  });

  it('rejects a malformed subscription cursor', async () => {
    const alpha = openSockets[0] as Socket;
    const ack = await emitAck<{ ok: boolean; error: string }>(alpha, SOCKET_EVENTS.subscribe, {
      lastEventSeq: -5,
    });
    expect(ack).toEqual({ ok: false, error: 'invalid_payload' });
  });
});

describe('invoice rooms', () => {
  it('refuses to subscribe another tenant to an invoice', async () => {
    const invoice = await ctx.database.repositories.invoices.create({
      tenantId: 'tenant-a',
      invoiceNumber: 'INV-RT-1',
      periodStart: new Date('2026-03-01T00:00:00.000Z'),
      periodEnd: new Date('2026-04-01T00:00:00.000Z'),
      encryptedTotals: encryptedBlob('b'),
      lineItemCount: 1,
    });

    const alpha = openSockets[0] as Socket;
    const beta = openSockets.find(
      (socket) => readyPayloads.get(socket)?.tenantId === 'tenant-b',
    ) as Socket;

    expect(invoiceRoom('tenant-a', String(invoice._id))).toContain('tenant:tenant-a:invoice:');

    const betaAck = await emitAck<{ ok: boolean; error: string }>(
      beta,
      SOCKET_EVENTS.invoiceSubscribe,
      { invoiceId: String(invoice._id) },
    );
    expect(betaAck).toEqual({ ok: false, error: 'not_found' });

    const alphaAck = await emitAck<{ ok: boolean }>(alpha, SOCKET_EVENTS.invoiceSubscribe, {
      invoiceId: String(invoice._id),
    });
    expect(alphaAck).toEqual({ ok: true });

    const unsubscribed = once<{ invoiceId: string }>(alpha, SOCKET_EVENTS.invoiceUnsubscribed);
    const unsubAck = await emitAck<{ ok: boolean }>(alpha, SOCKET_EVENTS.invoiceUnsubscribe, {
      invoiceId: String(invoice._id),
    });
    expect(unsubAck).toEqual({ ok: true });
    expect(await unsubscribed).toEqual({ invoiceId: String(invoice._id) });

    const badUnsubAck = await emitAck<{ ok: boolean; error: string }>(
      alpha,
      SOCKET_EVENTS.invoiceUnsubscribe,
      { invoiceId: 'not-an-object-id' },
    );
    expect(badUnsubAck).toEqual({ ok: false, error: 'invalid_payload' });
  });
});

describe('connection limits and liveness', () => {
  it('answers ping', async () => {
    const alpha = openSockets[0] as Socket;
    const ack = await emitAck<{ ok: boolean; serverTime: string }>(alpha, SOCKET_EVENTS.ping, {});
    expect(ack.ok).toBe(true);
    expect(Number.isNaN(Date.parse(ack.serverTime))).toBe(false);
  });

  it('rejects the third concurrent socket for a tenant', async () => {
    // Two tenant-a sockets are already open from earlier tests.
    const rejected = await new Promise<{ code: string }>((resolve, reject) => {
      const socket = io(ctx.baseUrl, {
        path: '/realtime',
        transports: ['websocket'],
        reconnection: false,
        auth: { token: ctx.tokenFor() },
      });
      const timer = setTimeout(() => reject(new Error('timed out waiting for limit error')), 5_000);

      socket.on(SOCKET_EVENTS.error, (payload: { code: string }) => {
        clearTimeout(timer);
        socket.close();
        resolve(payload);
      });
    });

    expect(rejected.code).toBe('connection_limit_reached');
  });
});
