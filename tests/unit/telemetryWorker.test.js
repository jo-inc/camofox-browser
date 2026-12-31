/**
 * Tests for the Cloudflare Worker telemetry routes (/heartbeat, /stats) and
 * the existing /report, /source, /health behavior.
 *
 * Loads the real worker source (types stripped by tests/helpers/loadWorker.js)
 * against an in-memory KV namespace. No fs imports in this file.
 */
import { describe, test, expect, beforeAll, beforeEach, afterEach } from '@jest/globals';
import { jest } from '@jest/globals';
import { loadWorker } from '../helpers/loadWorker.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';
const UUID_D = '44444444-4444-4444-8444-444444444444';
const STATS_TOKEN = 'test-stats-token';
const DAY_TTL_SECONDS = 35 * 24 * 60 * 60;

let worker;
let ipCounter = 0;
let originalFetch;
let logSpy;

function fnv1a(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = (hash * 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function nextIp() {
  ipCounter++;
  return `203.0.113.${ipCounter % 250}:${ipCounter}`;
}

function createFakeKV({ pageSize = 1000 } = {}) {
  const store = new Map();
  return {
    store,
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt && entry.expiresAt <= Date.now()) {
        store.delete(key);
        return null;
      }
      return entry.value;
    },
    async put(key, value, options = {}) {
      const expiresAt = options.expirationTtl ? Date.now() + options.expirationTtl * 1000 : null;
      store.set(key, {
        value,
        metadata: options.metadata ?? null,
        expirationTtl: options.expirationTtl ?? null,
        expiresAt,
      });
    },
    async list({ prefix = '', cursor } = {}) {
      const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = names.slice(start, start + pageSize);
      const next = start + pageSize;
      const list_complete = next >= names.length;
      return {
        keys: page.map((name) => ({ name, metadata: store.get(name)?.metadata ?? null })),
        list_complete,
        cursor: list_complete ? undefined : String(next),
      };
    },
  };
}

function makeEnv(overrides = {}) {
  return {
    GH_APP_ID: '123',
    GH_INSTALL_ID: '456',
    GH_PRIVATE_KEY: 'not-used-in-heartbeat-tests',
    STATS_TOKEN,
    TELEMETRY: createFakeKV(),
    ...overrides,
  };
}

function heartbeatPayload(overrides = {}) {
  return {
    instanceId: UUID_A,
    version: '1.20.0',
    platform: 'linux',
    nodeVersion: 'v24.22.1',
    ...overrides,
  };
}

async function makeTestPrivateKey() {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const der = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey);
  return Buffer.from(new Uint8Array(der)).toString('base64');
}

async function postHeartbeat(env, payload, { ip = nextIp(), rawBody } = {}) {
  const body = rawBody !== undefined ? rawBody : JSON.stringify(payload);
  return worker.fetch(new Request('https://relay.example.com/heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body,
  }), env);
}

async function getStats(env, token = STATS_TOKEN) {
  const headers = token === null ? {} : { Authorization: `Bearer ${token}` };
  return worker.fetch(new Request('https://relay.example.com/stats', { headers }), env);
}

function putInstance(kv, uuid, { version = '1.20.0', platform = 'linux', lastSeen, metadata = true } = {}) {
  const record = {
    firstSeen: lastSeen,
    lastSeen,
    version,
    platform,
  };
  const options = metadata ? { metadata: { version, platform, lastSeen } } : undefined;
  return kv.put(`inst:${uuid}`, JSON.stringify(record), options);
}

beforeAll(async () => {
  worker = await loadWorker();
});

beforeEach(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('unexpected network call'); };
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  jest.restoreAllMocks();
});

