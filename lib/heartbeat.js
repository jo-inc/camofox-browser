// lib/heartbeat.js -- Daily instance heartbeat for camofox-browser.
// Sends a random instance UUID plus version/platform/node version at most once
// per 24h. No IPs, hostnames, user data, or page content. No env reads here;
// config is passed via createHeartbeat(config) from lib/config.js.

import {
  getOrCreateInstanceId,
  readLastSent,
  writeLastSent,
} from './heartbeat-store.js';

export const HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_HEARTBEAT_URL = 'https://camofox-telemetry.askjo.workers.dev/heartbeat';
const HEARTBEAT_TIMEOUT_MS = 5000;

const defaultStore = {
  getOrCreateInstanceId,
  readLastSent,
  writeLastSent,
};

/**
 * Derive the heartbeat endpoint from the crash-report relay URL.
 * `https://relay.example.com/report` -> `https://relay.example.com/heartbeat`.
 */
export function deriveHeartbeatUrl(reportUrl) {
  if (!reportUrl || typeof reportUrl !== 'string') return DEFAULT_HEARTBEAT_URL;
  try {
    const url = new URL(reportUrl);
    const pathname = url.pathname.replace(/\/+$/, '');
    if (pathname.endsWith('/report')) {
      url.pathname = `${pathname.slice(0, -'/report'.length)}/heartbeat`;
    } else {
      url.pathname = `${pathname}/heartbeat`;
    }
    url.hash = '';
    return url.toString();
  } catch {
    return DEFAULT_HEARTBEAT_URL;
  }
}

/**
 * Create a heartbeat client.
 *
 * @param {object} config
 * @param {boolean} [config.crashReportEnabled] - false disables the heartbeat
 * @param {string}  [config.crashReportUrl]     - relay report URL override
 * @param {string}  [config.dataDir]            - directory for instance-id/last-sent
 * @param {string}  [config.version]            - package version
 * @param {string}  [config.platform]           - defaults to process.platform
 * @param {string}  [config.nodeVersion]        - defaults to process.version
 * @param {Function} [config.now]               - clock injection for tests
 * @param {number}  [config.intervalMs]         - heartbeat interval (default 24h)
 * @param {object}  [config.store]              - persistence injection for tests
 */
export function createHeartbeat(config = {}) {
  const enabled = config.crashReportEnabled !== false;
  const dataDir = config.dataDir || '';
  const store = config.store || defaultStore;
  const heartbeatUrl = config.heartbeatUrl || deriveHeartbeatUrl(config.crashReportUrl || '');
  const version = config.version || 'unknown';
  const platform = config.platform || (typeof process !== 'undefined' ? process.platform : 'unknown');
  const nodeVersion = config.nodeVersion || (typeof process !== 'undefined' ? process.version : 'unknown');
  const now = typeof config.now === 'function' ? config.now : () => Date.now();
  const intervalMs = config.intervalMs || HEARTBEAT_INTERVAL_MS;

  let timer = null;
  let inFlight = null;

  function getInstanceId() {
    if (!dataDir) return null;
    try {
      return store.getOrCreateInstanceId(dataDir);
    } catch {
      return null;
    }
  }

  function isDue(at = now()) {
    let lastSent = 0;
    try {
      lastSent = store.readLastSent(dataDir);
    } catch {
      lastSent = 0;
    }
    return !lastSent || at - lastSent >= intervalMs;
  }

  /** Send one heartbeat if due. Never throws. */
  async function sendHeartbeat() {
    if (!enabled) return { sent: false, reason: 'disabled' };
    const instanceId = getInstanceId();
    if (!instanceId) return { sent: false, reason: 'no-instance-id' };
    const at = now();
    if (!isDue(at)) return { sent: false, reason: 'not-due' };

    const payload = { instanceId, version, platform, nodeVersion };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), HEARTBEAT_TIMEOUT_MS);
    try {
      const resp = await fetch(heartbeatUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!resp.ok) return { sent: false, reason: `http-${resp.status}` };
      try {
        store.writeLastSent(dataDir, at);
      } catch {
        // Persistence failure must not break the heartbeat or startup.
      }
      return { sent: true, status: resp.status };
    } catch {
      return { sent: false, reason: 'network' };
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Fire-and-forget on start, then once per interval while running. */
  function start() {
    if (!enabled || timer) return;
    const run = () => {
      inFlight = sendHeartbeat().catch(() => ({ sent: false, reason: 'error' }));
      return inFlight;
    };
    run();
    timer = setInterval(run, intervalMs);
    if (timer.unref) timer.unref();
  }

  async function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (inFlight) await Promise.allSettled([inFlight]);
  }

  return {
    start,
    stop,
    sendHeartbeat,
    isDue,
    getInstanceId,
  };
}
