# LedgerGuard — Backend (Data, Realtime, Testing & Infrastructure)

Multi-tenant, zero-knowledge billing engine. This repository is **Abhinav's slice** of the
team project: the data layer, realtime gateway, automated tests, and the deployment
infrastructure around the LedgerGuard API.

The server never sees plaintext billing data. Clients encrypt usage events and invoice
totals before sending them; this API stores ciphertext envelopes, enforces tenant
isolation, keeps an append-only hash-chained ledger, and fans out realtime notifications
with replay support.

## Stack

| Layer                  | Choice                                                                   |
| ---------------------- | ------------------------------------------------------------------------ |
| Runtime                | Node.js 22, TypeScript (CommonJS output)                                 |
| HTTP                   | Express 4, zod validation, helmet, CORS                                  |
| Data                   | MongoDB (Mongoose), append-only ledger, per-tenant indexes               |
| Cache / realtime state | Redis (ioredis), Socket.io with Redis adapter                            |
| Logging                | Pino (structured JSON, redaction)                                        |
| Metrics                | prom-client (`/metrics`)                                                 |
| Tests                  | Vitest, mongodb-memory-server, ioredis-mock, supertest, socket.io-client |
| Performance            | k6 (smoke, load, realtime)                                               |
| Infra                  | Docker (multi-stage), Docker Compose, GitHub Actions, Render blueprint   |

## Architecture

```
Client (holds encryption keys)
   │  ciphertext only
   ▼
Express API ── auth (JWT: sub, tenantId, roles)
   │
   ├── UsageService ──► IdempotencyStore (Redis fast path)
   │                 └► UsageEvent + RealtimeEvent (Mongo, unique index is truth)
   ├── InvoiceService ─► Invoice ──► LedgerEntry + LedgerHead (hash chain, CAS)
   └── Ledger verify ──► recompute SHA-256 chain from stored commitments
   │
   ├── RealtimePublisher ──► outbox row ──► Socket.io rooms (tenant / user / invoice)
   │                          ▲
   └── RealtimeDispatcher ────┘ retries anything not acknowledged
```

Composition happens in [`src/application.ts`](src/application.ts): there are no
import-time singletons, so the same graph is assembled with real MongoDB/Redis in
production and with in-memory doubles in tests.

## Quickstart

```bash
cp .env.example .env
# put a real 32+ character secret in JWT_SECRET
openssl rand -hex 32

docker compose up -d --build     # MongoDB + Redis + API on :4000
npm ci
npm run db:indexes               # explicit index step (never on boot)
npm run seed                     # demo tenant + usage events + draft invoice
npm run token -- --tenant demo   # prints a JWT to stdout
```

Without Docker, run MongoDB and Redis locally, point `MONGO_URI` / `REDIS_URL` at them,
then `npm ci && npm run dev`.

Check it:

```bash
curl -s localhost:4000/health/ready | jq
curl -s localhost:4000/metrics | head
```

## Configuration

Every variable is declared and validated in [`src/config/env.ts`](src/config/env.ts).
A missing or malformed value fails at boot, not at 2am.

| Variable                              | Default                          | Notes                                      |
| ------------------------------------- | -------------------------------- | ------------------------------------------ |
| `MONGO_URI`, `MONGO_DB_NAME`          | —, `ledgerguard`                 | Atlas SRV string in production             |
| `REDIS_URL`                           | —                                | `rediss://` for Upstash (TLS)              |
| `JWT_SECRET`                          | —                                | min 32 chars; shared with the auth service |
| `JWT_ISSUER`, `JWT_AUDIENCE`          | `ledgerguard`, `ledgerguard-api` | verified on every token                    |
| `CORS_ORIGINS`                        | `http://localhost:3000`          | comma separated                            |
| `TRUST_PROXY`                         | `false`                          | `true` behind Render/Railway               |
| `SOCKET_PATH`                         | `/realtime`                      | Socket.io endpoint                         |
| `REALTIME_REDIS_ADAPTER`              | `true`                           | multi-instance fan-out                     |
| `REALTIME_MAX_CONNECTIONS_PER_TENANT` | `500`                            | enforced in Redis presence                 |
| `REALTIME_REPLAY_LIMIT`               | `200`                            | max events replayed per subscribe          |
| `REALTIME_DISPATCH_INTERVAL_MS`       | `2000`                           | outbox poll interval                       |
| `REALTIME_RETENTION_DAYS`             | `7`                              | TTL index on realtime events               |
| `USAGE_EVENT_MAX_BYTES`               | `65536`                          | body limit and payload guard               |
| `INGEST_RATE_LIMIT_PER_MINUTE`        | `600`                            | per tenant, fixed window                   |
| `METRICS_ENABLED`                     | `true`                           | `/metrics`                                 |
| `SHUTDOWN_TIMEOUT_MS`                 | `15000`                          | forced exit after this                     |