describe('POST /heartbeat', () => {

  test('records a valid heartbeat in KV', async () => {
    const env = makeEnv();
    const res = await postHeartbeat(env, heartbeatPayload());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });

    const inst = env.TELEMETRY.store.get(`inst:${UUID_A}`);
    expect(inst).toBeDefined();
    const record = JSON.parse(inst.value);
    expect(record).toEqual({
      firstSeen: expect.any(String),
      lastSeen: expect.any(String),
      version: '1.20.0',
      platform: 'linux',
    });
    expect(record.firstSeen).toBe(record.lastSeen);
    expect(inst.metadata).toEqual({
      version: '1.20.0',
      platform: 'linux',
      lastSeen: record.lastSeen,
    });

    const dayKeys = [...env.TELEMETRY.store.keys()].filter((k) => k.startsWith('day:'));
    expect(dayKeys).toHaveLength(1);
    expect(dayKeys[0]).toMatch(new RegExp(`^day:\\d{4}-\\d{2}-\\d{2}:${UUID_A}$`));
    const dayEntry = env.TELEMETRY.store.get(dayKeys[0]);
    expect(dayEntry.value).toBe('1');
    expect(dayEntry.expirationTtl).toBe(DAY_TTL_SECONDS);
  });

  test('preserves firstSeen and updates lastSeen/version/platform on repeat heartbeats', async () => {
    const env = makeEnv();
    const firstSeen = '2026-01-01T00:00:00.000Z';
    await env.TELEMETRY.put(`inst:${UUID_A}`, JSON.stringify({
      firstSeen,
      lastSeen: firstSeen,
      version: '1.19.0',
      platform: 'darwin',
    }));

    const res = await postHeartbeat(env, heartbeatPayload({ version: '1.20.0', platform: 'linux' }));
    expect(res.status).toBe(200);
    const record = JSON.parse(env.TELEMETRY.store.get(`inst:${UUID_A}`).value);
    expect(record.firstSeen).toBe(firstSeen);
    expect(record.lastSeen).not.toBe(firstSeen);
    expect(record.version).toBe('1.20.0');
    expect(record.platform).toBe('linux');
  });

  test('normalizes uppercase UUID and platform to lowercase', async () => {
    const env = makeEnv();
    const res = await postHeartbeat(env, heartbeatPayload({
      instanceId: UUID_A.toUpperCase(),
      platform: 'LINUX',
    }));
    expect(res.status).toBe(200);
    expect(env.TELEMETRY.store.has(`inst:${UUID_A}`)).toBe(true);
    expect(JSON.parse(env.TELEMETRY.store.get(`inst:${UUID_A}`).value).platform).toBe('linux');
  });

  test('rejects invalid payloads with 400', async () => {
    const env = makeEnv();
    const invalid = [
      null,
      'not-an-object',
      [],
      {},
      heartbeatPayload({ instanceId: 'not-a-uuid' }),
      heartbeatPayload({ instanceId: '11111111111141118111111111111111' }),
      heartbeatPayload({ version: '1.20' }),
      heartbeatPayload({ version: 'v1.20.0' }),
      heartbeatPayload({ version: 'unknown' }),
      heartbeatPayload({ version: '1.20.0-' }),
      heartbeatPayload({ version: '1.20.0' + 'x'.repeat(64) }),
      heartbeatPayload({ platform: '<script>' }),
      heartbeatPayload({ platform: 'x'.repeat(33) }),
      heartbeatPayload({ nodeVersion: 'evil' }),
      heartbeatPayload({ nodeVersion: 'v24.22.1' + 'x'.repeat(32) }),
      { ...heartbeatPayload(), hostname: 'secret-host' },
      { ...heartbeatPayload(), ip: '1.2.3.4' },
      { instanceId: UUID_A, version: '1.20.0', platform: 'linux' },
    ];
    for (const payload of invalid) {
      const res = await postHeartbeat(env, payload);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid payload' });
    }
    expect(env.TELEMETRY.store.size).toBe(0);
  });

  test('rejects invalid JSON with 400', async () => {
    const env = makeEnv();
    const res = await postHeartbeat(env, null, { rawBody: '{not json' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid json' });
  });

  test('returns 503 when the KV binding is missing', async () => {
    const env = makeEnv({ TELEMETRY: undefined });
    const res = await postHeartbeat(env, heartbeatPayload());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'storage unavailable' });
  });

  test('returns 500 when KV writes fail', async () => {
    const env = makeEnv({
      TELEMETRY: {
        async get() { return null; },
        async put() { throw new Error('kv down'); },
        async list() { return { keys: [], list_complete: true }; },
      },
    });
    const res = await postHeartbeat(env, heartbeatPayload());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'storage error' });
  });

  test('rate limits excessive heartbeats per IP', async () => {
    const env = makeEnv();
    const ip = '198.51.100.77';
    for (let i = 0; i < 600; i++) {
      const res = await postHeartbeat(env, heartbeatPayload(), { ip });
      expect(res.status).toBe(200);
    }
    const limited = await postHeartbeat(env, heartbeatPayload(), { ip });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate limited' });
  });

  test('logs a structured line without IP or instanceId', async () => {
    const env = makeEnv();
    const ip = '198.51.100.88';
    await postHeartbeat(env, heartbeatPayload(), { ip });
    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = logSpy.mock.calls[0][0];
    expect(JSON.parse(line)).toEqual({
      type: 'heartbeat',
      version: '1.20.0',
      platform: 'linux',
      outcome: 'recorded',
    });
    expect(line).not.toContain(ip);
    expect(line).not.toContain(UUID_A);
  });
});

