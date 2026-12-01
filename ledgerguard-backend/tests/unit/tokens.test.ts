import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';

import { signAccessToken, verifyAccessToken } from '../../src/auth/tokens';
import { testConfig } from '../helpers/test-config';

const config = testConfig();
const claims = { sub: 'user-42', tenantId: 'tenant-a', roles: ['writer'] as const };

describe('access tokens', () => {
  it('round-trips verified claims', () => {
    const token = signAccessToken({ ...claims, roles: [...claims.roles] }, config);
    const verified = verifyAccessToken(token, config);

    expect(verified).toEqual({ sub: 'user-42', tenantId: 'tenant-a', roles: ['writer'] });
  });

  it('rejects a token signed with another secret', () => {
    const token = jwt.sign({ tenantId: 'tenant-a', roles: ['admin'] }, 'x'.repeat(40), {
      subject: 'attacker',
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      algorithm: 'HS256',
    });

    expect(() => verifyAccessToken(token, config)).toThrow(/Invalid or expired/);
  });

  it('rejects an expired token', () => {
    const token = signAccessToken({ ...claims, roles: [...claims.roles] }, config, {
      expiresIn: -10,
    });
    expect(() => verifyAccessToken(token, config)).toThrow(/Invalid or expired/);
  });

  it('rejects a token without a tenant claim', () => {
    const token = jwt.sign({ roles: ['admin'] }, config.jwtSecret, {
      subject: 'user-1',
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      algorithm: 'HS256',
    });

    expect(() => verifyAccessToken(token, config)).toThrow(/Invalid or expired/);
  });

  it('ignores an unknown role escalation attempt', () => {
    const token = jwt.sign(
      { tenantId: 'tenant-a', roles: ['admin', 'superuser'] },
      config.jwtSecret,
      {
        subject: 'user-1',
        issuer: config.jwtIssuer,
        audience: config.jwtAudience,
        algorithm: 'HS256',
      },
    );

    expect(() => verifyAccessToken(token, config)).toThrow(/Invalid or expired/);
  });
});