## API

All `/api/v1` routes require `Authorization: Bearer <jwt>`. Errors share one shape:

```json
{ "error": { "code": "validation_error", "message": "…", "details": [], "requestId": "…" } }
```

| Method | Path                             | Role          | Purpose                                                    |
| ------ | -------------------------------- | ------------- | ---------------------------------------------------------- |
| GET    | `/health/live`                   | —             | process is up (no dependency calls)                        |
| GET    | `/health/ready`                  | —             | Mongo + Redis respond                                      |
| GET    | `/metrics`                       | —             | Prometheus exposition                                      |
| GET    | `/api/v1/me`                     | any           | claims + request id                                        |
| POST   | `/api/v1/usage-events`           | writer, admin | ingest ciphertext event (`201`, `200` on idempotent retry) |
| GET    | `/api/v1/usage-events`           | any           | list, filters: `limit`, `metric`, `before`                 |
| GET    | `/api/v1/usage-events/aggregate` | any           | `$dateTrunc` series: `from`, `to`, `granularity`, `metric` |
| GET    | `/api/v1/usage-events/:id`       | any           | single event, tenant scoped                                |
| POST   | `/api/v1/invoices`               | writer, admin | create draft                                               |
| GET    | `/api/v1/invoices`               | any           | list invoices                                              |
| GET    | `/api/v1/invoices/:id`           | any           | single invoice                                             |
| POST   | `/api/v1/invoices/:id/issue`     | writer, admin | issue once, append ledger entry, publish                   |
| GET    | `/api/v1/ledger`                 | any           | list entries (`limit`, `sinceSeq`, `invoiceId`)            |
| GET    | `/api/v1/ledger/verify`          | admin         | recompute chain; `409` when broken                         |
| GET    | `/api/v1/realtime/events`        | any           | durable catch-up (`sinceSeq`, `limit`)                     |
| GET    | `/api/v1/realtime/presence`      | admin         | connected sockets per tenant                               |

Ingest example:

```bash
curl -sX POST localhost:4000/api/v1/usage-events \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{
    "source": "api-gateway",
    "metric": "api_calls",
    "idempotencyKey": "evt-2026-01-15-001",
    "occurredAt": "2026-01-15T10:00:00.000Z",
    "encryptedPayload": {
      "alg": "AES-256-GCM",
      "ciphertext": "…", "iv": "…", "tag": "…",
      "keyVersion": "v1", "commitment": "<sha256 hex>"
    }
  }'
```

Usage aggregation (hourly buckets in UTC, `to` exclusive):

```bash
curl -sg "localhost:4000/api/v1/usage-events/aggregate" \
  -H "authorization: Bearer $TOKEN" \
  --data-urlencode "from=2026-01-15T00:00:00.000Z" \
  --data-urlencode "to=2026-01-16T00:00:00.000Z" \
  --data-urlencode "granularity=hour"
# {"data":{"granularity":"hour","total":3,"buckets":[
#   {"bucketStart":"2026-01-15T10:00:00.000Z","count":2,"metrics":{"api_calls":2}}, …]}}
```

## Realtime protocol

Connect to `SOCKET_PATH` with the JWT in the handshake:

```js
import { io } from 'socket.io-client';

const socket = io('http://localhost:4000', {
  path: '/realtime',
  auth: { token: accessToken },
});

socket.on('realtime:ready', ({ lastEventSeq }) => {
  // Recover anything missed while offline, then continue live.
  socket.emit('realtime:subscribe', { lastEventSeq }, (ack) => {
    console.log('replayed', ack.replayed, 'up to', ack.lastEventSeq);
  });
});

socket.on('realtime:event', (event) => {
  // event = { id, tenantId, seq, type, createdAt, payload }
  // Deduplicate by seq before applying.
});

socket.on('realtime:error', ({ code, message }) => console.warn(code, message));
```

