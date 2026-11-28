import { TenantScopeError } from '../../errors';

/**
 * Every read and write goes through this. If a tenant id is ever missing (for
 * example a route registered without auth), we fail closed instead of silently
 * querying across all tenants.
 */
export function requireTenantId(tenantId: string | null | undefined): string {
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    throw new TenantScopeError();
  }
  return tenantId.trim();
}

export function tenantFilter<T extends Record<string, unknown>>(
  tenantId: string | null | undefined,
  filter: T = {} as T,
): T & { tenantId: string } {
  return { ...filter, tenantId: requireTenantId(tenantId) };
}
