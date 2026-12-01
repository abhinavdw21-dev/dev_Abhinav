import type { Server as HttpServer } from 'node:http';

import { createAdapter } from '@socket.io/redis-adapter';
import { Types } from 'mongoose';
import { Server, type Socket } from 'socket.io';
import { z } from 'zod';

import type { AuthClaims } from '../auth/tokens';
import { verifyAccessToken } from '../auth/tokens';
import type { AppConfig } from '../config/env';
import type { RedisHandle } from '../db/redis';
import type { Repositories } from '../db/repositories';
import { AppError } from '../errors';
import type { Logger } from '../logger';
import type { Metrics } from '../metrics';
import {
  invoiceRoom,
  SOCKET_EVENTS,
  tenantRoom,
  toEnvelope,
  userRoom,
  type RealtimeEnvelope,
} from './contracts';
import type { PresenceTracker } from './presence';
import type { RealtimePublisher } from './publisher';
import { TokenBucket } from './rate-limit';

interface SocketData {
  auth: AuthClaims;
  logger: Logger;
}

type Ack = (response: unknown) => void;

interface ClientToServerEvents {
  [SOCKET_EVENTS.subscribe]: (payload: unknown, ack?: Ack) => void;
  [SOCKET_EVENTS.invoiceSubscribe]: (payload: unknown, ack?: Ack) => void;
  [SOCKET_EVENTS.invoiceUnsubscribe]: (payload: unknown, ack?: Ack) => void;
  [SOCKET_EVENTS.ping]: (payload?: unknown, ack?: Ack) => void;
}

interface ServerToClientEvents {
  [SOCKET_EVENTS.ready]: (payload: Record<string, unknown>) => void;
  [SOCKET_EVENTS.synced]: (payload: Record<string, unknown>) => void;
  [SOCKET_EVENTS.event]: (payload: RealtimeEnvelope) => void;
  [SOCKET_EVENTS.error]: (payload: { code: string; message: string }) => void;
  [SOCKET_EVENTS.pong]: (payload: { serverTime: string }) => void;
  [SOCKET_EVENTS.invoiceSubscribed]: (payload: { invoiceId: string }) => void;
  [SOCKET_EVENTS.invoiceUnsubscribed]: (payload: { invoiceId: string }) => void;
}

const subscribeSchema = z.object({
  lastEventSeq: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
});

const invoiceSubscribeSchema = z.object({
  invoiceId: z.string().min(1).max(64),
});

export interface RealtimeServerDependencies {
  config: AppConfig;
  logger: Logger;
  metrics: Metrics;
  repositories: Repositories;
  redis: RedisHandle;
  publisher: RealtimePublisher;
  presence: PresenceTracker;
}

type RealtimeSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;

export interface RealtimeServerHandle {
  io: Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
  publisher: RealtimePublisher;
  presence: PresenceTracker;
  close: () => Promise<void>;
}

function extractToken(socket: {
  handshake: { auth?: unknown; headers: Record<string, string | string[] | undefined> };
}): string {
  const authPayload = socket.handshake.auth;
  if (authPayload && typeof authPayload === 'object') {
    const token = (authPayload as { token?: unknown }).token;
    if (typeof token === 'string' && token.length > 0) return token;
  }

  const header = socket.handshake.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    return header.slice('Bearer '.length).trim();
  }

  throw AppError.unauthorized();
}

function parseInvoiceRoomPayload(bucket: TokenBucket, raw: unknown, ack?: Ack): string | null {
  if (!bucket.take()) {
    ack?.({ ok: false, error: 'rate_limited' });
    return null;
  }

  const parsed = invoiceSubscribeSchema.safeParse(raw);
  if (!parsed.success || !Types.ObjectId.isValid(parsed.data.invoiceId)) {
    ack?.({ ok: false, error: 'invalid_payload' });
    return null;
  }

  return parsed.data.invoiceId;
}

