/**
 * Tests for the plugin tool registry, route recorder and ownership checks in lib/plugins.js.
 */
import { describe, test, expect, afterEach, jest } from '@jest/globals';
import {
  createToolRegistry,
  createRouteRecorder,
  loadPlugins,
  pluginToolsHandler,
} from '../../lib/plugins.js';
import fs from 'fs';
import path from 'path';
import os from 'os';

const tmpDirs = [];

function makePlugins(plugins) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camofox-tools-'));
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

function makeApp() {
  const calls = [];
  const app = {
    get: (...args) => { calls.push(['get', ...args]); return 'get-result'; },
    post: (...args) => { calls.push(['post', ...args]); return 'post-result'; },
    put: (...args) => { calls.push(['put', ...args]); return app; },
    patch: (...args) => { calls.push(['patch', ...args]); return app; },
    delete: (...args) => { calls.push(['delete', ...args]); return app; },
    use: () => {},
    calls,
  };
  return app;
}

function makeCtx() {
  return { log: jest.fn(), config: {} };
}

function pluginSource(pluginName, toolName, route, { method = 'post', toolPath, throwAfter = false } = {}) {
  return `
export function register(app, ctx) {
  app.${method}(${JSON.stringify(route)}, () => {});
  ctx.plugin.registerTool({
    name: ${JSON.stringify(toolName)},
    description: 'demo tool',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    request: { method: ${JSON.stringify(method.toUpperCase())}, path: ${JSON.stringify(toolPath || route)} },
  });
  ${throwAfter ? "throw new Error('boom');" : ''}
}
`;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

describe('plugin tool registry', () => {
  test('registers a valid tool for a route the plugin owns', async () => {
    const { dir, configPath } = makePlugins({
      demo: pluginSource('demo', 'camofox_demo_ping', '/demo/ping'),
    });
    const registry = createToolRegistry({ reservedNames: new Set() });
    const loaded = await loadPlugins(makeApp(), makeCtx(), { pluginsDir: dir, configPath, toolRegistry: registry });
    expect(loaded).toEqual(['demo']);
    const list = registry.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'camofox_demo_ping', plugin: 'demo' });
    expect(list[0].request).toMatchObject({ method: 'POST', path: '/demo/ping' });
  });

  test('rejects a tool targeting a route the plugin did not register', async () => {
    const ctx = makeCtx();
    const { dir, configPath } = makePlugins({
      demo: pluginSource('demo', 'camofox_demo_eval', '/demo/ping', { toolPath: '/tabs/{tabId}/evaluate' })
        .replace("properties: { id: { type: 'string' } }", "properties: { tabId: { type: 'string' } }"),
    });
    const registry = createToolRegistry({ reservedNames: new Set() });
    const loaded = await loadPlugins(makeApp(), ctx, { pluginsDir: dir, configPath, toolRegistry: registry });
    expect(loaded).toEqual([]);
    expect(registry.list()).toEqual([]);
    const errorCall = ctx.log.mock.calls.find(([level]) => level === 'error');
    expect(errorCall).toBeDefined();
    expect(JSON.stringify(errorCall)).toContain('camofox_demo_eval');
    expect(JSON.stringify(errorCall)).toContain('demo');
  });

  test('rolls back tools when register throws after registerTool', async () => {
    const { dir, configPath } = makePlugins({
      demo: pluginSource('demo', 'camofox_demo_ping', '/demo/ping', { throwAfter: true }),
    });
    const registry = createToolRegistry({ reservedNames: new Set() });
    const loaded = await loadPlugins(makeApp(), makeCtx(), { pluginsDir: dir, configPath, toolRegistry: registry });
    expect(loaded).toEqual([]);
    expect(registry.list()).toEqual([]);
    expect(registry.forPlugin('demo')).toEqual([]);
  });

  test('rejects duplicate names across plugins', async () => {
    const { dir, configPath } = makePlugins({
      a_one: pluginSource('a_one', 'camofox_a_one_ping', '/a/ping'),
      // the "a" prefix camofox_a_ also covers camofox_a_one_ping, so both plugins can claim the name
      a: pluginSource('a', 'camofox_a_one_ping', '/a2/ping'),
    });
    const registry = createToolRegistry({ reservedNames: new Set() });
    const loaded = await loadPlugins(makeApp(), makeCtx(), { pluginsDir: dir, configPath, toolRegistry: registry });
    // load order follows readdir, so only assert that exactly one plugin kept the name
    expect(loaded).toHaveLength(1);
    expect(registry.list()).toHaveLength(1);
    expect(registry.list()[0]).toMatchObject({ name: 'camofox_a_one_ping', plugin: loaded[0] });
  });

  test('rejects a built-in name', async () => {
    const { dir, configPath } = makePlugins({
      demo: pluginSource('demo', 'camofox_demo_ping', '/demo/ping'),
    });
    const registry = createToolRegistry({ reservedNames: new Set(['camofox_demo_ping']) });
    const loaded = await loadPlugins(makeApp(), makeCtx(), { pluginsDir: dir, configPath, toolRegistry: registry });
    expect(loaded).toEqual([]);
    expect(registry.list()).toEqual([]);
  });

  test('matches express params to template params', async () => {
    const { dir, configPath } = makePlugins({
      demo: pluginSource('demo', 'camofox_demo_get', '/demo/:id', { toolPath: '/demo/{id}' }),
    });
    const registry = createToolRegistry({ reservedNames: new Set() });
    const loaded = await loadPlugins(makeApp(), makeCtx(), { pluginsDir: dir, configPath, toolRegistry: registry });
    expect(loaded).toEqual(['demo']);
    expect(registry.list()[0].request.path).toBe('/demo/{id}');
  });

  test('registerTool without a registry warns once and still loads the plugin', async () => {
    const ctx = makeCtx();
    const twoTools = pluginSource('demo', 'camofox_demo_ping', '/demo/ping')
      .replace(/\n}\n$/, `
  ctx.plugin.registerTool({
    name: 'camofox_demo_pong',
    description: 'demo tool',
    inputSchema: { type: 'object', properties: {} },
    request: { method: 'POST', path: '/demo/ping' },
  });
}
`);
    const { dir, configPath } = makePlugins({ demo: twoTools });
    const loaded = await loadPlugins(makeApp(), ctx, { pluginsDir: dir, configPath });
    expect(loaded).toEqual(['demo']);
    const warnings = ctx.log.mock.calls.filter(([level, msg]) => level === 'warn' && /tool registry not available/.test(msg));
    expect(warnings).toHaveLength(1);
    expect(warnings[0][2]).toEqual({ plugin: 'demo' });
    expect(ctx.log.mock.calls.some(([level]) => level === 'error')).toBe(false);
  });

  test('recorder ignores app.get(setting) and passes the return value through', () => {
    const app = makeApp();
    const rec = createRouteRecorder(app);
    expect(rec.app.get('env')).toBe('get-result');
    expect(rec.routes).toEqual([]);
    const handler = () => {};
    expect(rec.app.post('/x/:id', handler)).toBe('post-result');
    expect(rec.routes).toEqual([{ method: 'POST', path: '/x/:id' }]);
    expect(app.calls).toEqual([['get', 'env'], ['post', '/x/:id', handler]]);
  });

  test('pluginToolsHandler returns registry list', () => {
    const registry = createToolRegistry({ reservedNames: new Set() });
    registry.register('demo', {
      name: 'camofox_demo_ping',
      description: 'd',
      inputSchema: { type: 'object', properties: {} },
      request: { method: 'POST', path: '/demo/ping' },
    });
    const res = { json: jest.fn() };
    pluginToolsHandler(registry)({}, res);
    expect(res.json).toHaveBeenCalledWith({ tools: registry.list() });
    expect(res.json.mock.calls[0][0].tools[0].plugin).toBe('demo');
  });
});
