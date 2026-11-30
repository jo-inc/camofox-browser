/**
 * Tests for ctx.plugin.publishEvent in lib/plugins.js and the event queue settings in lib/config.js.
 */
import { describe, test, expect, afterEach, jest } from '@jest/globals';
import { loadPlugins } from '../../lib/plugins.js';
import { createEventQueue } from '../../lib/event-queue.js';
import { loadConfig } from '../../lib/config.js';
import fs from 'fs';
import path from 'path';
import os from 'os';

const tmpDirs = [];

function makePlugins(plugins) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camofox-events-'));
  tmpDirs.push(dir);
  for (const [name, source] of Object.entries(plugins)) {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, 'index.js'), source);
  }
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const configPath = path.join(dir, 'camofox.config.json');
  fs.writeFileSync(configPath, JSON.stringify({ plugins: Object.keys(plugins) }));
  return { dir, configPath };
}

function makeCtx() {
  return {
    log: jest.fn(),
    config: {},
    normalizeUserId: (id) => String(id),
  };
}

const app = { get() {}, post() {}, put() {}, patch() {}, delete() {}, use() {} };

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('ctx.plugin.publishEvent', () => {
  test('source is the plugin name', async () => {
    const { dir, configPath } = makePlugins({
      'demo-plugin': `
export function register(app, ctx) {
  ctx.plugin.publishEvent('alice', { source: 'forged', type: 'demo.ping', data: { n: 1 } });
}`,
    });
    const eventQueue = createEventQueue();
    await loadPlugins(app, makeCtx(), { pluginsDir: dir, configPath, eventQueue });
    const { events } = eventQueue.read('alice', {});
    expect(events).toHaveLength(1);
    expect(events[0].source).toBe('demo-plugin');
    expect(events[0].type).toBe('demo.ping');
    expect(events[0].data).toEqual({ n: 1 });
  });

  test('userId normalized', async () => {
    const { dir, configPath } = makePlugins({
      demo: `
export function register(app, ctx) {
  ctx.plugin.publishEvent(42, { type: 'demo.ping', data: {} });
}`,
    });
    const eventQueue = createEventQueue();
    await loadPlugins(app, makeCtx(), { pluginsDir: dir, configPath, eventQueue });
    expect(eventQueue.read('42', {}).events).toHaveLength(1);
  });

  test('returns the published event', async () => {
    const { dir, configPath } = makePlugins({
      demo: `
export function register(app, ctx) {
  globalThis.__publishedEvent = ctx.plugin.publishEvent('bob', { type: 'demo.ping', data: {} });
}`,
    });
    const eventQueue = createEventQueue();
    await loadPlugins(app, makeCtx(), { pluginsDir: dir, configPath, eventQueue });
    expect(globalThis.__publishedEvent).toMatchObject({ source: 'demo', type: 'demo.ping' });
    delete globalThis.__publishedEvent;
  });

  test('invalid event throws to the plugin', async () => {
    const { dir, configPath } = makePlugins({
      demo: `
export function register(app, ctx) {
  try { ctx.plugin.publishEvent('bob', { type: 'Bad Type', data: {} }); }
  catch (err) { globalThis.__publishCode = err.code; }
}`,
    });
    const eventQueue = createEventQueue();
    await loadPlugins(app, makeCtx(), { pluginsDir: dir, configPath, eventQueue });
    expect(globalThis.__publishCode).toBe('invalid_event');
    delete globalThis.__publishCode;
  });

  test('null payload or missing userId throws invalid_event and publishes nothing', async () => {
    const { dir, configPath } = makePlugins({
      demo: `
export function register(app, ctx) {
  const results = [];
  const attempts = [
    () => ctx.plugin.publishEvent('bob', null),
    () => ctx.plugin.publishEvent('bob'),
    () => ctx.plugin.publishEvent(undefined, { type: 'demo.ping' }),
    () => ctx.plugin.publishEvent(null, { type: 'demo.ping' }),
    () => ctx.plugin.publishEvent('', { type: 'demo.ping' }),
  ];
  for (const attempt of attempts) {
    try { attempt(); results.push('published'); }
    catch (err) { results.push({ code: err.code, typeError: err instanceof TypeError }); }
  }
  globalThis.__publishResults = results;
}`,
    });
    const eventQueue = createEventQueue();
    await loadPlugins(app, makeCtx(), { pluginsDir: dir, configPath, eventQueue });
    expect(globalThis.__publishResults).toEqual(
      Array.from({ length: 5 }, () => ({ code: 'invalid_event', typeError: false })),
    );
    expect(eventQueue.lastIssuedId()).toBe(eventQueue.bootSeed);
    expect(eventQueue.read('undefined', {}).events).toEqual([]);
    expect(eventQueue.read('null', {}).events).toEqual([]);
    delete globalThis.__publishResults;
  });

  test('no queue: warns once and no-ops', async () => {
    const { dir, configPath } = makePlugins({
      demo: `
export function register(app, ctx) {
  globalThis.__results = [
    ctx.plugin.publishEvent('a', { type: 'demo.one', data: {} }),
    ctx.plugin.publishEvent('a', { type: 'demo.two', data: {} }),
  ];
}`,
    });
    const ctx = makeCtx();
    const loaded = await loadPlugins(app, ctx, { pluginsDir: dir, configPath });
    expect(loaded).toEqual(['demo']);
    expect(globalThis.__results).toEqual([undefined, undefined]);
    delete globalThis.__results;
    const warns = ctx.log.mock.calls.filter(([level, msg]) => level === 'warn' && /event queue/.test(msg));
    expect(warns).toHaveLength(1);
    expect(warns[0][2]).toEqual({ plugin: 'demo' });
  });
});

describe('event queue config', () => {
  const KEYS = ['CAMOFOX_EVENTS_MAX_PER_USER', 'CAMOFOX_EVENTS_MAX_AGE_MS'];
  const saved = {};
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });
  function withEnv(env) {
    for (const k of KEYS) saved[k] = process.env[k];
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, env);
    return loadConfig();
  }

  test('defaults', () => {
    const c = withEnv({});
    expect(c.eventsMaxPerUser).toBe(1000);
    expect(c.eventsMaxAgeMs).toBe(3600000);
  });

  test('env override', () => {
    const c = withEnv({ CAMOFOX_EVENTS_MAX_PER_USER: '50', CAMOFOX_EVENTS_MAX_AGE_MS: '60000' });
    expect(c.eventsMaxPerUser).toBe(50);
    expect(c.eventsMaxAgeMs).toBe(60000);
  });

  test('NaN and <= 0 fall back', () => {
    for (const bad of ['abc', '0', '-5', '']) {
      const c = withEnv({ CAMOFOX_EVENTS_MAX_PER_USER: bad, CAMOFOX_EVENTS_MAX_AGE_MS: bad });
      expect(c.eventsMaxPerUser).toBe(1000);
      expect(c.eventsMaxAgeMs).toBe(3600000);
    }
  });
});
