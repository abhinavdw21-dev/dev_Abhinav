import { Schema } from 'mongoose';

import type { TenantRecord } from '../../domain/types';

const tenantSchema = new Schema<TenantRecord>(
  {
    _id: { type: String, required: true },
    slug: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
      maxlength: 64,
    },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    status: { type: String, enum: ['active', 'suspended'], required: true, default: 'active' },
    plan: {
      type: String,
      enum: ['starter', 'growth', 'enterprise'],
      required: true,
      default: 'starter',
    },
    keyReference: { type: String, required: true, trim: true, maxlength: 128 },
  },
  { timestamps: true, versionKey: false, collection: 'tenants' },
);

// Tenant ids are strings in JWT claims; we never accept an arbitrary ObjectId
// from a client, but the slug is the human-facing unique handle.
tenantSchema.index({ status: 1 });

export const TENANT_MODEL = 'Tenant';
export { tenantSchema };
