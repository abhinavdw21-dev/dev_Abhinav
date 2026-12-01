import 'dotenv/config';

import { loadConfig } from '../src/config/env';
import { connectMongo } from '../src/db/mongo';
import { createModels } from '../src/db/models';
import { createRepositories } from '../src/db/repositories';
import { createLogger } from '../src/logger';

/**
 * Walks a tenant's hash chain and reports the first break.
 *
 *   npm run ledger:verify                 # every tenant
 *   npm run ledger:verify -- demo         # one tenant
 *
 * Exit code 1 means at least one chain is broken, so CI and cron can alert.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);
  const mongo = await connectMongo(config, logger);
  const requested = process.argv.slice(2).filter((value) => !value.startsWith('--'));

  try {
    const models = createModels(mongo.connection);
    const repositories = createRepositories(models);

    let tenantIds = requested;

    if (tenantIds.length === 0) {
      const tenants = await models.Tenant.find().select({ _id: 1 }).lean<Array<{ _id: string }>>();
      tenantIds = tenants.map((tenant) => tenant._id);
    }

    if (tenantIds.length === 0) {
      logger.warn('no tenants found, nothing to verify');
      return;
    }

    let broken = 0;

    for (const tenantId of tenantIds) {
      const result = await repositories.ledger.verifyChain(tenantId);

      if (result.ok) {
        logger.info({ tenantId, entries: result.entries }, 'ledger chain intact');
      } else {
        broken += 1;
        logger.error(
          {
            tenantId,
            entries: result.entries,
            reason: result.reason,
            brokenAtSeq: result.brokenAtSeq,
          },
          'LEDGER CHAIN BROKEN',
        );
      }
    }

    if (broken > 0) {
      logger.error({ broken, checked: tenantIds.length }, 'ledger verification failed');
      process.exitCode = 1;
    } else {
      logger.info({ checked: tenantIds.length }, 'all ledger chains intact');
    }
  } finally {
    await mongo.close();
  }
}

main().catch((error: unknown) => {
  console.error('Ledger verification failed to run:', error);
  process.exit(1);
});
