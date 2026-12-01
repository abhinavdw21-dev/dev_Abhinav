import type { Repositories } from '../db/repositories';
import type { StoredTenant } from '../domain/types';
import { AppError } from '../errors';

/**
 * A valid token for a suspended tenant is not enough: every mutation checks the
 * tenant's current status in the database so suspension takes effect at once.
 */
export async function assertActiveTenant(
  repositories: Repositories,
  tenantId: string,
): Promise<StoredTenant> {
  const tenant = await repositories.tenants.findById(tenantId);
  if (!tenant) {
    throw AppError.forbidden('Tenant not found or not accessible');
  }
  if (tenant.status !== 'active') {
    throw AppError.forbidden('Tenant is suspended');
  }
  return tenant;
}
