#!/usr/bin/env node
// camofox-browser MCP server
//
// Standalone Model Context Protocol server that exposes the camofox-browser
// REST API (default http://localhost:9377) as MCP tools. Tool names, schemas,
// REST routes, request bodies, auth, and response shaping are imported from
// mcp/lib/tool-contracts.mjs — the SAME source of truth the OpenClaw plugin
// (plugin.ts) uses — so behavior is identical whether an agent reaches camofox
// via OpenClaw or MCP. Drift is structurally impossible.
//
// Transport: stdio (Claude Code / Codex / agy / Cursor / opencode spawn this as
// a child process). The camofox REST server itself must be running (npm start) —
// this server only forwards calls, it does not launch the browser.
//
// Auth:
//   - CAMOFOX_ACCESS_KEY (global): forwarded as `Authorization: Bearer` on every
//     request so globally-authenticated REST servers accept MCP traffic.
//   - CAMOFOX_API_KEY (cookie import): forwarded as `Authorization: Bearer` on
//     the cookie-import route only.

import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

import { loadMcpConfig } from "./lib/config.mjs";
import {
  TOOL_DEFS,
  runTool,
  adaptResponse,
} from "./lib/tool-contracts.mjs";
import {
  createPluginToolSource,
  pluginToolListEntries,
  runPluginTool,
} from "./lib/plugin-tools.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Version from this package's own package.json (single source — no hardcoded
// duplicate). mcp/ is an independently installable package (@askjo/camofox-browser-mcp)
// with its own manifest, so this reads locally rather than the parent repo's.
const VERSION = JSON.parse(
  readFileSync(join(__dirname, "package.json"), "utf8")
).version;

// Server config (apiKey / accessKey / cookiesDir / port). The standalone
// package reads only its own environment settings; CAMOFOX_BASE_URL overrides
// the derived local URL.
const CONFIG = loadMcpConfig();
const BASE_URL = process.env.CAMOFOX_BASE_URL || `http://localhost:${CONFIG.port}`;

// Per-MCP-server userId so each host session gets an isolated camofox session
// (cookie/storage partition). Falls back to a random id.
const USER_ID = process.env.CAMOFOX_USER_ID || `mcp-${randomUUID()}`;
// sessionKey partitions tabs within a user (matches plugin.ts fallback "default").
const SESSION_KEY = process.env.CAMOFOX_SESSION_KEY || "default";

// The standalone package declares the SDK directly. Surface a clear,
// actionable error if an incomplete installation is missing it.
let Server, StdioServerTransport, CallToolRequestSchema, ListToolsRequestSchema;
try {
  const serverMod = await import("@modelcontextprotocol/sdk/server/index.js");
  Server = serverMod.Server;
  const stdioMod = await import("@modelcontextprotocol/sdk/server/stdio.js");
  StdioServerTransport = stdioMod.StdioServerTransport;
  const typesMod = await import("@modelcontextprotocol/sdk/types.js");
  CallToolRequestSchema = typesMod.CallToolRequestSchema;
  ListToolsRequestSchema = typesMod.ListToolsRequestSchema;
} catch {
  console.error(
    "[camofox-browser-mcp] @modelcontextprotocol/sdk is not installed.\n" +
      "Install the adapter dependencies with: npm install\n" +
      "from the @askjo/camofox-browser-mcp package directory."
  );
  process.exit(1);
}

const server = new Server(
  { name: "camofox-browser", version: VERSION },
  { capabilities: { tools: { listChanged: true } } }
);

// Tools declared by plugins loaded in the REST server, fetched from
// GET /plugins/tools. If the fetch fails, only the built-in tools are listed
// and the source retries in the background.
// list_changed is only sent once the client has initialized; before that,
// its first tools/list picks up whatever the source has cached.
let clientInitialized = false;
let listChangedPending = false;
function sendToolListChanged() {
  if (!clientInitialized) {
    listChangedPending = true;
    return;
  }
  listChangedPending = false;
  Promise.resolve()
    .then(() => server.sendToolListChanged())
    .catch(() => {});
}
const pluginTools = createPluginToolSource({
  baseUrl: BASE_URL,
  config: CONFIG,
  onChange: sendToolListChanged,
});

// Warm the plugin tool cache once the client is ready. If the REST server is
// not up yet, the source retries in the background and sends list_changed
// when the plugin tools appear.
server.oninitialized = () => {
  clientInitialized = true;
  if (listChangedPending) sendToolListChanged();
  void pluginTools.refresh();
};

const CALL_CTX = { userId: USER_ID, sessionKey: SESSION_KEY };

function errorResult(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

server.setRequestHandler(ListToolsRequestSchema, async () => {
  await pluginTools.refresh();
  return {
    tools: [
      ...TOOL_DEFS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
      ...pluginToolListEntries(pluginTools.tools()),
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;

  if (TOOL_DEFS.some((t) => t.name === name)) {
    try {
      const { spec, payload } = await runTool(name, args || {}, CALL_CTX, BASE_URL, CONFIG);
      return { content: adaptResponse(spec, payload) };
    } catch (err) {
      return errorResult(`camofox error: ${err.message}`);
    }
  }

  let def = pluginTools.get(name);
  if (!def) {
    await pluginTools.refresh();
    def = pluginTools.get(name);
  }
  if (!def) return errorResult(`Unknown tool: ${name}`);

  try {
    const { spec, payload } = await runPluginTool(def, args || {}, CALL_CTX, BASE_URL, CONFIG);
    return { content: adaptResponse(spec, payload) };
  } catch (err) {
    // The plugin may have been unloaded since the last listing.
    if (String(err.message).startsWith("404:")) void pluginTools.refresh();
    return errorResult(`camofox error: ${err.message}`);
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(
  `[camofox-browser-mcp] v${VERSION} connected → ${BASE_URL} (user=${USER_ID})`
);
