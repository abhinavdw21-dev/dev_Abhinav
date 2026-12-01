# LedgerGuard Architecture

Zero-knowledge billing: clients encrypt usage and amounts before they leave the
browser/SDK. The server stores ciphertext envelopes, keeps an append-only hash
chain of billing events, and streams changes to tenants in real time.

## 1. System context

```mermaid
flowchart LR
    subgraph Clients
        Dashboard["Tenant dashboard<br/>(Arman, frontend)"]
        SDK["Customer SDK / API gateway<br/>(ciphertext producer)"]
    end

    subgraph LedgerGuard["LedgerGuard API (Node.js + TypeScript)"]
        API["Express HTTP API<br/>/api/v1"]
        RT["Socket.io gateway<br/>/realtime"]
        Core["Services<br/>usage · invoice · tenancy"]
        Data["Repositories<br/>MongoDB access layer"]
        Logs["Pino logs + Prometheus metrics"]
    end

    Mongo[("MongoDB Atlas<br/>tenants · usage_events · invoices<br/>ledger_entries · ledger_heads<br/>realtime_events · counters")]
    Redis[("Upstash Redis<br/>idempotency fast path<br/>rate limits · presence<br/>socket adapter")]

    Dashboard -->|HTTPS + JWT| API
    SDK -->|HTTPS + JWT| API
    Dashboard <-->|WebSocket| RT
    API --> Core
    RT --> Core
    Core --> Data
    Data --> Mongo
    Core --> Redis
    RT --> Redis
    API --> Logs
    RT --> Logs
```

The browser never sends plaintext amounts or encryption keys. The API cannot
decrypt stored payloads; it only sees the envelope (`alg`, `ciphertext`, `iv`,
`tag`, `keyVersion`, `commitment`).

## 2. HTTP request path

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant MW as Middleware
    participant S as Service
    participant M as MongoDB
    participant R as Redis
    participant O as Outbox
    participant W as WebSocket clients

    C->>MW: POST /api/v1/usage-events (JWT)
    MW->>MW: trace id + ALS context + auth + tenant status + rate limit
    MW->>S: ingest(encrypted event)
    S->>R: claim idempotency key
    S->>M: insert usage_event (unique tenant+key)
    M-->>S: stored document
    S->>O: publish usage.received (durable insert)
    O-->>W: realtime:event (tenant room only)
    S-->>C: 201 { data, duplicate:false }
    Note over MW: `request completed` log with same traceId + duration
```

Every log line inside the request carries `traceId` (the `x-request-id` value),
`tenantId` and `userId`. Database queries add `db.query` lines with collection,
operation and duration, so one trace id reconstructs the whole request.

## 3. Invoice issuance (the only ledger writer)

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant I as InvoiceService
    participant M as MongoDB
    participant L as Ledger
    participant O as Outbox

    C->>I: POST /invoices/:id/issue
    I->>M: CAS draft → issued
    alt invoice was not draft
        M-->>I: null
        I-->>C: 409 conflict
    else transition won
        I->>L: append invoice.issued
        alt ledger append fails
            L-->>I: error
            I->>M: compensate issued → draft (clear issuedAt)
            I-->>C: 500 (no partial state)
        else append ok
            L->>M: insert entry + advance ledger head (CAS)
            I->>O: publish invoice.issued
            I-->>C: 200 invoice + ledger entry
        end
    end
```

Two guarantees make this safe:

1. **Compare-and-set status transition** — 50 concurrent issue calls produce one
   winner and 49 `409`s (covered by `tests/integration/concurrency.test.ts`).
2. **Compensation** — if the ledger write fails after the status flip, the
   invoice is returned to `draft` with `issuedAt` cleared, so no invoice is ever
   "issued" without its ledger entry.

## 4. Append-only ledger

```mermaid
flowchart LR
    A["head = (seq, hash)"] -->|CAS read| B["entry.seq = seq + 1<br/>entry.prevHash = head.hash"]
    B --> C["hash = SHA-256(canonical entry)"]
    C -->|compare-and-set| D{"head still the same?"}
    D -->|yes| E["insert entry<br/>advance head"]
    D -->|no, contention| F["jittered retry<br/>(max 25 attempts)"]
    F --> A
```

`GET /api/v1/ledger/verify` walks the chain per tenant and reports the first
`sequence_gap`, `prev_hash_mismatch`, `hash_mismatch` or `head_mismatch`.
`npm run ledger:verify` does the same from an operator shell and exits `1` when
a chain is broken.

## 5. Realtime delivery (transactional outbox)

```mermaid
flowchart LR
    S["Service writes state"] --> E["realtime_events row<br/>dispatchedAt = null"]
    E --> D["Dispatcher loop<br/>(every 2 s)"]
    D -->|emit to tenant rooms| IO["Socket.io server"]
    IO --> T1["tenant:a room"]
    IO --> T2["tenant:a:invoice:xyz"]
    D -->|ack| E2["dispatchedAt = now"]
    T1 --> Client1["Dashboard A"]
    T2 --> Client2["Dashboard A (invoice view)"]
    Dispatcher --> Metrics["ledger_realtime_dispatch_lag_seconds"]
    Client1 -->|reconnect + lastEventSeq| Replay["realtime:subscribe"]
    Replay --> E
```

- Persisting before emitting means a crash between write and emit cannot lose an
  event; the dispatcher replays anything unacknowledged.
- Sequence numbers are per tenant and monotonic, so clients can dedupe and
  resume (`lastEventSeq`).
- Rooms are always prefixed with the tenant id; `invoice:subscribe` verifies the
  invoice belongs to the caller's tenant before joining.
- TTL (`REALTIME_RETENTION_DAYS`) bounds the durable log.

## 6. Deployment topology

```mermaid
flowchart TB
    U["Users"] -->|HTTPS| R["Render / Railway<br/>Docker image (node:22-alpine)"]
    R -->|TLS| A["MongoDB Atlas<br/>replica set"]
    R -->|TLS| U2["Upstash Redis"]
    R --> Logs["stdout logs (JSON)"]
    R --> Metrics["/metrics scrape"]
    CI["GitHub Actions"] -->|build + test + image| CI2["Docker build"]
    CI2 -->|deploy hook| R
```

Local development mirrors this with `docker compose` (Mongo + Redis + API).
`npm run db:indexes` is run once per environment because `autoIndex` is off in
production.

## 7. Tenant isolation model

| Layer      | Mechanism                                                                               |
| ---------- | --------------------------------------------------------------------------------------- |
| Token      | `tenantId` claim is signed; the server never trusts a body/query tenant id              |
| Repository | every query goes through `tenantFilter(tenantId, …)`; `requireTenantId` throws on empty |
| Database   | unique indexes are tenant-prefixed; `ledger_heads._id` is the tenant id                 |
| Realtime   | room names include the tenant; cross-tenant invoice subscribe returns `not_found`       |
| Tests      | explicit cross-tenant read/write attempts in data, HTTP and socket suites               |

## 8. Module map

```
src/
  http/           Express app, middleware, routes, schemas, DTOs
  services/       usage ingestion, invoice issuance, tenant guard
  realtime/       Socket.io server, outbox publisher, dispatcher, presence, payload guard
  db/             mongoose models, repositories, idempotency, Redis
  observability/  trace context (AsyncLocalStorage) + Mongo query tracing
  logger/         Pino configuration and redaction
  metrics.ts      Prometheus registry
scripts/          db:indexes · seed · token · ledger:verify · explain:usage
k6/               smoke · load (mixed tenant) · realtime
tests/            unit + integration (memory Mongo & Redis mock)
```