describe('GET /stats', () => {

  test('returns 404 when STATS_TOKEN is not configured', async () => {
    const env = makeEnv({ STATS_TOKEN: undefined });
    const res = await getStats(env, null);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not found' });
  });

  test('returns 401 for missing or wrong bearer token', async () => {
    const env = makeEnv();
    for (const token of [null, '', 'wrong-token']) {
      const res = await getStats(env, token);
      expect(res.status).toBe(401);
      expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
      expect(await res.json()).toEqual({ error: 'unauthorized' });
    }
  });

  test('returns unique, active, version, and platform counts', async () => {
    const env = makeEnv();
    const now = Date.now();
    const iso = (msAgo) => new Date(now - msAgo).toISOString();
    const HOUR = 60 * 60 * 1000;
    const DAY = 24 * HOUR;

    await putInstance(env.TELEMETRY, UUID_A, { version: '1.20.0', platform: 'linux', lastSeen: iso(1 * HOUR) });
    await putInstance(env.TELEMETRY, UUID_B, { version: '1.20.0', platform: 'darwin', lastSeen: iso(3 * DAY) });
    await putInstance(env.TELEMETRY, UUID_C, { version: '1.19.0', platform: 'linux', lastSeen: iso(10 * DAY) });
    await putInstance(env.TELEMETRY, UUID_D, { version: '1.18.1', platform: 'win32', lastSeen: iso(40 * DAY) });

    const res = await getStats(env);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({
      uniqueInstances: 4,
      active24h: 1,
      active7d: 2,
      active30d: 3,
      byVersion: { '1.20.0': 2, '1.19.0': 1, '1.18.1': 1 },
      byPlatform: { linux: 2, darwin: 1, win32: 1 },
    });
  });

  test('paginates KV list results', async () => {
    const env = makeEnv({ TELEMETRY: createFakeKV({ pageSize: 1 }) });
    const now = new Date().toISOString();
    await putInstance(env.TELEMETRY, UUID_A, { lastSeen: now });
    await putInstance(env.TELEMETRY, UUID_B, { lastSeen: now });
    await putInstance(env.TELEMETRY, UUID_C, { lastSeen: now });

    const res = await getStats(env);
    expect(res.status).toBe(200);
    const stats = await res.json();
    expect(stats.uniqueInstances).toBe(3);
    expect(stats.active24h).toBe(3);
  });

  test('falls back to reading the value when KV metadata is missing', async () => {
    const env = makeEnv();
    const now = new Date().toISOString();
    await putInstance(env.TELEMETRY, UUID_A, {
      version: '1.20.0',
      platform: 'linux',
      lastSeen: now,
      metadata: false,
    });

    const res = await getStats(env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      uniqueInstances: 1,
      active24h: 1,
      active7d: 1,
      active30d: 1,
      byVersion: { '1.20.0': 1 },
      byPlatform: { linux: 1 },
    });
  });

  test('returns 503 when KV is missing and 500 when KV list fails', async () => {
    const missing = makeEnv({ TELEMETRY: undefined });
    expect((await getStats(missing)).status).toBe(503);

    const broken = makeEnv({
      TELEMETRY: {
        async get() { return null; },
        async put() {},
        async list() { throw new Error('kv down'); },
      },
    });
    expect((await getStats(broken)).status).toBe(500);
  });
});

