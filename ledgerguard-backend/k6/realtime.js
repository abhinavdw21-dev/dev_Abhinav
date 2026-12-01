import { WebSocket } from 'k6/experimental/websockets';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

/**
 * Socket.io v4 over raw Engine.IO frames (k6 has no socket.io client).
 *
 *   BASE_URL=http://localhost:4000 \
 *   TENANT_TOKEN=$(npm run --silent token -- --tenant realtime) \
 *   k6 run k6/realtime.js
 *
 * Frame cheat-sheet:
 *   server -> 0{"sid":...}                     engine.io open
 *   client -> 40{"token":"<jwt>"}              socket.io CONNECT (auth payload)
 *   server -> 40{"sid":...}                    namespace connected
 *   server -> 42["realtime:ready", {...}]      our handshake event
 *   client -> 42["realtime:subscribe", {...}]  replay from a cursor
 *   server -> 42["realtime:event", {...}]      delivered events
 *   server -> 42["realtime:synced", {...}]     replay finished
 */
const BASE_URL = __ENV.BASE_URL || 'http://localhost:4000';
const TOKEN = __ENV.TENANT_TOKEN || '';
const SOCKET_PATH = __ENV.SOCKET_PATH || '/realtime';

if (!TOKEN) {
  throw new Error('TENANT_TOKEN is required: npm run token -- --tenant realtime');
}

const wsUrl = `${BASE_URL.replace(/^http/, 'ws')}${SOCKET_PATH}/?EIO=4&transport=websocket`;

const connectMs = new Trend('realtime_connect_ms', true);
const replayedEvents = new Counter('realtime_replayed_events');

export const options = {
  vus: 5,
  iterations: 10,
  thresholds: {
    realtime_connect_ms: ['p(95)<1500'],
    checks: ['rate>0.99'],
  },
  tags: { scenario: 'realtime' },
};

export default function () {
  let ready = false;
  let synced = false;
  let failure = null;
  let replayed = 0;
  let startedAt = Date.now();
  let readyAt = 0;

  const ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    startedAt = Date.now();
    ws.send(`40${JSON.stringify({ token: TOKEN })}`);
  };

  ws.onmessage = (message) => {
    const data = typeof message.data === 'string' ? message.data : '';
    if (!data.startsWith('42')) {
      if (data.startsWith('44')) {
        // namespace error, e.g. unauthorized
        failure = data.slice(2);
      }
      return;
    }

    let event;
    let payload;
    try {
      [event, payload] = JSON.parse(data.slice(2));
    } catch (_error) {
      failure = 'unparseable frame';
      return;
    }

    if (event === 'realtime:ready') {
      ready = true;
      readyAt = Date.now();
      ws.send(`42${JSON.stringify(['realtime:subscribe', { lastEventSeq: 0 }])}`);
      return;
    }

    if (event === 'realtime:event') {
      replayed += 1;
      return;
    }

    if (event === 'realtime:synced') {
      synced = true;
      check(payload, {
        'replay ack is ok': (body) => body.ok === true,
        'cursor is a number': (body) => typeof body.lastEventSeq === 'number',
      });
      ws.close();
    }
  };

  ws.onerror = () => {
    failure = 'websocket error';
  };

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (synced) break;
    sleep(0.05);
  }

  if (!synced) {
    failure = failure || 'timed out waiting for realtime:synced';
    ws.close();
  }

  if (readyAt > 0) connectMs.add(readyAt - startedAt);
  replayedEvents.add(replayed);

  check(
    { ready, synced, failure },
    {
      'handshake completed': (state) => state.ready === true,
      'replay completed': (state) => state.synced === true,
      'no socket error': (state) => state.failure === null,
    },
  );

  sleep(0.2);
}
