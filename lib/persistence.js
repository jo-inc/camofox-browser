import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

function getUserPersistencePaths(profileDir, userId) {
  const rootDir = path.resolve(profileDir);
  const safeUserDir = crypto
    .createHash('sha256')
    .update(String(userId))
    .digest('hex')
    .slice(0, 32);

  const userDir = path.join(rootDir, safeUserDir);
  return {
    rootDir,
    userDir,
    storageStatePath: path.join(userDir, 'storage-state.json'),
    metaPath: path.join(userDir, 'meta.json'),
  };
}

async function loadPersistedStorageState(profileDir, userId, logger = console) {
  if (!profileDir) return undefined;

  const { storageStatePath } = getUserPersistencePaths(profileDir, userId);

  try {
    const raw = await fs.readFile(storageStatePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return undefined;
    if (!Array.isArray(parsed.cookies)) return undefined;
    if (parsed.origins !== undefined && !Array.isArray(parsed.origins)) return undefined;
    return storageStatePath;
  } catch (err) {
    if (err?.code === 'ENOENT') return undefined;
    logger?.warn?.('failed to load persisted storage state', {
      userId: String(userId),
      storageStatePath,
      error: err?.message || String(err),
    });
    return undefined;
  }
}

const DEFAULT_STORAGE_STATE_TIMEOUT_MS = 30000;

function raceStorageStateWithTimeout(storageStatePromise, timeoutMs, tmpStoragePath) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return storageStatePromise;
  }

  let timedOut = false;
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`context.storageState timed out after ${timeoutMs}ms`);
      err.code = 'STORAGE_STATE_TIMEOUT';
      reject(err);
    }, timeoutMs);
    timer.unref?.();
  });

  const guarded = storageStatePromise.then(
    (value) => {
      if (timedOut) {
        fs.unlink(tmpStoragePath).catch(() => {});
      }
      return value;
    },
    (err) => {
      if (timedOut) {
        fs.unlink(tmpStoragePath).catch(() => {});
        return undefined;
      }
      throw err;
    }
  );

  return Promise.race([guarded, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

async function persistStorageState({
  profileDir,
  userId,
  context,
  storageState,
  logger = console,
  indexedDB = false,
  timeoutMs = DEFAULT_STORAGE_STATE_TIMEOUT_MS,
}) {
  if (!profileDir || (!context && !storageState)) {
    return { persisted: false, reason: 'disabled' };
  }

  const { userDir, storageStatePath, metaPath } = getUserPersistencePaths(profileDir, userId);
  const suffix = `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpStoragePath = `${storageStatePath}${suffix}`;
  const tmpMetaPath = `${metaPath}${suffix}`;

  try {
    await fs.mkdir(userDir, { recursive: true });
    if (storageState) {
      await fs.writeFile(tmpStoragePath, JSON.stringify(storageState, null, 2));
    } else {
      const storageStatePromise = context.storageState(
        indexedDB ? { path: tmpStoragePath, indexedDB: true } : { path: tmpStoragePath }
      );
      await raceStorageStateWithTimeout(storageStatePromise, timeoutMs, tmpStoragePath);
    }
    await fs.rename(tmpStoragePath, storageStatePath);
    await fs.writeFile(
      tmpMetaPath,
      JSON.stringify(
        {
          userId: String(userId),
          updatedAt: new Date().toISOString(),
          storageStatePath,
        },
        null,
        2
      )
    );
    await fs.rename(tmpMetaPath, metaPath);
    return { persisted: true, userDir, storageStatePath, metaPath };
  } catch (err) {
    await fs.unlink(tmpStoragePath).catch(() => {});
    await fs.unlink(tmpMetaPath).catch(() => {});
    const isTimeout = err?.code === 'STORAGE_STATE_TIMEOUT';
    logger?.warn?.('failed to persist storage state', {
      userId: String(userId),
      storageStatePath,
      reason: isTimeout ? 'timeout' : 'error',
      error: err?.message || String(err),
    });
    return { persisted: false, reason: isTimeout ? 'timeout' : 'error', error: err };
  }
}

export {
  DEFAULT_STORAGE_STATE_TIMEOUT_MS,
  getUserPersistencePaths,
  loadPersistedStorageState,
  persistStorageState,
};
