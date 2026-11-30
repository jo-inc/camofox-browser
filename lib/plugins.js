/**
 * Camofox-browser plugin system.
 *
 * Plugins live in plugins/<name>/index.js and export a register(app, ctx) function.
 * The ctx object provides access to sessions, config, logging, auth middleware,
 * core functions, and an EventEmitter for lifecycle hooks.
 *
 * 29 events across 7 categories:
 *
 *   BROWSER LIFECYCLE
 *     browser:launching       { options }                      -- mutate launch options
 *     browser:launched        { browser, display }             -- after launch
 *     browser:restart         { reason }                       -- before restart cycle
 *     browser:closed          { reason }                       -- after browser closed
 *     browser:error           { error }                        -- uncaught browser error
 *
 *   SESSION LIFECYCLE
 *     session:creating        { userId, contextOptions }       -- mutate context options
 *     session:created         { userId, context }              -- after context stored
 *     session:destroying      { userId, reason }               -- before context close (context still alive)
 *     session:destroyed       { userId, reason }               -- after cleanup
 *     session:expired         { userId, idleMs }               -- reaper triggered
 *
 *   TAB LIFECYCLE
 *     tab:created             { userId, tabId, page, url }
 *     tab:navigated           { userId, tabId, url, prevUrl }
 *     tab:destroyed           { userId, tabId, reason }
 *     tab:recycled            { userId, tabId }
 *     tab:error               { userId, tabId, error }
 *
 *   CONTENT
 *     tab:snapshot            { userId, tabId, snapshot }
 *     tab:screenshot          { userId, tabId, buffer }
 *     tab:evaluate            { userId, tabId, expression }
 *     tab:evaluated           { userId, tabId, result }
 *
 *   INPUT
 *     tab:click               { userId, tabId, ref, selector }
 *     tab:type                { userId, tabId, textLength, ref, mode }
 *     tab:scroll              { userId, tabId, direction, amount }
 *     tab:press               { userId, tabId, key }
 *
 *   DOWNLOADS
 *     tab:download:start      { userId, tabId, filename, url }
 *     tab:download:complete   { userId, tabId, filename, path, size }
 *
 *   COOKIES / AUTH
 *     session:cookies:import  { userId, count }
 *     session:storage:export  { userId, storageState }
 *
 *   SERVER
 *     server:starting         { port }
 *     server:started          { port, pid }
 *     server:shutdown         { signal }
 *
 * Mutating hooks (browser:launching, session:creating) pass the options object
 * by reference -- plugins can modify it in place before core uses it.
 */

import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { validatePluginToolDef, expressPathToTemplate } from '../mcp/lib/plugin-tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..');
const PLUGINS_DIR = path.join(ROOT_DIR, 'plugins');
const CONFIG_PATH = path.join(ROOT_DIR, 'camofox.config.json');

function invalidPluginEvent(message) {
  const err = new Error(message);
  err.code = 'invalid_event';
  return err;
}

function envFlagEnabled(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase());
}

function readPluginMetadata(pluginsDir, name) {
  try {
    const raw = fs.readFileSync(path.join(pluginsDir, name, 'plugin.json'), 'utf-8');
    const metadata = JSON.parse(raw);
    return metadata && typeof metadata === 'object' ? metadata : {};
  } catch {
    return {};
  }
}

function pluginEnabledByEnv(metadata, env) {
  const { enableEnvVar } = metadata;
  return typeof enableEnvVar === 'string' && enableEnvVar.length > 0 && envFlagEnabled(env[enableEnvVar]);
}

/**
 * Read plugin configuration from camofox.config.json.
 * Supports two formats:
 *   - Array of strings: ["youtube", "persistence"] (no per-plugin config)
 *   - Object with per-plugin config: { "youtube": { "enabled": true }, "persistence": { "enabled": true, "profileDir": "/data" } }
 * Returns { list: string[] | null, configs: Map<string, object> }
 */
