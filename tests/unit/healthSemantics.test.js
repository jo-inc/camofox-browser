'use strict';

/**
 * Tests for /health endpoint semantics:
 * - 200 when browser running
 * - 200 when browser intentionally idle-stopped (idle_shutdown, admin_stop)
 * - 503 when browser unexpectedly missing (browser_disconnected, memory_pressure, etc.)
 * - 503 with launchState "install_error" when a fatal browser install failed
 */

const INTENTIONAL_STOP_REASONS = new Set(['idle_shutdown', 'admin_stop']);

function computeHealthResponse({ browserConnected, lastStopReason, isRecovering, launchState }) {
  if (isRecovering) {
    return { status: 503, body: { ok: false, recovering: true } };
  }
  if (!browserConnected && launchState === 'install_error') {
    return { status: 503, body: { ok: false, browserRunning: false, launchState } };
  }
  if (!browserConnected && lastStopReason && !INTENTIONAL_STOP_REASONS.has(lastStopReason)) {
    return {
      status: 503,
      body: { ok: false, browserRunning: false, reason: lastStopReason, ...(launchState ? { launchState } : {}) },
    };
  }
  return {
    status: 200,
    body: { ok: true, browserRunning: browserConnected, ...(launchState ? { launchState } : {}) },
  };
}

describe('health endpoint semantics', () => {
  test('returns 200 when browser is connected', () => {
    const r = computeHealthResponse({ browserConnected: true, lastStopReason: null, isRecovering: false });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });

  test('returns 200 when browser idle-stopped intentionally', () => {
    const r = computeHealthResponse({ browserConnected: false, lastStopReason: 'idle_shutdown', isRecovering: false });
    expect(r.status).toBe(200);
  });

  test('returns 200 when browser admin-stopped', () => {
    const r = computeHealthResponse({ browserConnected: false, lastStopReason: 'admin_stop', isRecovering: false });
    expect(r.status).toBe(200);
  });

  test('returns 503 when browser disconnected unexpectedly', () => {
    const r = computeHealthResponse({ browserConnected: false, lastStopReason: 'browser_disconnected', isRecovering: false });
    expect(r.status).toBe(503);
    expect(r.body.reason).toBe('browser_disconnected');
  });

  test('returns 503 for memory_pressure', () => {
    const r = computeHealthResponse({ browserConnected: false, lastStopReason: 'memory_pressure', isRecovering: false });
    expect(r.status).toBe(503);
  });

  test('returns 503 for browser_rss_pressure', () => {
    const r = computeHealthResponse({ browserConnected: false, lastStopReason: 'browser_rss_pressure', isRecovering: false });
    expect(r.status).toBe(503);
  });

  test('returns 503 when recovering', () => {
    const r = computeHealthResponse({ browserConnected: false, lastStopReason: 'idle_shutdown', isRecovering: true });
    expect(r.status).toBe(503);
    expect(r.body.recovering).toBe(true);
  });

  test('returns 200 when no stop reason (fresh start, browser not yet launched)', () => {
    const r = computeHealthResponse({ browserConnected: false, lastStopReason: null, isRecovering: false });
    expect(r.status).toBe(200);
  });

  test('returns 503 for browser_restart reasons', () => {
    const r = computeHealthResponse({ browserConnected: false, lastStopReason: 'browser_restart:nav_failures', isRecovering: false });
    expect(r.status).toBe(503);
  });

  test('returns 503 with launchState install_error when browser install failed', () => {
    const r = computeHealthResponse({
      browserConnected: false,
      lastStopReason: null,
      isRecovering: false,
      launchState: 'install_error',
    });
    expect(r.status).toBe(503);
    expect(r.body.ok).toBe(false);
    expect(r.body.launchState).toBe('install_error');
  });

  test('keeps returning 200 while the browser installer is running', () => {
    const r = computeHealthResponse({
      browserConnected: false,
      lastStopReason: null,
      isRecovering: false,
      launchState: 'installing',
    });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.launchState).toBe('installing');
  });
});
