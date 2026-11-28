import { Types } from 'mongoose';

import type {
  EncryptedBlob,
  InvoiceRecord,
  InvoiceStatus,
  StoredDocument,
} from '../../domain/types';
import type { Models } from '../models';
import { requireTenantId, tenantFilter } from './tenant-scope';

export interface CreateInvoiceInput {
  tenantId: string;
  invoiceNumber: string;
  periodStart: Date;
  periodEnd: Date;
  encryptedTotals: EncryptedBlob;
  lineItemCount?: number;
}

export class InvoiceRepository {
  constructor(private readonly models: Models) {}

  async create(input: CreateInvoiceInput): Promise<StoredDocument<InvoiceRecord>> {
    const created = await this.models.Invoice.create({
      tenantId: requireTenantId(input.tenantId),
      invoiceNumber: input.invoiceNumber,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      status: 'draft' satisfies InvoiceStatus,
      encryptedTotals: input.encryptedTotals,
      lineItemCount: input.lineItemCount ?? 0,
      version: 1,
    });
    return created.toObject() as StoredDocument<InvoiceRecord>;
  }

  async findById(
    tenantId: string,
    invoiceId: string,
  ): Promise<StoredDocument<InvoiceRecord> | null> {
    // A malformed id from a client is a 404 for this tenant, not a 500.
    if (!Types.ObjectId.isValid(invoiceId)) return null;
    return this.models.Invoice.findOne(tenantFilter(tenantId, { _id: invoiceId })).lean<
      StoredDocument<InvoiceRecord>
    >();
  }

  async list(
    tenantId: string,
    options: { limit?: number; status?: InvoiceStatus } = {},
  ): Promise<Array<StoredDocument<InvoiceRecord>>> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const filter: Record<string, unknown> = {};
    if (options.status) filter.status = options.status;

    return this.models.Invoice.find(tenantFilter(tenantId, filter))
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean<Array<StoredDocument<InvoiceRecord>>>();
  }

  /**
   * Compare-and-set transition so two concurrent `issue` calls cannot both
   * produce a ledger entry: only the request that observes `draft` wins.
   */
  async transitionStatus(
    tenantId: string,
    invoiceId: string,
    from: InvoiceStatus,
    to: InvoiceStatus,
    extra: { encryptedTotals?: EncryptedBlob } = {},
  ): Promise<StoredDocument<InvoiceRecord> | null> {
    if (!Types.ObjectId.isValid(invoiceId)) return null;

    const set: Record<string, unknown> = {
      status: to,
      ...(to === 'issued' ? { issuedAt: new Date() } : {}),
      ...(extra.encryptedTotals ? { encryptedTotals: extra.encryptedTotals } : {}),
    };

    return this.models.Invoice.findOneAndUpdate(
      tenantFilter(tenantId, { _id: invoiceId, status: from }),
      { $set: set, $inc: { version: 1 } },
      { returnDocument: 'after' },
    ).lean<StoredDocument<InvoiceRecord>>();
  }

  /**
   * Compensation for a failed post-transition step. Only touches invoices that
   * are still `issued`, and clears `issuedAt` so the record looks exactly like
   * it did before the attempt: no partial state survives a failed issue.
   */
  async revertToDraft(
    tenantId: string,
    invoiceId: string,
  ): Promise<StoredDocument<InvoiceRecord> | null> {
    if (!Types.ObjectId.isValid(invoiceId)) return null;

    return this.models.Invoice.findOneAndUpdate(
      tenantFilter(tenantId, { _id: invoiceId, status: 'issued' }),
      { $set: { status: 'draft' }, $unset: { issuedAt: 1 }, $inc: { version: 1 } },
      { returnDocument: 'after' },
    ).lean<StoredDocument<InvoiceRecord>>();
  }

  async nextInvoiceNumber(tenantId: string): Promise<string> {
    const count = await this.models.Invoice.countDocuments(tenantFilter(tenantId));
    return `INV-${String(count + 1).padStart(5, '0')}`;
  }
}
