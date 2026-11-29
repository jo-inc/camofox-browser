import { jest } from '@jest/globals';
import {
  PLUGIN_TOOL_METHODS,
  pluginToolPrefix,
  expressPathToTemplate,
  validatePluginToolDef,
  pluginToolSchema,
  pluginToolListEntries,
  buildPluginRequest,
  runPluginTool,
  createPluginToolSource,
} from '../../mcp/lib/plugin-tools.mjs';
import { authHeaders } from '../../mcp/lib/tool-contracts.mjs';

const opts = { pluginName: 'my-plugin', reservedNames: new Set(['camofox_navigate']) };

function postDef(over = {}) {
  return {
    name: 'camofox_my_plugin_run',
    description: 'Run it',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
    request: { method: 'POST', path: '/my-plugin/run' },
    ...over,
  };
}

function ok(def) {
  const r = validatePluginToolDef(def, opts);
  expect(r.ok).toBe(true);
  return r.def;
}

function bad(def, field) {
  const r = validatePluginToolDef(def, opts);
  expect(r.ok).toBe(false);
  expect(r.error).toContain(field);
}

describe('plugin tool helpers', () => {
  test('prefix maps dashes to underscores', () => {
    expect(pluginToolPrefix('my-plugin')).toBe('camofox_my_plugin_');
    expect(PLUGIN_TOOL_METHODS).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
  });

  test('validates and fills defaults', () => {
    const input = postDef();
    const snapshot = JSON.stringify(input);
    const d = ok(input);
    expect(d.request).toEqual({
      method: 'POST', path: '/my-plugin/run', argsIn: 'body', userId: 'body', sessionKey: 'none',
    });
    expect(JSON.stringify(input)).toBe(snapshot);
    const g = ok(postDef({ request: { method: 'GET', path: '/x' } }));
    expect(g.request.argsIn).toBe('query');
    expect(g.request.userId).toBe('query');
  });

  test('rejects bad name pattern', () => bad(postDef({ name: 'Camofox_my_plugin_run' }), 'name'));
  test('rejects wrong plugin infix', () => bad(postDef({ name: 'camofox_other_run' }), 'name'));
  test('rejects empty suffix', () => bad(postDef({ name: 'camofox_my_plugin_' }), 'name'));
  test('rejects reserved name', () => {
    const o = { pluginName: 'my-plugin', reservedNames: new Set(['camofox_my_plugin_run']) };
    const r = validatePluginToolDef(postDef(), o);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('name');
  });
  test('rejects empty description', () => bad(postDef({ description: '  ' }), 'description'));
  test('rejects non-object inputSchema', () => bad(postDef({ inputSchema: { type: 'string' } }), 'inputSchema'));
  test('rejects userId property', () => bad(postDef({ inputSchema: { type: 'object', properties: { userId: {} } } }), 'userId'));
  test('rejects sessionKey property', () => bad(postDef({ inputSchema: { type: 'object', properties: { sessionKey: {} } } }), 'sessionKey'));
  test('rejects bad method', () => bad(postDef({ request: { method: 'TRACE', path: '/x' } }), 'method'));
  test('rejects path without leading slash', () => bad(postDef({ request: { method: 'GET', path: 'x' } }), 'path'));
  test('rejects undeclared path param', () => bad(postDef({ request: { method: 'GET', path: '/t/{tabId}' } }), 'tabId'));
  test('allows {userId} path param without property', () => {
    ok(postDef({ request: { method: 'GET', path: '/s/{userId}/x' } }));
  });
  test('rejects bad argsIn', () => bad(postDef({ request: { method: 'POST', path: '/x', argsIn: 'header' } }), 'argsIn'));
  test('rejects bad request.userId', () => bad(postDef({ request: { method: 'POST', path: '/x', userId: 'header' } }), 'userId'));
  test('rejects bad request.sessionKey', () => bad(postDef({ request: { method: 'POST', path: '/x', sessionKey: 'header' } }), 'sessionKey'));

  const schema = (extra) => ({ inputSchema: { type: 'object', ...extra } });
  test('rejects properties that is a string', () => bad(postDef(schema({ properties: 'oops' })), 'inputSchema.properties'));
  test('rejects properties that is an array', () => bad(postDef(schema({ properties: [{ type: 'string' }] })), 'inputSchema.properties'));
  test('rejects properties that is null', () => bad(postDef(schema({ properties: null })), 'inputSchema.properties'));
  test('rejects a property value that is not an object', () => {
    bad(postDef(schema({ properties: { url: 'string' } })), 'inputSchema.properties.url');
    bad(postDef(schema({ properties: { url: null } })), 'inputSchema.properties.url');
    bad(postDef(schema({ properties: { url: [] } })), 'inputSchema.properties.url');
  });
  test('rejects required that is not an array of strings', () => {
    bad(postDef(schema({ properties: {}, required: 'url' })), 'inputSchema.required');
    bad(postDef(schema({ properties: {}, required: [1] })), 'inputSchema.required');
  });
  test('accepts a schema without properties and a valid required list', () => {
    ok(postDef(schema({})));
    ok(postDef(schema({ properties: { url: { type: 'string' } }, required: ['url'] })));
  });
  test('the "properties: oops" def cannot reach pluginToolSchema', () => {
    // Before validation was tightened this def passed and pluginToolSchema threw.
    const r = validatePluginToolDef(postDef(schema({ properties: 'oops' })), opts);
    expect(r.ok).toBe(false);
  });
  test('rejects path with a query or fragment', () => {
    bad(postDef({ request: { method: 'POST', path: '/x?y=1' } }), 'path');
    bad(postDef({ request: { method: 'POST', path: '/x#y' } }), 'path');
  });
  test('rejects path with dot segments', () => {
    bad(postDef({ request: { method: 'POST', path: '/a/./b' } }), 'path');
    bad(postDef({ request: { method: 'POST', path: '/a/../b' } }), 'path');
    bad(postDef({ request: { method: 'POST', path: '/a/..' } }), 'path');
    ok(postDef({ request: { method: 'POST', path: '/a/.well-known/b..c' } }));
  });

  test('tools/list entries drop a def that cannot be listed', () => {
    const good = ok(postDef());
    const broken = { ...good, name: 'camofox_my_plugin_broken', inputSchema: { type: 'object', properties: 'oops' } };
    const warn = jest.fn();
    const entries = pluginToolListEntries([broken, good], warn);
    expect(entries.map((e) => e.name)).toEqual(['camofox_my_plugin_run']);
    expect(entries[0].inputSchema.properties.url).toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('camofox_my_plugin_broken');
  });

  test('injected userId description is plugin-neutral', () => {
    const d = ok(postDef());
    const desc = pluginToolSchema(d).properties.userId.description;
    expect(desc).toContain('Camofox profile to act as');
    expect(desc).not.toContain('tab');
  });

  test('expressPathToTemplate', () => {
    expect(expressPathToTemplate('/sessions/:userId/front')).toBe('/sessions/{userId}/front');
    expect(expressPathToTemplate('/tabs/:tabId/x')).toBe('/tabs/{tabId}/x');
  });

  test('schema adds only sent context props', () => {
    const none = ok(postDef({ request: { method: 'POST', path: '/x', userId: 'none', sessionKey: 'none' } }));
    const s1 = pluginToolSchema(none);
    expect(s1.properties.userId).toBeUndefined();
    expect(s1.properties.sessionKey).toBeUndefined();
    expect(s1.properties.url).toBeDefined();

    const u = ok(postDef({ request: { method: 'POST', path: '/x', userId: 'body' } }));
    const s2 = pluginToolSchema(u);
    expect(s2.properties.userId.type).toBe('string');
    expect(s2.properties.sessionKey).toBeUndefined();
    expect(u.inputSchema.properties.userId).toBeUndefined();

    const p = ok(postDef({ request: { method: 'GET', path: '/s/{userId}/x', userId: 'none' } }));
    expect(pluginToolSchema(p).properties.userId).toBeDefined();
  });

  test('builds POST body', () => {
    const d = ok(postDef({ inputSchema: { type: 'object', properties: { url: {}, languages: {} } } }));
    const spec = buildPluginRequest(d, { url: 'u', languages: ['en'] }, { userId: 'u1' });
    expect(spec).toEqual({
      method: 'POST', path: '/my-plugin/run', auth: 'plugin', responseKind: 'json',
      body: { url: 'u', languages: ['en'], userId: 'u1' },
    });
  });

  test('builds GET query', () => {
    const d = ok(postDef({ request: { method: 'GET', path: '/q' } }));
    const spec = buildPluginRequest(d, { a: ['x', 1], b: { k: 1 }, n: 5, s: 'hi', skip: undefined }, { userId: 'u1' });
    expect(spec.body).toBeUndefined();
    const [p, qs] = spec.path.split('?');
    expect(p).toBe('/q');
    const q = new URLSearchParams(qs);
    expect(q.get('a')).toBe('["x",1]');
    expect(q.get('b')).toBe('{"k":1}');
    expect(q.get('n')).toBe('5');
    expect(q.get('s')).toBe('hi');
    expect(q.get('userId')).toBe('u1');
    expect(q.has('skip')).toBe(false);
  });

  test('encodes path params as one segment', () => {
    const d = ok(postDef({
      inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, k: {} } },
      request: { method: 'POST', path: '/tabs/{tabId}/x' },
    }));
    const spec = buildPluginRequest(d, { tabId: '../a b?c', k: 1 }, { userId: 'u1' });
    expect(spec.path).toBe('/tabs/..%2Fa%20b%3Fc/x');
    expect(spec.body).toEqual({ k: 1, userId: 'u1' });
  });

  test('rejects dot-only path params', () => {
    const d = ok(postDef({
      inputSchema: { type: 'object', properties: { tabId: {} } },
      request: { method: 'POST', path: '/tabs/{tabId}/x' },
    }));
    expect(() => buildPluginRequest(d, { tabId: '..' }, { userId: 'u1' })).toThrow(/tabId/);
    expect(() => buildPluginRequest(d, { tabId: '.' }, { userId: 'u1' })).toThrow(/tabId/);
    expect(buildPluginRequest(d, { tabId: '...' }, { userId: 'u1' }).path).toBe('/tabs/.../x');
  });

  test('rejects non-scalar path params', () => {
    const d = ok(postDef({
      inputSchema: { type: 'object', properties: { tabId: {} } },
      request: { method: 'POST', path: '/tabs/{tabId}/x' },
    }));
    expect(() => buildPluginRequest(d, { tabId: { a: 1 } }, { userId: 'u1' })).toThrow(/tabId/);
    expect(() => buildPluginRequest(d, { tabId: ['a'] }, { userId: 'u1' })).toThrow(/tabId/);
    expect(buildPluginRequest(d, { tabId: 7 }, { userId: 'u1' }).path).toBe('/tabs/7/x');
  });

  test('applies the dot guard to {userId} too', () => {
    const d = ok(postDef({ request: { method: 'POST', path: '/sessions/{userId}/x' } }));
    expect(() => buildPluginRequest(d, {}, { userId: '..' })).toThrow(/userId/);
    expect(buildPluginRequest(d, {}, { userId: 'a/b' }).path).toBe('/sessions/a%2Fb/x');
  });

  test('rejects an inputSchema that cannot be cloned', () => {
    const r = validatePluginToolDef(postDef({
      inputSchema: { type: 'object', properties: { x: { type: 'string', default: () => 1 } } },
    }), opts);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/inputSchema/);
  });

  test('rejects body fields on GET', () => {
    bad(postDef({ request: { method: 'GET', path: '/x', argsIn: 'body' } }), 'argsIn');
    bad(postDef({ request: { method: 'GET', path: '/x', userId: 'body' } }), 'userId');
    bad(postDef({ request: { method: 'GET', path: '/x', sessionKey: 'body' } }), 'sessionKey');
  });

  test('schema includes sessionKey for query and body', () => {
    for (const w of ['query', 'body']) {
      const d = ok(postDef({ request: { method: 'POST', path: '/x', sessionKey: w } }));
      expect(pluginToolSchema(d).properties.sessionKey).toBeDefined();
    }
  });

  test('fills {userId} from ctx', () => {
    const d = ok(postDef({ request: { method: 'GET', path: '/sessions/{userId}/front', userId: 'none' } }));
    const spec = buildPluginRequest(d, {}, { userId: 'u1' });
    expect(spec.path).toBe('/sessions/u1/front');
  });

  test('missing path arg throws', () => {
    const d = ok(postDef({
      inputSchema: { type: 'object', properties: { tabId: {} } },
      request: { method: 'POST', path: '/tabs/{tabId}/x' },
    }));
    expect(() => buildPluginRequest(d, {}, { userId: 'u1' })).toThrow(/tabId/);
  });

  test('sessionKey forwarded when declared', () => {
    const d = ok(postDef({ request: { method: 'GET', path: '/q', sessionKey: 'query' } }));
    const spec = buildPluginRequest(d, {}, { userId: 'u1', sessionKey: 'default' });
    expect(new URLSearchParams(spec.path.split('?')[1]).get('sessionKey')).toBe('default');
  });
});

