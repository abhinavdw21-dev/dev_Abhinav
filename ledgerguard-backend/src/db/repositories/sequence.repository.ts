import type { Models } from '../models';
import { requireTenantId } from './tenant-scope';

/**
 * Per-tenant monotonic counters. MongoDB's `$inc` is atomic on a single
 * document, so 100 API instances can allocate sequence numbers concurrently
 * without a distributed lock.
 */
export class SequenceRepository {
  constructor(private readonly models: Models) {}

  async next(tenantId: string, name: string): Promise<number> {
    const _id = `${requireTenantId(tenantId)}:${name}`;
    const updated = await this.models.Counter.findOneAndUpdate(
      { _id },
      { $inc: { value: 1 } },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    ).lean<{ _id: string; value: number }>();

    if (!updated) {
      throw new Error(`Unable to allocate sequence "${name}" for tenant ${tenantId}`);
    }
    return updated.value;
  }

  async peek(tenantId: string, name: string): Promise<number> {
    const doc = await this.models.Counter.findById(`${requireTenantId(tenantId)}:${name}`).lean<{
      value: number;
    }>();
    return doc?.value ?? 0;
  }
}
