/**
 * Cloudflare Worker relay for camofox-browser crash reports.
 *
 * Accepts anonymized crash/hang/stall reports from clients and files them as
 * GitHub Issues using a GitHub App. The private key lives here as an env secret
 * -- never shipped in the npm package.
 *
 * Routes:
 *   POST /report  -- file or deduplicate a crash report
 *   GET  /source  -- returns { commit, sha256 } for verification
 *   GET  /health  -- health check
 *
 * Env secrets (set via `wrangler secret put`):
 *   GH_APP_ID, GH_INSTALL_ID, GH_PRIVATE_KEY
 *
 * Source: https://github.com/jo-inc/camofox-browser/blob/main/workers/crash-reporter/index.ts
 */

interface Env {
  GH_APP_ID: string;
  GH_INSTALL_ID: string;
  GH_PRIVATE_KEY: string;
  GH_REPO?: string; // default: jo-inc/camofox-browser
}

// --- Rate limiting (in-memory, per-isolate) ---
const ipBuckets = new Map<string, number[]>();
const MAX_PER_IP_PER_HOUR = 30;

function rateLimit(ip: string): boolean {
  const now = Date.now();
  let timestamps = ipBuckets.get(ip) || [];
  timestamps = timestamps.filter((t) => t > now - 3_600_000);
  if (timestamps.length >= MAX_PER_IP_PER_HOUR) return false;
  timestamps.push(now);
  ipBuckets.set(ip, timestamps);
  if (ipBuckets.size > 1000) {
    for (const [key, ts] of ipBuckets) {
      if (!ts.some((t) => t > now - 3_600_000)) ipBuckets.delete(key);
    }
  }
  return true;
}

// Global per-isolate caps on GitHub writes. Per-IP limits alone do not stop a
// distributed caller from flooding the tracker; these bound the blast radius.
const MAX_ISSUES_PER_HOUR = 20;
const MAX_COMMENTS_PER_HOUR = 40;
const globalBuckets: Record<"issues" | "comments", number[]> = { issues: [], comments: [] };

function globalRateLimit(kind: "issues" | "comments"): boolean {
  const now = Date.now();
  const max = kind === "issues" ? MAX_ISSUES_PER_HOUR : MAX_COMMENTS_PER_HOUR;
  const bucket = globalBuckets[kind].filter((t) => t > now - 3_600_000);
  if (bucket.length >= max) {
    globalBuckets[kind] = bucket;
    return false;
  }
  bucket.push(now);
  globalBuckets[kind] = bucket;
  return true;
}

// --- Dedup (in-memory, 1-hour window) ---
const recentSignatures = new Map<string, number>();

function isDuplicate(signature: string): boolean {
  const now = Date.now();
  // Sweep old entries
  for (const [sig, ts] of recentSignatures) {
    if (ts < now - 3_600_000) recentSignatures.delete(sig);
  }
  if (recentSignatures.has(signature)) return true;
  recentSignatures.set(signature, now);
  return false;
}

// --- GitHub App JWT ---
async function signJwt(appId: string, privateKeyPem: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = btoa(JSON.stringify({ alg: "RS256", typ: "JWT" }))
    .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const payload = btoa(JSON.stringify({ iss: appId, iat: now - 60, exp: now + 600 }))
    .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const unsigned = `${header}.${payload}`;

  // GH_PRIVATE_KEY is raw base64-encoded PKCS#8 DER (no PEM headers).
  // To generate: openssl pkcs8 -topk8 -inform PEM -outform DER -nocrypt -in key.pem | base64
  const binaryKey = Uint8Array.from(atob(privateKeyPem.replace(/\s/g, "")), (c) => c.charCodeAt(0));

  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8", binaryKey, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, new TextEncoder().encode(unsigned));
  const b64sig = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");

  return `${unsigned}.${b64sig}`;
}

async function getInstallationToken(env: Env): Promise<string | null> {
  const jwt = await signJwt(env.GH_APP_ID, env.GH_PRIVATE_KEY);
  const resp = await fetch(
    `https://api.github.com/app/installations/${env.GH_INSTALL_ID}/access_tokens`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "camofox-telemetry",
      },
    },
  );
  if (!resp.ok) return null;
  const data = (await resp.json()) as { token: string };
  return data.token;
}

// --- Payload validation ---
const VALID_TYPES = new Set([
  "crash", "hang", "stuck", "stuck:event-loop", "stuck:tab-lock",
  "leak:native-memory", "signal:SIGTERM", "signal:SIGSEGV", "signal:SIGABRT",
]);