describe('existing routes unchanged', () => {

  test('GET /health', async () => {
    const res = await worker.fetch(new Request('https://relay.example.com/health'), makeEnv());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  test('GET /source', async () => {
    const res = await worker.fetch(new Request('https://relay.example.com/source'), makeEnv());
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.commit).toBe('__COMMIT_SHA__');
    expect(data.sha256).toBe('__SOURCE_SHA256__');
  });

  test('POST /report rejects invalid payloads and logs the outcome', async () => {
    const res = await worker.fetch(new Request('https://relay.example.com/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': nextIp() },
      body: JSON.stringify({ type: 'crash' }),
    }), makeEnv());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid payload' });
    expect(JSON.parse(logSpy.mock.calls[0][0])).toEqual({ type: 'report', outcome: 'invalid_payload' });
  });

  test('POST /report creates an issue, dedupes repeats, and logs without IPs', async () => {
    const calls = [];
    globalThis.fetch = async (url, opts = {}) => {
      calls.push({ url: String(url), method: opts.method || 'GET' });
      if (String(url).includes('/access_tokens')) {
        return { ok: true, json: async () => ({ token: 'ghs_test' }) };
      }
      if (String(url).includes('/search/issues')) {
        return { ok: true, json: async () => ({ items: [] }) };
      }
      if (String(url).endsWith('/issues')) {
        return { ok: true, json: async () => ({ html_url: 'https://github.com/jo-inc/camofox-browser/issues/1' }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    const signature = fnv1a('Error|Error|boom');
    const payload = {
      type: 'Error',
      signature,
      title: `[${signature}] Error: boom`,
      body: '> Auto-reported by camofox-crash-reporter. All data is anonymized.\n\n## Environment\n- **version:** 1.20.0\n- **node:** v24.22.1\n- **platform:** linux\n- **uptime:** 1 min\n\n## Error\n```\nboom\n```',
      labels: ['crash', 'auto-report'],
      version: '1.20.0',
    };
    const env = makeEnv({ GH_PRIVATE_KEY: await makeTestPrivateKey() });
    const ip = '198.51.100.99';
    const makeRequest = () => new Request('https://relay.example.com/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify(payload),
    });

    const created = await worker.fetch(makeRequest(), env);
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual({
      status: 'created',
      url: 'https://github.com/jo-inc/camofox-browser/issues/1',
    });
    expect(JSON.parse(logSpy.mock.calls[0][0])).toEqual({
      type: 'Error',
      version: '1.20.0',
      platform: 'linux',
      outcome: 'created',
    });
    expect(logSpy.mock.calls[0][0]).not.toContain(ip);

    const deduped = await worker.fetch(makeRequest(), env);
    expect(deduped.status).toBe(200);
    expect(await deduped.json()).toEqual({ status: 'deduped' });
    expect(JSON.parse(logSpy.mock.calls[1][0])).toEqual({
      type: 'Error',
      version: '1.20.0',
      platform: 'linux',
      outcome: 'deduped',
    });
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });
});