| Event (server → client) | Meaning                                                                       |
| ----------------------- | ----------------------------------------------------------------------------- |
| `realtime:ready`        | handshake accepted, includes current `lastEventSeq`                           |
| `realtime:event`        | ordered event envelope (durable log + live fan-out)                           |
| `realtime:synced`       | replay finished, includes new cursor                                          |
| `realtime:error`        | `unauthorized`, `connection_limit_reached`, `rate_limited`, `invalid_payload` |
| `realtime:pong`         | reply to `realtime:ping`                                                      |
| `invoice:subscribed`    | joined an invoice room                                                        |

Client → server: `realtime:subscribe`, `invoice:subscribe`, `realtime:ping`.

Guarantees:

- Events are persisted **before** they are emitted; a row that was not acknowledged
  stays `dispatchedAt: null` and the outbox dispatcher retries it.
- Sequence numbers are per tenant, monotonic, and usable as a cursor.
- A socket only joins rooms prefixed with its own tenant; `invoice:subscribe` does a
  tenant-scoped lookup and answers `{ ok: false, error: 'not_found' }` otherwise.
- Plaintext monetary or key material is rejected by the payload guard before storage.

## Data model

| Collection        | Key indexes                                                                     | Purpose                           |
| ----------------- | ------------------------------------------------------------------------------- | --------------------------------- |
| `tenants`         | `_id` (string), unique `slug`                                                   | isolation root, plan, status      |
| `usage_events`    | unique `(tenantId, idempotencyKey)`, `(tenantId, occurredAt)`                   | encrypted usage records           |
| `invoices`        | unique `(tenantId, invoiceNumber)`, unique `(tenantId, periodStart, periodEnd)` | billing periods                   |
| `ledger_entries`  | unique `(tenantId, seq)`                                                        | append-only hash chain            |
| `ledger_heads`    | `_id = tenantId`                                                                | CAS guard for the next sequence   |
| `realtime_events` | unique `(tenantId, seq)`, TTL on `expiresAt`                                    | durable notification log + outbox |
| `counters`        | `(tenantId, name)`                                                              | atomic per-tenant sequences       |

Indexes are created with `npm run db:indexes`, not at boot. `autoIndex` is disabled in
production so a cold start never triggers a build storm on Atlas.

## Testing

```bash
npm test                 # 91 tests, 13 files
npm run test:coverage    # ~75 % statements
npm run typecheck
npm run lint             # oxlint
npm run format:check
```

- **Unit** — config validation, JWT issue/verify, payload guard, token bucket.
- **Data** — tenant isolation, duplicate-key idempotency per tenant, invoice uniqueness,
  concurrent sequence allocation, ledger append + 20 concurrent appends, tamper and
  gap detection.
- **HTTP** — health, metrics, auth failures, validation errors, idempotent ingest,
  cross-tenant invisibility, suspended tenant, invoice issue → ledger entry, conflict on
  double issue, rate limit `429`.
- **Realtime** — rejected handshakes, tenant-scoped fan-out, missed-event replay,
  cross-tenant invoice subscription, ping, per-tenant connection limit, outbox retry.
- **Analytics** — hourly/daily/monthly `$dateTrunc` buckets, metric filtering, empty
  windows, cross-tenant isolation, and an `explain()` assertion that the plan is an
  `IXSCAN` over `tenantId_1_occurredAt`.
- **Concurrency** — 50 identical parallel ingests create exactly one event; 50 parallel
  issue calls append exactly one ledger entry; a simulated ledger failure rolls the
  invoice back to `draft` with no partial state.
- **Observability** — every `db.query` log carries the active trace id, and nothing is
  logged above `debug`.
- **Scripts** — `db:indexes`, `seed` (twice, idempotent), `ledger:verify` (intact and
  tampered), `token`.

Tests run against real MongoDB (`mongodb-memory-server`) and a Redis mock, so no external
services are needed in CI. Each test file gets its own database and Redis prefix.

## Performance

```bash
BASE_URL=http://localhost:4000 TENANT_TOKEN=$(npm run --silent token -- --tenant loadtest) \
  k6 run k6/smoke.js

BASE_URL=http://localhost:4000 TENANT_TOKEN=… k6 run k6/load-test.js
BASE_URL=http://localhost:4000 TENANT_TOKEN=… k6 run k6/realtime.js
```