function isValidType(type: string): boolean {
  if (VALID_TYPES.has(type)) return true;
  // Crash reports from the client use err.name (Error, TypeError, ...).
  if (/^(?:[A-Z][A-Za-z0-9]*)?(?:Error|Exception)$/.test(type)) return true;
  // Allow hang:*, signal:*, stuck:*, leak:*, crash:*
  return /^(hang|signal|stuck|leak|crash):[\w\-.:]+$/.test(type);
}

// Labels any released reporter client (v1.8.3+) can send. The worker does not
// add labels itself; anything outside this set is rejected so a caller cannot
// create or apply arbitrary repository labels.
const ALLOWED_LABELS = new Set([
  "auto-report", "crash", "hang", "stuck", "memory-leak", "likely-sleep",
  "bot-detection", "bug",
]);

function labelsMatchType(type: string, labels: string[]): boolean {
  if (!labels.includes("auto-report")) return false;
  const has = (l: string) => labels.includes(l);
  const isCrash = type === "crash" || type.startsWith("crash:") || type.startsWith("signal:") || /(?:Error|Exception)$/.test(type);
  if (isCrash) {
    return has("crash") && !has("hang") && !has("stuck") && !has("memory-leak") && !has("likely-sleep") && !has("bot-detection");
  }
  if (type === "hang" || type.startsWith("hang:")) {
    return has("hang") && !has("crash") && !has("stuck") && !has("memory-leak") && !has("likely-sleep");
  }
  if (type === "stuck" || type.startsWith("stuck:")) {
    if (!has("stuck") || has("crash") || has("hang") || has("memory-leak") || has("bot-detection")) return false;
    if (has("likely-sleep") && type !== "stuck:event-loop") return false;
    return true;
  }
  if (type.startsWith("leak:")) {
    return has("memory-leak") && !has("crash") && !has("hang") && !has("stuck") && !has("likely-sleep") && !has("bot-detection");
  }
  return false;
}

interface CrashReport {
  type: string;
  signature: string;
  title: string;
  body: string;
  labels: string[];
  version: string;
}

const MIN_VERSION = "1.10.0";
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

function parseVersion(version: string): [number, number, number] | null {
  const m = VERSION_RE.exec(version);
  if (!m) return null;
  const parts: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (parts.some((n) => !Number.isSafeInteger(n) || n > 99999)) return null;
  return parts;
}

function isVersionAllowed(version?: string): boolean {
  if (!version) return false;
  const parts = parseVersion(version);
  if (!parts) return false;
  const min = parseVersion(MIN_VERSION);
  if (!min) return false;
  for (let i = 0; i < 3; i++) {
    if (parts[i] > min[i]) return true;
    if (parts[i] < min[i]) return false;
  }
  return true; // equal
}

const BODY_HEADER = "> Auto-reported by camofox-crash-reporter. All data is anonymized.";
const ENV_BLOCK_RE = /^> Auto-reported by camofox-crash-reporter\. All data is anonymized\.\n\n## Environment\n- \*\*version:\*\* ([^\n]+)\n- \*\*node:\*\* ([^\n]+)\n- \*\*platform:\*\* ([^\n]+)\n- \*\*uptime:\*\* ([^\n]+)\n/;
const NODE_RE = /^(?:v?\d+\.\d+\.\d+|unknown)$/;
const PLATFORM_RE = /^(?:[a-z0-9]+|unknown)$/;
const UPTIME_RE = /^(?:\d+ min|unknown)$/;
const ALLOWED_KEYS = new Set(["type", "signature", "title", "body", "labels", "version"]);
const CONTROL_CHARS_RE = /[\x00-\x08\x0b-\x1f\x7f]/;