function readPluginConfig(configPath = CONFIG_PATH) {
  const configs = new Map();
  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    const config = JSON.parse(raw);
    if (!config.plugins) return { list: null, configs };
    if (Array.isArray(config.plugins)) {
      return { list: config.plugins, configs };
    }
    if (typeof config.plugins === 'object') {
      const list = [];
      for (const [name, pluginConf] of Object.entries(config.plugins)) {
        const isObjectConfig = pluginConf && typeof pluginConf === 'object';
        if (isObjectConfig) configs.set(name, pluginConf);
        if (pluginConf === false || (isObjectConfig && pluginConf.enabled === false)) continue;
        list.push(name);
      }
      return { list, configs };
    }
  } catch {}
  return { list: null, configs };
}

/**
 * Create the plugin event bus.
 */
export function createPluginEvents() {
  const events = new EventEmitter();
  events.setMaxListeners(50); // generous for many plugins

  /**
   * Emit an event and await all listeners (including async ones).
   * Use for mutating hooks where plugins must finish before core continues.
   * Regular emit() is still used for fire-and-forget observational events.
   */
  events.emitAsync = async function emitAsync(eventName, payload) {
    const listeners = this.listeners(eventName);
    await Promise.all(listeners.map(fn => fn(payload)));
  };

  return events;
}

/**
 * Registry of MCP tools declared by plugins. Names are unique across plugins and
 * must not collide with `reservedNames` (the built-in tools).
 */
export function createToolRegistry({ reservedNames = new Set() } = {}) {
  const tools = [];

  return {
    register(pluginName, def) {
      const taken = new Set(reservedNames);
      for (const t of tools) taken.add(t.def.name);
      const result = validatePluginToolDef(def, { pluginName, reservedNames: taken });
      if (!result.ok) throw new Error(`invalid tool definition: ${result.error}`);
      tools.push({ plugin: pluginName, def: result.def });
      return result.def;
    },
    removePlugin(pluginName) {
      for (let i = tools.length - 1; i >= 0; i--) {
        if (tools[i].plugin === pluginName) tools.splice(i, 1);
      }
    },
    forPlugin(pluginName) {
      return tools.filter((t) => t.plugin === pluginName).map((t) => t.def);
    },
    list() {
      return tools.map((t) => ({ ...t.def, plugin: t.plugin }));
    },
  };
}

const ROUTE_METHODS = ['get', 'post', 'put', 'patch', 'delete'];

/**
 * Wrap an Express app so route registrations are recorded. Calls are forwarded
 * unchanged. `app.get('setting')` style reads (a single argument) are not routes.
 */
