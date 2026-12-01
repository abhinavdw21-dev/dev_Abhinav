# Testing Report

**Result: 91 tests passing in 13 files (~20 s with coverage).**

```bash
npm run typecheck   # exit 0
npm run lint        # 0 warnings, 0 errors (oxlint, 80 files)
npm test            # 91 passed
npm run test:coverage
```

## 1. Suite overview

| File                                          | Tests  | Type          | What it proves                                                                   |
| --------------------------------------------- | ------ | ------------- | -------------------------------------------------------------------------------- |
| `tests/unit/config.test.ts`                   | 5      | Unit          | env validation fails fast; defaults and booleans parsed correctly                |
| `tests/unit/tokens.test.ts`                   | 5      | Unit          | JWT sign/verify, expiry, wrong issuer/audience/secret rejected                   |
| `tests/unit/payload-guard.test.ts`            | 7      | Unit          | plaintext money/key fields rejected in realtime payloads                         |
| `tests/unit/token-bucket.test.ts`             | 3      | Unit          | rate-limit arithmetic and reset behaviour                                        |
| `tests/integration/repositories.test.ts`      | 8      | Data          | tenant isolation, duplicate-key idempotency, invoice uniqueness, sequences       |
| `tests/integration/ledger.test.ts`            | 8      | Data          | append-only chain, 20 concurrent appends, tamper/gap detection, head CAS         |
| `tests/integration/http.test.ts`              | 15     | HTTP          | health, metrics, auth, validation, idempotent ingest, cross-tenant, 429, issue   |
| `tests/integration/realtime.test.ts`          | 10     | Realtime      | handshake auth, tenant-only fan-out, replay, invoice room guard, connection cap  |
| `tests/integration/realtime-outbox.test.ts`   | 8      | Realtime      | durable publish, retry of unacknowledged events, dispatch lag                    |
| `tests/integration/scripts.test.ts`           | 7      | Ops           | `db:indexes`, `seed` twice, `ledger:verify` (intact + tampered), `token`         |
| `tests/integration/usage-aggregation.test.ts` | 9      | Analytics     | hourly/daily/monthly `$dateTrunc` buckets, metric filter, tenant isolation, plan |
| `tests/integration/concurrency.test.ts`       | 3      | Concurrency   | 50 parallel identical requests, 50 parallel issue calls, rollback                |
| `tests/integration/tracing.test.ts`           | 3      | Observability | DB queries log the active trace id; silent above debug                           |
| **Total**                                     | **91** |               |                                                                                  |

Tests run against real MongoDB (`mongodb-memory-server`) and `ioredis-mock`; no
external services are required, so the same command works locally and in CI.

## 2. Coverage (measured)

```
All files | 75.47 % statements | 65.67 % branches | 75.79 % functions | 79.10 % lines
```

Highest-value modules:

| Area                        | Statements |
| --------------------------- | ---------- |
| `src/auth/tokens.ts`        | 91.7 %     |
| `src/config/env.ts`         | 100 %      |
| `src/db/repositories` (avg) | ~75 %      |
| `src/realtime/publisher.ts` | 93.3 %     |
| `src/observability`         | 88.5 %     |
| `src/http`                  | 93.9 %     |

Low-coverage areas are deliberately process-level code that is exercised by
running the app, not by unit tests: `lifecycle.ts` (signal handling),
`logger/index.ts` (stdout transport), `http/context.ts` (re-export shim) and the
Redis-presence happy path (requires a real shared Redis).

## 3. Requirement-by-requirement evidence

### Week 1 — infrastructure, testing, logging

| Requirement                         | Evidence                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------- |
| Automated tenant isolation tests    | `repositories.test.ts`, `http.test.ts`, `realtime.test.ts` cross-tenant cases |
| Tenant A cannot read/write B's data | repository filters + HTTP list/aggregate + socket rooms and invoice subscribe |
| Docker Compose configuration        | `docker-compose.yml`, validated with `docker compose config -q` (exit 0)      |
| Verify complete Docker setup        | Config validated; **image build not possible here (no Docker daemon)**        |
| GitHub Actions CI                   | `.github/workflows/ci.yml`: format → typecheck → lint → test → build          |
| Typecheck / lint / test / build     | all four run locally and pass; wired into CI                                  |
| Pino structured logging             | `src/logger/index.ts` with redaction paths, JSON output                       |
| Request ID on every log line        | `requestContextMiddleware` + AsyncLocalStorage; `x-request-id` echoed         |

### Week 2 — realtime and testing

