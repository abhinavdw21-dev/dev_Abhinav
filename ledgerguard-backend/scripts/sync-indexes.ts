import 'dotenv/config';

import { loadConfig } from '../src/config/env';
import { connectMongo } from '../src/db/mongo';
import { createModels, syncIndexes } from '../src/db/models';
import { createLogger } from '../src/logger';

/**
 * Index creation is a deploy step, not a boot step.
 *
 * Atlas applies index builds in the background on the primary, but a cold start
 * that triggers six models' worth of builds is still a latency spike. Run this
 * once per deploy (CI does it before the new revision receives traffic):
 *
 *   npm run db:indexes
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);
  const mongo = await connectMongo(config, logger);

  try {
    const models = createModels(mongo.connection);
    const synced = await syncIndexes(models);

    for (const [model, indexes] of Object.entries(synced)) {
      logger.info({ model, indexes }, `indexes in sync (${indexes.length})`);
    }

    logger.info('all indexes synchronised');
  } finally {
    await mongo.close();
  }
}

main().catch((error: unknown) => {
  console.error('Index synchronisation failed:', error);
  process.exit(1);
});
