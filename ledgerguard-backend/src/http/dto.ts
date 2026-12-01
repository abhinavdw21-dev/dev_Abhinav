import type {
  InvoiceRecord,
  LedgerEntryRecord,
  StoredDocument,
  UsageEventRecord,
} from '../domain/types';
import type { UsageBucket } from '../db/repositories/usage-event.repository';

/**
 * Explicit response shapes. `tenantId` is echoed for client convenience; nothing
 * that the server does not own (internals, `__v`) leaks out.
 */
export function usageEventDto(doc: StoredDocument<UsageEventRecord>) {
  return {
    id: String(doc._id),
    tenantId: doc.tenantId,
    source: doc.source,
    metric: doc.metric,
    idempotencyKey: doc.idempotencyKey,
    status: doc.status,
    occurredAt: doc.occurredAt.toISOString(),
    receivedAt: doc.receivedAt.toISOString(),
    encryptedPayload: doc.encryptedPayload,
  };
}

export function usageBucketDto(bucket: UsageBucket) {
  return {
    bucketStart: bucket.bucketStart.toISOString(),
    count: bucket.count,
    metrics: bucket.metrics,
  };
}

export function invoiceDto(doc: StoredDocument<InvoiceRecord>) {
  return {
    id: String(doc._id),
    tenantId: doc.tenantId,
    invoiceNumber: doc.invoiceNumber,
    status: doc.status,
    periodStart: doc.periodStart.toISOString(),
    periodEnd: doc.periodEnd.toISOString(),
    lineItemCount: doc.lineItemCount,
    version: doc.version,
    encryptedTotals: doc.encryptedTotals,
    issuedAt: doc.issuedAt?.toISOString() ?? null,
    createdAt: doc.createdAt?.toISOString() ?? null,
    updatedAt: doc.updatedAt?.toISOString() ?? null,
  };
}

export function ledgerEntryDto(doc: StoredDocument<LedgerEntryRecord>) {
  return {
    id: String(doc._id),
    tenantId: doc.tenantId,
    seq: doc.seq,
    type: doc.type,
    invoiceId: doc.invoiceId ?? null,
    reference: doc.reference,
    encryptedAmount: doc.encryptedAmount ?? null,
    prevHash: doc.prevHash,
    hash: doc.hash,
    createdAt: doc.createdAt.toISOString(),
  };
}
