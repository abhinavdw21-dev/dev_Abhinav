# dev_Abhinav — LedgerGuard Backend (Realtime / Socket Gateway)

Workspace for the LedgerGuard backend (`ledgerguard-backend/`), including the Socket.IO realtime gateway, outbox dispatcher, presence tracking, and tests.

## Socket / Realtime Module (`ledgerguard-backend/src/realtime/`)

- `server.ts`: Socket.IO server (`SOCKET_PATH`, default `/realtime`), JWT handshake auth, tenant/user/invoice room joins, replay on `realtime:subscribe`, and optional Redis adapter (`@socket.io/redis-adapter`).
- `contracts.ts`: Channel event constants (`SOCKET_EVENTS`), business event types (`REALTIME_EVENT_TYPES`), room helpers, and `toEnvelope`.
- `publisher.ts`: `RealtimePublisher` durable outbox write + room fan-out.
- `dispatcher.ts`: `RealtimeDispatcher` polling worker for unacknowledged events.
- `presence.ts`: `PresenceTracker` per-tenant Redis connection accounting.
- `payload-guard.ts`: Zero-knowledge guard rejecting plaintext monetary/secret keys and oversized payloads.
- `rate-limit.ts`: Per-socket `TokenBucket` rate limiter.

## Supporting Files & Tests

- HTTP catch-up & presence routes: `ledgerguard-backend/src/http/routes/realtime.ts`
- Outbox model & repository: `ledgerguard-backend/src/db/models/realtime-event.model.ts`, `ledgerguard-backend/src/db/repositories/realtime-event.repository.ts`
- Realtime tests: `ledgerguard-backend/tests/integration/realtime.test.ts`, `ledgerguard-backend/tests/integration/realtime-outbox.test.ts`, `ledgerguard-backend/tests/unit/payload-guard.test.ts`, `ledgerguard-backend/tests/unit/token-bucket.test.ts`
