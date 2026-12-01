import type { RealtimeEventRecord, StoredDocument } from '../../domain/types';
import type { Models } from '../models';
import { requireTenantId, tenantFilter } from './tenant-scope';

export interface CreateRealtimeEventInput {
  tenantId: string;
  seq: number;
  type: string;
  topic: string;
  rooms: string[];
  payload: Record<string, unknown>;
  expiresAt: Date;
}

export class RealtimeEventRepository {
  constructor(private readonly models: Models) {}

  async create(input: CreateRealtimeEventInput): Promise<StoredDocument<RealtimeEventRecord>> {
    const created = await this.models.RealtimeEvent.create({
      tenantId: requireTenantId(input.tenantId),
      seq: input.seq,
      type: input.type,
      topic: input.topic,
      rooms: input.rooms,
      payload: input.payload,
      createdAt: new Date(),
      dispatchedAt: null,
      expiresAt: input.expiresAt,
    });
    return created.toObject() as StoredDocument<RealtimeEventRecord>;
  }

  async listAfter(
    tenantId: string,
    afterSeq: number,
    limit: number,
  ): Promise<Array<StoredDocument<RealtimeEventRecord>>> {
    return this.models.RealtimeEvent.find(
      tenantFilter(tenantId, { seq: { $gt: Math.max(0, Math.floor(afterSeq)) } }),
    )
      .sort({ seq: 1 })
      .limit(Math.min(Math.max(limit, 1), 1_000))
      .lean<Array<StoredDocument<RealtimeEventRecord>>>();
  }

  async latestSeq(tenantId: string): Promise<number> {
    const last = await this.models.RealtimeEvent.findOne({ tenantId: requireTenantId(tenantId) })
      .sort({ seq: -1 })
      .lean<{ seq: number }>();
    return last?.seq ?? 0;
  }

  /** Outbox read: events that were persisted but never acknowledged by Socket.io. */
  async pending(limit = 100): Promise<Array<StoredDocument<RealtimeEventRecord>>> {
    return this.models.RealtimeEvent.find({ dispatchedAt: null })
      .sort({ createdAt: 1 })
      .limit(limit)
      .lean<Array<StoredDocument<RealtimeEventRecord>>>();
  }

  async markDispatched(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.models.RealtimeEvent.updateMany(
      { _id: { $in: ids } },
      { $set: { dispatchedAt: new Date() } },
    );
  }

  async countForTenant(tenantId: string): Promise<number> {
    return this.models.RealtimeEvent.countDocuments(tenantFilter(tenantId));
  }
}
