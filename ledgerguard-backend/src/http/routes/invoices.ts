import { Router } from 'express';

import type { Repositories } from '../../db/repositories';
import { AppError } from '../../errors';
import type { InvoiceService } from '../../services/invoice.service';
import { asyncHandler } from '../async-handler';
import { invoiceDto, ledgerEntryDto } from '../dto';
import { requireRole } from '../middleware/auth';
import { invoiceCreateBodySchema, invoiceListQuerySchema } from '../schemas';

interface InvoiceRouterDependencies {
  service: InvoiceService;
  repositories: Repositories;
}

export function createInvoiceRouter(deps: InvoiceRouterDependencies): Router {
  const router = Router();

  router.post(
    '/',
    requireRole('writer', 'admin'),
    asyncHandler(async (req, res) => {
      if (!req.auth) throw AppError.unauthorized();
      const body = invoiceCreateBodySchema.parse(req.body);

      const invoice = await deps.service.create({
        tenantId: req.auth.tenantId,
        invoiceNumber: body.invoiceNumber,
        periodStart: body.periodStart,
        periodEnd: body.periodEnd,
        encryptedTotals: body.encryptedTotals,
        lineItemCount: body.lineItemCount,
      });

      res.status(201).json({ data: invoiceDto(invoice) });
    }),
  );

  router.get(
    '/',
    requireRole('reader', 'writer', 'admin'),
    asyncHandler(async (req, res) => {
      if (!req.auth) throw AppError.unauthorized();
      const query = invoiceListQuerySchema.parse(req.query);

      const invoices = await deps.repositories.invoices.list(req.auth.tenantId, {
        limit: query.limit,
        status: query.status,
      });

      res.json({ data: invoices.map(invoiceDto), count: invoices.length });
    }),
  );

  router.get(
    '/:id',
    requireRole('reader', 'writer', 'admin'),
    asyncHandler(async (req, res) => {
      if (!req.auth) throw AppError.unauthorized();
      const invoice = await deps.repositories.invoices.findById(req.auth.tenantId, req.params.id);
      if (!invoice) throw AppError.notFound('Invoice not found');
      res.json({ data: invoiceDto(invoice) });
    }),
  );

  /** Draft -> issued, appends to the ledger, publishes `invoice.issued`. */
  router.post(
    '/:id/issue',
    requireRole('admin', 'writer'),
    asyncHandler(async (req, res) => {
      if (!req.auth) throw AppError.unauthorized();
      const result = await deps.service.issue(req.auth.tenantId, req.params.id);

      res.json({
        data: {
          invoice: invoiceDto(result.invoice),
          ledgerEntry: ledgerEntryDto(result.ledgerEntry),
          realtime: result.realtimeEvent,
        },
      });
    }),
  );

  return router;
}
