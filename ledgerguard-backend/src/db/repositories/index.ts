import type { Models } from '../models';
import { InvoiceRepository } from './invoice.repository';
import { LedgerRepository } from './ledger.repository';
import { RealtimeEventRepository } from './realtime-event.repository';
import { SequenceRepository } from './sequence.repository';
import { TenantRepository } from './tenant.repository';
import { UsageEventRepository } from './usage-event.repository';

export interface Repositories {
  tenants: TenantRepository;
  usageEvents: UsageEventRepository;
  invoices: InvoiceRepository;
  ledger: LedgerRepository;
  realtimeEvents: RealtimeEventRepository;
  sequences: SequenceRepository;
}

export function createRepositories(models: Models): Repositories {
  return {
    tenants: new TenantRepository(models),
    usageEvents: new UsageEventRepository(models),
    invoices: new InvoiceRepository(models),
    ledger: new LedgerRepository(models),
    realtimeEvents: new RealtimeEventRepository(models),
    sequences: new SequenceRepository(models),
  };
}