`load-test.js` ramps ingestion from 10 to 50 requests/second and fails the run if
`p(95) > 300 ms` or the error rate exceeds 1%. Set `TENANT_B_TOKEN` as well and VUs
alternate between two tenants (`tenant:a` / `tenant:b` tags) to measure mixed-tenant load.
`realtime.js` speaks the Engine.IO frames directly because k6 has no Socket.io client.
Raise the load tenant's `INGEST_RATE_LIMIT_PER_MINUTE` before running a big test.

Query plans and latency are verified separately, without k6:

```bash
npm run explain:usage -- --ephemeral --tenant demo   # in-memory Mongo + sample data
npm run explain:usage -- --tenant demo --threshold 5 # against MONGO_URI
```

Measured numbers, methodology and the (pending) k6 tables live in
[`docs/PERFORMANCE.md`](docs/PERFORMANCE.md).

## CI/CD

`.github/workflows/ci.yml`:

1. **verify** — `npm ci`, format check, typecheck, lint, tests, build.
2. **docker** — multi-stage image build with layer caching, `docker compose config -q`.
3. **performance** — manual (`workflow_dispatch`) run of the compose stack, query-plan
   verification and k6 smoke + load, with logs uploaded on failure.

## Deployment

1. **MongoDB Atlas** — create an M0+ cluster, a database user, and a network rule for the
   host (Render's static outbound IPs or `0.0.0.0/0` while prototyping). Copy the SRV URI
   into `MONGO_URI`.
2. **Upstash Redis** — create a database, copy the TLS `rediss://` URL into `REDIS_URL`.
3. **Render** — `render.yaml` defines a Docker web service with `/health/ready` as the
   health check. Fill the `sync: false` secrets in the dashboard. Railway works the same
   way: point it at the `Dockerfile`, set the same variables.
4. **Before the first deploy** — apply indexes (`npm run db:indexes`) and run
   `npm run ledger:verify` afterwards.
5. Set `TRUST_PROXY=true` and the real `CORS_ORIGINS`, then redeploy.

Rollbacks: Render/Railway keep previous images; redeploy the prior revision. Data is
backward compatible because every schema change so far is additive.

## Operations

- **Smoke after deploy:** `/health/ready`, then `k6 run k6/smoke.js`.
- **Tracing:** every response carries `x-request-id`. Send your own (≤128 chars) to join
  logs across services; `LOG_LEVEL=debug` adds `db.query` lines with collection,
  operation and duration under the same trace id.
- **Ledger integrity:** `GET /api/v1/ledger/verify` (admin) or `npm run ledger:verify`.
  A `409`/broken chain means someone edited MongoDB out of band; do not delete entries.
- **Outbox backlog:** `ledgerguard_realtime_dispatch_lag_seconds` and
  `ledgerguard_realtime_events_published_total` on `/metrics`.
- **Rate limiting:** per tenant, Redis fixed window, fails open if Redis is down (Mongo
  unique indexes still protect correctness).
- **Shutdown:** SIGTERM drains sockets, closes Redis/Mongo, forces exit after
  `SHUTDOWN_TIMEOUT_MS`.

Docs: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) (diagrams and data flow),
[`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) (benchmarks),
[`docs/TESTING-REPORT.md`](docs/TESTING-REPORT.md) (what each suite proves),
[`docs/RUNBOOK.md`](docs/RUNBOOK.md) (on-call procedures) and
[`docs/ABHINAV-WALKTHROUGH.md`](docs/ABHINAV-WALKTHROUGH.md) (beginner-friendly tour of
every design decision).

## Layout

```
src/config      env schema (single source of truth for process.env)
src/db          models, repositories, redis helpers
src/auth        JWT issue/verify and role checks
src/http        express app, middleware, routes, DTOs
src/services    usage ingestion, invoicing, tenant guard
src/realtime    contracts, publisher/outbox, dispatcher, presence, socket server
src/observability  trace context (AsyncLocalStorage) + mongo query tracing
src/utils       keyed mutex and small helpers
scripts         db:indexes, seed, dev-token, ledger:verify, explain-usage
tests           unit + integration (real Mongo, mocked Redis)
k6              smoke, load, realtime
```

## Known scope boundaries

- Invoice totals and line items are computed **client-side**; this service never
  computes or stores plaintext money.
- Token _issuance_ belongs to the auth service. `scripts/dev-token.ts` exists only for
  local development and CI.
- No frontend is included; the realtime contract above is the integration surface.
