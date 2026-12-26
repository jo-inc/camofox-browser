import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jest } from '@jest/globals';
import {
  getUserPersistencePaths,
  persistStorageState,
} from '../../lib/persistence.js';
import { createPluginEvents } from '../../lib/plugins.js';
import { register as registerPersistencePlugin } from '../../plugins/persistence/index.js';

describe('persistStorageState timeout and teardown recovery (#15584)', () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'camofox-persist-timeout-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test('times out when context.storageState() stalls and preserves existing state', async () => {
    const userId = 'stalled-user';
    const logger = { warn: jest.fn() };
    const initial = await persistStorageState({
      profileDir: tmpDir,
      userId,
      storageState: { cookies: [{ name: 'sid', value: 'keep' }], origins: [] },
      logger,
    });
    expect(initial.persisted).toBe(true);

    const stalledContext = {
      storageState: jest.fn(() => new Promise(() => {})),
    };

    const startedAt = Date.now();
    const result = await persistStorageState({
      profileDir: tmpDir,
      userId,
      context: stalledContext,
      logger,
      timeoutMs: 50,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.persisted).toBe(false);
    expect(result.reason).toBe('timeout');
    expect(result.error).toBeInstanceOf(Error);
    expect(elapsedMs).toBeLessThan(1000);
    expect(logger.warn).toHaveBeenCalled();

    const { storageStatePath } = getUserPersistencePaths(tmpDir, userId);
    const saved = JSON.parse(await fs.readFile(storageStatePath, 'utf8'));
    expect(saved.cookies).toEqual([{ name: 'sid', value: 'keep' }]);
  });

  test('cleans up late-written temp file without clobbering newer persisted state', async () => {
    const userId = 'late-write-user';
    const logger = { warn: jest.fn() };
    let resolveLateWrite;
    let capturedPath;

    const slowContext = {
      storageState: jest.fn(async ({ path: targetPath }) => {
        capturedPath = targetPath;
        await new Promise((resolve) => {
          resolveLateWrite = resolve;
        });
        await fs.writeFile(targetPath, JSON.stringify({ cookies: [{ name: 'sid', value: 'stale' }], origins: [] }));
      }),
    };

    const timedOut = await persistStorageState({
      profileDir: tmpDir,
      userId,
      context: slowContext,
      logger,
      timeoutMs: 30,
    });
    expect(timedOut.persisted).toBe(false);
    expect(timedOut.reason).toBe('timeout');

    const newer = await persistStorageState({
      profileDir: tmpDir,
      userId,
      storageState: { cookies: [{ name: 'sid', value: 'fresh' }], origins: [] },
      logger,
    });
    expect(newer.persisted).toBe(true);

    resolveLateWrite();
    await new Promise((resolve) => setTimeout(resolve, 30));

    const { storageStatePath } = getUserPersistencePaths(tmpDir, userId);
    const saved = JSON.parse(await fs.readFile(storageStatePath, 'utf8'));
    expect(saved.cookies).toEqual([{ name: 'sid', value: 'fresh' }]);
    await expect(fs.access(capturedPath)).rejects.toThrow();
  });

  test('persistence plugin completes session:destroying when storageState() hangs', async () => {
    const events = createPluginEvents();
    const app = { delete: jest.fn() };
    const ctx = {
      events,
      config: { profileDir: tmpDir, cookiesDir: '' },
      log: jest.fn(),
      auth: () => (_req, _res, next) => next(),
      normalizeUserId: (id) => String(id),
      destroySession: jest.fn(async () => true),
    };

    await registerPersistencePlugin(app, ctx, { profileDir: tmpDir, checkpointTimeoutMs: 50 });

    const hungContext = {
      storageState: jest.fn(() => new Promise(() => {})),
    };
    await events.emitAsync('session:created', { userId: 'u1', context: hungContext });

    const startedAt = Date.now();
    await events.emitAsync('session:destroying', { userId: 'u1', reason: 'idle_timeout' });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1000);
    expect(hungContext.storageState).toHaveBeenCalledTimes(1);

    const healthyContext = {
      storageState: jest.fn(async ({ path: targetPath }) => {
        await fs.writeFile(targetPath, JSON.stringify({ cookies: [{ name: 'ok', value: '1' }], origins: [] }));
      }),
    };
    await events.emitAsync('session:created', { userId: 'u1', context: healthyContext });
    await events.emitAsync('session:destroying', { userId: 'u1', reason: 'manual_close' });

    const { storageStatePath } = getUserPersistencePaths(tmpDir, 'u1');
    const saved = JSON.parse(await fs.readFile(storageStatePath, 'utf8'));
    expect(saved.cookies).toEqual([{ name: 'ok', value: '1' }]);
  });

  test('server bounds the session:destroyed emit like session:destroying', () => {
    const source = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
    const start = source.indexOf("pluginEvents.emitAsync('session:destroyed'");
    expect(start).toBeGreaterThan(-1);
    const surrounding = source.slice(Math.max(0, start - 200), start + 300);
    expect(surrounding).toMatch(/withTimeout\(\s*pluginEvents\.emitAsync\('session:destroyed'/);
    expect(surrounding).toMatch(/SESSION_DESTROYING_TIMEOUT_MS/);
    expect(surrounding).toMatch(/session:destroyed hooks did not settle/);
  });

  test('late-settling session:destroying does not evict a replacement session', async () => {
    const events = createPluginEvents();
    const app = { delete: jest.fn() };
    const ctx = {
      events,
      config: { profileDir: tmpDir, cookiesDir: '' },
      log: jest.fn(),
      auth: () => (_req, _res, next) => next(),
      normalizeUserId: (id) => String(id),
      destroySession: jest.fn(async () => true),
    };

    await registerPersistencePlugin(app, ctx, { profileDir: tmpDir, checkpointTimeoutMs: 500 });

    let finishOldCheckpoint;
    let markCheckpointStarted;
    const checkpointStarted = new Promise((resolve) => {
      markCheckpointStarted = resolve;
    });
    const oldContext = {
      storageState: jest.fn(
        () =>
          new Promise((resolve) => {
            finishOldCheckpoint = resolve;
            markCheckpointStarted();
          })
      ),
    };
    const replacementContext = {
      storageState: jest.fn(async ({ path: targetPath }) => {
        await fs.writeFile(
          targetPath,
          JSON.stringify({ cookies: [{ name: 'replacement', value: '1' }], origins: [] })
        );
      }),
    };

    await events.emitAsync('session:created', { userId: 'u2', context: oldContext });
    const destroyingOld = events.emitAsync('session:destroying', { userId: 'u2', reason: 'idle_timeout' });

    // Simulate outer teardown timing out and creating a replacement session while old checkpoint finishes.
    await events.emitAsync('session:destroyed', { userId: 'u2', reason: 'idle_timeout' });
    await events.emitAsync('session:created', { userId: 'u2', context: replacementContext });

    await checkpointStarted;
    finishOldCheckpoint();
    await destroyingOld;

    // The replacement session must still be tracked and checkpointed on its own teardown.
    await events.emitAsync('session:destroying', { userId: 'u2', reason: 'manual_close' });
    expect(replacementContext.storageState).toHaveBeenCalledTimes(1);
    const { storageStatePath } = getUserPersistencePaths(tmpDir, 'u2');
    const saved = JSON.parse(await fs.readFile(storageStatePath, 'utf8'));
    expect(saved.cookies).toEqual([{ name: 'replacement', value: '1' }]);
  });
});
