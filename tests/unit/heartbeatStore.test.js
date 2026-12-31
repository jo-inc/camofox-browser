/**
 * Tests for the local heartbeat persistence (instance-id + last-sent timestamp).
 *
 * Pure fs tests -- no network imports (scanner isolation: file I/O stays out of
 * network-capable test files).
 */
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  INSTANCE_ID_FILE,
  LAST_SENT_FILE,
  isValidInstanceId,
  getOrCreateInstanceId,
  readLastSent,
  writeLastSent,
} from '../../lib/heartbeat-store.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let dataDir;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camofox-heartbeat-store-'));
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('instance id persistence', () => {

  test('creates a random UUID on first run and persists it to instance-id', () => {
    const id = getOrCreateInstanceId(dataDir);
    expect(id).toMatch(UUID_RE);
    const file = path.join(dataDir, INSTANCE_ID_FILE);
    expect(fs.readFileSync(file, 'utf8').trim()).toBe(id);
  });

  test('returns the same id on subsequent runs', () => {
    const first = getOrCreateInstanceId(dataDir);
    const second = getOrCreateInstanceId(dataDir);
    expect(second).toBe(first);
  });

  test('replaces an invalid instance-id file with a fresh UUID', () => {
    const file = path.join(dataDir, INSTANCE_ID_FILE);
    fs.writeFileSync(file, 'not-a-uuid\n');
    const id = getOrCreateInstanceId(dataDir);
    expect(id).toMatch(UUID_RE);
    expect(fs.readFileSync(file, 'utf8').trim()).toBe(id);
  });

  test('normalizes an existing uppercase UUID to lowercase', () => {
    const upper = 'AABBCCDD-1122-4333-8444-5566778899AA';
    fs.writeFileSync(path.join(dataDir, INSTANCE_ID_FILE), `${upper}\n`);
    expect(getOrCreateInstanceId(dataDir)).toBe(upper.toLowerCase());
  });

  test('returns null when the data directory cannot be created', () => {
    const fileAsDir = path.join(dataDir, 'not-a-dir');
    fs.writeFileSync(fileAsDir, 'x');
    expect(getOrCreateInstanceId(fileAsDir)).toBeNull();
  });

  test('returns null for an empty data directory', () => {
    expect(getOrCreateInstanceId('')).toBeNull();
  });

  test('validates UUID shape', () => {
    expect(isValidInstanceId('aabbccdd-1122-4333-8444-5566778899aa')).toBe(true);
    expect(isValidInstanceId('not-a-uuid')).toBe(false);
    expect(isValidInstanceId('aabbccdd1122433384445566778899aa')).toBe(false);
    expect(isValidInstanceId(null)).toBe(false);
  });
});

describe('last-sent persistence', () => {

  test('returns 0 when no timestamp has been persisted', () => {
    expect(readLastSent(dataDir)).toBe(0);
  });

  test('persists and reads back the last-sent timestamp', () => {
    const ts = 1_700_000_000_000;
    expect(writeLastSent(dataDir, ts)).toBe(true);
    expect(fs.readFileSync(path.join(dataDir, LAST_SENT_FILE), 'utf8').trim()).toBe(String(ts));
    expect(readLastSent(dataDir)).toBe(ts);
  });

  test('ignores invalid or non-positive persisted timestamps', () => {
    const file = path.join(dataDir, LAST_SENT_FILE);
    fs.writeFileSync(file, 'not-a-number\n');
    expect(readLastSent(dataDir)).toBe(0);
    fs.writeFileSync(file, '0\n');
    expect(readLastSent(dataDir)).toBe(0);
    fs.writeFileSync(file, '-5\n');
    expect(readLastSent(dataDir)).toBe(0);
  });

  test('returns false when the timestamp cannot be written', () => {
    const fileAsDir = path.join(dataDir, 'not-a-dir');
    fs.writeFileSync(fileAsDir, 'x');
    expect(writeLastSent(fileAsDir, 123)).toBe(false);
  });

  test('returns 0 for an empty data directory', () => {
    expect(readLastSent('')).toBe(0);
    expect(writeLastSent('', 123)).toBe(false);
  });
});
