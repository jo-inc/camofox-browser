/**
 * Tests for the client instance heartbeat.
 *
 * No fs imports here -- persistence is injected via an in-memory store so this
 * file stays free of the scanner's "file read + network send" pattern.
 */
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { jest } from '@jest/globals';
import {
  createHeartbeat,
  deriveHeartbeatUrl,
  DEFAULT_HEARTBEAT_URL,
  HEARTBEAT_INTERVAL_MS,
} from '../../lib/heartbeat.js';

const UUID = 'aabbccdd-1122-4333-8444-5566778899aa';
const HOUR = 60 * 60 * 1000;

let fetchCalls = [];
let fetchResponse = { ok: true, status: 200 };
const originalFetch = globalThis.fetch;

function makeStore(initial = {}) {
  const state = {
    instanceId: initial.instanceId === undefined ? UUID : initial.instanceId,
    lastSent: initial.lastSent || 0,
    created: 0,
    writes: [],
  };
  return {
    state,
    getOrCreateInstanceId() {
      state.created++;
      return state.instanceId;
    },
    readLastSent() {
      return state.lastSent;
    },
    writeLastSent(_dataDir, ts) {
      state.lastSent = ts;
      state.writes.push(ts);
      return true;
    },
  };
}

function makeHeartbeat(overrides = {}) {
  const { store = makeStore(), now: initialNow = 1_700_000_000_000, ...rest } = overrides;
  let now = initialNow;
  const hb = createHeartbeat({
    crashReportEnabled: true,
    dataDir: '/tmp/camofox-test',
    version: '1.20.0',
    platform: 'linux',
    nodeVersion: 'v24.22.1',
    ...rest,
    now: () => now,
    store,
  });
  return {
    hb,
    store,
    setNow: (value) => { now = value; },
    advance: (ms) => { now += ms; },
  };
}

