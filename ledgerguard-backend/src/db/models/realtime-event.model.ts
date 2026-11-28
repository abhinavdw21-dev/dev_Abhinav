import { Schema } from 'mongoose';

import type { RealtimeEventRecord } from '../../domain/types';

/**
 * Durable realtime log. Socket.io delivery is best-effort, so every event is
 * written here first; clients that miss it reconnect with `lastEventSeq` and
 * replay from this collection. Redis is only the fan-out transport.
 */
const realtimeEventSchema = new Schema<RealtimeEventRecord>(
  {
    tenantId: { type: String, required: true, index: true },
    seq: { type: Number, required: true, min: 1 },
    type: { type: String, required: true, trim: true, maxlength: 64 },
    topic: { type: String, required: true, trim: true, maxlength: 128 },
    rooms: { type: [String], required: true, default: [] },
    payload: { type: Schema.Types.Mixed, required: true },
    createdAt: { type: Date, required: true, default: () => new Date() },
    dispatchedAt: { type: Date, required: false, default: null },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false, collection: 'realtime_events' },
);

realtimeEventSchema.index({ tenantId: 1, seq: 1 }, { unique: true });
realtimeEventSchema.index({ dispatchedAt: 1, createdAt: 1 });
// MongoDB TTL monitor removes replayed history after REALTIME_RETENTION_DAYS.
realtimeEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const REALTIME_EVENT_MODEL = 'RealtimeEvent';
export { realtimeEventSchema };
