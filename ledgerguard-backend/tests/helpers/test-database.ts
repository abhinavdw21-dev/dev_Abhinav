import { randomUUID } from 'node:crypto';

import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { type Connection } from 'mongoose';

import type { MongoHandle } from '../../src/db/mongo';
import { createModels, type Models } from '../../src/db/models';
import { createRepositories, type Repositories } from '../../src/db/repositories';

let serverPromise: Promise<MongoMemoryServer> | null = null;

/** One mongod per test worker process; each test file gets its own database. */
async function getServer(): Promise<MongoMemoryServer> {
  if (!serverPromise) {
    serverPromise = MongoMemoryServer.create({ instance: { dbName: 'ledgerguard_test' } });
  }
  return serverPromise;
}

export interface TestDatabase {
  /** Base URI of the shared mongod, for spawning scripts in tests. */
  uri: string;
  connection: Connection;
  mongo: MongoHandle;
  models: Models;
  repositories: Repositories;
  close: () => Promise<void>;
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const server = await getServer();
  const connection = mongoose.createConnection(server.getUri(), {
    dbName: `ledgerguard_test_${randomUUID().slice(0, 8)}`,
    autoIndex: true,
  });

  connection.on('error', () => undefined);
  await connection.asPromise();

  // Wait for the unique indexes that the correctness guarantees depend on.
  const models = createModels(connection);
  await Promise.all([
    models.UsageEvent.syncIndexes(),
    models.Invoice.syncIndexes(),
    models.LedgerEntry.syncIndexes(),
    models.LedgerHead.syncIndexes(),
    models.RealtimeEvent.syncIndexes(),
    models.Tenant.syncIndexes(),
  ]);

  const db = connection.db;
  if (!db) throw new Error('test mongo connection has no db handle');

  const mongo: MongoHandle = {
    connection,
    ping: async () => {
      await db.admin().ping();
    },
    close: async () => {
      await connection.dropDatabase();
      await connection.close(false);
    },
  };

  return {
    uri: server.getUri(),
    connection,
    mongo,
    models,
    repositories: createRepositories(models),
    close: async () => {
      await mongo.close();
    },
  };
}

export async function stopSharedMongoServer(): Promise<void> {
  if (!serverPromise) return;
  const server = await serverPromise;
  serverPromise = null;
  await server.stop();
}
