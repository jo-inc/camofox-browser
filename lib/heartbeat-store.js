// lib/heartbeat-store.js -- Local persistence for the instance heartbeat.
// File I/O only (no network) so the scanner's "file read + network send"
// pattern stays isolated from lib/heartbeat.js.

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export const INSTANCE_ID_FILE = 'instance-id';
export const LAST_SENT_FILE = 'heartbeat-last-sent';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidInstanceId(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * Read the persisted instance UUID, or create and persist a new random one.
 * Returns null when the data directory cannot be written (heartbeat is skipped).
 */
export function getOrCreateInstanceId(dataDir) {
  if (!dataDir) return null;
  const idPath = path.join(dataDir, INSTANCE_ID_FILE);
  try {
    const existing = fs.readFileSync(idPath, 'utf8').trim();
    if (isValidInstanceId(existing)) return existing.toLowerCase();
  } catch {
    // Missing or unreadable -- fall through and create one.
  }

  const id = crypto.randomUUID();
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(idPath, `${id}\n`, { mode: 0o600 });
    return id;
  } catch {
    return null;
  }
}

/** Read the last successful heartbeat timestamp (epoch ms), or 0 if absent/invalid. */
export function readLastSent(dataDir) {
  if (!dataDir) return 0;
  try {
    const raw = fs.readFileSync(path.join(dataDir, LAST_SENT_FILE), 'utf8').trim();
    const ts = Number(raw);
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  } catch {
    return 0;
  }
}

/** Persist the last successful heartbeat timestamp. Returns false on write failure. */
export function writeLastSent(dataDir, timestamp) {
  if (!dataDir) return false;
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dataDir, LAST_SENT_FILE), `${timestamp}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}
