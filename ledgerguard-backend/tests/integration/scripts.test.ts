import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTestDatabase, type TestDatabase } from '../helpers/test-database';

/**
 * Operational scripts are the ones that run against production data, so they
 * get the same treatment as the API: executed for real against MongoDB.
 */
const execFileAsync = promisify(execFile);
const DB_NAME = `ledgerguard_scripts_${Date.now()}`;
const SCRIPT_ENV = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'info',
  MONGO_DB_NAME: DB_NAME,
  REDIS_URL: 'redis://127.0.0.1:6379',
  JWT_SECRET: 'test-secret-value-that-is-at-least-32-characters-long',
  JWT_ISSUER: 'ledgerguard',
  JWT_AUDIENCE: 'ledgerguard-api',
  REALTIME_REDIS_ADAPTER: 'false',
};

let db: TestDatabase;

async function runScript(
  script: string,
  args: string[] = [],
  env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(process.execPath, ['--import', 'tsx', script, ...args], {
    cwd: process.cwd(),
    timeout: 60_000,
    env: { ...process.env, ...SCRIPT_ENV, MONGO_URI: db.uri, ...env },
  });
  return { stdout: result.stdout, stderr: result.stderr };
}

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.close();
});

describe('npm run db:indexes', () => {
  it('synchronises every model and exits cleanly', async () => {
    const { stdout } = await runScript('scripts/sync-indexes.ts');
    expect(stdout).toContain('all indexes synchronised');
    expect(stdout).toContain('Tenant');
  });
});

describe('npm run seed', () => {
  it('creates a tenant, a history of usage events and a draft invoice', async () => {
    const { stdout } = await runScript('scripts/seed.ts', [
      '--tenant',
      'script-demo',
      '--days',
      '2',
      '--per-day',
      '3',
    ]);

    expect(stdout).toContain('tenant created');
    expect(stdout).toContain('usage events written');
    // 2 days x 3 events per day, all inserted on the first run.
    expect(stdout).toContain('"generated":6');
    expect(stdout).toContain('"inserted":6');
    expect(stdout).toContain('draft invoice created');
    expect(stdout).toContain('seed complete');
  });

  it('is idempotent when re-run', async () => {
    const { stdout } = await runScript('scripts/seed.ts', [
      '--tenant',
      'script-demo',
      '--days',
      '2',
      '--per-day',
      '3',
    ]);

    expect(stdout).toContain('already exists, reusing');
    // The unique index rejects every previously written key, nothing duplicates.
    expect(stdout).toContain('"duplicates":6');
    expect(stdout).toContain('already present, skipped');
  });
});

describe('npm run ledger:verify', () => {
  it('reports an intact (empty) chain for the seeded tenant', async () => {
    const { stdout } = await runScript('scripts/verify-ledger.ts', ['script-demo']);
    expect(stdout).toContain('all ledger chains intact');
  });

  it('exits 1 when a chain has been tampered with', async () => {
    const client = db.connection.getClient();
    const raw = client.db(DB_NAME);

    // A forged entry that cannot hash-link to genesis.
    await raw.collection('ledger_entries').insertOne({
      tenantId: 'tamper-script',
      seq: 1,
      type: 'invoice.issued',
      reference: 'FORGED',
      prevHash: '0'.repeat(64),
      hash: 'f'.repeat(64),
      createdAt: new Date(),
    });

    await expect(runScript('scripts/verify-ledger.ts', ['tamper-script'])).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining('LEDGER CHAIN BROKEN'),
    });
  });
});

describe('npm run token', () => {
  it('prints a usable JWT on stdout and diagnostics on stderr', async () => {
    const { stdout, stderr } = await runScript('scripts/dev-token.ts', [
      '--tenant',
      'script-demo',
      '--user',
      'alice',
      '--roles',
      'admin,writer',
    ]);

    const token = stdout.trim();
    expect(token.split('.')).toHaveLength(3);
    expect(stderr).toContain('tenant=script-demo');
    expect(stderr).toContain('roles=admin,writer');
  });

  it('rejects an unknown role', async () => {
    await expect(
      runScript('scripts/dev-token.ts', ['--roles', 'admin,superuser']),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Unknown role') });
  });
});
