import { Schema } from 'mongoose';

import type { UsageEventRecord } from '../../domain/types';
import { encryptedBlobSchema } from './shared';

const usageEventSchema = new Schema<UsageEventRecord>(
  {
    tenantId: { type: String, required: true, index: true },
    source: { type: String, required: true, trim: true, maxlength: 64 },
    metric: { type: String, required: true, trim: true, maxlength: 120 },
    idempotencyKey: { type: String, required: true, trim: true, maxlength: 200 },
    encryptedPayload: { type: encryptedBlobSchema, required: true },
    occurredAt: { type: Date, required: true },
    receivedAt: { type: Date, required: true, default: () => new Date() },
    status: {
      type: String,
      enum: ['accepted', 'aggregated', 'rejected'],
      required: true,
      default: 'accepted',
    },
    requestId: { type: String, required: false, maxlength: 128 },
  },
  { timestamps: false, versionKey: false, collection: 'usage_events' },
);

/**
 * The unique compound index is the real idempotency guarantee: two concurrent
 * retries of the same client event can never both be stored, even if the Redis
 * fast-path cache was cold.
 */
usageEventSchema.index({ tenantId: 1, idempotencyKey: 1 }, { unique: true });
usageEventSchema.index({ tenantId: 1, occurredAt: -1 });
usageEventSchema.index({ tenantId: 1, metric: 1, occurredAt: -1 });
usageEventSchema.index({ tenantId: 1, status: 1, occurredAt: -1 });
/**
 * Analytics index: `$match` on tenant + occurredAt range, then `$group` by
 * metric. Every field the aggregation needs is in the index, so MongoDB can
 * answer it without fetching documents (a covered plan).
 */
usageEventSchema.index({ tenantId: 1, occurredAt: 1, metric: 1 });

export const USAGE_EVENT_MODEL = 'UsageEvent';
export { usageEventSchema };
