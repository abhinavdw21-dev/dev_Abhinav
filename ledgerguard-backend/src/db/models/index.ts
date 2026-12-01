import type { Connection, Model, Schema } from 'mongoose';

import type {
  CounterRecord,
  InvoiceRecord,
  LedgerEntryRecord,
  LedgerHeadRecord,
  RealtimeEventRecord,
  TenantRecord,
  UsageEventRecord,
} from '../../domain/types';
import { mongoTracingPlugin } from '../../observability/mongo-tracing';
import { COUNTER_MODEL, counterSchema } from './counter.model';
import { INVOICE_MODEL, invoiceSchema } from './invoice.model';
import {
  LEDGER_ENTRY_MODEL,
  LEDGER_HEAD_MODEL,
  ledgerEntrySchema,
  ledgerHeadSchema,
} from './ledger.model';
import { REALTIME_EVENT_MODEL, realtimeEventSchema } from './realtime-event.model';
import { TENANT_MODEL, tenantSchema } from './tenant.model';
import { USAGE_EVENT_MODEL, usageEventSchema } from './usage-event.model';

export interface Models {
  Tenant: Model<TenantRecord>;
  UsageEvent: Model<UsageEventRecord>;
  Invoice: Model<InvoiceRecord>;
  LedgerEntry: Model<LedgerEntryRecord>;
  LedgerHead: Model<LedgerHeadRecord>;
  RealtimeEvent: Model<RealtimeEventRecord>;
  Counter: Model<CounterRecord>;
}

/** Safe for hot reload / repeated calls on the same connection. */
function getOrCreateModel<T>(connection: Connection, name: string, schema: Schema<T>): Model<T> {
  const existing = connection.models[name] as Model<T> | undefined;
  if (existing) return existing;

  // Schemas are module singletons; applying the plugin twice would double-log.
  if (!instrumented.has(schema)) {
    schema.plugin(mongoTracingPlugin);
    instrumented.add(schema);
  }

  return connection.model<T>(name, schema);
}

const instrumented = new WeakSet<Schema>();

export function createModels(connection: Connection): Models {
  return {
    Tenant: getOrCreateModel(connection, TENANT_MODEL, tenantSchema),
    UsageEvent: getOrCreateModel(connection, USAGE_EVENT_MODEL, usageEventSchema),
    Invoice: getOrCreateModel(connection, INVOICE_MODEL, invoiceSchema),
    LedgerEntry: getOrCreateModel(connection, LEDGER_ENTRY_MODEL, ledgerEntrySchema),
    LedgerHead: getOrCreateModel(connection, LEDGER_HEAD_MODEL, ledgerHeadSchema),
    RealtimeEvent: getOrCreateModel(connection, REALTIME_EVENT_MODEL, realtimeEventSchema),
    Counter: getOrCreateModel(connection, COUNTER_MODEL, counterSchema),
  };
}

/** Used by `npm run db:indexes`; production never relies on autoIndex. */
export async function syncIndexes(models: Models): Promise<Record<string, string[]>> {
  const result: Record<string, string[]> = {};
  for (const [name, model] of Object.entries(models)) {
    result[name] = await (model as Model<unknown>).syncIndexes();
  }
  return result;
}