| Requirement                                | Evidence                                                                           |
| ------------------------------------------ | ---------------------------------------------------------------------------------- |
| Socket.io server in `src/realtime`         | `src/realtime/server.ts` (JWT handshake, rooms, rate limit)                        |
| One room per tenant                        | `tenant:<id>`, plus user and invoice sub-rooms                                     |
| JWT-authenticated connections              | `server.ts` handshake middleware; rejected sockets get `realtime:error`            |
| Users can only join their own tenant room  | room names derived from the token claim, never the payload                         |
| Emit only after a successful DB commit     | transactional outbox (`publisher.ts` + `dispatcher.ts`)                            |
| 50 identical parallel requests → one entry | `concurrency.test.ts`: exactly one `201`, one usage event                          |
| Rollback on mid-transaction failure        | `concurrency.test.ts`: injected ledger failure → invoice back to `draft`, no entry |
| k6 performance script                      | `k6/load-test.js`, `k6/smoke.js`, `k6/realtime.js`                                 |
| Mixed-tenant load                          | `k6/load-test.js` alternates tenants when `TENANT_B_TOKEN` is set, tags per tenant |

### Week 3 — data and analytics

| Requirement                          | Evidence                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------ |
| UsageEvent model                     | `src/db/models/usage-event.model.ts`                                     |
| Metering ingestion endpoint          | `POST /api/v1/usage-events` (idempotent)                                 |
| Tenant identification and timestamps | `tenantId`, `occurredAt`, `receivedAt`, plus `requestId`                 |
| Aggregation with `$dateTrunc`        | `UsageEventRepository.aggregate`                                         |
| Hourly / daily / monthly             | `granularity=hour                                                        | day | month`on`GET /api/v1/usage-events/aggregate` |
| Appropriate indexes                  | unique key, time range, metric, status, covered analytics index          |
| `explain()` under 5 ms               | `npm run explain:usage`: 0.70 / 1.22 / 1.22 ms, all `IXSCAN`             |
| Seed with realistic history          | `npm run seed`: 90 days × 6 events/day for `demo` and `acme`, idempotent |
| Aggregation tests                    | `usage-aggregation.test.ts` (9 tests, including plan assertions)         |
| Tenant isolation in usage queries    | same file: tenant B only ever sees its own single event                  |

### Week 4 — tracing and delivery

| Requirement                  | Evidence                                                               |
| ---------------------------- | ---------------------------------------------------------------------- |
| End-to-end trace logging     | `observability/context.ts` + `observability/mongo-tracing.ts`          |
| API request → DB → response  | one `traceId` on `db.query` lines and `request completed`              |
| Unique trace id              | `x-request-id` accepted (bounded) or generated per request             |
| Production env configuration | `.env.example`, `render.yaml`, Zod-validated config                    |
| Deployment config            | Dockerfile, compose, Render blueprint, CI deploy hooks documented      |
| Final k6 run                 | **not executed here** (k6 missing); commands and thresholds documented |
| Benchmark table              | `docs/PERFORMANCE.md` (measured query latency; k6 rows pending)        |
| Architecture diagram         | `docs/ARCHITECTURE.md` (Mermaid: context, sequence, outbox, deploy)    |

## 4. Bugs these tests caught (and the fix)

1. **Tenant cast error** — `tenant-a` was being cast to `ObjectId`. Fixed by
   using a string `_id` for tenants, which also maps 1:1 to the JWT claim.
2. **Ledger contention** — 20 concurrent appends failed with CAS conflicts.
   Fixed with a per-tenant `KeyedMutex` plus jittered retries (25 attempts).
3. **Rate limiter leak between tests** — a hardcoded Redis prefix shared windows
   across app instances. Fixed with a per-application namespace.
4. **Aggregation misread plan** — `winningPlan.queryPlan` was ignored, so a
   `COLLSCAN` reported as an index scan. Fixed the walker; added an assertion.
5. **Tracing regex** — `\b` in the middleware pattern meant `findOne` and
   `countDocuments` were never traced. Fixed and covered by tests.
6. **Partial invoice issue** — a failed ledger append left an `issued` invoice.
   Fixed with compensating rollback and a dedicated test.

## 5. Known gaps

| Gap                                   | Why                                                               |
| ------------------------------------- | ----------------------------------------------------------------- |
| Docker image build not executed       | no Docker daemon in this environment; CI job builds it            |
| k6 scenarios not executed             | k6 is not installed here; thresholds are documented, not measured |
| No coverage gate in CI                | coverage is reported, thresholds are a follow-up decision         |
| Presence tests use a Redis mock       | multi-instance presence needs a real Redis/Redis Cluster          |
| No browser/E2E test for the dashboard | frontend belongs to Arman; the realtime contract is documented    |
