import { Router } from 'express';

import type { Repositories } from '../../db/repositories';
import { AppError } from '../../errors';
import { asyncHandler } from '../async-handler';
import { ledgerEntryDto } from '../dto';
import { requireRole } from '../middleware/auth';
import { ledgerListQuerySchema } from '../schemas';

export function createLedgerRouter(repositories: Repositories): Router {
  const router = Router();

  router.get(
    '/',
    requireRole('reader', 'writer', 'admin'),
    asyncHandler(async (req, res) => {
      if (!req.auth) throw AppError.unauthorized();
      const query = ledgerListQuerySchema.parse(req.query);

      const entries = await repositories.ledger.list(req.auth.tenantId, {
        limit: query.limit,
        invoiceId: query.invoiceId,
        sinceSeq: query.sinceSeq,
      });

      res.json({ data: entries.map(ledgerEntryDto), count: entries.length });
    }),
  );

  /**
   * Integrity endpoint: recomputes the hash chain from stored ciphertext
   * commitments. A failure here means the ledger was modified out of band.
   */
  router.get(
    '/verify',
    requireRole('admin'),
    asyncHandler(async (req, res) => {
      if (!req.auth) throw AppError.unauthorized();
      const result = await repositories.ledger.verifyChain(req.auth.tenantId);
      res.status(result.ok ? 200 : 409).json({
        data: { ...result, verifiedAt: new Date().toISOString() },
      });
    }),
  );

  return router;
}
