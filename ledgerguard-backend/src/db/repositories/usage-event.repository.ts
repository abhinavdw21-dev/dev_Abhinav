import type {
  EncryptedBlob,
  StoredDocument,
  UsageEventRecord,
  UsageEventStatus,
} from '../../domain/types';
import type { Models } from '../models';
import { requireTenantId, tenantFilter } from './tenant-scope';

export type UsageGranularity = 'hour' | 'day' | 'month';

/** Mongo `$dateTrunc` unit for each supported granularity. */
const GRANULARITY_UNIT: Record<UsageGranularity, 'hour' | 'day' | 'month'> = {
  hour: 'hour',
  day: 'day',
  month: 'month',
};

export interface AggregateUsageOptions {
  /** Inclusive lower bound. */
  from: Date;
  /** Exclusive upper bound. */
  to: Date;
  granularity: UsageGranularity;
  metric?: string;
}

export interface UsageBucket {
  bucketStart: Date;
  count: number;
  /** Per-metric counts inside this bucket, so one query serves the whole chart. */
  metrics: Record<string, number>;
}

export interface CreateUsageEventInput {
  tenantId: string;
  source: string;
  metric: string;
  idempotencyKey: string;
  encryptedPayload: EncryptedBlob;
  occurredAt: Date;
  requestId?: string;
  status?: UsageEventStatus;
}

/** A batch entry for the seed script: the tenant is supplied once, not per row. */
export type BulkUsageEventInput = Omit<CreateUsageEventInput, 'tenantId'>;

export interface ListUsageEventsOptions {
  limit?: number;
  before?: Date;
  metric?: string;
}

export class UsageEventRepository {
  constructor(private readonly models: Models) {}

  async create(input: CreateUsageEventInput): Promise<StoredDocument<UsageEventRecord>> {
    const created = await this.models.UsageEvent.create({
      tenantId: requireTenantId(input.tenantId),
      source: input.source,
      metric: input.metric,
      idempotencyKey: input.idempotencyKey,
      encryptedPayload: input.encryptedPayload,
      occurredAt: input.occurredAt,
      receivedAt: new Date(),
      status: 'accepted' satisfies UsageEventStatus,
      requestId: input.requestId,
    });
    return created.toObject() as StoredDocument<UsageEventRecord>;
  }

  /**
   * Bulk insert used by the seed script. `ordered: false` keeps the other rows
   * when one key already exists, which is what makes re-running the seed safe.
   */
  async createMany(
    tenantId: string,
    inputs: BulkUsageEventInput[],
  ): Promise<{ inserted: number; duplicates: number }> {
    if (inputs.length === 0) return { inserted: 0, duplicates: 0 };

    const receivedAt = new Date();
    const documents = inputs.map((input) => ({
      tenantId: requireTenantId(tenantId),
      source: input.source,
      metric: input.metric,
      idempotencyKey: input.idempotencyKey,
      encryptedPayload: input.encryptedPayload,
      occurredAt: input.occurredAt,
      receivedAt,
      status: input.status ?? ('accepted' satisfies UsageEventStatus),
      requestId: input.requestId,
    }));

    try {
      const created = await this.models.UsageEvent.insertMany(documents, { ordered: false });
      return { inserted: created.length, duplicates: 0 };
    } catch (error) {
      // A duplicate key is expected on re-seed: the unique index rejects the
      // row and Mongo reports it, but every other row was still written.
      const duplicate = error as {
        code?: number;
        insertedDocs?: unknown[];
        writeErrors?: unknown[];
      };
      if (duplicate.code === 11000 || Array.isArray(duplicate.writeErrors)) {
        const inserted = duplicate.insertedDocs?.length ?? 0;
        return { inserted, duplicates: inputs.length - inserted };
      }
      throw error;
    }
  }

  /**
   * Time-bucketed counts for the analytics dashboard.
   *
   * The `$match` is the tenant + time range, which the compound index
   * `{ tenantId: 1, occurredAt: -1 }` serves directly. `$dateTrunc` then folds
   * timestamps into UTC hour/day/month buckets *inside* MongoDB, so the server
   * never loads raw events just to count them. Aggregation is done in UTC on
   * purpose: billing periods must not shift with the viewer's timezone.
   */
  async aggregate(tenantId: string, options: AggregateUsageOptions): Promise<UsageBucket[]> {
    const filter: Record<string, unknown> = {
      occurredAt: { $gte: options.from, $lt: options.to },
    };
    if (options.metric) filter.metric = options.metric;

    const rows = await this.models.UsageEvent.aggregate<{
      _id: Date;
      count: number;
      metrics: Array<{ metric: string; count: number }>;
    }>([
      { $match: tenantFilter(tenantId, filter) },
      {
        $group: {
          _id: {
            bucket: {
              $dateTrunc: {
                date: '$occurredAt',
                unit: GRANULARITY_UNIT[options.granularity],
                timezone: 'UTC',
              },
            },
            metric: '$metric',
          },
          count: { $sum: 1 },
        },
      },
      {
        $group: {
          _id: '$_id.bucket',
          count: { $sum: '$count' },
          metrics: {
            $push: { metric: '$_id.metric', count: '$count' },
          },
        },
      },
      { $sort: { _id: 1 } },
    ]);

    return rows.map((row) => {
      const metrics: Record<string, number> = {};
      for (const entry of row.metrics) {
        metrics[entry.metric] = entry.count;
      }
      return { bucketStart: row._id, count: row.count, metrics };
    });
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<StoredDocument<UsageEventRecord> | null> {
    return this.models.UsageEvent.findOne(tenantFilter(tenantId, { idempotencyKey })).lean<
      StoredDocument<UsageEventRecord>
    >();
  }

  async findById(
    tenantId: string,
    eventId: string,
  ): Promise<StoredDocument<UsageEventRecord> | null> {
    return this.models.UsageEvent.findOne(tenantFilter(tenantId, { _id: eventId })).lean<
      StoredDocument<UsageEventRecord>
    >();
  }

  async list(
    tenantId: string,
    options: ListUsageEventsOptions = {},
  ): Promise<Array<StoredDocument<UsageEventRecord>>> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const filter: Record<string, unknown> = {};
    if (options.metric) filter.metric = options.metric;
    if (options.before) filter.occurredAt = { $lt: options.before };

    return this.models.UsageEvent.find(tenantFilter(tenantId, filter))
      .sort({ occurredAt: -1, _id: -1 })
      .limit(limit)
      .lean<Array<StoredDocument<UsageEventRecord>>>();
  }

  async countForTenant(tenantId: string): Promise<number> {
    return this.models.UsageEvent.countDocuments(tenantFilter(tenantId));
  }
}
