import { Schema } from 'mongoose';

import type { InvoiceRecord } from '../../domain/types';
import { encryptedBlobSchema } from './shared';

const invoiceSchema = new Schema<InvoiceRecord>(
  {
    tenantId: { type: String, required: true, index: true },
    invoiceNumber: { type: String, required: true, trim: true, maxlength: 64 },
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
    status: {
      type: String,
      enum: ['draft', 'issued', 'paid', 'void'],
      required: true,
      default: 'draft',
    },
    encryptedTotals: { type: encryptedBlobSchema, required: true },
    lineItemCount: { type: Number, required: true, min: 0, default: 0 },
    version: { type: Number, required: true, min: 1, default: 1 },
    issuedAt: { type: Date, required: false },
  },
  { timestamps: true, versionKey: false, collection: 'invoices' },
);

// Invoice numbers are unique per tenant, never globally: two tenants may both
// have "INV-0001". One billing period can only be invoiced once.
invoiceSchema.index({ tenantId: 1, invoiceNumber: 1 }, { unique: true });
invoiceSchema.index({ tenantId: 1, periodStart: 1, periodEnd: 1 }, { unique: true });
invoiceSchema.index({ tenantId: 1, status: 1, createdAt: -1 });

export const INVOICE_MODEL = 'Invoice';
export { invoiceSchema };