describe('plugin auth', () => {
  const spec = { method: 'POST', path: '/p', auth: 'plugin', responseKind: 'json' };

  test('plugin auth prefers accessKey', () => {
    expect(authHeaders(spec, { accessKey: 'ACCESS', apiKey: 'API-KEY' })).toEqual({ Authorization: 'Bearer ACCESS' });
  });

  test('plugin auth falls back to apiKey', () => {
    expect(authHeaders(spec, { accessKey: '', apiKey: 'API-KEY' })).toEqual({ Authorization: 'Bearer API-KEY' });
  });

  test('plugin auth sends nothing without keys', () => {
    expect(authHeaders(spec, { accessKey: '', apiKey: '' })).toEqual({});
  });
});

describe('runPluginTool', () => {
  const originalFetch = globalThis.fetch;
  const BASE = 'http://camofox.test';
  const CTX = { userId: 'u1', sessionKey: 'default' };
  let calls;

  function mockFetch(status, body) {
    calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url, init });
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
        json: async () => body,
        headers: { get: () => 'application/json' },
      };
    };
  }

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('runPluginTool rejects userId outside allowlist', async () => {
    mockFetch(200, {});
    await expect(
      runPluginTool(ok(postDef()), { userId: 'other' }, CTX, BASE, { allowedUserIds: [] }),
    ).rejects.toThrow(/is not in CAMOFOX_MCP_USER_IDS/);
    expect(calls).toHaveLength(0);
  });

  test('runPluginTool posts to the mapped route', async () => {
    mockFetch(200, { ok: true });
    const out = await runPluginTool(ok(postDef()), { url: 'https://a.test' }, CTX, BASE, { accessKey: '', apiKey: 'API-KEY' });
    expect(out.payload).toEqual({ ok: true });
    expect(out.spec.path).toBe('/my-plugin/run');
    expect(calls[0].url).toBe(BASE + '/my-plugin/run');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers.Authorization).toBe('Bearer API-KEY');
    expect(JSON.parse(calls[0].init.body).url).toBe('https://a.test');
  });

  test('runPluginTool throws status and text on non-2xx', async () => {
    mockFetch(500, 'boom');
    await expect(runPluginTool(ok(postDef()), {}, CTX, BASE, {})).rejects.toThrow('500: boom');
  });
});