/** FNV-1a hash -> 8-char hex. Mirrors lib/reporter.js stackSignature(). */
function fnv1a(str: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = (hash * 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function extractFencedSection(body: string, heading: string): string | null {
  const marker = `\n${heading}\n\`\`\`\n`;
  const start = body.indexOf(marker);
  if (start === -1) return null;
  const contentStart = start + marker.length;
  let sectionEnd = body.length;
  for (const next of ["\n## ", "\n<details>"]) {
    const idx = body.indexOf(next, contentStart);
    if (idx !== -1 && idx < sectionEnd) sectionEnd = idx;
  }
  const section = body.slice(contentStart, sectionEnd);
  const fence = section.lastIndexOf("\n```");
  if (fence === -1) return null;
  return section.slice(0, fence);
}

function firstStackFrame(stack: string): string {
  const frames = stack.split("\n").slice(1);
  for (const frame of frames) {
    const trimmed = frame.trim();
    if (trimmed.startsWith("at ") && !trimmed.includes("node_modules") && !trimmed.includes("node:internal")) {
      const fileMatch = trimmed.match(/\(([^)]+)\)/) || trimmed.match(/at\s+(.+)$/);
      if (fileMatch) {
        const loc = fileMatch[1];
        const parts = loc.replace(/\\/g, "/").split("/");
        const last = parts[parts.length - 1];
        const [file, line] = last.split(":");
        return `${file}:${line || "?"}`;
      }
    }
  }
  return "";
}

/**
 * Verify that the signature is actually derived from the report content.
 * The client hashes type + error name + first stack frame (or the first 80
 * chars of the message when there is no stack). Recomputing it here rejects a
 * replayed signature paired with a different body.
 */
function verifySignature(p: CrashReport): boolean {
  const errorContent = extractFencedSection(p.body, "## Error") ?? "";
  const stackContent = extractFencedSection(p.body, "## Stack Trace");
  const candidates: string[] = [];
  const message = errorContent.slice(0, 80);

  if (p.type.startsWith("leak:") || p.type.startsWith("stuck:") || p.type === "stuck") {
    if (p.type === "stuck:event-loop") {
      const routeMatch = p.body.match(/- \*\*last route:\*\* ([^\n]+)/);
      const route = routeMatch ? routeMatch[1] : "idle";
      candidates.push(fnv1a(`${p.type}|EventLoopStall|${route.slice(0, 80)}`));
    }
    candidates.push(fnv1a(`${p.type}|unknown|${message}`));
  } else if (p.type.startsWith("hang:") || p.type === "hang") {
    if (stackContent) {
      const frame = firstStackFrame(stackContent);
      if (frame) candidates.push(fnv1a(`${p.type}|unknown|${frame}`));
    }
    candidates.push(fnv1a(`${p.type}|unknown|${message}`));
  } else {
    const names = new Set<string>([p.type, "unknown"]);
    if (stackContent) {
      const firstLine = stackContent.split("\n")[0] || "";
      const nameMatch = firstLine.match(/^([A-Za-z][A-Za-z0-9]*):/);
      if (nameMatch) names.add(nameMatch[1]);
      const frame = firstStackFrame(stackContent);
      if (frame) {
        for (const name of names) candidates.push(fnv1a(`${p.type}|${name}|${frame}`));
      }
    }
    for (const name of names) candidates.push(fnv1a(`${p.type}|${name}|${message}`));
  }
  return candidates.includes(p.signature);
}

function validatePayload(data: unknown): CrashReport | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  for (const key of Object.keys(d)) {
    if (!ALLOWED_KEYS.has(key)) return null;
  }
  if (typeof d.type !== "string" || !isValidType(d.type)) return null;
  if (typeof d.signature !== "string" || !/^[0-9a-f]{8}$/.test(d.signature)) return null;
  if (typeof d.title !== "string" || d.title.length === 0 || d.title.length > 256) return null;
  if (CONTROL_CHARS_RE.test(d.title)) return null;
  if (typeof d.body !== "string" || d.body.length === 0 || d.body.length > 65536) return null;
  if (CONTROL_CHARS_RE.test(d.body)) return null;
  if (!Array.isArray(d.labels) || d.labels.length === 0 || d.labels.length > 5) return null;
  if (d.labels.some((l) => typeof l !== "string" || !ALLOWED_LABELS.has(l))) return null;
  const labels = [...new Set(d.labels as string[])];
  if (!labelsMatchType(d.type, labels)) return null;
  if (typeof d.version !== "string" || !isVersionAllowed(d.version)) return null;
  const version = d.version;
  const titlePrefix = `[${d.signature}] ${d.type}: `;
  if (!d.title.startsWith(titlePrefix)) return null;
  const titleMessage = d.title.slice(titlePrefix.length);
  if (!titleMessage) return null;
  const envMatch = ENV_BLOCK_RE.exec(d.body);
  if (!envMatch) return null;
  const [, bodyVersion, bodyNode, bodyPlatform, bodyUptime] = envMatch;
  if (bodyVersion !== version) return null;
  if (!NODE_RE.test(bodyNode) || !PLATFORM_RE.test(bodyPlatform) || !UPTIME_RE.test(bodyUptime)) return null;
  const errorMarker = "\n## Error\n```\n";
  if (d.body.includes(errorMarker)) {
    if (!d.body.includes(errorMarker + titleMessage)) return null;
  } else if (titleMessage !== d.type) {
    return null;
  }
  const report: CrashReport = {
    type: d.type,
    signature: d.signature,
    title: d.title,
    body: d.body,
    labels,
    version,
  };
  if (!verifySignature(report)) return null;
  return report;
}

// --- Issue creation ---
interface ExistingIssue {
  number: number;
  title: string;
  body: string;
}

function isMatchingIssue(item: { title?: string; body?: string | null }, signature: string, type: string): boolean {
  const title = item.title || "";
  const body = item.body || "";
  return title.startsWith(`[${signature}] ${type}: `) && body.includes(BODY_HEADER);
}

