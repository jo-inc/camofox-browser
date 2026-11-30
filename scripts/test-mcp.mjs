#!/usr/bin/env node
// Self-contained smoke test for mcp/server.mjs — no Jest, no camofox REST server.
// Run 1 (nothing listening): handshake completes, exactly the 32 built-in tools
// are listed with valid schemas, and an unknown tool call returns isError.
// Run 2: a stub HTTP server answers GET /plugins/tools with one plugin tool,
// which must be listed after the built-ins, and no tools/list_changed may be
// sent before the client has initialized. Run 3: the REST server appears only
// after the client listed; the server must then send tools/list_changed.
// Tool *execution* against the real camofox REST server is out of scope here.
//
// Run: node scripts/test-mcp.mjs   (or `npm run test:mcp`)
// Exits non-zero on any failure.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
const SERVER = process.env.CAMOFOX_MCP_SERVER || resolve(ROOT, "mcp", "server.mjs");

const EXPECTED_TOOLS = [
  "camofox_create_tab",
  "camofox_snapshot",
  "camofox_click",
  "camofox_type",
  "camofox_upload",
  "camofox_navigate",
  "camofox_scroll",
  "camofox_screenshot",
  "camofox_close_tab",
  "camofox_evaluate",
  "camofox_list_tabs",
  "camofox_activate",
  "camofox_ax",
  "camofox_actionables",
  "camofox_table_rows",
  "camofox_mouse_wheel",
  "camofox_drag",
  "camofox_init_script",
  "camofox_export_storage_state",
  "camofox_import_local_storage",
  "camofox_back",
  "camofox_forward",
  "camofox_refresh",
  "camofox_press",
  "camofox_select",
  "camofox_viewport",
  "camofox_wait",
  "camofox_events_wait",
  "camofox_extract",
  "camofox_links",
  "camofox_images",
  "camofox_import_cookies",
];

const PLUGIN_TOOL = {
  plugin: "youtube",
  name: "camofox_youtube_transcript",
  description: "Return the transcript of a YouTube video, using yt-dlp with a browser fallback",
  inputSchema: {
    type: "object",
    properties: { url: { type: "string" }, languages: { type: "array", items: { type: "string" } } },
    required: ["url"],
  },
  request: { method: "POST", path: "/youtube/transcript", argsIn: "body", userId: "none" },
};

// Spawn mcp/server.mjs pointed at baseUrl and return a tiny JSON-RPC client.
function startMcp(baseUrl) {
  const proc = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    // Whitelist only what the server needs (CONTRIBUTING.md: never spread process.env).
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USER: process.env.USER,
      NODE_OPTIONS: process.env.NODE_OPTIONS || "",
      CAMOFOX_BASE_URL: baseUrl,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map();
  // Every message from the server, in arrival order (responses and notifications).
  const messages = [];
  const notificationWaiters = [];
  let buf = "";
  let stderr = "";

  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        messages.push(msg);
        if (msg.id == null && msg.method) {
          for (const w of notificationWaiters.splice(0)) {
            if (w.method === msg.method) { clearTimeout(w.timer); w.resolve(msg); } else notificationWaiters.push(w);
          }
        }
        if (msg.id != null && pending.has(msg.id)) {
          const { resolve, reject, timer } = pending.get(msg.id);
          clearTimeout(timer);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg);
        }
      } catch {
        /* ignore non-JSON */
      }
    }
  });
  proc.stderr.on("data", (c) => {
    stderr += c.toString();
  });

  let nextId = 1;
  function call(method, params, timeoutMs = 15000) {
    return new Promise((resolveP, rejectP) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectP(new Error(`timeout: ${method} id=${id}\nstderr:\n${stderr}`));
      }, timeoutMs);
      pending.set(id, { resolve: resolveP, reject: rejectP, timer });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  function notify(method, params) {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }
  async function handshake() {
    const init = await call("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    notify("notifications/initialized");
    return init;
  }
  function waitForNotification(method, timeoutMs = 15000) {
    const seen = messages.find((m) => m.id == null && m.method === method);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolveP, rejectP) => {
      const timer = setTimeout(() => rejectP(new Error(`timeout waiting for ${method}\nstderr:\n${stderr}`)), timeoutMs);
      notificationWaiters.push({ method, resolve: resolveP, timer });
    });
  }
  function waitForStderr(re, timeoutMs = 15000) {
    return new Promise((resolveP, rejectP) => {
      const started = Date.now();
      const tick = () => {
        if (re.test(stderr)) return resolveP();
        if (Date.now() - started > timeoutMs) return rejectP(new Error(`timeout waiting for stderr ${re}`));
        setTimeout(tick, 20);
      };
      tick();
    });
  }
  return { proc, call, handshake, messages, waitForNotification, waitForStderr };
}

let failures = 0;
const children = [];

function check(name, cond, detail = "") {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    console.error(`  ✗ ${name} ${detail}`);
    failures++;
  }
}

