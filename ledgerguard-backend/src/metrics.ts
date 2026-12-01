import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

/**
 * A dedicated registry (instead of the global default) keeps tests isolated and
 * lets us expose exactly what we intend at /metrics.
 */
export interface Metrics {
  registry: Registry;
  httpRequestsTotal: Counter<'method' | 'route' | 'status'>;
  httpRequestDuration: Histogram<'method' | 'route' | 'status'>;
  usageEventsIngested: Counter<'tenant'>;
  usageEventDuplicates: Counter<'tenant'>;
  ledgerAppends: Counter<'type'>;
  realtimeEventsPublished: Counter<'type'>;
  realtimeConnections: Gauge;
  realtimeConnectionsRejected: Counter<'reason'>;
  realtimeDispatchLagSeconds: Gauge;
}

export function createMetrics(options: { collectDefaults?: boolean } = {}): Metrics {
  const registry = new Registry();
  registry.setDefaultLabels({ service: 'ledgerguard-api' });

  if (options.collectDefaults !== false) {
    collectDefaultMetrics({ register: registry, prefix: 'ledgerguard_' });
  }

  return {
    registry,
    httpRequestsTotal: new Counter({
      name: 'ledgerguard_http_requests_total',
      help: 'HTTP requests handled, by route and status code',
      labelNames: ['method', 'route', 'status'],
      registers: [registry],
    }),
    httpRequestDuration: new Histogram({
      name: 'ledgerguard_http_request_duration_seconds',
      help: 'HTTP request latency in seconds',
      labelNames: ['method', 'route', 'status'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
      registers: [registry],
    }),
    usageEventsIngested: new Counter({
      name: 'ledgerguard_usage_events_ingested_total',
      help: 'Usage events accepted for a tenant',
      labelNames: ['tenant'],
      registers: [registry],
    }),
    usageEventDuplicates: new Counter({
      name: 'ledgerguard_usage_event_duplicates_total',
      help: 'Usage events rejected as idempotent duplicates',
      labelNames: ['tenant'],
      registers: [registry],
    }),
    ledgerAppends: new Counter({
      name: 'ledgerguard_ledger_appends_total',
      help: 'Append-only ledger entries written',
      labelNames: ['type'],
      registers: [registry],
    }),
    realtimeEventsPublished: new Counter({
      name: 'ledgerguard_realtime_events_published_total',
      help: 'Durable realtime events published',
      labelNames: ['type'],
      registers: [registry],
    }),
    realtimeConnections: new Gauge({
      name: 'ledgerguard_realtime_connections',
      help: 'Currently connected Socket.io clients',
      registers: [registry],
    }),
    realtimeConnectionsRejected: new Counter({
      name: 'ledgerguard_realtime_connections_rejected_total',
      help: 'Socket.io connections refused before upgrade completed',
      labelNames: ['reason'],
      registers: [registry],
    }),
    realtimeDispatchLagSeconds: new Gauge({
      name: 'ledgerguard_realtime_dispatch_lag_seconds',
      help: 'Age of the oldest undispatched realtime event',
      registers: [registry],
    }),
  };
}
