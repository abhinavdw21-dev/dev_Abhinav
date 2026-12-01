import 'dotenv/config';

import { ROLES, signAccessToken, type Role } from '../src/auth/tokens';
import { loadConfig } from '../src/config/env';

/**
 * Mints a local access token signed with JWT_SECRET.
 *
 *   npm run token
 *   npm run token -- --tenant acme --user alice --roles admin,writer --expires 12h
 *
 * The token is printed to stdout (nothing else is), so it can be piped:
 *   TOKEN=$(npm run --silent token)
 */
function flag(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

function main(): void {
  const config = loadConfig();

  const tenantId = flag('tenant', 'demo').trim();
  const sub = flag('user', 'dev-user').trim();
  const expiresIn = flag('expires', '12h');
  const requestedRoles = flag('roles', 'admin,writer,reader')
    .split(',')
    .map((role) => role.trim())
    .filter(Boolean);

  const invalid = requestedRoles.filter((role) => !ROLES.includes(role as Role));
  if (invalid.length > 0) {
    console.error(`Unknown role(s): ${invalid.join(', ')}. Allowed: ${ROLES.join(', ')}`);
    process.exit(1);
  }

  if (!tenantId) {
    console.error('tenantId must not be empty');
    process.exit(1);
  }

  const token = signAccessToken({ sub, tenantId, roles: requestedRoles as Role[] }, config, {
    expiresIn,
  });

  // Diagnostics go to stderr so `stdout` stays a clean token for piping.
  console.error(
    `token for tenant=${tenantId} user=${sub} roles=${requestedRoles.join(',')} expiresIn=${expiresIn}`,
  );
  process.stdout.write(`${token}\n`);
}

main();
