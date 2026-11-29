/**
 * Shared helpers for plugin-declared MCP tools: validation, schema
 * augmentation, request building and execution.
 *
 * A plugin tool def looks like:
 *   { name, description, inputSchema,
 *     request: { method, path, argsIn?, userId?, sessionKey? } }
 * where `path` may contain `{param}` placeholders filled from the tool args
 * (or from the call context for `{userId}`).
 */

import { TOOL_NAMES, authHeaders, fetchSpec, resolveCallContext } from './tool-contracts.mjs';

export const PLUGIN_TOOL_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

const ARGS_IN = ['body', 'query'];
const CONTEXT_IN = ['body', 'query', 'none'];
const PATH_PARAM_RE = /\{([^{}]+)\}/g;

/** @param {string} pluginName */
export function pluginToolPrefix(pluginName) {
  return 'camofox_' + String(pluginName).replace(/-/g, '_') + '_';
}

/** Convert an Express-style path (`/tabs/:tabId/x`) to `/tabs/{tabId}/x`. */
export function expressPathToTemplate(path) {
  return String(path).replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}');
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function pathParams(path) {
  return [...path.matchAll(PATH_PARAM_RE)].map((m) => m[1]);
}

/**
 * @param {object} def
 * @param {{ pluginName: string, reservedNames: Set<string> }} opts
 * @returns {{ ok: true, def: object } | { ok: false, error: string }}
 */
