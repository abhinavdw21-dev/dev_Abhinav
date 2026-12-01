import http from 'k6/http';
import encoding from 'k6/encoding';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

/**
 * Load profile for ingestion (the hot path).
 *
 *   BASE_URL=http://localhost:4000 \
 *   TENANT_TOKEN=$(npm run --silent token -- --tenant loadtest) \
 *   k6 run k6/load-test.js
 *
 * Mixed-tenant load: pass TENANT_B_TOKEN as well and VUs alternate between the
 * two tenants, which exercises tenant-switched reads/writes and keeps each
 * tenant's data isolated. Requests are tagged `tenant:a` / `tenant:b`, so k6
 * reports latency per tenant in the summary.
 *
 * Tickets: p95 under 300 ms, error rate under 1%, idempotent duplicates under 1%
 * (duplicates only appear if a retry races the first write).
 */
const BASE_URL = __ENV.BASE_URL || 'http://localhost:4000';
const TOKEN_A = __ENV.TENANT_TOKEN || '';
const TOKEN_B = __ENV.TENANT_B_TOKEN || '';

if (!TOKEN_A) {
  throw new Error('TENANT_TOKEN is required: npm run token -- --tenant loadtest');
}

const TENANTS = [{ id: 'a', token: TOKEN_A }, ...(TOKEN_B ? [{ id: 'b', token: TOKEN_B }] : [])];

const duplicates = new Counter('ingest_duplicates');

export const options = {
  scenarios: {
    ingest: {
      executor: 'ramping-arrival-rate',
      startRate: 10,
      timeUnit: '1s',
      preAllocatedVUs: 20,
      maxVUs: 100,
      stages: [
        { target: 20, duration: '30s' },
        { target: 50, duration: '60s' },
        { target: 50, duration: '30s' },
        { target: 0, duration: '15s' },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<300', 'p(99)<800'],
    checks: ['rate>0.99'],
  },
  tags: { scenario: 'load' },
};

function paramsFor(tenant) {
  return {
    headers: {
      Authorization: `Bearer ${tenant.token}`,
      'Content-Type': 'application/json',
    },
    tags: { tenant: tenant.id },
  };
}

function sealed(label) {
  const b64 = (value) => encoding.b64encode(value);
  return {
    alg: 'AES-256-GCM',
    ciphertext: b64(`ciphertext:${label}`),
    iv: b64(`iv:${label}`),
    tag: b64(`tag:${label}`),
    keyVersion: 'v1',
    commitment: b64(`commitment:${label}`).slice(0, 64),
  };
}

export default function () {
  const tenant = TENANTS[__VU % TENANTS.length];
  const params = paramsFor(tenant);
  const key = `load-${tenant.id}-${__VU}-${__ITER}-${Date.now()}`;

  const response = http.post(
    `${BASE_URL}/api/v1/usage-events`,
    JSON.stringify({
      source: 'k6-load',
      metric: 'api_calls',
      idempotencyKey: key,
      occurredAt: new Date().toISOString(),
      encryptedPayload: sealed(key),
    }),
    params,
  );

  if (response.status === 200) duplicates.add(1);

  check(response, {
    'ingest 2xx': (result) => result.status === 201 || result.status === 200,
    'not rate limited': (result) => result.status !== 429,
  });

  if (__ITER % 10 === 0) {
    const list = http.get(`${BASE_URL}/api/v1/usage-events?limit=20`, params);
    check(list, { 'list 2xx': (result) => result.status === 200 });
  }
}
