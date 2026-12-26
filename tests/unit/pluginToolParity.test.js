/**
 * Every route a plugin registers must either be exposed as one of its MCP tools
 * or be listed in the plugin's HTTP_ONLY_ROUTES export with a reason.
 * Iterates plugins/ so new plugins are covered automatically.
 */
import { describe, test, expect, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { createPluginEvents, createRouteRecorder } from '../../lib/plugins.js';
import { expressPathToTemplate } from '../../mcp/lib/plugin-tools.mjs';

jest.unstable_mockModule('../../plugins/youtube/youtube.js', () => ({
  detectYtDlp: async () => {},
  hasYtDlp: () => false,
  ensureYtDlp: async () => {},
  ytDlpTranscript: async () => null,
  parseJson3: () => [],
  parseVtt: () => [],
  parseXml: () => [],
}));

jest.unstable_mockModule('../../plugins/vnc/vnc-launcher.js', () => ({
  resolveVncConfig: () => ({
    enabled: true,
    resolution: '1920x1080x24',
    vncPassword: '',
    viewOnly: false,
    vncPort: 5900,
    novncPort: 6080,
  }),
  startWatcher: () => ({ exitCode: null, kill() {} }),
}));

const pluginsDir = path.resolve(import.meta.dirname, '../../plugins');
const pluginNames = fs.readdirSync(pluginsDir, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.'))
  .filter((e) => fs.existsSync(path.join(pluginsDir, e.name, 'index.js')))
  .map((e) => e.name);

const key = (method, p) => `${method} ${p}`;

// Routes mounted with app.all / app.route / app.use(path) match methods a tool
// cannot target, so they are recorded with method 'ANY' and can only be covered
// by an HTTP_ONLY_ROUTES entry { method: 'ANY', path, reason }.
const UNCOVERABLE = 'ANY';

function makeFakeApp(extraRoutes, mountErrors, httpOnlyPaths) {
  const app = {};
  for (const m of ['get', 'post', 'put', 'patch', 'delete', 'set']) app[m] = () => app;
  app.all = (p) => {
    if (typeof p === 'string') extraRoutes.push({ method: UNCOVERABLE, path: p, via: 'all' });
    return app;
  };
  app.route = (p) => {
    extraRoutes.push({ method: UNCOVERABLE, path: String(p), via: 'route' });
    const chain = {};
    for (const m of ['get', 'post', 'put', 'patch', 'delete', 'all']) chain[m] = () => chain;
    return chain;
  };
  app.use = (first) => {
    // app.use(fn) is plain middleware; app.use('/path', ...) mounts a sub-app or router.
    if (typeof first === 'string') {
      extraRoutes.push({ method: UNCOVERABLE, path: first, via: 'use' });
      if (!httpOnlyPaths().has(first)) {
        mountErrors.push(`app.use('${first}', ...) mounts routes the parity check cannot see; list { method: 'ANY', path: '${first}' } in HTTP_ONLY_ROUTES or use app.get/post/... instead`);
      }
    }
    return app;
  };
  return app;
}

describe.each(pluginNames)('plugin %s tool parity', (name) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camofox-parity-'));
  const tools = [];
  let routes;
  let httpOnly;
  const extraRoutes = [];
  const mountErrors = [];

  beforeAll(async () => {
    const mod = await import(pathToFileURL(path.join(pluginsDir, name, 'index.js')).href);
    const register = mod.default || mod.register;
    httpOnly = mod.HTTP_ONLY_ROUTES || [];
    const httpOnlyPaths = () => new Set(httpOnly.filter((r) => r.method === UNCOVERABLE).map((r) => r.path));
    const recorder = createRouteRecorder(makeFakeApp(extraRoutes, mountErrors, httpOnlyPaths));
    const settings = { enabled: true };
    const ctx = {
      log: () => {},
      events: createPluginEvents(),
      auth: () => (_q, _s, next) => next(),
      config: { profileDir },
      sessions: new Map(),
      VirtualDisplay: class {},
      plugin: {
        name,
        settings,
        registerVirtualDisplayProvider: () => {},
        registerTool: (def) => { tools.push(def); return def; },
      },
    };
    await register(recorder.app, ctx, settings);
    routes = [...recorder.routes, ...extraRoutes];
  });

  afterAll(() => {
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  test('register() records at least one route under the test stubs', () => {
    if (routes.length === 0) {
      throw new Error(`plugin ${name} registered no routes under the test stubs; make its register() reach its routes here (enable it via settings or mock its config) or adjust this test if the plugin genuinely has no routes`);
    }
  });

  test('no app.use(path) mount outside HTTP_ONLY_ROUTES', () => {
    expect(mountErrors).toEqual([]);
  });

  test('every route is a tool target or listed in HTTP_ONLY_ROUTES', () => {
    const covered = new Set([
      ...tools.map((t) => key(t.request.method, t.request.path)),
      ...httpOnly.map((r) => key(r.method, expressPathToTemplate(r.path))),
    ]);
    const uncovered = routes
      .filter((r) => !covered.has(key(r.method, expressPathToTemplate(r.path))))
      .map((r) => key(r.method, r.path));
    expect(uncovered).toEqual([]);
  });

  test('HTTP_ONLY_ROUTES entries are real routes with a reason', () => {
    const recorded = new Set(routes.map((r) => key(r.method, r.path)));
    const stale = httpOnly.filter((r) => !recorded.has(key(r.method, r.path))).map((r) => key(r.method, r.path));
    expect(stale).toEqual([]);
    for (const r of httpOnly) expect(typeof r.reason).toBe('string');
    for (const r of httpOnly) expect(r.reason.length).toBeGreaterThan(0);
  });

  test('no route is both a tool target and HTTP-only', () => {
    const toolKeys = new Set(tools.map((t) => key(t.request.method, t.request.path)));
    const both = httpOnly
      .filter((r) => toolKeys.has(key(r.method, expressPathToTemplate(r.path))))
      .map((r) => key(r.method, r.path));
    expect(both).toEqual([]);
  });
});
