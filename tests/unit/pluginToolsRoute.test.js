/**
 * GET /plugins/tools auth: no route-level auth (requireAuth would refuse every
 * caller under NODE_ENV=production with no keys); only the global access-key
 * gate applies.
 */
import { describe, test, expect, afterEach } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import express from 'express';
import { accessKeyMiddleware } from '../../lib/auth.js';
import { createToolRegistry, pluginToolsHandler } from '../../lib/plugins.js';

const ACCESS_KEY = 'access-key-for-tests-0123456789';

function makeRegistry() {
  const registry = createToolRegistry({ reservedNames: new Set() });
  registry.register('demo', {
    name: 'camofox_demo_ping',
    description: 'demo tool',
    inputSchema: { type: 'object', properties: {} },
    request: { method: 'POST', path: '/demo/ping' },
  });
  return registry;
}

// Same wiring as server.js: global access-key gate, then the bare route.
async function startApp(config) {
  const app = express();
  app.use(accessKeyMiddleware(config));
  app.get('/plugins/tools', pluginToolsHandler(makeRegistry()));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, url: `http://127.0.0.1:${server.address().port}/plugins/tools` };
}

let running = null;
afterEach(async () => {
  if (running) await new Promise((resolve) => running.close(resolve));
  running = null;
});

describe('GET /plugins/tools auth', () => {
  test('server.js mounts the route without route-level auth', () => {
    const src = fs.readFileSync(path.resolve(import.meta.dirname, '../../server.js'), 'utf8');
    const start = src.indexOf("app.get('/plugins/tools'");
    expect(start).toBeGreaterThan(-1);
    const statement = src.slice(start, src.indexOf(';', start));
    expect(statement).toContain('pluginToolsHandler(');
    expect(statement).not.toMatch(/authMiddleware|requireAuth/);
    // No path-scoped middleware puts requireAuth in front of /plugins either.
    expect(src).not.toMatch(/app\.use\(\s*['"]\/plugins/);
  });

  test('answers 200 under NODE_ENV=production with no keys configured', async () => {
    const { server, url } = await startApp({ nodeEnv: 'production', accessKey: '', apiKey: '' });
    running = server;
    const res = await fetch(url);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.tools.map((t) => t.name)).toEqual(['camofox_demo_ping']);
  });

  test('with an access key set, rejects requests without it', async () => {
    const { server, url } = await startApp({ nodeEnv: 'production', accessKey: ACCESS_KEY, apiKey: '' });
    running = server;
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
  });

  test('with an access key set, accepts requests carrying it', async () => {
    const { server, url } = await startApp({ nodeEnv: 'production', accessKey: ACCESS_KEY, apiKey: '' });
    running = server;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${ACCESS_KEY}` } });
    expect(res.status).toBe(200);
    expect((await res.json()).tools).toHaveLength(1);
  });
});
