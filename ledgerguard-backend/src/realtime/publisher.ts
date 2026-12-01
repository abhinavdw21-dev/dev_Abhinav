import type { AppConfig } from '../config/env';
import type { RealtimeEventRepository } from '../db/repositories/realtime-event.repository';
import type { SequenceRepository } from '../db/repositories/sequence.repository';
import { requireTenantId } from '../db/repositories/tenant-scope';
import type { RealtimeEventRecord, StoredDocument } from '../domain/types';
import { AppError } from '../errors';
import type { Logger } from '../logger';
import type { Metrics } from '../metrics';
import { SOCKET_EVENTS, tenantRoom, toEnvelope, type RealtimeEnvelope } from './contracts';
import { assertNoPlaintextPayload, assertPayloadSize } from './payload-guard';

export interface RealtimeEmitter {
  emitToRoom(room: string, event: string, envelope: RealtimeEnvelope): void;
}

export interface PublishInput {
  tenantId: string;
  type: string;
  payload: Record<string, unknown>;
  /** Extra tenant-scoped rooms (e.g. a single invoice). Never another tenant's. */
  rooms?: string[];
}

interface PublisherDependencies {
  config: AppConfig;
  events: RealtimeEventRepository;
  sequences: SequenceRepository;
  logger: Logger;
  metrics: Metrics;
}

/**
 * Writes an event to the durable log, then fans it out. If no Socket.io server
 * is attached yet (or the emit fails) the row stays `dispatchedAt: null` and the
 * dispatcher retries it, so a notification is never silently lost.
 */
export class RealtimePublisher {
  private emitter: RealtimeEmitter | null = null;

  constructor(private readonly deps: PublisherDependencies) {}

  attach(emitter: RealtimeEmitter): void {
    this.emitter = emitter;
  }

  async publish(input: PublishInput): Promise<RealtimeEnvelope> {
    const { config, events, sequences, metrics, logger } = this.deps;
    const tenantId = requireTenantId(input.tenantId);

    assertNoPlaintextPayload(input.payload);
    assertPayloadSize(input.payload, config.usageEventMaxBytes);

    const ownRoom = tenantRoom(tenantId);
    const rooms = Array.from(new Set([ownRoom, ...(input.rooms ?? [])]));

    for (const room of rooms) {
      if (!room.startsWith(`tenant:${encodeURIComponent(tenantId)}`)) {
        throw AppError.forbidden('Realtime rooms must stay inside the current tenant');
      }
    }

    const seq = await sequences.next(tenantId, 'realtime');
    const expiresAt = new Date(Date.now() + config.realtimeRetentionDays * 24 * 60 * 60 * 1_000);

    const doc = await events.create({
      tenantId,
      seq,
      type: input.type,
      topic: ownRoom,
      rooms,
      payload: input.payload,
      expiresAt,
    });

    metrics.realtimeEventsPublished.inc({ type: input.type });

    if (this.emitter) {
      try {
        this.emitDoc(doc);
        await events.markDispatched([String(doc._id)]);
      } catch (error) {
        logger.warn(
          { err: error, tenantId, seq, type: input.type },
          'immediate realtime emit failed, leaving event for dispatcher',
        );
      }
    }

    return toEnvelope(doc);
  }

  /**
   * Deliver events that were persisted but not acknowledged yet.
   * Returns the number attempted; failures stay pending.
   */
  async deliverPending(): Promise<number> {
    const { events, metrics, logger } = this.deps;
    const pending = await events.pending(100);

    if (pending.length === 0) {
      metrics.realtimeDispatchLagSeconds.set(0);
      return 0;
    }

    const oldest = pending[0]?.createdAt ?? new Date();
    metrics.realtimeDispatchLagSeconds.set(Math.max(0, (Date.now() - oldest.getTime()) / 1_000));

    if (!this.emitter) return 0;

    const delivered: string[] = [];
    for (const doc of pending) {
      try {
        this.emitDoc(doc);
        delivered.push(String(doc._id));
      } catch (error) {
        logger.warn({ err: error, eventId: String(doc._id) }, 'realtime dispatch failed');
      }
    }

    await events.markDispatched(delivered);
    return delivered.length;
  }

  private emitDoc(doc: StoredDocument<RealtimeEventRecord>): void {
    if (!this.emitter) return;
    const envelope = toEnvelope(doc);
    const rooms = doc.rooms.length > 0 ? doc.rooms : [doc.topic];
    for (const room of rooms) {
      this.emitter.emitToRoom(room, SOCKET_EVENTS.event, envelope);
    }
  }
}