beforeEach(() => {
  fetchCalls = [];
  fetchResponse = { ok: true, status: 200 };
  globalThis.fetch = async (url, opts) => {
    fetchCalls.push({ url, opts });
    return fetchResponse;
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('deriveHeartbeatUrl', () => {

  test('defaults to the production heartbeat endpoint', () => {
    expect(deriveHeartbeatUrl('')).toBe(DEFAULT_HEARTBEAT_URL);
    expect(deriveHeartbeatUrl(undefined)).toBe(DEFAULT_HEARTBEAT_URL);
    expect(deriveHeartbeatUrl('not a url')).toBe(DEFAULT_HEARTBEAT_URL);
  });

  test('replaces /report with /heartbeat', () => {
    expect(deriveHeartbeatUrl('https://my-relay.example.com/report'))
      .toBe('https://my-relay.example.com/heartbeat');
    expect(deriveHeartbeatUrl('https://my-relay.example.com/api/report'))
      .toBe('https://my-relay.example.com/api/heartbeat');
    expect(deriveHeartbeatUrl('https://my-relay.example.com/report/'))
      .toBe('https://my-relay.example.com/heartbeat');
  });

  test('appends /heartbeat when the override has no /report suffix', () => {
    expect(deriveHeartbeatUrl('https://my-relay.example.com'))
      .toBe('https://my-relay.example.com/heartbeat');
    expect(deriveHeartbeatUrl('https://my-relay.example.com/'))
      .toBe('https://my-relay.example.com/heartbeat');
    expect(deriveHeartbeatUrl('https://my-relay.example.com/telemetry'))
      .toBe('https://my-relay.example.com/telemetry/heartbeat');
  });
});

describe('heartbeat payload', () => {

  test('sends instanceId, version, platform, nodeVersion and nothing else', async () => {
    const { hb } = makeHeartbeat();
    const result = await hb.sendHeartbeat();
    expect(result).toEqual({ sent: true, status: 200 });
    expect(fetchCalls).toHaveLength(1);
    const { url, opts } = fetchCalls[0];
    expect(url).toBe(DEFAULT_HEARTBEAT_URL);
    expect(opts.method).toBe('POST');
    expect(opts.headers['Content-Type']).toBe('application/json');
    const payload = JSON.parse(opts.body);
    expect(payload).toEqual({
      instanceId: UUID,
      version: '1.20.0',
      platform: 'linux',
      nodeVersion: 'v24.22.1',
    });
    expect(Object.keys(payload).sort()).toEqual(['instanceId', 'nodeVersion', 'platform', 'version']);
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  test('uses the heartbeat URL derived from crashReportUrl', async () => {
    const { hb } = makeHeartbeat({ crashReportUrl: 'https://self-hosted.example.com/report' });
    await hb.sendHeartbeat();
    expect(fetchCalls[0].url).toBe('https://self-hosted.example.com/heartbeat');
  });
});

describe('24h dedupe', () => {

  test('skips when a heartbeat was sent within the last 24h', async () => {
    const { hb, store, advance } = makeHeartbeat();
    expect(await hb.sendHeartbeat()).toEqual({ sent: true, status: 200 });
    expect(store.state.lastSent).toBe(1_700_000_000_000);

    advance(23 * HOUR);
    expect(await hb.sendHeartbeat()).toEqual({ sent: false, reason: 'not-due' });
    expect(fetchCalls).toHaveLength(1);

    advance(1 * HOUR);
    expect(await hb.sendHeartbeat()).toEqual({ sent: true, status: 200 });
    expect(fetchCalls).toHaveLength(2);
    expect(store.state.lastSent).toBe(1_700_000_000_000 + HEARTBEAT_INTERVAL_MS);
  });

  test('persists last-sent only after a successful send', async () => {
    const { hb, store } = makeHeartbeat();
    globalThis.fetch = async () => { throw new Error('offline'); };
    expect(await hb.sendHeartbeat()).toEqual({ sent: false, reason: 'network' });
    expect(store.state.lastSent).toBe(0);
    expect(store.state.writes).toHaveLength(0);

    globalThis.fetch = async (url, opts) => {
      fetchCalls.push({ url, opts });
      return { ok: false, status: 500 };
    };
    expect(await hb.sendHeartbeat()).toEqual({ sent: false, reason: 'http-500' });
    expect(store.state.lastSent).toBe(0);
  });

  test('retries on the next call after a failed send', async () => {
    const { hb, store } = makeHeartbeat();
    let attempts = 0;
    globalThis.fetch = async (url, opts) => {
      attempts++;
      fetchCalls.push({ url, opts });
      if (attempts === 1) throw new Error('offline');
      return { ok: true, status: 200 };
    };
    expect(await hb.sendHeartbeat()).toEqual({ sent: false, reason: 'network' });
    expect(await hb.sendHeartbeat()).toEqual({ sent: true, status: 200 });
    expect(fetchCalls).toHaveLength(2);
    expect(store.state.lastSent).toBe(1_700_000_000_000);
  });

  test('isDue reflects the persisted timestamp', () => {
    const { hb, setNow } = makeHeartbeat({ store: makeStore({ lastSent: 1_700_000_000_000 }) });
    setNow(1_700_000_000_000 + 12 * HOUR);
    expect(hb.isDue()).toBe(false);
    setNow(1_700_000_000_000 + 24 * HOUR);
    expect(hb.isDue()).toBe(true);
  });
});

describe('opt-out and failure handling', () => {

  test('disabled heartbeat sends nothing and does not touch the store', async () => {
    const { hb, store } = makeHeartbeat({ crashReportEnabled: false });
    expect(await hb.sendHeartbeat()).toEqual({ sent: false, reason: 'disabled' });
    hb.start();
    await hb.stop();
    expect(fetchCalls).toHaveLength(0);
    expect(store.state.created).toBe(0);
    expect(store.state.writes).toHaveLength(0);
  });

  test('skips when no instance id can be persisted', async () => {
    const { hb } = makeHeartbeat({ store: makeStore({ instanceId: null }) });
    expect(await hb.sendHeartbeat()).toEqual({ sent: false, reason: 'no-instance-id' });
    expect(fetchCalls).toHaveLength(0);
  });

  test('never throws when fetch rejects', async () => {
    const { hb } = makeHeartbeat();
    globalThis.fetch = async () => { throw new Error('network down'); };
    await expect(hb.sendHeartbeat()).resolves.toEqual({ sent: false, reason: 'network' });
  });

  test('never throws when the store throws', async () => {
    const store = {
      getOrCreateInstanceId() { throw new Error('fs error'); },
      readLastSent() { throw new Error('fs error'); },
      writeLastSent() { throw new Error('fs error'); },
    };
    const { hb } = makeHeartbeat({ store });
    await expect(hb.sendHeartbeat()).resolves.toEqual({ sent: false, reason: 'no-instance-id' });
    expect(fetchCalls).toHaveLength(0);
  });
});

describe('start / stop', () => {

  test('start sends immediately and stop awaits the in-flight heartbeat', async () => {
    const { hb } = makeHeartbeat();
    hb.start();
    await hb.stop();
    expect(fetchCalls).toHaveLength(1);
  });

  test('start is a no-op when already started', async () => {
    const { hb } = makeHeartbeat();
    hb.start();
    hb.start();
    await hb.stop();
    expect(fetchCalls).toHaveLength(1);
  });

  test('sends again on the interval timer while running', async () => {
    jest.useFakeTimers();
    try {
      const { hb, advance } = makeHeartbeat({ intervalMs: 1000 });
      hb.start();
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchCalls).toHaveLength(1);

      advance(1000);
      jest.advanceTimersByTime(1000);
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchCalls).toHaveLength(2);

      await hb.stop();
      advance(1000);
      jest.advanceTimersByTime(1000);
      await Promise.resolve();
      expect(fetchCalls).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
