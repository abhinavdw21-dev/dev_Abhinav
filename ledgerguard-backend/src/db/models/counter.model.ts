import { Schema } from 'mongoose';

import type { CounterRecord } from '../../domain/types';

/**
 * Atomic per-tenant sequence source. `_id` is `${tenantId}:${name}` and `$inc`
 * gives every writer a gap-free, strictly increasing number without locks.
 */
const counterSchema = new Schema<CounterRecord>(
  {
    _id: { type: String, required: true },
    value: { type: Number, required: true, default: 0, min: 0 },
  },
  { versionKey: false, collection: 'counters' },
);

export const COUNTER_MODEL = 'Counter';
export { counterSchema };
