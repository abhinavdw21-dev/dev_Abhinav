import type { AppConfig } from '../config/env';
import type { IdempotencyStore } from '../db/idempotency';
import type { Repositories } from '../db/repositories';
import type { EncryptedBlob, StoredDocument, UsageEventRecord } from '../domain/types';
import { AppError, isDuplicateKeyError } from '../errors';
import type { Logger } from '../logger';
import type { Metrics } from '../metrics';
import { REALTIME_EVENT_TYPES } from '../realtime/contracts';
import type { RealtimePublisher } from '../realtime/publisher';
import { assertActiveTenant } from './tenant-guard';

export interface IngestUsageEventInput {
  tenantId: string;
  requestId: string;
  source: string;
  metric: string;
  idempotencyKey: string;
  occurredAt: Date;
  encryptedPayload: EncryptedBlob;
}

export interface IngestUsageEventResult {
  created: boolean;
  event: StoredDocument<UsageEventRecord>;
}

interface UsageServiceDependencies {
  config: AppConfig;
  repositories: Repositories;
  idempotency: IdempotencyStore;
  publisher: RealtimePublisher;
  metrics: Metrics;
  logger: Logger;
}

export class UsageService {
  constructor(private readonly deps: UsageServiceDependencies) {}

  /**
   * Idempotent ingestion:
   *   1. Redis fast path rejects obvious retries cheaply.
   *   2. The unique Mongo index is the real guarantee for concurrent retries.
   * Either path returns the original event instead of creating a second one.
   */
  async ingest(input: IngestUsageEventInput): Promise<IngestUsageEventResult> {
    const { repositories, idempotency, metrics } = this.deps;
    const tenantId = input.tenantId;

    await assertActiveTenant(repositories, tenantId);

    const existing = await repositories.usageEvents.findByIdempotencyKey(
      tenantId,
      input.idempotencyKey,
    );
    if (existing) {
      metrics.usageEventDuplicates.inc({ tenant: tenantId });
      return { created: false, event: existing };
    }

    const claimed = await idempotency.claim(tenantId, input.idempotencyKey);
    if (!claimed) {
      const inFlight = await repositories.usageEvents.findByIdempotencyKey(
        tenantId,
        input.idempotencyKey,
      );
      if (inFlight) {
        metrics.usageEventDuplicates.inc({ tenant: tenantId });
        return { created: false, event: inFlight };
      }
      throw AppError.conflict('A request with this idempotency key is already being processed');
    }

    let event: StoredDocument<UsageEventRecord>;
    try {
      event = await repositories.usageEvents.create({
        tenantId,
        source: input.source,
        metric: input.metric,
        idempotencyKey: input.idempotencyKey,
        encryptedPayload: input.encryptedPayload,
        occurredAt: input.occurredAt,
        requestId: input.requestId,
      });
    } catch (error) {
      await idempotency.release(tenantId, input.idempotencyKey);

      if (isDuplicateKeyError(error)) {
        const duplicate = await repositories.usageEvents.findByIdempotencyKey(
          tenantId,
          input.idempotencyKey,
        );
        if (duplicate) {
          metrics.usageEventDuplicates.inc({ tenant: tenantId });
          return { created: false, event: duplicate };
        }
      }
      throw error;
    }

    metrics.usageEventsIngested.inc({ tenant: tenantId });

    // Realtime is a projection of the durable write. A failure here must not
    // reject the customer's data, so it is logged and swallowed.
    try {
      await this.deps.publisher.publish({
        tenantId,
        type: REALTIME_EVENT_TYPES.usageReceived,
        payload: {
          usageEventId: String(event._id),
          metric: event.metric,
          source: event.source,
          occurredAt: event.occurredAt.toISOString(),
          status: event.status,
        },
      });
    } catch (error) {
      this.deps.logger.error(
        { err: error, tenantId, usageEventId: String(event._id) },
        'failed to publish usage.received realtime event',
      );
    }

    return { created: true, event };
  }
}
