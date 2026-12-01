import type { AppConfig } from '../config/env';
import type { Repositories } from '../db/repositories';
import type {
  EncryptedBlob,
  InvoiceRecord,
  LedgerEntryRecord,
  StoredDocument,
} from '../domain/types';
import { AppError } from '../errors';
import type { Logger } from '../logger';
import type { Metrics } from '../metrics';
import { invoiceRoom, REALTIME_EVENT_TYPES, type RealtimeEnvelope } from '../realtime/contracts';
import type { RealtimePublisher } from '../realtime/publisher';
import { assertActiveTenant } from './tenant-guard';

export interface CreateInvoiceInput {
  tenantId: string;
  invoiceNumber?: string;
  periodStart: Date;
  periodEnd: Date;
  encryptedTotals: EncryptedBlob;
  lineItemCount?: number;
}

export interface IssueInvoiceResult {
  invoice: StoredDocument<InvoiceRecord>;
  ledgerEntry: StoredDocument<LedgerEntryRecord>;
  realtimeEvent: RealtimeEnvelope | null;
}

interface InvoiceServiceDependencies {
  config: AppConfig;
  repositories: Repositories;
  publisher: RealtimePublisher;
  metrics: Metrics;
  logger: Logger;
}

export class InvoiceService {
  constructor(private readonly deps: InvoiceServiceDependencies) {}

  async create(input: CreateInvoiceInput): Promise<StoredDocument<InvoiceRecord>> {
    const { repositories } = this.deps;
    await assertActiveTenant(repositories, input.tenantId);

    if (input.periodEnd <= input.periodStart) {
      throw AppError.badRequest('periodEnd must be after periodStart');
    }

    const invoiceNumber =
      input.invoiceNumber ?? (await repositories.invoices.nextInvoiceNumber(input.tenantId));

    return repositories.invoices.create({
      tenantId: input.tenantId,
      invoiceNumber,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      encryptedTotals: input.encryptedTotals,
      lineItemCount: input.lineItemCount,
    });
  }

  /**
   * Issuing an invoice is the only place that writes to the ledger for now.
   * The status transition is compare-and-set, so a retried or concurrent issue
   * cannot double-append: the loser sees the invoice already issued.
   */
  async issue(tenantId: string, invoiceId: string): Promise<IssueInvoiceResult> {
    const { repositories, publisher, metrics, logger } = this.deps;
    await assertActiveTenant(repositories, tenantId);

    const invoice = await repositories.invoices.transitionStatus(
      tenantId,
      invoiceId,
      'draft',
      'issued',
    );

    if (!invoice) {
      const existing = await repositories.invoices.findById(tenantId, invoiceId);
      if (!existing) throw AppError.notFound('Invoice not found');
      throw AppError.conflict(`Invoice cannot be issued from status "${existing.status}"`, {
        status: existing.status,
      });
    }

    // The status flip and the ledger append are two writes. If the append
    // fails we must not leave an issued invoice without a ledger entry, so the
    // status change is compensated (saga-style rollback) before the error is
    // surfaced. Nothing was published to realtime yet, so no client saw it.
    let ledgerEntry: StoredDocument<LedgerEntryRecord>;
    try {
      ledgerEntry = await repositories.ledger.append({
        tenantId,
        type: 'invoice.issued',
        invoiceId: String(invoice._id),
        reference: invoice.invoiceNumber,
        encryptedAmount: invoice.encryptedTotals,
        createdAt: invoice.issuedAt ?? new Date(),
      });
    } catch (error) {
      logger.error(
        { err: error, tenantId, invoiceId: String(invoice._id) },
        'ledger append failed; rolling the invoice back to draft',
      );

      try {
        await repositories.invoices.revertToDraft(tenantId, String(invoice._id));
      } catch (compensationError) {
        // If the rollback itself fails, keep the original failure as the cause
        // and make the inconsistency loud for on-call.
        logger.fatal(
          { err: compensationError, tenantId, invoiceId: String(invoice._id) },
          'invoice rollback failed; manual reconciliation required',
        );
      }

      throw error;
    }

    metrics.ledgerAppends.inc({ type: 'invoice.issued' });

    let realtimeEvent: RealtimeEnvelope | null = null;
    try {
      realtimeEvent = await publisher.publish({
        tenantId,
        type: REALTIME_EVENT_TYPES.invoiceIssued,
        rooms: [invoiceRoom(tenantId, String(invoice._id))],
        payload: {
          invoiceId: String(invoice._id),
          invoiceNumber: invoice.invoiceNumber,
          periodStart: invoice.periodStart.toISOString(),
          periodEnd: invoice.periodEnd.toISOString(),
          status: invoice.status,
          ledgerSeq: ledgerEntry.seq,
          commitment: invoice.encryptedTotals.commitment,
        },
      });
    } catch (error) {
      logger.error(
        { err: error, tenantId, invoiceId },
        'failed to publish invoice.issued realtime event',
      );
    }

    return { invoice, ledgerEntry, realtimeEvent };
  }
}
