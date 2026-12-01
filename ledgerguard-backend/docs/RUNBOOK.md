# LedgerGuard API — Runbook

On-call reference for the API, its data stores and the realtime gateway.
Assume you have `curl`, `mongosh`, `redis-cli` and access to the platform logs.

## 1. Service shape

```
Internet ──► Render/Railway (Docker, N replicas)
                │
                ├── MongoDB Atlas (source of truth)
                ├── Upstash Redis (rate limit, presence, socket adapter, idempotency cache)
                └── Socket.io /realtime (WebSocket + fallback polling)
```

Everything is stateless except the data stores, so restarts are safe. Sockets are held by
whichever replica accepted them; the Redis adapter fans events across replicas.

## 2. First five minutes

```bash
curl -sS https://<host>/health/live            # process alive?
curl -sS https://<host>/health/ready           # mongo + redis?
curl -sS https://<host>/metrics | head -40
```

| Signal                 | Where                                                     | Healthy looks like           |
| ---------------------- | --------------------------------------------------------- | ---------------------------- |
| Request rate / latency | `ledgerguard_http_requests_total`, `..._duration_seconds` | p95 < 300 ms                 |
| 5xx rate               | logs + duration histogram                                 | < 0.5%                       |
| Ingest accepted        | `ledgerguard_usage_events_ingested_total`                 | tracks traffic               |
| Duplicates             | `ledgerguard_usage_event_duplicates_total`                | small, non-zero is fine      |
| Ledger appends         | `ledgerguard_ledger_appends_total`                        | matches invoice issues       |
| Realtime connections   | `ledgerguard_realtime_connections`                        | stable, below per-tenant cap |
| Rejected sockets       | `ledgerguard_realtime_connections_rejected_total`         | near zero                    |
| Outbox lag             | `ledgerguard_realtime_dispatch_lag_seconds`               | < 5 s                        |
| Events published       | `ledgerguard_realtime_events_published_total`             | tracks mutations             |

## 3. Triage table

| Symptom                                    | Likely cause                                                  | First action                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `/health/ready` 503, `mongo: down`         | Atlas failover, IP allowlist, connection limit                | check Atlas alerts; confirm the host IP is allowlisted; restart only if the pool is wedged               |
| `/health/ready` 503, `redis: down`         | Upstash quota/TLS/URL change                                  | check Upstash dashboard; API still serves HTTP, rate limiter fails open                                  |
| 429 spike                                  | client retry storm or a legitimate burst                      | check `INGEST_RATE_LIMIT_PER_MINUTE`; look for one tenant hammering; do not disable the limiter globally |
| Ingest 5xx                                 | Mongo primary election, write concern timeout                 | check Atlas; retries from clients are safe (idempotency keys)                                            |
| Invoice issue 409 unexpectedly             | invoice was already issued or the status CAS lost             | read the invoice status; 409 is expected on double issue                                                 |
| Ledger verify 409 / `ledger:verify` exit 1 | out-of-band edit or restore from a partial backup             | do **not** delete entries; snapshot the collection, then investigate                                     |
| Outbox lag climbing                        | dispatcher stuck, Socket.io emit throwing, Redis adapter down | check logs for `realtime dispatch failed`; verify Redis pub/sub                                          |
| Sockets reconnect loop                     | `connection_limit_reached`, expired token, proxy idle timeout | check rejected metric reason; confirm the client refreshes its JWT                                       |
| High memory                                | too many sockets per replica, large payloads                  | lower per-tenant cap, raise replicas, check `USAGE_EVENT_MAX_BYTES`                                      |
| Cold-start slowness                        | index build on boot (should not happen)                       | confirm `NODE_ENV=production`, run `npm run db:indexes` manually                                         |

## 4. Procedures

### Deploy

1. CI green (format, typecheck, tests, build, image).
2. Apply indexes: `MONGO_URI=… npm run db:indexes` against the target database.
3. Deploy the new image.
4. Verify: `/health/ready`, then `k6 run k6/smoke.js` with a real token.
5. Watch 5xx and outbox lag for 15 minutes.

### Roll back

Redeploy the previous image. No destructive migrations exist; schemas are additive. If the
rollback is due to a bad index, drop only that index after confirming no code path needs it.

### Rotate `JWT_SECRET`

Tokens are signed by the auth service. Coordinate: issue new tokens with the new secret,
deploy the verifier, then let old tokens expire (max 1 h). A rolling rotation requires
accepting two secrets, which this verifier does not support yet — prefer a short overlap
window with forced re-login.

### Ledger integrity incident

```bash
npm run ledger:verify -- <tenantId>
mongosh "$MONGO_URI" --eval 'db.ledger_entries.find({tenantId:"<tenantId>"}).sort({seq:1}).limit(5)'
```

1. Snapshot the affected collections (`ledger_entries`, `ledger_heads`, `invoices`).
2. Compare `hash` with `prevHash` of the next entry to find the first break.
3. Restore from a backup only if you can prove where the divergence started; a hash chain
   cannot be "repaired" by editing hashes.
4. Record the incident, notify the tenant owner, and keep the snapshot for audit.

### Mongo failover

Atlas promotes a secondary automatically. The driver retries reads/writes; expect a few
seconds of 5xx. If errors persist, restart the API replicas (connection pools may be bound
to the old primary).

### Redis outage

HTTP keeps working: the limiter fails open, idempotency falls back to the Mongo unique
index, presence/connection limits degrade. Socket.io without the adapter only reaches
sockets on the same replica. Restore Redis first, then restart socket-heavy replicas if
clients are stuck.

### Socket reconnect storm (after a deploy)

Expected briefly. Confirm per-tenant caps are not too low for the tenant's plan. Rejections
are logged as `realtimeConnectionsRejected{reason="tenant_connection_limit"}`.

### Outbox recovery

If the dispatcher is down, events accumulate with `dispatchedAt: null`:

```bash
mongosh "$MONGO_URI" --eval 'db.realtime_events.countDocuments({dispatchedAt:null})'
```

Restarting any replica starts the dispatcher; it drains 100 rows per tick. Do not delete
pending rows — clients would miss events.

### Database growth

`realtime_events` has a TTL index (`REALTIME_RETENTION_DAYS`). `usage_events` and
`ledger_entries` are retained; plan archival per tenant contract. Never delete ledger
entries — export and verify before any archival.

## 5. Data safety rules

- Never edit `ledger_entries` or `ledger_heads` by hand.
- Never reuse an idempotency key for different data; the first write wins.
- Never point `MONGO_URI` at production while running `npm test` (tests use their own
  in-memory server, but the seed script does not).
- Secrets live in the platform dashboard, not in `.env` committed to git.

## 6. Post-incident

1. Timeline in UTC, with deploy/restore markers.
2. Customer impact: tenants, minutes, data loss (expected: none).
3. Verify ledgers for affected tenants.
4. Add a regression test for the failure mode, then close.
