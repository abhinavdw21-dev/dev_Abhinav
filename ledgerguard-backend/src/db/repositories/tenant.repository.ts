import type { StoredTenant, TenantPlan, TenantRecord, TenantStatus } from '../../domain/types';
import type { Models } from '../models';

export interface CreateTenantInput {
  id?: string;
  slug: string;
  name: string;
  plan?: TenantPlan;
  status?: TenantStatus;
  keyReference: string;
}

/**
 * Tenants are the root of the isolation tree and use a string `_id` so a JWT
 * `tenantId` claim maps directly onto storage (no client-side ObjectId lookup).
 */
export class TenantRepository {
  constructor(private readonly models: Models) {}

  async create(input: CreateTenantInput): Promise<StoredTenant> {
    const created = await this.models.Tenant.create({
      ...(input.id ? { _id: input.id } : {}),
      slug: input.slug,
      name: input.name,
      plan: input.plan ?? 'starter',
      status: input.status ?? 'active',
      keyReference: input.keyReference,
    });
    return created.toObject() as StoredTenant;
  }

  async findById(tenantId: string): Promise<StoredTenant | null> {
    if (!tenantId) return null;
    return this.models.Tenant.findById(tenantId).lean<StoredTenant>();
  }

  async findBySlug(slug: string): Promise<StoredTenant | null> {
    return this.models.Tenant.findOne({ slug: slug.toLowerCase() }).lean<StoredTenant>();
  }

  async setStatus(tenantId: string, status: TenantStatus): Promise<boolean> {
    const result = await this.models.Tenant.updateOne({ _id: tenantId }, { $set: { status } });
    return result.modifiedCount > 0;
  }
}

export type { TenantRecord };