describe('createPluginToolSource', () => {
  const BASE = 'http://camofox.test';

  function toolDef(over = {}) {
    return {
      plugin: 'youtube',
      name: 'camofox_youtube_transcript',
      description: 'Get a transcript',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
      request: { method: 'POST', path: '/youtube/transcript' },
      ...over,
    };
  }

  function jsonResponse(status, body) {
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
      json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    };
  }

  // fetchImpl answering from a queue of (status, body) pairs; the last one repeats.
  function queuedFetch(...responses) {
    const calls = [];
    const fn = async (url, init = {}) => {
      calls.push({ url, init });
      const [status, body] = responses.length > 1 ? responses.shift() : responses[0];
      return jsonResponse(status, body);
    };
    fn.calls = calls;
    return fn;
  }

  function fakeTimers() {
    const timers = [];
    const setTimer = (cb, ms) => {
      const handle = { cb, ms, cleared: false, unrefd: false, unref() { this.unrefd = true; } };
      timers.push(handle);
      return handle;
    };
    const clearTimer = (h) => { if (h) h.cleared = true; };
    const pending = () => timers.filter((t) => !t.cleared && !t.fired);
    const fire = async (t) => { t.fired = true; await t.cb(); };
    return { timers, setTimer, clearTimer, pending, fire };
  }

  function makeSource(fetchImpl, over = {}) {
    const t = fakeTimers();
    const warn = jest.fn();
    const onChange = jest.fn();
    const source = createPluginToolSource({
      baseUrl: BASE,
      config: { accessKey: '', apiKey: '' },
      fetchImpl,
      onChange,
      warn,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      ...over,
    });
    return { source, warn, onChange, t };
  }

  test('caches valid tools on success', async () => {
    const fetchImpl = queuedFetch([200, { tools: [toolDef()] }]);
    const { source, onChange, t } = makeSource(fetchImpl);
    expect(await source.refresh()).toBe(true);
    expect(fetchImpl.calls[0].url).toBe(BASE + '/plugins/tools');
    expect(source.tools().map((d) => d.name)).toEqual(['camofox_youtube_transcript']);
    expect(source.get('camofox_youtube_transcript').request.method).toBe('POST');
    expect(source.get('camofox_click')).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(t.pending()).toHaveLength(0);
  });

  test('a fetch that resolves after stop() changes nothing', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const inner = queuedFetch([200, { tools: [toolDef()] }]);
    const fetchImpl = async (...a) => { await gate; return inner(...a); };
    const { source, onChange, t } = makeSource(fetchImpl);
    const p = source.refresh();
    source.stop();
    release();
    expect(await p).toBe(false);
    expect(source.tools()).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
    expect(t.pending()).toHaveLength(0);
  });

  test('404 falls back to built-ins', async () => {
    const { source, t } = makeSource(queuedFetch([404, 'Not Found']));
    expect(await source.refresh()).toBe(false);
    expect(source.tools()).toEqual([]);
    expect(t.pending()).toHaveLength(1);
    expect(t.pending()[0].ms).toBe(2000);
    expect(t.pending()[0].unrefd).toBe(true);
    source.stop();
  });

  test('bad JSON falls back', async () => {
    const { source, t } = makeSource(queuedFetch([200, '<html>not json']));
    expect(await source.refresh()).toBe(false);
    expect(source.tools()).toEqual([]);
    expect(t.pending().map((x) => x.ms)).toEqual([2000]);
    source.stop();
  });

  test('network errors and a missing tools array fall back', async () => {
    const throwing = async () => { throw new Error('ECONNREFUSED'); };
    const a = makeSource(throwing);
    expect(await a.source.refresh()).toBe(false);
    a.source.stop();
    const b = makeSource(queuedFetch([200, { nope: [] }]));
    expect(await b.source.refresh()).toBe(false);
    b.source.stop();
  });

  test('drops invalid and colliding fetched defs', async () => {
    const fetchImpl = queuedFetch([200, {
      tools: [
        toolDef({ name: 'camofox_click' }),
        toolDef({ name: 'camofox_youtube_broken', inputSchema: { type: 'string' } }),
        toolDef(),
      ],
    }]);
    const { source, warn } = makeSource(fetchImpl);
    expect(await source.refresh()).toBe(true);
    expect(source.tools().map((d) => d.name)).toEqual(['camofox_youtube_transcript']);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test('drops a second def with the same name in one batch', async () => {
    const { source, warn } = makeSource(queuedFetch([200, { tools: [toolDef(), toolDef({ description: 'dup' })] }]));
    await source.refresh();
    expect(source.tools()).toHaveLength(1);
    expect(source.get('camofox_youtube_transcript').description).toBe('Get a transcript');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('retries in background and notifies on change', async () => {
    const fetchImpl = queuedFetch([503, 'down'], [200, { tools: [toolDef()] }]);
    const { source, onChange, t } = makeSource(fetchImpl);
    expect(await source.refresh()).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    const [timer] = t.pending();
    await t.fire(timer);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(source.tools()).toHaveLength(1);
    expect(t.pending()).toHaveLength(0);
  });

  test('backoff doubles and caps', async () => {
    const { source, t } = makeSource(queuedFetch([500, 'boom']));
    await source.refresh();
    const delays = [];
    for (let i = 0; i < 8; i++) {
      const pending = t.pending();
      expect(pending).toHaveLength(1);
      delays.push(pending[0].ms);
      await t.fire(pending[0]);
    }
    expect(delays).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
    source.stop();
  });

  test('backoff resets after a success', async () => {
    const fetchImpl = queuedFetch([500, 'x'], [500, 'x'], [200, { tools: [] }], [500, 'x']);
    const { source, t } = makeSource(fetchImpl);
    await source.refresh();
    await t.fire(t.pending()[0]);
    expect(t.pending()[0].ms).toBe(4000);
    await t.fire(t.pending()[0]);
    expect(t.pending()).toHaveLength(0);
    await source.refresh();
    expect(t.pending()[0].ms).toBe(2000);
    source.stop();
  });

  test('a failure while a retry is pending does not schedule another', async () => {
    const { source, t } = makeSource(queuedFetch([500, 'boom']));
    await source.refresh();
    await source.refresh();
    expect(t.timers).toHaveLength(1);
    source.stop();
  });

  test('success cancels a pending retry', async () => {
    const { source, t } = makeSource(queuedFetch([500, 'x'], [200, { tools: [] }]));
    await source.refresh();
    const [timer] = t.pending();
    await source.refresh();
    expect(timer.cleared).toBe(true);
  });

  test('concurrent refreshes share one fetch', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      await gate;
      return jsonResponse(500, 'boom');
    };
    const { source, t } = makeSource(fetchImpl);
    const a = source.refresh();
    const b = source.refresh();
    release();
    expect(await a).toBe(false);
    expect(await b).toBe(false);
    expect(calls).toHaveLength(1);
    expect(t.timers).toHaveLength(1);
    source.stop();
  });

  test('stop cancels the retry and prevents new ones', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const fetchImpl = async () => { await gate; return jsonResponse(500, 'boom'); };
    const { source, t } = makeSource(fetchImpl);
    const inflight = source.refresh();
    source.stop();
    release();
    expect(await inflight).toBe(false);
    expect(t.timers).toHaveLength(0);

    const b = makeSource(queuedFetch([500, 'boom']));
    await b.source.refresh();
    const [timer] = b.t.pending();
    b.source.stop();
    expect(timer.cleared).toBe(true);
  });

  test('does not notify when the set is unchanged', async () => {
    const fetchImpl = queuedFetch(
      [200, { tools: [toolDef()] }],
      [200, { tools: [toolDef({ description: 'changed text' })] }],
      [500, 'boom'],
    );
    const { source, onChange } = makeSource(fetchImpl);
    await source.refresh();
    await source.refresh();
    await source.refresh();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(source.tools()).toHaveLength(1);
    source.stop();
  });

  test('sends plugin auth header on the list fetch', async () => {
    const fetchImpl = queuedFetch([200, { tools: [] }]);
    const { source } = makeSource(fetchImpl, { config: { accessKey: '', apiKey: 'API-KEY' } });
    await source.refresh();
    expect(fetchImpl.calls[0].init.headers.Authorization).toBe('Bearer API-KEY');
    expect(fetchImpl.calls[0].init.signal).toBeDefined();
  });
});
