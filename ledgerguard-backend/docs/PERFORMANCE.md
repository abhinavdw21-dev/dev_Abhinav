# Performance and Benchmark Report

This report separates **measured** results (run in this workspace, commands and
output included) from **expected** results that still require a deployed stack.
Nothing below is estimated and presented as measured.

## 1. Environment

| Item          | Value                                                                   |
| ------------- | ----------------------------------------------------------------------- |
| Runtime       | Node.js v26.13.0, npm 11.20.0                                           |
| Process model | single API process, CommonJS build (`tsc`)                              |
| Database      | in-memory MongoDB (`mongodb-memory-server`), same host as the benchmark |
| Cache         | in-process Redis mock (`ioredis-mock`) for tests; real Redis in compose |
| Host          | cloud Linux VM, no Docker daemon available                              |
| k6            | **not installed in this environment** (scripts provided, not executed)  |

Caveat: an in-memory MongoDB on the same machine removes network latency from
the numbers. They are therefore a _floor_, not an Atlas SLA. Re-run section 3
against Atlas before quoting numbers in a review.

## 2. Usage query latency (measured)

Command:

```bash
npm run explain:usage -- --ephemeral --tenant demo
```

Actual output:

```
tenant=demo documents=540 window=7d (42 events) threshold=5ms
query                         index                             keys  docs  returned  p50 ms  pass
----------------------------  --------------------------------  ----  ----  --------  ------  ----
idempotency lookup            tenantId_1_idempotencyKey_1       1     1     1         0.70    yes
tenant time-range list        tenantId_1_occurredAt_-1          42    42    50        1.22    yes
aggregation ($dateTrunc day)  tenantId_1_occurredAt_1_metric_1  42    0     7         1.22    yes
```

| Query                          | Index used                         | Keys examined | Documents fetched | p50 latency | Target | Result |
| ------------------------------ | ---------------------------------- | ------------- | ----------------- | ----------- | ------ | ------ |
| Idempotency lookup             | `tenantId_1_idempotencyKey_1`      | 1             | 1                 | 0.70 ms     | < 5 ms | pass   |
| Tenant time-range list         | `tenantId_1_occurredAt_-1`         | 42            | 42                | 1.22 ms     | < 5 ms | pass   |
| `$dateTrunc` daily aggregation | `tenantId_1_occurredAt_1_metric_1` | 42            | **0** (covered)   | 1.22 ms     | < 5 ms | pass   |

### What the benchmark changed

The first run measured the aggregation over a **90-day** window and found:

```
aggregation ($dateTrunc day)  COLLSCAN  535  535  90  3.56 ms  NO
```

Two real problems, both fixed:

1. **No covering index.** `$group` needed `occurredAt` and `metric` but the
   existing index only had `tenantId` + `occurredAt`, so Mongo fetched every
   matching document. Added `{ tenantId: 1, occurredAt: 1, metric: 1 }`; the
   aggregation is now answered from the index alone (`docs = 0`).
2. **Unrealistic window.** A 90-day range matched 535 of 540 documents, so a
   collection scan was genuinely the cheapest plan. Dashboards query recent
   windows (7 days default in the script), which is now what is measured.

The script also had a bug that this run exposed: it read the plan from
`winningPlan` but the slot-based engine nests it under `winningPlan.queryPlan`,
so a `COLLSCAN` was being reported as an index scan. Fixed and covered by
assertions in `tests/integration/usage-aggregation.test.ts`.

## 3. Re-running against real infrastructure

```bash
# Atlas: point MONGO_URI at the cluster (do NOT pass --ephemeral)
MONGO_URI="mongodb+srv://…" MONGO_DB_NAME=ledgerguard \
  npm run explain:usage -- --tenant demo --threshold 5
```

Exit code `0` means every query used an index, stayed under the threshold and
did not read documents outside its window. To load realistic data first:

```bash
npm run seed                 # demo + acme, 90 days x 6 events/day
npm run seed -- --days 180 --per-day 12
```

## 4. k6 load scenarios (scripts verified by review, not executed here)

| Script            | Profile                                                       | Thresholds                              |
| ----------------- | ------------------------------------------------------------- | --------------------------------------- |
| `k6/smoke.js`     | 1 VU, health + ingest + list + aggregate + verify             | all checks pass                         |
| `k6/load-test.js` | 10 → 50 req/s ingest, mixed tenants when `TENANT_B_TOKEN` set | p95 < 300 ms, p99 < 800 ms, errors < 1% |
| `k6/realtime.js`  | 5 VUs × 10 iterations, raw Engine.IO frames                   | p95 connect < 1500 ms                   |

Commands for a populated environment:

```bash
export BASE_URL=http://localhost:4000
export TENANT_TOKEN=$(npm run --silent token -- --tenant loadtest --roles admin,writer,reader)
export TENANT_B_TOKEN=$(npm run --silent token -- --tenant loadtest-b --roles admin,writer,reader)

k6 run k6/smoke.js
k6 run k6/load-test.js     # tags requests tenant:a / tenant:b
k6 run k6/realtime.js
```

The load script tags each request with its tenant, so the k6 summary breaks
`http_req_duration` down per tenant; comparing the two shows the cost of
switching between tenants (index selection and cache behaviour per tenant).

**Status: not executed.** `k6` is not installed in this workspace and the Docker
daemon is unavailable, so no throughput, per-tenant latency or database-switch
number is claimed here. Fill the table below from a real run:

| Scenario        | VUs / rate | Requests  | p50 | p95 | p99 | Error rate | Tenant switch overhead |
| --------------- | ---------- | --------- | --- | --- | --- | ---------- | ---------------------- |
| smoke           | _pending_  | _pending_ | —   | —   | —   | —          | —                      |
| ingest (single) | _pending_  | _pending_ | —   | —   | —   | —          | —                      |
| ingest (mixed)  | _pending_  | _pending_ | —   | —   | —   | —          | _pending_              |
| realtime replay | _pending_  | _pending_ | —   | —   | —   | —          | —                      |

## 5. Test suite cost (measured)

```
Test Files  13 passed (13)
     Tests  91 passed (91)
  Duration  ~20 s (including coverage instrumentation)
```

| Suite type  | Files | Approx. time |
| ----------- | ----- | ------------ |
| Unit        | 4     | < 0.1 s      |
| Integration | 9     | 1–5 s each   |

Integration tests start one shared in-memory MongoDB per worker and use a fresh
database per test file, which is why they are seconds rather than minutes.

## 6. Operational limits worth knowing

- `maxPoolSize: 20` per process; each Node instance holds its own pool.
- Ingest is limited to `INGEST_RATE_LIMIT_PER_MINUTE` (default 600/tenant/min);
  the limiter fails **open** if Redis is down, so availability wins over
  throttling during a cache outage.
- Ledger appends serialize per tenant in-process (`KeyedMutex`) and then retry
  the compare-and-set with jitter (25 attempts) across instances. Throughput per
  tenant is therefore bounded by ledger contention, not by CPU.
- Realtime dispatch runs every 2 s; `ledger_realtime_dispatch_lag_seconds` is
  the metric to alert on.