async function findExistingIssue(token: string, repo: string, signature: string, type: string): Promise<ExistingIssue | null> {
  const q = encodeURIComponent(`repo:${repo} is:issue is:open "[${signature}]" in:title`);
  const resp = await fetch(`https://api.github.com/search/issues?q=${q}&per_page=5`, {
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "camofox-telemetry",
    },
  });
  if (!resp.ok) return null;
  const data = (await resp.json()) as { items?: { number: number; title?: string; body?: string | null }[] };
  for (const item of data.items || []) {
    if (isMatchingIssue(item, signature, type)) {
      return { number: item.number, title: item.title || "", body: item.body || "" };
    }
  }
  return null;
}

async function commentOnIssue(token: string, repo: string, issueNumber: number, body: string): Promise<boolean> {
  const resp = await fetch(`https://api.github.com/repos/${repo}/issues/${issueNumber}/comments`, {
    method: "POST",
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "camofox-telemetry",
    },
    body: JSON.stringify({ body: body.slice(0, 4096) }),
  });
  return resp.ok;
}

async function createIssue(
  token: string, repo: string, title: string, body: string, labels: string[],
): Promise<string | null> {
  const resp = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: "POST",
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "camofox-telemetry",
    },
    body: JSON.stringify({ title, body, labels }),
  });
  if (!resp.ok) return null;
  const data = (await resp.json()) as { html_url?: string };
  return data.html_url ?? null;
}

// --- Source verification ---
// These are replaced at deploy time by the CI workflow
const COMMIT_SHA = "__COMMIT_SHA__";
const SOURCE_SHA256 = "__SOURCE_SHA256__";

// --- Request handler ---
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    // GET /health
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ status: "ok" }, { headers: cors });
    }

    // GET /source
    if (url.pathname === "/source" && request.method === "GET") {
      return Response.json({
        commit: COMMIT_SHA,
        sha256: SOURCE_SHA256,
        source: "https://github.com/jo-inc/camofox-browser/blob/main/workers/crash-reporter/index.ts",
      }, { headers: cors });
    }

    // POST /report
    if (url.pathname === "/report" && request.method === "POST") {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (!rateLimit(ip)) {
        return Response.json({ error: "rate limited" }, { status: 429, headers: cors });
      }

      const contentType = request.headers.get("Content-Type") || "";
      if (!contentType.toLowerCase().startsWith("application/json")) {
        return Response.json({ error: "unsupported media type" }, { status: 415, headers: cors });
      }

      let raw: string;
      try {
        raw = await request.text();
      } catch {
        return Response.json({ error: "invalid body" }, { status: 400, headers: cors });
      }
      if (raw.length > 100_000) {
        return Response.json({ error: "payload too large" }, { status: 413, headers: cors });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return Response.json({ error: "invalid json" }, { status: 400, headers: cors });
      }
      const payload = validatePayload(parsed);
      if (!payload) {
        return Response.json({ error: "invalid payload" }, { status: 400, headers: cors });
      }

      // Dedup: same signature within 1 hour -> skip (client already deduped, this is a safety net)
      if (isDuplicate(payload.signature)) {
        return Response.json({ status: "deduped" }, { headers: cors });
      }

      try {
        // Get GitHub installation token
        const token = await getInstallationToken(env);
        if (!token) {
          return Response.json({ error: "github auth failed" }, { status: 502, headers: cors });
        }

        const repo = env.GH_REPO || "jo-inc/camofox-browser";

        // Check for existing issue with same signature
        const existing = await findExistingIssue(token, repo, payload.signature, payload.type);
        if (existing) {
          if (!globalRateLimit("comments")) {
            return Response.json({ error: "rate limited" }, { status: 429, headers: cors });
          }
          const comment = [
            `**+1** -- ${new Date().toISOString()}`,
            `Version: ${payload.version}`,
          ].join("\n");
          const commented = await commentOnIssue(token, repo, existing.number, comment);
          if (!commented) {
            return Response.json({ error: "comment failed" }, { status: 502, headers: cors });
          }
          return Response.json({ status: "commented", issue: existing.number }, { headers: cors });
        }

        // Create new issue
        if (!globalRateLimit("issues")) {
          return Response.json({ error: "rate limited" }, { status: 429, headers: cors });
        }
        const issueUrl = await createIssue(token, repo, payload.title, payload.body, payload.labels);
        if (!issueUrl) {
          return Response.json({ error: "issue creation failed" }, { status: 502, headers: cors });
        }

        return Response.json({ status: "created", url: issueUrl }, { headers: cors });
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return Response.json({ error: "internal", detail: msg }, { status: 500, headers: cors });
      }
    }

    return Response.json({ error: "not found" }, { status: 404, headers: cors });
  },
};
