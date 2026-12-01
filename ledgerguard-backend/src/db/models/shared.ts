import { Schema } from 'mongoose';

import type { EncryptedBlob } from '../../domain/types';

/**
 * Shared ciphertext envelope. The server validates the *shape* only: it never
 * has the key, so it can neither read nor recompute these values.
 */
export const encryptedBlobSchema = new Schema<EncryptedBlob>(
  {
    alg: { type: String, required: true, trim: true, maxlength: 32 },
    ciphertext: { type: String, required: true },
    iv: { type: String, required: true },
    tag: { type: String, required: true },
    keyVersion: { type: String, required: true, trim: true, maxlength: 64 },
    commitment: { type: String, required: true, trim: true, maxlength: 128 },
  },
  { _id: false },
);
