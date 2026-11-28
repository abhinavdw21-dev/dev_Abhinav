import 'dotenv/config';

import { createHash, randomBytes } from 'node:crypto';

import { loadConfig } from '../src/config/env';
import { connectMongo } from '../src/db/mongo';
import { createModels } from '../src/db/models';
import { createRepositories } from '../src/db/repositories';
import type { BulkUsageEventInput } from '../src/db/repositories/usage-event.repository';
import { isDuplicateKeyError } from '../src/errors';
import { createLogger } from '../src/logger';

/**
 * Idempotent development seed with realistic historical usage data.
 *
 *   npm run seed                          # demo + acme, 90 days each
 *   npm run seed -- --tenant demo         # one tenant
 *   npm run seed -- --days 30 --per-day 4
 *
 * Every document is derived from a deterministic pseudo-random generator seeded
 * by the tenant id, so two runs produce byte-identical timestamps and keys. The
 * unique `{ tenantId, idempotencyKey }` index turns a re-run into a no-op
 * instead of duplicates. Ledger entries are intentionally NOT written here:
 * issue an invoice through the API so the chain is produced by the real path.
 */
const METRICS = [
  { metric: 'api_calls', source: 'api-gateway', base: 4_000 },
  { metric: 'storage_bytes', source: 'storage-meter', base: 9_000_000 },
  { metric: 'compute_seconds', source: 'worker-pool', base: 900 },
] as const;

const DEFAULT_TENANTS = ['demo', 'acme'];

function flag(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

function sealed(label: string) {
  const bytes = (size: number) => randomBytes(size).toString('base64');
  return {
    alg: 'AES-256-GCM' as const,
    ciphertext: bytes(96),
    iv: bytes(12),
    tag: bytes(16),
    keyVersion: 'v1',
    commitment: createHash('sha256').update(label).digest('hex'),
  };
}

/** Small deterministic PRNG (mulberry32) so re-running the seed is stable. */
function seededRandom(seedText: string): () => number {
  let state = createHash('sha256').update(seedText).digest().readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Builds `perDay` events for each of the last `days` days. Occurrences are
 * spread across the day so hourly/daily/monthly aggregations all have shape.
 */
function buildHistoricalEvents(
  tenantId: string,
  days: number,
  perDay: number,
): BulkUsageEventInput[] {
  const random = seededRandom(`ledgerguard-seed:${tenantId}`);
  const events: BulkUsageEventInput[] = [];
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);

  for (let dayOffset = days - 1; dayOffset >= 0; dayOffset -= 1) {
    const dayStart = new Date(today.getTime() - dayOffset * 86_400_000);
    const day = isoDay(dayStart);

    for (let index = 0; index < perDay; index += 1) {
      const metric = METRICS[Math.floor(random() * METRICS.length)];
      const hour = Math.floor((24 / perDay) * index + random() * (24 / perDay));
      const minute = Math.floor(random() * 60);
      const occurredAt = new Date(dayStart.getTime() + hour * 3_600_000 + minute * 60_000);
      const idempotencyKey = `seed:${tenantId}:${day}:${index}`;

      events.push({
        source: metric.source,
        metric: metric.metric,
        idempotencyKey,
        occurredAt,
        // Older data is already rolled up; today's is still being ingested.
        status: dayOffset === 0 ? 'accepted' : 'aggregated',
        encryptedPayload: sealed(idempotencyKey),
      });
    }
  }

  return events;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);
  const mongo = await connectMongo(config, logger);

  const days = Number.parseInt(flag('days', '90'), 10);
  const perDay = Number.parseInt(flag('per-day', '6'), 10);
  const tenantFlag = process.argv.includes('--tenant') ? flag('tenant', '') : '';
  const tenants = tenantFlag ? [tenantFlag] : DEFAULT_TENANTS;

  if (!Number.isFinite(days) || days < 1 || !Number.isFinite(perDay) || perDay < 1) {
    throw new Error('--days and --per-day must be positive integers');
  }

  try {
    const repositories = createRepositories(createModels(mongo.connection));

    for (const tenantId of tenants) {
      if (!(await repositories.tenants.findById(tenantId))) {
        await repositories.tenants.create({
          id: tenantId,
          slug: tenantId,
          name: `${tenantId} (demo)`,
          plan: tenantId === 'demo' ? 'growth' : 'starter',
          keyReference: `kms://${tenantId}`,
        });
        logger.info({ tenantId }, 'tenant created');
      } else {
        logger.info({ tenantId }, 'tenant already exists, reusing');
      }

      const events = buildHistoricalEvents(tenantId, days, perDay);
      const { inserted, duplicates } = await repositories.usageEvents.createMany(tenantId, events);
      logger.info(
        { tenantId, generated: events.length, inserted, duplicates, days, perDay },
        'usage events written',
      );

      // One draft invoice for the previous calendar month, the input to billing.
      const now = new Date();
      const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
      const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const invoiceNumber = `INV-${tenantId.toUpperCase()}-${periodStart.toISOString().slice(0, 7)}`;

      try {
        await repositories.invoices.create({
          tenantId,
          invoiceNumber,
          periodStart,
          periodEnd,
          encryptedTotals: sealed(`invoice:${invoiceNumber}`),
          lineItemCount: METRICS.length,
        });
        logger.info({ tenantId, invoiceNumber }, 'draft invoice created');
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          logger.info({ tenantId, invoiceNumber }, 'draft invoice already present, skipped');
        } else {
          throw error;
        }
      }
    }

    logger.info(
      {
        tenants,
        days,
        next: tenants.map((tenant) => `npm run token -- --tenant ${tenant} --roles admin,writer`),
      },
      'seed complete',
    );
  } finally {
    await mongo.close();
  }
}

main().catch((error: unknown) => {
  console.error('Seed failed:', error);
  process.exit(1);
});
