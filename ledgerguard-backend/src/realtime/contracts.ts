import type { RealtimeEventRecord, StoredDocument } from '../domain/types';

/** Socket.io channel names. Kept in one place so client and server cannot drift. */
export const SOCKET_EVENTS = {
  ready: 'realtime:ready',
  subscribe: 'realtime:subscribe',
  synced: 'realtime:synced',
  event: 'realtime:event',
  error: 'realtime:error',
  ping: 'realtime:ping',
  pong: 'realtime:pong',
  invoiceSubscribe: 'invoice:subscribe',
  invoiceSubscribed: 'invoice:subscribed',
  invoiceUnsubscribe: 'invoice:unsubscribe',
  invoiceUnsubscribed: 'invoice:unsubscribed',
} as const;

/** Business event types carried inside `realtime:event`. */
export const REALTIME_EVENT_TYPES = {
  usageReceived: 'usage.received',
  invoiceIssued: 'invoice.issued',
  ledgerAppended: 'ledger.appended',
  tenantPlanChanged: 'tenant.plan.changed',
} as const;

export type RealtimeEventType = (typeof REALTIME_EVENT_TYPES)[keyof typeof REALTIME_EVENT_TYPES];

export interface RealtimeEnvelope<T extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  tenantId: string;
  seq: number;
  type: string;
  createdAt: string;
  payload: T;
}

export function tenantRoom(tenantId: string): string {
  return `tenant:${encodeURIComponent(tenantId)}`;
}

export function userRoom(tenantId: string, userId: string): string {
  return `tenant:${encodeURIComponent(tenantId)}:user:${encodeURIComponent(userId)}`;
}

export function invoiceRoom(tenantId: string, invoiceId: string): string {
  return `tenant:${encodeURIComponent(tenantId)}:invoice:${encodeURIComponent(invoiceId)}`;
}

export function toEnvelope(doc: StoredDocument<RealtimeEventRecord>): RealtimeEnvelope {
  return {
    id: String(doc._id),
    tenantId: doc.tenantId,
    seq: doc.seq,
    type: doc.type,
    createdAt: doc.createdAt.toISOString(),
    payload: (doc.payload ?? {}) as Record<string, unknown>,
  };
}