export function createRealtimeServer(
  httpServer: HttpServer,
  deps: RealtimeServerDependencies,
): RealtimeServerHandle {
  const { config, logger, metrics, repositories, redis, publisher, presence } = deps;

  const io = new Server<
    ClientToServerEvents,
    ServerToClientEvents,
    Record<string, never>,
    SocketData
  >(httpServer, {
    path: config.socketPath,
    serveClient: false,
    cors: { origin: config.corsOrigins, credentials: true },
    maxHttpBufferSize: config.usageEventMaxBytes,
    pingInterval: 25_000,
    pingTimeout: 20_000,
    connectTimeout: 15_000,
  });

  // Redis pub/sub lets any instance reach sockets connected to another instance.
  if (config.realtimeRedisAdapter) {
    io.adapter(createAdapter(redis.publisher, redis.subscriber));
    logger.info('socket.io redis adapter enabled');
  }

  publisher.attach({
    emitToRoom: (room, event, envelope) => {
      io.to(room).emit(event as typeof SOCKET_EVENTS.event, envelope);
    },
  });

  io.use((socket, next) => {
    try {
      const claims = verifyAccessToken(extractToken(socket), config);
      socket.data.auth = claims;
      socket.data.logger = logger.child({
        requestId: `ws_${socket.id}`,
        tenantId: claims.tenantId,
        userId: claims.sub,
      });
      next();
    } catch {
      metrics.realtimeConnectionsRejected.inc({ reason: 'unauthorized' });
      next(new Error('unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    void handleConnection(socket);
  });

  async function handleConnection(socket: RealtimeSocket): Promise<void> {
    const claims = socket.data.auth;
    const log = socket.data.logger;
    const presenceEntry = { socketId: socket.id, userId: claims.sub };
    const bucket = new TokenBucket(30, 10);

    const reserved = await presence.register(claims.tenantId, presenceEntry);
    if (!reserved.allowed) {
      metrics.realtimeConnectionsRejected.inc({ reason: 'tenant_connection_limit' });
      socket.emit(SOCKET_EVENTS.error, {
        code: 'connection_limit_reached',
        message: 'Too many concurrent realtime connections for this tenant',
      });
      socket.disconnect(true);
      return;
    }

    await socket.join(tenantRoom(claims.tenantId));
    await socket.join(userRoom(claims.tenantId, claims.sub));
    metrics.realtimeConnections.inc();

    log.info({ socketId: socket.id }, 'realtime client connected');

    try {
      const lastEventSeq = await repositories.realtimeEvents.latestSeq(claims.tenantId);
      socket.emit(SOCKET_EVENTS.ready, {
        tenantId: claims.tenantId,
        userId: claims.sub,
        lastEventSeq,
        serverTime: new Date().toISOString(),
      });
    } catch (error) {
      log.error({ err: error }, 'failed to send realtime:ready');
    }

    socket.on(SOCKET_EVENTS.subscribe, (raw, ack) => {
      void (async () => {
        if (!bucket.take()) {
          socket.emit(SOCKET_EVENTS.error, {
            code: 'rate_limited',
            message: 'Too many subscription requests',
          });
          ack?.({ ok: false, error: 'rate_limited' });
          return;
        }

        const parsed = subscribeSchema.safeParse(raw ?? {});
        if (!parsed.success) {
          socket.emit(SOCKET_EVENTS.error, {
            code: 'invalid_payload',
            message: 'lastEventSeq must be a non-negative integer',
          });
          ack?.({ ok: false, error: 'invalid_payload' });
          return;
        }

        try {
          const docs = await repositories.realtimeEvents.listAfter(
            claims.tenantId,
            parsed.data.lastEventSeq,
            config.realtimeReplayLimit,
          );

          for (const doc of docs) {
            socket.emit(SOCKET_EVENTS.event, toEnvelope(doc));
          }

          const lastEventSeq = docs.at(-1)?.seq ?? parsed.data.lastEventSeq;
          const response = { ok: true, replayed: docs.length, lastEventSeq };
          socket.emit(SOCKET_EVENTS.synced, response);
          ack?.(response);
        } catch (error) {
          log.error({ err: error }, 'realtime replay failed');
          ack?.({ ok: false, error: 'replay_failed' });
        }
      })();
    });

    socket.on(SOCKET_EVENTS.invoiceSubscribe, (raw, ack) => {
      void (async () => {
        const invoiceId = parseInvoiceRoomPayload(bucket, raw, ack);
        if (!invoiceId) return;

        // Scoped lookup: a subscriber can only join an invoice room that
        // belongs to their own tenant, even though the room name is guessable.
        const invoice = await repositories.invoices.findById(claims.tenantId, invoiceId);

        if (!invoice) {
          ack?.({ ok: false, error: 'not_found' });
          return;
        }

        await socket.join(invoiceRoom(claims.tenantId, String(invoice._id)));
        socket.emit(SOCKET_EVENTS.invoiceSubscribed, { invoiceId: String(invoice._id) });
        ack?.({ ok: true });
      })();
    });

    socket.on(SOCKET_EVENTS.invoiceUnsubscribe, (raw, ack) => {
      void (async () => {
        const invoiceId = parseInvoiceRoomPayload(bucket, raw, ack);
        if (!invoiceId) return;

        await socket.leave(invoiceRoom(claims.tenantId, invoiceId));
        socket.emit(SOCKET_EVENTS.invoiceUnsubscribed, { invoiceId });
        ack?.({ ok: true });
      })();
    });

    socket.on(SOCKET_EVENTS.ping, (_payload, ack) => {
      if (!bucket.take()) {
        ack?.({ ok: false, error: 'rate_limited' });
        return;
      }
      const serverTime = new Date().toISOString();
      socket.emit(SOCKET_EVENTS.pong, { serverTime });
      ack?.({ ok: true, serverTime });
      void presence.heartbeat(claims.tenantId, presenceEntry);
    });

    socket.on('disconnect', (reason) => {
      metrics.realtimeConnections.dec();
      void presence.unregister(claims.tenantId, presenceEntry);
      log.info({ socketId: socket.id, reason }, 'realtime client disconnected');
    });
  }

  return {
    io,
    publisher,
    presence,
    close: async () => {
      await io.close();
    },
  };
}