export function validatePluginToolDef(def, { pluginName, reservedNames }) {
  const fail = (error) => ({ ok: false, error });
  if (!def || typeof def !== 'object') return fail('tool definition must be an object');

  const prefix = pluginToolPrefix(pluginName);
  const { name, description, inputSchema, request } = def;

  if (typeof name !== 'string' || !name.startsWith(prefix) || !/^camofox_[a-z0-9_]+$/.test(name) || name.length === prefix.length) {
    return fail(`name must match ^${prefix}[a-z0-9_]+$`);
  }
  if (reservedNames && reservedNames.has(name)) return fail(`name "${name}" is already taken`);
  if (typeof description !== 'string' || !description.trim()) return fail('description must be a non-empty string');
  if (!inputSchema || typeof inputSchema !== 'object' || inputSchema.type !== 'object') {
    return fail('inputSchema.type must be "object"');
  }
  if (inputSchema.properties !== undefined && !isPlainObject(inputSchema.properties)) {
    return fail('inputSchema.properties must be an object');
  }
  const props = inputSchema.properties || {};
  for (const [prop, value] of Object.entries(props)) {
    if (!isPlainObject(value)) return fail(`inputSchema.properties.${prop} must be an object`);
  }
  if (inputSchema.required !== undefined
    && !(Array.isArray(inputSchema.required) && inputSchema.required.every((r) => typeof r === 'string'))) {
    return fail('inputSchema.required must be an array of strings');
  }
  for (const reserved of ['userId', 'sessionKey']) {
    if (Object.prototype.hasOwnProperty.call(props, reserved)) {
      return fail(`inputSchema.properties must not declare ${reserved} (it is added automatically)`);
    }
  }
  if (!request || typeof request !== 'object') return fail('request must be an object');

  const method = typeof request.method === 'string' ? request.method.toUpperCase() : request.method;
  if (!PLUGIN_TOOL_METHODS.includes(method)) {
    return fail(`request.method must be one of ${PLUGIN_TOOL_METHODS.join(', ')}`);
  }
  if (typeof request.path !== 'string' || !request.path.startsWith('/')) {
    return fail('request.path must be a string starting with "/"');
  }
  if (/[?#]/.test(request.path)) return fail('request.path must not contain "?" or "#"');
  if (request.path.split('/').some((seg) => seg === '.' || seg === '..')) {
    return fail('request.path must not contain "." or ".." segments');
  }
  for (const p of pathParams(request.path)) {
    if (p !== 'userId' && !Object.prototype.hasOwnProperty.call(props, p)) {
      return fail(`request.path parameter {${p}} is missing from inputSchema.properties`);
    }
  }

  const argsIn = request.argsIn === undefined ? (method === 'GET' ? 'query' : 'body') : request.argsIn;
  if (!ARGS_IN.includes(argsIn)) return fail(`request.argsIn must be one of ${ARGS_IN.join(', ')}`);
  const userId = request.userId === undefined ? argsIn : request.userId;
  if (!CONTEXT_IN.includes(userId)) return fail(`request.userId must be one of ${CONTEXT_IN.join(', ')}`);
  const sessionKey = request.sessionKey === undefined ? 'none' : request.sessionKey;
  if (!CONTEXT_IN.includes(sessionKey)) return fail(`request.sessionKey must be one of ${CONTEXT_IN.join(', ')}`);

  if (method === 'GET') {
    for (const [field, value] of [['argsIn', argsIn], ['userId', userId], ['sessionKey', sessionKey]]) {
      if (value === 'body') return fail(`request.${field} cannot be "body" for a GET request`);
    }
  }

  let schemaCopy;
  try {
    schemaCopy = structuredClone(inputSchema);
  } catch {
    return fail('inputSchema must be plain JSON data');
  }

  return {
    ok: true,
    def: {
      name,
      description,
      inputSchema: schemaCopy,
      request: { method, path: request.path, argsIn, userId, sessionKey },
    },
  };
}

/** Deep copy of inputSchema with userId/sessionKey added for what the request sends. */
export function pluginToolSchema(def) {
  const schema = structuredClone(def.inputSchema);
  schema.properties = schema.properties || {};
  const { request } = def;
  if (request.userId !== 'none' || pathParams(request.path).includes('userId')) {
    schema.properties.userId = {
      type: 'string',
      description: "Camofox profile to act as (default: this host's userId; others must be listed in CAMOFOX_MCP_USER_IDS)",
    };
  }
  if (request.sessionKey !== 'none') {
    schema.properties.sessionKey = {
      type: 'string',
      description: "Tab group within the profile, used when creating a tab (default: this host's sessionKey)",
    };
  }
  return schema;
}

/**
 * tools/list entries for plugin tools. A def that cannot be turned into an
 * entry is dropped with a warning, so one bad def never fails the whole list.
 *
 * @param {object[]} defs validated plugin tool defs
 * @param {(msg: string) => void} [warn]
 */
export function pluginToolListEntries(defs, warn = console.error) {
  const entries = [];
  for (const def of defs) {
    try {
      entries.push({ name: def.name, description: def.description, inputSchema: pluginToolSchema(def) });
    } catch (err) {
      warn(`[camofox-browser-mcp] dropping plugin tool ${def?.name ?? '(unnamed)'} from tools/list: ${err.message}`);
    }
  }
  return entries;
}

function queryValue(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

/**
 * @param {object} def validated plugin tool def
 * @param {Record<string, unknown>} args
 * @param {{ userId: string, sessionKey?: string }} ctx
 * @returns {{ method: string, path: string, auth: 'plugin', responseKind: 'json', body?: object }}
 */
export function buildPluginRequest(def, args, ctx) {
  const { request } = def;
  const rest = { ...(args || {}) };

  const segment = (p, v) => {
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      throw new Error(`invalid path argument "${p}": must be a string or number`);
    }
    const str = String(v);
    // '.' and '..' (even as %2E) are collapsed by URL parsing and would change the route.
    if (str === '.' || str === '..') throw new Error(`invalid path argument "${p}": "${str}" is not allowed`);
    return encodeURIComponent(str);
  };

  const path = request.path.replace(PATH_PARAM_RE, (_, p) => {
    if (p === 'userId') return segment(p, ctx.userId);
    const v = rest[p];
    if (v === undefined || v === null || v === '') throw new Error(`missing required path argument "${p}"`);
    delete rest[p];
    return segment(p, v);
  });

  const body = {};
  const query = new URLSearchParams();
  const put = (where, key, value) => {
    if (value === undefined || value === null) return;
    if (where === 'body') body[key] = value;
    else query.set(key, queryValue(value));
  };

  for (const [k, v] of Object.entries(rest)) put(request.argsIn, k, v);
  if (request.userId !== 'none') put(request.userId, 'userId', ctx.userId);
  if (request.sessionKey !== 'none') put(request.sessionKey, 'sessionKey', ctx.sessionKey);

  const qs = query.toString();
  const spec = {
    method: request.method,
    path: qs ? `${path}?${qs}` : path,
    auth: 'plugin',
    responseKind: 'json',
  };
  if (Object.keys(body).length > 0 || (request.method !== 'GET' && request.argsIn === 'body')) spec.body = body;
  return spec;
}

/**
 * Run a plugin tool end-to-end: apply the call context, build the request and fetch it.
 * Mirrors runTool for built-in tools.
 *
 * @param {object} def - validated plugin tool def
 * @param {Record<string, unknown>} args
 * @param {{userId: string, sessionKey: string}} ctx
 * @param {string} baseUrl
 * @param {{apiKey?: string, accessKey?: string, allowedUserIds?: string[]}} config
 * @returns {Promise<{spec: object, payload: unknown}>}
 */
export async function runPluginTool(def, args, ctx, baseUrl, config) {
  const resolved = resolveCallContext(args, ctx, config);
  const spec = buildPluginRequest(def, resolved.args, resolved.ctx);
  const payload = await fetchSpec(baseUrl, spec, config);
  return { spec, payload };
}

/**
 * Cache of plugin tools fetched from the REST server's GET /plugins/tools.
 *
 * - Concurrent refresh() calls share one in-flight fetch.
 * - On failure the previous cache is kept and one background retry is
 *   scheduled (never more than one pending); the delay doubles from
 *   retry.initialMs up to retry.maxMs and resets after a success.
 * - stop() cancels the pending retry; nothing is scheduled afterwards.
 * - onChange() fires whenever the set of cached tool names changes.
 *
 * @returns {{ refresh(): Promise<boolean>, tools(): object[], get(name: string): object | undefined, stop(): void }}
 */
export function createPluginToolSource({
  baseUrl,
  config,
  fetchImpl = fetch,
  onChange = () => {},
  warn = console.error,
  timeoutMs = 2000,
  retry = { initialMs: 2000, maxMs: 60000 },
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let cache = new Map();
  let inflight = null;
  let retryTimer = null;
  let nextDelay = retry.initialMs;
  let failing = false;
  let stopped = false;

  const namesKey = (map) => [...map.keys()].sort().join('\n');

  function cancelRetry() {
    if (retryTimer) clearTimer(retryTimer);
    retryTimer = null;
  }

  function scheduleRetry() {
    if (stopped || retryTimer) return;
    const delay = nextDelay;
    nextDelay = Math.min(nextDelay * 2, retry.maxMs);
    retryTimer = setTimer(() => {
      retryTimer = null;
      return refresh();
    }, delay);
    if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref();
  }

  async function load() {
    const res = await fetchImpl(`${baseUrl}/plugins/tools`, {
      method: 'GET',
      headers: authHeaders({ auth: 'plugin' }, config),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`GET /plugins/tools returned ${res.status}`);
    const body = JSON.parse(await res.text());
    if (!body || !Array.isArray(body.tools)) throw new Error('GET /plugins/tools: response has no tools array');

    const reservedNames = new Set(TOOL_NAMES);
    const next = new Map();
    for (const raw of body.tools) {
      const pluginName = raw && typeof raw === 'object' ? raw.plugin : undefined;
      const r = validatePluginToolDef(raw, { pluginName, reservedNames });
      if (!r.ok) {
        const label = raw && typeof raw === 'object' && typeof raw.name === 'string' ? raw.name : '(unnamed)';
        warn(`[camofox-browser-mcp] ignoring plugin tool ${label} from ${pluginName ?? 'unknown plugin'}: ${r.error}`);
        continue;
      }
      reservedNames.add(r.def.name);
      next.set(r.def.name, r.def);
    }
    return next;
  }

  async function run() {
    let next;
    try {
      next = await load();
    } catch (err) {
      // Warn once per failure streak; the retry keeps trying quietly.
      if (!failing) warn(`[camofox-browser-mcp] plugin tools unavailable, using built-in tools only: ${err.message}`);
      failing = true;
      scheduleRetry();
      return false;
    }
    if (stopped) return false;
    const changed = namesKey(next) !== namesKey(cache);
    cache = next;
    cancelRetry();
    nextDelay = retry.initialMs;
    failing = false;
    if (changed) {
      try {
        onChange();
      } catch {
        /* a listener error must not turn a good fetch into a failure */
      }
    }
    return true;
  }

  function refresh() {
    if (!inflight) inflight = run().finally(() => { inflight = null; });
    return inflight;
  }

  return {
    refresh,
    tools: () => [...cache.values()],
    get: (name) => cache.get(name),
    stop() {
      stopped = true;
      cancelRetry();
    },
  };
}