export function createRouteRecorder(app) {
  const routes = [];
  const wrapped = new Proxy(app, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof prop === 'string' && ROUTE_METHODS.includes(prop) && typeof value === 'function') {
        return function recordedRoute(...args) {
          if (typeof args[0] === 'string' && args.length >= 2) {
            routes.push({ method: prop.toUpperCase(), path: args[0] });
          }
          return value.apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { app: wrapped, routes };
}

/** Express handler returning the registered plugin tools. */
export function pluginToolsHandler(registry) {
  return (req, res) => {
    res.json({ tools: registry.list() });
  };
}

function findUnownedTool(tools, routes) {
  return tools.find((def) => !routes.some((route) =>
    route.method === def.request.method && expressPathToTemplate(route.path) === def.request.path));
}

/**
 * Load and register all plugins from plugins/<name>/index.js.
 *
 * @param {object} app - Express app
 * @param {object} ctx - Shared plugin context. Each registration receives `ctx.plugin`,
 *                       containing that plugin's name, settings, and scoped capabilities.
 * @returns {string[]} - Names of loaded plugins
 */
export async function loadPlugins(app, ctx, options = {}) {
  const loaded = [];
  const pluginsDir = options.pluginsDir || PLUGINS_DIR;
  const configPath = options.configPath || CONFIG_PATH;
  const env = options.env || ctx.config?.pluginEnv || {};

  if (!fs.existsSync(pluginsDir)) {
    ctx.log('info', 'no plugins directory found, skipping plugin load');
    return loaded;
  }

  const { list: allowList, configs: pluginConfigs } = readPluginConfig(configPath);
  const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;

    // Skip directories starting with _ or .
    if (name.startsWith('_') || name.startsWith('.')) continue;

    // If camofox.config.json specifies a plugins list, only load those
    if (allowList && !allowList.includes(name)) {
      const metadata = readPluginMetadata(pluginsDir, name);
      if (pluginEnabledByEnv(metadata, env)) {
        ctx.log('info', 'plugin enabled by environment', { plugin: name, envVar: metadata.enableEnvVar });
      } else {
        ctx.log('debug', `plugin "${name}" not in camofox.config.json plugins list, skipping`);
        continue;
      }
    }

    const indexPath = path.join(pluginsDir, name, 'index.js');
    if (!fs.existsSync(indexPath)) {
      ctx.log('warn', `plugin "${name}" has no index.js, skipping`);
      continue;
    }

    const registry = options.toolRegistry;
    try {
      const mod = await import(pathToFileURL(indexPath).href);
      const register = mod.default || mod.register;
      if (typeof register !== 'function') {
        ctx.log('warn', `plugin "${name}" does not export a register function, skipping`);
        continue;
      }

      const pluginConfig = pluginConfigs.get(name) || {};
      const pluginCtx = Object.create(ctx);
      let warnedNoRegistry = false;
      let warnedNoEventQueue = false;
      pluginCtx.plugin = {
        name,
        settings: pluginConfig,
        registerVirtualDisplayProvider(factory) {
          return ctx.registerVirtualDisplayProvider(name, factory);
        },
        registerTool(def) {
          if (!registry) {
            // Hosts without a registry (e.g. embedders) still load the plugin; only its tools are skipped.
            if (!warnedNoRegistry) {
              warnedNoRegistry = true;
              ctx.log('warn', 'tool registry not available, ignoring plugin tools', { plugin: name });
            }
            return undefined;
          }
          return registry.register(name, def);
        },
        publishEvent(userId, payload) {
          // Checked before normalizing, which would turn a missing id into "undefined".
          if (userId === undefined || userId === null || userId === '') {
            throw invalidPluginEvent('userId is required');
          }
          if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
            throw invalidPluginEvent('event must be an object with type and data');
          }
          const queue = options.eventQueue;
          if (!queue) {
            // Hosts without a queue (e.g. embedders) still load the plugin; only its events are dropped.
            if (!warnedNoEventQueue) {
              warnedNoEventQueue = true;
              ctx.log('warn', 'event queue not available, ignoring plugin events', { plugin: name });
            }
            return undefined;
          }
          // source is always the plugin's directory name; a caller-supplied source is ignored.
          const { type, data } = payload;
          return queue.publish(ctx.normalizeUserId(userId), { source: name, type, data });
        },
      };
      const recorder = registry ? createRouteRecorder(app) : null;
      await register(recorder ? recorder.app : app, pluginCtx, pluginConfig);
      if (registry) {
        const unowned = findUnownedTool(registry.forPlugin(name), recorder.routes);
        if (unowned) {
          throw new Error(`tool "${unowned.name}" targets ${unowned.request.method} ${unowned.request.path}, which this plugin did not register`);
        }
      }
      loaded.push(name);
      ctx.log('info', 'plugin loaded', { plugin: name });
    } catch (err) {
      if (registry) registry.removePlugin(name);
      if (err?.code === 'plugin_capability_conflict') throw err;
      ctx.log('error', 'plugin load failed', { plugin: name, error: err.message, stack: err.stack });
    }
  }

  return loaded;
}

export function typeEventPayload({ userId, tabId, text, ref, mode }) {
  return {
    userId,
    tabId,
    textLength: typeof text === 'string' ? text.length : 0,
    ref,
    mode: mode || 'fill',
  };
}
