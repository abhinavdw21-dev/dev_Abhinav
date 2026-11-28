import jwt, { type JwtPayload, type SignOptions } from 'jsonwebtoken';
import { z } from 'zod';

import type { AppConfig } from '../config/env';
import { AppError } from '../errors';

export const ROLES = ['admin', 'writer', 'reader'] as const;
export type Role = (typeof ROLES)[number];

export interface AuthClaims {
  /** User id (`sub`). */
  sub: string;
  /** Tenant the user belongs to. Every query is scoped by this value. */
  tenantId: string;
  roles: Role[];
}

const claimsSchema = z.object({
  sub: z.string().min(1),
  tenantId: z.string().min(1),
  roles: z.array(z.enum(ROLES)).default([]),
});

/**
 * Tokens are issued by the auth service (owned by another teammate) and
 * verified here. HS256 is used for the project; switching to RS256/JWKS only
 * changes this file.
 */
export function signAccessToken(
  claims: AuthClaims,
  config: AppConfig,
  options: { expiresIn?: string | number } = {},
): string {
  return jwt.sign({ tenantId: claims.tenantId, roles: claims.roles }, config.jwtSecret, {
    subject: claims.sub,
    issuer: config.jwtIssuer,
    audience: config.jwtAudience,
    algorithm: 'HS256',
    expiresIn: (options.expiresIn ?? '1h') as SignOptions['expiresIn'],
  });
}

export function verifyAccessToken(token: string, config: AppConfig): AuthClaims {
  try {
    const decoded = jwt.verify(token, config.jwtSecret, {
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      algorithms: ['HS256'],
    });

    if (typeof decoded === 'string') {
      throw new Error('Unexpected token payload');
    }

    const parsed = claimsSchema.safeParse({
      sub: decoded.sub,
      tenantId: (decoded as JwtPayload).tenantId,
      roles: (decoded as JwtPayload).roles ?? [],
    });

    if (!parsed.success) {
      throw new Error('Token is missing required claims');
    }

    return parsed.data;
  } catch {
    // Never leak the underlying reason (expired vs bad signature) to callers.
    throw AppError.unauthorized('Invalid or expired access token');
  }
}
