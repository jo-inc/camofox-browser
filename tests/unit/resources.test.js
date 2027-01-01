import { describe, expect, test } from '@jest/globals';
import {
  browserProcessNameRssMb,
  collectResourceSnapshot,
  isBrowserRssSupported,
} from '../../lib/resources.js';

describe('browserProcessNameRssMb', () => {
  test('returns null on non-linux platforms or no browser processes', () => {
    const value = browserProcessNameRssMb();
    expect(value === null || Number.isInteger(value)).toBe(true);
  });
});

describe('isBrowserRssSupported', () => {
  test('browser RSS collection is linux-only', () => {
    expect(isBrowserRssSupported('linux')).toBe(true);
    expect(isBrowserRssSupported('darwin')).toBe(false);
    expect(isBrowserRssSupported('win32')).toBe(false);
  });
});

describe('collectResourceSnapshot diagnostics', () => {
  test('includes external and arrayBuffers memory fields', () => {
    const snap = collectResourceSnapshot();
    expect(typeof snap.nodeExternalMb).toBe('number');
    expect(typeof snap.nodeArrayBuffersMb).toBe('number');
    expect(snap.memoryUsage).toEqual({
      rssMb: snap.nodeRssMb,
      heapTotalMb: snap.nodeHeapTotalMb,
      heapUsedMb: snap.nodeHeapUsedMb,
      externalMb: snap.nodeExternalMb,
      arrayBuffersMb: snap.nodeArrayBuffersMb,
    });
  });

  test('reports browser RSS support for the current platform', () => {
    const snap = collectResourceSnapshot();
    expect(snap.browserRssSupported).toBe(process.platform === 'linux');
  });

  test('includes active handle/request breakdowns', () => {
    const snap = collectResourceSnapshot();
    if (snap.activeHandles != null) {
      expect(snap.activeHandlesByType).not.toBeNull();
      expect(Object.values(snap.activeHandlesByType).reduce((a, b) => a + b, 0)).toBe(snap.activeHandles);
    }
    if (snap.activeRequests != null) {
      expect(snap.activeRequestsByType).not.toBeNull();
      expect(Object.values(snap.activeRequestsByType).reduce((a, b) => a + b, 0)).toBe(snap.activeRequests);
    }
  });

  test('includes loadavg, resourceUsage, cgroup cpu.stat, and PSI where available', () => {
    const snap = collectResourceSnapshot();
    expect(Array.isArray(snap.loadavg)).toBe(true);
    expect(snap.loadavg).toHaveLength(3);
    expect(snap.resourceUsage).not.toBeNull();
    expect(typeof snap.resourceUsage.maxRssMb).toBe('number');
    expect(typeof snap.resourceUsage.majorPageFault).toBe('number');
    expect(typeof snap.resourceUsage.minorPageFault).toBe('number');
    expect(typeof snap.resourceUsage.voluntaryContextSwitches).toBe('number');
    expect(typeof snap.resourceUsage.involuntaryContextSwitches).toBe('number');
    if (process.platform === 'linux') {
      expect(snap.cgroupCpuStat === null || typeof snap.cgroupCpuStat === 'object').toBe(true);
      expect(snap.pressure === null || typeof snap.pressure === 'object').toBe(true);
      if (snap.pressure?.cpu) expect(snap.pressure.cpu.some).toBeTruthy();
    } else {
      expect(snap.cgroupCpuStat).toBeNull();
      expect(snap.pressure).toBeNull();
    }
  });

  test('passes through browserAlive when provided by the caller', () => {
    expect(collectResourceSnapshot({ browserAlive: true }).browserAlive).toBe(true);
    expect(collectResourceSnapshot({ browserAlive: false }).browserAlive).toBe(false);
  });
});
