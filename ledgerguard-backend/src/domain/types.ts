import type { Types } from 'mongoose';

/** The only shapes that leave the data layer. Nothing here is decrypted. */
export interface EncryptedBlob {
  alg: string;
  ciphertext: string;
  iv: string;
  tag: string;
  keyVersion: string;
  /** Hash commitment so the server can detect tampering without the key. */
  commitment: string;
}

export type TenantStatus = 'active' | 'suspended';
export type TenantPlan = 'starter' | 'growth' | 'enterprise';
export type InvoiceStatus = 'draft' | 'issued' | 'paid' | 'void';
export type UsageEventStatus = 'accepted' | 'aggregated' | 'rejected';
export type LedgerEntryType = 'invoice.issued' | 'payment.recorded' | 'credit.adjustment';

export interface TenantRecord {
  /** Tenants are keyed by a stable string id so JWT claims map 1:1 to storage. */
  _id?: string;
  slug: string;
  name: string;
  status: TenantStatus;
  plan: TenantPlan;
  /** Opaque reference to the tenant's client-side key; the key never reaches us. */
  keyReference: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface UsageEventRecord {
  tenantId: string;
  source: string;
  metric: string;
  idempotencyKey: string;
  encryptedPayload: EncryptedBlob;
  occurredAt: Date;
  receivedAt: Date;
  status: UsageEventStatus;
  requestId?: string;
}

export interface InvoiceRecord {
  tenantId: string;
  invoiceNumber: string;
  periodStart: Date;
  periodEnd: Date;
  status: InvoiceStatus;
  encryptedTotals: EncryptedBlob;
  lineItemCount: number;
  version: number;
  issuedAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface LedgerEntryRecord {
  tenantId: string;
  seq: number;
  type: LedgerEntryType;
  invoiceId?: string;
  reference: string;
  encryptedAmount?: EncryptedBlob;
  prevHash: string;
  hash: string;
  createdAt: Date;
}

export interface LedgerHeadRecord {
  tenantId: string;
  seq: number;
  hash: string;
  updatedAt?: Date;
}

export interface RealtimeEventRecord {
  tenantId: string;
  seq: number;
  type: string;
  topic: string;
  /** Tenant-scoped rooms this event is fanned out to (replayed on retry). */
  rooms: string[];
  payload: Record<string, unknown>;
  createdAt: Date;
  dispatchedAt?: Date | null;
  expiresAt: Date;
}

export interface CounterRecord {
  _id: string;
  value: number;
}

export type StoredDocument<T> = T & { _id: Types.ObjectId };
export type StoredTenant = TenantRecord & { _id: string };
