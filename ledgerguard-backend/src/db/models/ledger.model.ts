import { Schema } from 'mongoose';

import type { LedgerEntryRecord, LedgerHeadRecord } from '../../domain/types';
import { encryptedBlobSchema } from './shared';

const ledgerEntrySchema = new Schema<LedgerEntryRecord>(
  {
    tenantId: { type: String, required: true, index: true },
    seq: { type: Number, required: true, min: 1 },
    type: {
      type: String,
      enum: ['invoice.issued', 'payment.recorded', 'credit.adjustment'],
      required: true,
    },
    invoiceId: { type: String, required: false, maxlength: 64 },
    reference: { type: String, required: true, trim: true, maxlength: 128 },
    encryptedAmount: { type: encryptedBlobSchema, required: false },
    prevHash: { type: String, required: true, length: 64 },
    hash: { type: String, required: true, length: 64 },
    createdAt: { type: Date, required: true, default: () => new Date() },
  },
  { versionKey: false, collection: 'ledger_entries' },
);

// A ledger is append-only: the unique (tenantId, seq) index is what makes a
// rewritten or reordered entry impossible without breaking the hash chain.
ledgerEntrySchema.index({ tenantId: 1, seq: 1 }, { unique: true });
ledgerEntrySchema.index({ tenantId: 1, invoiceId: 1, seq: 1 });

const ledgerHeadSchema = new Schema<LedgerHeadRecord>(
  {
    tenantId: { type: String, required: true, unique: true },
    seq: { type: Number, required: true, min: 0, default: 0 },
    hash: { type: String, required: true, length: 64 },
  },
  { timestamps: true, versionKey: false, collection: 'ledger_heads' },
);

export const LEDGER_ENTRY_MODEL = 'LedgerEntry';
export const LEDGER_HEAD_MODEL = 'LedgerHead';
export { ledgerEntrySchema, ledgerHeadSchema };
