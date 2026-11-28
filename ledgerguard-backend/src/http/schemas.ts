import { z } from 'zod';

/** Ciphertext envelope exactly as produced by the client-side crypto module. */
export const encryptedBlobSchema = z.object({
  alg: z.string().min(1).max(32),
  ciphertext: z.string().min(1).max(50_000),
  iv: z.string().min(1).max(256),
  tag: z.string().min(1).max(256),
  keyVersion: z.string().min(1).max(64),
  commitment: z.string().min(16).max(128),
});

const isoDate = z
  .string()
  .min(1)
  .refine((value) => !Number.isNaN(Date.parse(value)), 'Must be an ISO-8601 timestamp')
  .transform((value) => new Date(value));

export const usageEventBodySchema = z.object({
  source: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9._:-]+$/, 'Only letters, numbers, dot, colon, underscore and dash'),
  metric: z.string().min(1).max(120),
  idempotencyKey: z.string().min(1).max(200),
  occurredAt: isoDate,
  encryptedPayload: encryptedBlobSchema,
});

export const usageListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  metric: z.string().min(1).max(120).optional(),
  before: isoDate.optional(),
});

/**
 * Aggregation window. `from` is inclusive and `to` is exclusive, so adjacent
 * windows never double count the boundary event.
 */
export const usageAggregateQuerySchema = z
  .object({
    from: isoDate,
    to: isoDate,
    granularity: z.enum(['hour', 'day', 'month']).default('day'),
    metric: z.string().min(1).max(120).optional(),
  })
  .refine((query) => query.to > query.from, {
    message: 'to must be after from',
    path: ['to'],
  })
  .refine((query) => query.to.getTime() - query.from.getTime() <= 400 * 24 * 60 * 60 * 1_000, {
    message: 'Window must be 400 days or less',
    path: ['from'],
  });

export const invoiceCreateBodySchema = z
  .object({
    invoiceNumber: z.string().min(1).max(64).optional(),
    periodStart: isoDate,
    periodEnd: isoDate,
    encryptedTotals: encryptedBlobSchema,
    lineItemCount: z.number().int().min(0).max(1_000_000).optional(),
  })
  .refine((body) => body.periodEnd > body.periodStart, {
    message: 'periodEnd must be after periodStart',
    path: ['periodEnd'],
  });

export const invoiceListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  status: z.enum(['draft', 'issued', 'paid', 'void']).optional(),
});

export const replayQuerySchema = z.object({
  sinceSeq: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const ledgerListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  invoiceId: z.string().min(1).max(64).optional(),
  sinceSeq: z.coerce.number().int().min(0).optional(),
});
