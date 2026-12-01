import { createHash } from 'node:crypto';

import { AppError, isDuplicateKeyError } from '../../errors';
import type {
  EncryptedBlob,
  LedgerEntryRecord,
  LedgerEntryType,
  StoredDocument,
} from '../../domain/types';
import type { Models } from '../models';
import { KeyedMutex } from '../../utils/keyed-mutex';
import { requireTenantId, tenantFilter } from './tenant-scope';

/** Pre-image for the very first entry of a tenant's ledger. */
export const GENESIS_HASH = '0'.repeat(64);

const MAX_APPEND_ATTEMPTS = 25;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface AppendLedgerInput {
  tenantId: string;
  type: LedgerEntryType;
  reference: string;
  invoiceId?: string;
  encryptedAmount?: EncryptedBlob;
  createdAt?: Date;
}

export interface LedgerIntegrityResult {
  ok: boolean;
  entries: number;
  reason?: 'sequence_gap' | 'prev_hash_mismatch' | 'hash_mismatch' | 'head_mismatch';
  brokenAtSeq?: number;
}

/**
 * Deterministic digest of one ledger entry. The encrypted commitment is
 * included, so changing *any* stored field is detectable without decrypting it.
 * Array form is used instead of an object so key order can never change the hash.
 */
export function computeEntryHash(input: {
  tenantId: string;
  seq: number;
  type: LedgerEntryType;
  invoiceId?: string;
  reference: string;
  encryptedAmount?: EncryptedBlob;
  prevHash: string;
  createdAt: Date;
}): string {
  const payload = JSON.stringify([
    input.tenantId,
    input.seq,
    input.type,
    input.invoiceId ?? null,
    input.reference,
    input.encryptedAmount?.commitment ?? null,
    input.prevHash,
    input.createdAt.toISOString(),
  ]);
  return createHash('sha256').update(payload).digest('hex');
}

export class LedgerRepository {
  private readonly appendQueue = new KeyedMutex();

  constructor(private readonly models: Models) {}

  /**
   * Append one entry. The head document is advanced with compare-and-set before
   * the entry is inserted, which reserves the sequence number exclusively:
   * concurrent writers retry instead of forking the chain. In-process callers
   * are queued per tenant first, so only cross-instance races hit the retry path.
   */
  async append(input: AppendLedgerInput): Promise<StoredDocument<LedgerEntryRecord>> {
    const tenantId = requireTenantId(input.tenantId);
    return this.appendQueue.run(tenantId, () => this.appendUnlocked(input, tenantId));
  }

  private async appendUnlocked(
    input: AppendLedgerInput,
    tenantId: string,
  ): Promise<StoredDocument<LedgerEntryRecord>> {
    for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt += 1) {
      const head = await this.models.LedgerHead.findOne({ tenantId }).lean<{
        tenantId: string;
        seq: number;
        hash: string;
      }>();

      const prevSeq = head?.seq ?? 0;
      const prevHash = head?.hash ?? GENESIS_HASH;
      const seq = prevSeq + 1;
      const createdAt = input.createdAt ?? new Date();

      const hash = computeEntryHash({
        tenantId,
        seq,
        type: input.type,
        invoiceId: input.invoiceId,
        reference: input.reference,
        encryptedAmount: input.encryptedAmount,
        prevHash,
        createdAt,
      });

      let reserved = false;
      try {
        const headDoc = await this.models.LedgerHead.findOneAndUpdate(
          { tenantId, seq: prevSeq },
          { $set: { seq, hash }, $setOnInsert: { tenantId } },
          { upsert: prevSeq === 0, returnDocument: 'after' },
        );
        reserved = headDoc !== null;
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
        // Another writer created the head first; re-read and retry.
      }

      if (!reserved) {
        // Another instance moved the head between our read and our CAS.
        await sleep(2 + Math.random() * 8);
        continue;
      }

      try {
        const created = await this.models.LedgerEntry.create({
          tenantId,
          seq,
          type: input.type,
          invoiceId: input.invoiceId,
          reference: input.reference,
          encryptedAmount: input.encryptedAmount,
          prevHash,
          hash,
          createdAt,
        });
        return created.toObject() as StoredDocument<LedgerEntryRecord>;
      } catch (error) {
        // Never leave a reserved gap behind: roll the head back if it is ours.
        await this.models.LedgerHead.updateOne(
          { tenantId, seq, hash },
          { $set: { seq: prevSeq, hash: prevHash } },
        ).catch(() => undefined);
        throw error;
      }
    }

    throw new AppError('Ledger append contention, retry the operation', {
      status: 503,
      code: 'ledger_contended',
    });
  }

  async list(
    tenantId: string,
    options: { limit?: number; invoiceId?: string; sinceSeq?: number } = {},
  ): Promise<Array<StoredDocument<LedgerEntryRecord>>> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const filter: Record<string, unknown> = {};
    if (options.invoiceId) filter.invoiceId = options.invoiceId;
    if (typeof options.sinceSeq === 'number') filter.seq = { $gt: options.sinceSeq };

    return this.models.LedgerEntry.find(tenantFilter(tenantId, filter))
      .sort({ seq: 1 })
      .limit(limit)
      .lean<Array<StoredDocument<LedgerEntryRecord>>>();
  }

  /** Independent integrity check: a broken chain is a security incident. */
  async verifyChain(tenantId: string): Promise<LedgerIntegrityResult> {
    const scopedTenant = requireTenantId(tenantId);
    const entries = await this.models.LedgerEntry.find({ tenantId: scopedTenant })
      .sort({ seq: 1 })
      .lean<Array<StoredDocument<LedgerEntryRecord>>>();

    let prevHash = GENESIS_HASH;
    let expectedSeq = 1;

    for (const entry of entries) {
      if (entry.seq !== expectedSeq) {
        return {
          ok: false,
          entries: entries.length,
          reason: 'sequence_gap',
          brokenAtSeq: entry.seq,
        };
      }
      if (entry.prevHash !== prevHash) {
        return {
          ok: false,
          entries: entries.length,
          reason: 'prev_hash_mismatch',
          brokenAtSeq: entry.seq,
        };
      }

      const expectedHash = computeEntryHash({
        tenantId: scopedTenant,
        seq: entry.seq,
        type: entry.type,
        invoiceId: entry.invoiceId,
        reference: entry.reference,
        encryptedAmount: entry.encryptedAmount,
        prevHash: entry.prevHash,
        createdAt: entry.createdAt,
      });

      if (expectedHash !== entry.hash) {
        return {
          ok: false,
          entries: entries.length,
          reason: 'hash_mismatch',
          brokenAtSeq: entry.seq,
        };
      }

      prevHash = entry.hash;
      expectedSeq += 1;
    }

    const head = await this.models.LedgerHead.findOne({ tenantId: scopedTenant }).lean<{
      seq: number;
    }>();
    if ((head?.seq ?? 0) !== entries.length) {
      return {
        ok: false,
        entries: entries.length,
        reason: 'head_mismatch',
        brokenAtSeq: entries.length,
      };
    }

    return { ok: true, entries: entries.length };
  }
}
