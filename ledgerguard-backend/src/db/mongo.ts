import mongoose, { type Connection } from 'mongoose';

import type { AppConfig } from '../config/env';
import type { Logger } from '../logger';

export interface MongoHandle {
  connection: Connection;
  ping: () => Promise<void>;
  close: () => Promise<void>;
}

/**
 * One pooled connection per process. `autoIndex` is disabled in production:
 * index creation is an explicit, reviewable deploy step (`npm run db:indexes`),
 * not a surprise on a cold start against Atlas.
 */
export async function connectMongo(
  config: AppConfig,
  logger: Logger,
  uri: string = config.mongoUri,
): Promise<MongoHandle> {
  const connection = mongoose.createConnection(uri, {
    dbName: config.mongoDbName,
    appName: `${config.serviceName}-${config.nodeEnv}`,
    maxPoolSize: 20,
    minPoolSize: 2,
    serverSelectionTimeoutMS: 10_000,
    socketTimeoutMS: 45_000,
    retryWrites: true,
    autoIndex: config.nodeEnv !== 'production',
  });

  connection.on('error', (error: Error) => logger.error({ err: error }, 'mongo connection error'));
  connection.on('disconnected', () => logger.warn('mongo disconnected'));
  connection.on('reconnected', () => logger.info('mongo reconnected'));

  await connection.asPromise();

  const db = connection.db;
  if (!db) {
    throw new Error('MongoDB connection established without a database handle');
  }

  await db.admin().ping();
  logger.info({ dbName: config.mongoDbName }, 'mongo connected');

  return {
    connection,
    ping: async () => {
      await db.admin().ping();
    },
    close: async () => {
      await connection.close(false);
    },
  };
}