async function builtinsOnly() {
  console.log("run 1: no REST server");
  const mcp = startMcp("http://localhost:1");
  children.push(mcp.proc);

  const init = await mcp.handshake();
  check("handshake returns server name", init.result.serverInfo.name === "camofox-browser", `got ${init.result.serverInfo?.name}`);
  check("server advertises tools.listChanged", init.result.capabilities?.tools?.listChanged === true);

  const list = await mcp.call("tools/list", {});
  const tools = list.result.tools;
  const names = tools.map((t) => t.name).sort();
  check("lists exactly 32 tools", tools.length === 32, `got ${tools.length}`);
  check("tool names match expected", names.join(",") === [...EXPECTED_TOOLS].sort().join(","), `got: ${names.join(",")}`);

  for (const t of tools) {
    check(`"${t.name}" has description`, typeof t.description === "string" && t.description.length > 0);
    check(`"${t.name}" has inputSchema.object`, t.inputSchema?.type === "object" && t.inputSchema.properties !== undefined);
  }

  const nav = tools.find((t) => t.name === "camofox_navigate");
  const macros = nav.inputSchema.properties.macro.enum;
  check("navigate exposes google + reddit macros", macros.includes("@google_search") && macros.includes("@reddit_search"), `got ${macros.length} macros`);
  check("navigate has >=13 macros", macros.length >= 13, `got ${macros.length}`);

  const unknown = await mcp.call("tools/call", { name: "does_not_exist", arguments: {} });
  check("unknown tool returns isError", unknown.result.isError === true, `got isError=${unknown.result.isError}`);
  check("unknown tool mentions Unknown tool", /Unknown tool/.test(unknown.result.content[0].text));

  mcp.proc.kill();
}

async function withPluginTools() {
  console.log("run 2: stub REST server with one plugin tool");
  const stub = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/plugins/tools") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tools: [PLUGIN_TOOL] }));
      return;
    }
    if (req.method === "POST" && req.url === "/youtube/transcript") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, received: JSON.parse(body || "{}") }));
      });
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const { port } = stub.address();

  const mcp = startMcp(`http://127.0.0.1:${port}`);
  children.push(mcp.proc);
  try {
    // Give the server time to (wrongly) push list_changed before initialize.
    await mcp.waitForStderr(/connected/);
    await new Promise((r) => setTimeout(r, 500));
    await mcp.handshake();
    const initIdx = mcp.messages.findIndex((m) => m.id === 1);
    const earlyListChanged = mcp.messages
      .slice(0, initIdx)
      .some((m) => m.method === "notifications/tools/list_changed");
    check("no tools/list_changed before initialize", !earlyListChanged);

    const list = await mcp.call("tools/list", {});
    const tools = list.result.tools;
    check("lists 33 tools", tools.length === 33, `got ${tools.length}`);
    const yt = tools.find((t) => t.name === "camofox_youtube_transcript");
    check("lists camofox_youtube_transcript", !!yt);
    check("plugin tool comes after the built-ins", tools.findIndex((t) => t.name === "camofox_youtube_transcript") === 32);
    check("plugin tool has an object inputSchema", yt?.inputSchema?.type === "object" && typeof yt.inputSchema.properties === "object");
    check("plugin tool schema keeps its own properties", !!yt?.inputSchema?.properties?.url);
    check("plugin tool schema has no userId", yt?.inputSchema?.properties?.userId === undefined, "userId must not be exposed for a host-default call");

    const called = await mcp.call("tools/call", {
      name: "camofox_youtube_transcript",
      arguments: { url: "https://www.youtube.com/watch?v=x" },
    });
    const reply = called.result.isError ? null : JSON.parse(called.result.content[0].text);
    check("plugin tool call reaches its route", reply?.ok === true && reply.received?.url === "https://www.youtube.com/watch?v=x", JSON.stringify(called.result));
    check("plugin tool call sends no userId", reply && reply.received.userId === undefined);
  } finally {
    // Kill the child first so a timed-out call never leaves it holding a
    // connection to the stub we are about to close.
    mcp.proc.kill();
    await new Promise((r) => stub.close(r));
  }
}

async function lateRestServer() {
  console.log("run 3: REST server comes up after the first tools/list");
  // The stub keeps its port for the whole run and answers 503 until it is
  // "up", so no port is ever released and rebound. Run 1 already covers a
  // refused connection.
  let up = false;
  const stub = createServer((req, res) => {
    if (!up) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "starting" }));
      return;
    }
    if (req.method === "GET" && req.url === "/plugins/tools") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tools: [PLUGIN_TOOL] }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const { port } = stub.address();

  const mcp = startMcp(`http://127.0.0.1:${port}`);
  children.push(mcp.proc);
  try {
    await mcp.handshake();
    const first = await mcp.call("tools/list", {});
    check("lists only built-ins while REST is down", first.result.tools.length === 32, `got ${first.result.tools.length}`);

    up = true;

    let notified = false;
    try {
      await mcp.waitForNotification("notifications/tools/list_changed", 15000);
      notified = true;
    } catch {
      /* reported below */
    }
    check("sends tools/list_changed once the REST server is up", notified);
    const second = await mcp.call("tools/list", {});
    check("lists the plugin tool after list_changed", second.result.tools.some((t) => t.name === "camofox_youtube_transcript"));
  } finally {
    mcp.proc.kill();
    await new Promise((r) => stub.close(r));
  }
}

async function main() {
  console.log("mcp/server.mjs smoke test");
  await builtinsOnly();
  await withPluginTools();
  await lateRestServer();

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall checks passed");
  process.exit(0);
}

main().catch((err) => {
  console.error("FATAL:", err.message);
  for (const p of children) p.kill();
  process.exit(1);
});
