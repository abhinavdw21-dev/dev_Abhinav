import http from 'k6/http';
import encoding from 'k6/encoding';
import { check, sleep } from 'k6';

/**
 * One-user smoke test: proves the deployed API can do the full happy path.
 *
 *   BASE_URL=https://api.example.com \
 *   TENANT_TOKEN=$(npm run --silent token -- --tenant demo) \
 *   k6 run k6/smoke.js
 */
const BASE_URL = __ENV.BASE_URL || 'http://localhost:4000';
const TOKEN = __ENV.TENANT_TOKEN || '';

if (!TOKEN) {
  throw new Error('TENANT_TOKEN is required: npm run token -- --tenant demo');
}

export const options = {
  vus: 1,
  iterations: 10,
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<400'],
    checks: ['rate>0.99'],
  },
  tags: { scenario: 'smoke' },
};

const params = {
  headers: {
    Authorization: `Bearer ${TOKEN}`,
    'Content-Type': 'application/json',
  },
};

function b64(value) {
  return encoding.b64encode(value);
}

function sealed(label) {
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
  const health = http.get(`${BASE_URL}/health/ready`);
  check(health, {
    'ready is 200': (response) => response.status === 200,
    'ready reports dependencies up': (response) => {
      try {
        const body = response.json();
        return body.checks.mongo === 'up' && body.checks.redis === 'up';
      } catch (_error) {
        return false;
      }
    },
  });

  const key = `smoke-${__VU}-${__ITER}-${Date.now()}`;
  const ingest = http.post(
    `${BASE_URL}/api/v1/usage-events`,
    JSON.stringify({
      source: 'k6-smoke',
      metric: 'api_calls',
      idempotencyKey: key,
      occurredAt: new Date().toISOString(),
      encryptedPayload: sealed(key),
    }),
    params,
  );

  check(ingest, {
    'ingest accepted': (response) => response.status === 201 || response.status === 200,
    'ingest never returns the plaintext': (response) => !response.body.includes('"amount"'),
  });

  const retry = http.post(
    `${BASE_URL}/api/v1/usage-events`,
    JSON.stringify({
      source: 'k6-smoke',
      metric: 'api_calls',
      idempotencyKey: key,
      occurredAt: new Date().toISOString(),
      encryptedPayload: sealed(key),
    }),
    params,
  );

  check(retry, {
    'retry is idempotent': (response) => response.status === 200,
  });

  const list = http.get(`${BASE_URL}/api/v1/usage-events?limit=5`, params);
  check(list, { 'usage list is 200': (response) => response.status === 200 });

  const ledger = http.get(`${BASE_URL}/api/v1/ledger/verify`, params);
  check(ledger, {
    'ledger verifies': (response) => response.status === 200 && response.json().data.ok === true,
  });

  const metrics = http.get(`${BASE_URL}/metrics`);
  check(metrics, { 'metrics are exposed': (response) => response.status === 200 });

  sleep(1);
}
