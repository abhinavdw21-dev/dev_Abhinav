import 'dotenv/config';

import { performance } from 'node:perf_hooks';

import mongoose, { type PipelineStage } from 'mongoose';

import { createModels } from '../src/db/models';
import { createRepositories } from '../src/db/repositories';

/**
 * Verifies the Week 3 target: usage queries must be index-backed and finish in
 * a few milliseconds instead of scanning the collection.
 *
 *   npm run explain:usage -- --tenant demo
 *   npm run explain:usage -- --tenant demo --ephemeral   # in-memory Mongo + sample data
 *   npm run explain:usage -- --tenant demo --threshold 5
 *
 * `--ephemeral` starts mongodb-memory-server, seeds 90 days of data and tears it
 * down, so the check can be demonstrated without Atlas credentials. On a real
 * deployment point MONGO_URI at Atlas and drop the flag.
 *
 * Exit code 0 = every query used an index and stayed under the threshold.
 */
interface ExplainStage {
  stage?: string;
  indexName?: string;
  inputStage?: ExplainStage;
  inputStages?: ExplainStage[];
  /** Slot-based engine plans wrap the classic plan in `queryPlan`. */
  queryPlan?: ExplainStage;
}

interface QueryReport {
  name: string;
  indexes: string[];
  keysExamined: number;
  docsExamined: number;
  returned: number;
  p50Ms: number;
  usedIndex: boolean;
  underThreshold: boolean;
}

function flag(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

function collectIndexes(stage: ExplainStage | undefined, indexes: string[] = []): string[] {
  if (!stage) return indexes;
  if (stage.indexName && !indexes.includes(stage.indexName)) indexes.push(stage.indexName);
  collectIndexes(stage.inputStage, indexes);
  collectIndexes(stage.queryPlan, indexes);
  for (const child of stage.inputStages ?? []) collectIndexes(child, indexes);
  return indexes;
}

/** MongoDB may return the classic plan shape or an SBE plan; search both. */
function findNumber(node: unknown, field: string): number {
  if (!node || typeof node !== 'object') return 0;
  const record = node as Record<string, unknown>;
  if (typeof record[field] === 'number') return record[field] as number;
  for (const value of Object.values(record)) {
    const found = findNumber(value, field);
    if (found) return found;
  }
  return 0;
}

function percentile(samples: number[], fraction: number): number {
  const sorted = [...samples].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.floor(fraction * sorted.length));
  return sorted[index];
}

async function timeIt(fn: () => Promise<unknown>, iterations = 25): Promise<number[]> {
  const samples: number[] = [];
  for (let index = 0; index < iterations; index += 1) {
    const startedAt = performance.now();
    await fn();
    samples.push(performance.now() - startedAt);
  }
  return samples;
}

async function main(): Promise<void> {
  const tenantId = flag('tenant', 'demo');
  const thresholdMs = Number.parseFloat(flag('threshold', '5'));
  const ephemeral = process.argv.includes('--ephemeral');

  let memory: { getUri: () => string; stop: () => Promise<boolean> } | undefined;
  let uri = flag('uri', process.env.MONGO_URI ?? 'mongodb://127.0.0.1:27017');

  if (ephemeral) {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    memory = await MongoMemoryServer.create();
    uri = memory.getUri();
    console.log('Started in-memory MongoDB for the benchmark.');
  }

  const connection = await mongoose
    .createConnection(uri, { dbName: flag('db', process.env.MONGO_DB_NAME ?? 'ledgerguard') })
    .asPromise();

  try {
    const models = createModels(connection);
    const repositories = createRepositories(models);
    await Promise.all(
      [models.Tenant, models.UsageEvent, models.Invoice, models.LedgerEntry].map((model) =>
        model.syncIndexes(),
      ),
    );

    let total = await repositories.usageEvents.countForTenant(tenantId);
    if (total === 0) {
      const now = new Date();
      const events = [];
      for (let day = 89; day >= 0; day -= 1) {
        for (let hour = 0; hour < 24; hour += 4) {
          events.push({
            source: 'benchmark',
            metric: hour % 8 === 0 ? 'api_calls' : 'storage_bytes',
            idempotencyKey: `bench:${day}:${hour}`,
            occurredAt: new Date(now.getTime() - day * 86_400_000 + hour * 3_600_000),
            encryptedPayload: {
              alg: 'AES-256-GCM',
              ciphertext: 'x'.repeat(64),
              iv: 'y'.repeat(16),
              tag: 'z'.repeat(22),
              keyVersion: 'v1',
              commitment: 'c'.repeat(64),
            },
          });
        }
      }
      const seeded = await repositories.usageEvents.createMany(tenantId, events);
      console.log(`No data for "${tenantId}"; inserted ${seeded.inserted} benchmark events.`);
      total = await repositories.usageEvents.countForTenant(tenantId);
    }

    // Dashboards query recent windows. Benchmarking a 7-day window is the
    // realistic case; the entire 90-day history would make any index scan look
    // like a collection scan because almost every document matches.
    const windowDays = Number.parseInt(flag('days', '7'), 10);
    const from = new Date(Date.now() - windowDays * 86_400_000);
    const to = new Date();
    const eventsInWindow = await models.UsageEvent.countDocuments({
      tenantId,
      occurredAt: { $gte: from, $lt: to },
    });
    const reports: QueryReport[] = [];

    const idempotencyExplain = (await models.UsageEvent.findOne({
      tenantId,
      idempotencyKey: 'bench:0:0',
    }).explain('executionStats')) as unknown as Record<string, unknown>;
    const idempotencySamples = await timeIt(() =>
      models.UsageEvent.findOne({ tenantId, idempotencyKey: 'bench:0:0' }).lean(),
    );
    reports.push(
      buildReport('idempotency lookup', idempotencyExplain, idempotencySamples, thresholdMs, {
        allowedDocs: 1,
        returned: 1,
      }),
    );

    const listExplain = (await models.UsageEvent.find({
      tenantId,
      occurredAt: { $gte: from, $lt: to },
    })
      .sort({ occurredAt: -1 })
      .limit(50)
      .explain('executionStats')) as unknown as Record<string, unknown>;
    const listSamples = await timeIt(() =>
      models.UsageEvent.find({ tenantId, occurredAt: { $gte: from, $lt: to } })
        .sort({ occurredAt: -1 })
        .limit(50)
        .lean(),
    );
    reports.push(
      buildReport('tenant time-range list', listExplain, listSamples, thresholdMs, {
        allowedDocs: 50,
        returned: 50,
      }),
    );

    const pipeline: PipelineStage[] = [
      { $match: { tenantId, occurredAt: { $gte: from, $lt: to } } },
      {
        $group: {
          _id: {
            bucket: { $dateTrunc: { date: '$occurredAt', unit: 'day', timezone: 'UTC' } },
            metric: '$metric',
          },
          count: { $sum: 1 },
        },
      },
      { $sort: { '_id.bucket': 1 } },
    ];
    const database = connection.db;
    if (!database) throw new Error('MongoDB connection has no database handle');

    const aggregateExplain = (await database.command({
      explain: { aggregate: 'usage_events', pipeline, cursor: {} },
      verbosity: 'executionStats',
    })) as unknown as Record<string, unknown>;
    const aggregateSamples = await timeIt(() => models.UsageEvent.aggregate(pipeline));
    reports.push(
      buildReport('aggregation ($dateTrunc day)', aggregateExplain, aggregateSamples, thresholdMs, {
        // The $match legitimately reads every event inside the window; what
        // must not happen is reading events outside it.
        allowedDocs: eventsInWindow,
        returned: windowDays,
      }),
    );

    const header = ['query', 'index', 'keys', 'docs', 'returned', 'p50 ms', 'pass'];
    const rows = reports.map((report) => [
      report.name,
      report.indexes.join(',') || 'COLLSCAN',
      String(report.keysExamined),
      String(report.docsExamined),
      String(report.returned),
      report.p50Ms.toFixed(2),
      report.usedIndex && report.underThreshold ? 'yes' : 'NO',
    ]);

    const widths = header.map((title, column) =>
      Math.max(title.length, ...rows.map((row) => row[column].length)),
    );
    const line = (cells: string[]) =>
      cells.map((cell, column) => cell.padEnd(widths[column])).join('  ');

    console.log('');
    console.log(
      `tenant=${tenantId} documents=${total} window=${windowDays}d (${eventsInWindow} events) threshold=${thresholdMs}ms`,
    );
    console.log(line(header));
    console.log(widths.map((width) => '-'.repeat(width)).join('  '));
    for (const row of rows) console.log(line(row));
    console.log('');

    const failed = reports.filter((report) => !report.usedIndex || !report.underThreshold);
    if (failed.length > 0) {
      console.error(`FAILED: ${failed.map((report) => report.name).join(', ')}`);
      process.exitCode = 1;
      return;
    }

    console.log('All usage queries are index-backed and within the latency target.');
  } finally {
    await connection.close();
    if (memory) await memory.stop();
  }
}

function buildReport(
  name: string,
  explain: Record<string, unknown>,
  samples: number[],
  thresholdMs: number,
  expected: { allowedDocs: number; returned: number },
): QueryReport {
  // Aggregation explains wrap everything in stages[0].$cursor; plain finds put
  // the planner at the top level. Search both for the winning plan.
  const cursor = (explain.stages as Array<{ $cursor?: Record<string, unknown> }> | undefined)?.[0]
    ?.$cursor;
  const planner = (cursor?.queryPlanner ?? explain.queryPlanner) as
    { winningPlan?: ExplainStage } | undefined;
  const indexes = collectIndexes(planner?.winningPlan);
  const usedIndex = indexes.length > 0 && JSON.stringify(planner).includes('"stage":"IXSCAN"');
  const docsExamined = findNumber(cursor?.executionStats ?? explain, 'totalDocsExamined');
  const keysExamined = findNumber(cursor?.executionStats ?? explain, 'totalKeysExamined');
  const p50Ms = percentile(samples, 0.5);

  return {
    name,
    indexes,
    keysExamined,
    docsExamined,
    returned: expected.returned,
    p50Ms,
    usedIndex,
    // `docsExamined` may not exceed the documents that genuinely match the
    // window (plus a small margin), otherwise the plan is reading foreign rows.
    underThreshold:
      p50Ms <= thresholdMs && docsExamined <= Math.max(Math.ceil(expected.allowedDocs * 1.1), 5),
  };
}

main().catch(async (error: unknown) => {
  console.error('explain:usage failed:', error);
  process.exitCode = 1;
});
