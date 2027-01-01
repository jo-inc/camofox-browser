/**
 * Tests for the Cloudflare Worker crash relay contract.
 *
 * Pure logic tests -- payload validation, type matching, client<->worker compat.
 * No fs reads in this file (scanner isolation: no file I/O + network import).
 * File-reading tests (source structure, secrets, config) are in noSecrets.test.js.
 */
import { describe, test, expect, beforeAll, jest } from '@jest/globals';
import { loadWorker } from '../helpers/loadWorker.js';

// ============================================================================
// Payload validation rules (mirrored from workers/crash-reporter/index.ts)
// ============================================================================

const VALID_TYPES = new Set([
  'crash', 'hang', 'stuck', 'stuck:event-loop', 'stuck:tab-lock',
  'leak:native-memory', 'signal:SIGTERM', 'signal:SIGSEGV', 'signal:SIGABRT',
]);

function isValidType(type) {
  if (VALID_TYPES.has(type)) return true;
  if (/^(?:[A-Z][A-Za-z0-9]*)?(?:Error|Exception)$/.test(type)) return true;
  return /^(hang|signal|stuck|leak|crash):[\w\-.:]+$/.test(type);
}

const ALLOWED_LABELS = new Set([
  'auto-report', 'crash', 'hang', 'stuck', 'memory-leak', 'likely-sleep',
  'bot-detection', 'bug',
]);

function labelsMatchType(type, labels) {
  if (!labels.includes('auto-report')) return false;
  const has = (l) => labels.includes(l);
  const isCrash = type === 'crash' || type.startsWith('crash:') || type.startsWith('signal:') || /(?:Error|Exception)$/.test(type);
  if (isCrash) {
    return has('crash') && !has('hang') && !has('stuck') && !has('memory-leak') && !has('likely-sleep') && !has('bot-detection');
  }
  if (type === 'hang' || type.startsWith('hang:')) {
    return has('hang') && !has('crash') && !has('stuck') && !has('memory-leak') && !has('likely-sleep');
  }
  if (type === 'stuck' || type.startsWith('stuck:')) {
    if (!has('stuck') || has('crash') || has('hang') || has('memory-leak') || has('bot-detection')) return false;
    if (has('likely-sleep') && type !== 'stuck:event-loop') return false;
    return true;
  }
  if (type.startsWith('leak:')) {
    return has('memory-leak') && !has('crash') && !has('hang') && !has('stuck') && !has('likely-sleep') && !has('bot-detection');
  }
  return false;
}

const MIN_VERSION = '1.10.0';
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

function parseVersion(version) {
  const m = VERSION_RE.exec(version);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (parts.some((n) => !Number.isSafeInteger(n) || n > 99999)) return null;
  return parts;
}

function isVersionAllowed(version) {
  if (!version) return false;
  const parts = parseVersion(version);
  if (!parts) return false;
  const min = parseVersion(MIN_VERSION);
  if (!min) return false;
  for (let i = 0; i < 3; i++) {
    if (parts[i] > min[i]) return true;
    if (parts[i] < min[i]) return false;
  }
  return true;
}

const BODY_HEADER = '> Auto-reported by camofox-crash-reporter. All data is anonymized.';
const ENV_BLOCK_RE = /^> Auto-reported by camofox-crash-reporter\. All data is anonymized\.\n\n## Environment\n- \*\*version:\*\* ([^\n]+)\n- \*\*node:\*\* ([^\n]+)\n- \*\*platform:\*\* ([^\n]+)\n- \*\*uptime:\*\* ([^\n]+)\n/;
const NODE_RE = /^(?:v?\d+\.\d+\.\d+|unknown)$/;
const PLATFORM_RE = /^(?:[a-z0-9]+|unknown)$/;
const UPTIME_RE = /^(?:\d+ min|unknown)$/;
const ALLOWED_KEYS = new Set(['type', 'signature', 'title', 'body', 'labels', 'version']);
const CONTROL_CHARS_RE = /[\x00-\x08\x0b-\x1f\x7f]/;

function fnv1a(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = (hash * 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

const CANONICAL_STALL_SIGNATURE = fnv1a('stuck:event-loop|EventLoopStall|event-loop');

function extractFencedSection(body, heading) {
  const marker = `\n${heading}\n\`\`\`\n`;
  const start = body.indexOf(marker);
  if (start === -1) return null;
  const contentStart = start + marker.length;
  let sectionEnd = body.length;
  for (const next of ['\n## ', '\n<details>']) {
    const idx = body.indexOf(next, contentStart);
    if (idx !== -1 && idx < sectionEnd) sectionEnd = idx;
  }
  const section = body.slice(contentStart, sectionEnd);
  const fence = section.lastIndexOf('\n```');
  if (fence === -1) return null;
  return section.slice(0, fence);
}

function firstStackFrame(stack) {
  const frames = stack.split('\n').slice(1);
  for (const frame of frames) {
    const trimmed = frame.trim();
    if (trimmed.startsWith('at ') && !trimmed.includes('node_modules') && !trimmed.includes('node:internal')) {
      const fileMatch = trimmed.match(/\(([^)]+)\)/) || trimmed.match(/at\s+(.+)$/);
      if (fileMatch) {
        const loc = fileMatch[1];
        const parts = loc.replace(/\\/g, '/').split('/');
        const last = parts[parts.length - 1];
        const [file, line] = last.split(':');
        return `${file}:${line || '?'}`;
      }
    }
  }
  return '';
}

function verifySignature(p) {
  const errorContent = extractFencedSection(p.body, '## Error') ?? '';
  const stackContent = extractFencedSection(p.body, '## Stack Trace');
  const candidates = [];
  const message = errorContent.slice(0, 80);

  if (p.type.startsWith('leak:') || p.type.startsWith('stuck:') || p.type === 'stuck') {
    if (p.type === 'stuck:event-loop') {
      candidates.push(CANONICAL_STALL_SIGNATURE);
      const routeMatch = p.body.match(/- \*\*last route:\*\* ([^\n]+)/);
      const route = routeMatch ? routeMatch[1] : 'idle';
      candidates.push(fnv1a(`${p.type}|EventLoopStall|${route.slice(0, 80)}`));
    }
    candidates.push(fnv1a(`${p.type}|unknown|${message}`));
  } else if (p.type.startsWith('hang:') || p.type === 'hang') {
    if (stackContent) {
      const frame = firstStackFrame(stackContent);
      if (frame) candidates.push(fnv1a(`${p.type}|unknown|${frame}`));
    }
    candidates.push(fnv1a(`${p.type}|unknown|${message}`));
  } else {
    const names = new Set([p.type, 'unknown']);
    if (stackContent) {
      const firstLine = stackContent.split('\n')[0] || '';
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

function normalizeStallReport(p) {
  if (p.type !== 'stuck:event-loop' || p.signature === CANONICAL_STALL_SIGNATURE) return p;
  const prefix = `[${p.signature}] ${p.type}: `;
  if (!p.title.startsWith(prefix)) return p;
  return {
    ...p,
    signature: CANONICAL_STALL_SIGNATURE,
    title: `[${CANONICAL_STALL_SIGNATURE}] ${p.type}: ${p.title.slice(prefix.length)}`,
  };
}

function validatePayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data;
  for (const key of Object.keys(d)) {
    if (!ALLOWED_KEYS.has(key)) return null;
  }
  if (typeof d.type !== 'string' || !isValidType(d.type)) return null;
  if (typeof d.signature !== 'string' || !/^[0-9a-f]{8}$/.test(d.signature)) return null;
  if (typeof d.title !== 'string' || d.title.length === 0 || d.title.length > 256) return null;
  if (CONTROL_CHARS_RE.test(d.title)) return null;
  if (typeof d.body !== 'string' || d.body.length === 0 || d.body.length > 65536) return null;
  if (CONTROL_CHARS_RE.test(d.body)) return null;
  if (!Array.isArray(d.labels) || d.labels.length === 0 || d.labels.length > 5) return null;
  if (d.labels.some((l) => typeof l !== 'string' || !ALLOWED_LABELS.has(l))) return null;
  const labels = [...new Set(d.labels)];
  if (!labelsMatchType(d.type, labels)) return null;
  if (typeof d.version !== 'string' || !isVersionAllowed(d.version)) return null;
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
  const errorMarker = '\n## Error\n```\n';
  if (d.body.includes(errorMarker)) {
    if (!d.body.includes(errorMarker + titleMessage)) return null;
  } else if (titleMessage !== d.type) {
    return null;
  }
  const report = {
    type: d.type,
    signature: d.signature,
    title: d.title,
    body: d.body,
    labels,
    version,
  };
  if (!verifySignature(report)) return null;
  return normalizeStallReport(report);
}

function isMatchingIssue(item, signature, type) {
  const title = item.title || '';
  const body = item.body || '';
  return title.startsWith(`[${signature}] ${type}: `) && body.includes(BODY_HEADER);
}

// ============================================================================
// Payload builders
// ============================================================================

function defaultMessage(type) {
  if (type === 'hang:navigate' || type === 'hang') return 'Operation "navigate" hung for 30s';
  if (type === 'stuck:event-loop') return 'Event loop stalled for 17s (threshold: 5s)';
  if (type === 'stuck:tab-lock' || type === 'stuck') return 'Tab lock held for 60s (tab destroyed)';
  if (type.startsWith('leak:')) {
    return 'Native memory grew by 436MB (baseline: 396MB, current: 832MB, high-water: 832MB) over 12min; still climbing (+80MB during window); 1 active session(s)';
  }
  if (type.startsWith('signal:')) return 'killed';
  return 'boom';
}

function defaultStack(type, message) {
  if (type.startsWith('hang:')) {
    return 'Error: navigate timed out after 30000ms\n    at Timeout._onTimeout (file://<path>/server.js:598:31)';
  }
  if (type.startsWith('leak:') || type.startsWith('stuck:') || type === 'stuck') return null;
  return `${type === 'crash' ? 'Error' : type}: ${message}\n    at foo (server.js:10:5)`;
}

function defaultLabels(type) {
  if (type === 'crash' || type.startsWith('crash:') || type.startsWith('signal:') || /(?:Error|Exception)$/.test(type)) return ['crash', 'auto-report'];
  if (type === 'hang' || type.startsWith('hang:')) return ['hang', 'auto-report'];
  if (type === 'stuck' || type.startsWith('stuck:')) return ['stuck', 'auto-report'];
  if (type.startsWith('leak:')) return ['auto-report', 'memory-leak'];
  return ['auto-report'];
}

function computeSignature(type, { message, stack, route }) {
  if (type.startsWith('leak:') || type.startsWith('stuck:') || type === 'stuck') {
    if (type === 'stuck:event-loop') {
      return fnv1a(`${type}|EventLoopStall|${(route ?? 'idle').slice(0, 80)}`);
    }
    return fnv1a(`${type}|unknown|${message.slice(0, 80)}`);
  }
  if (type.startsWith('hang:') || type === 'hang') {
    const frame = stack ? firstStackFrame(stack) : '';
    return fnv1a(`${type}|unknown|${frame || message.slice(0, 80)}`);
  }
  const name = type === 'crash' ? 'unknown' : type;
  const frame = stack ? firstStackFrame(stack) : '';
  return fnv1a(`${type}|${name}|${frame || message.slice(0, 80)}`);
}

function makeBody({ version = '1.20.0', node = 'v24.22.2', platform = 'linux', uptime = '12 min', message = 'boom', stack = null, extra = '' } = {}) {
  const sections = [
    BODY_HEADER,
    '',
    '## Environment',
    `- **version:** ${version}`,
    `- **node:** ${node}`,
    `- **platform:** ${platform}`,
    `- **uptime:** ${uptime}`,
    '',
    '## Error',
    '```',
    message,
    '```',
  ];
  if (stack) sections.push('', '## Stack Trace', '```', stack, '```');
  if (extra) sections.push('', extra);
  return sections.join('\n');
}

function makePayload(overrides = {}) {
  const type = overrides.type ?? 'Error';
  const version = overrides.version ?? '1.20.0';
  const platform = overrides.platform ?? 'linux';
  const node = overrides.node ?? 'v24.22.2';
  const message = overrides.message ?? defaultMessage(type);
  const stack = overrides.stack === undefined ? defaultStack(type, message) : overrides.stack;
  const route = overrides.route ?? 'POST /tabs';
  const extra = overrides.extra ?? (type === 'stuck:event-loop' ? `## Stall Details\n- **stall duration:** 17s\n- **last route:** ${route}` : '');
  const body = overrides.body ?? makeBody({ version, node, platform, message, stack, extra });
  const signature = overrides.signature ?? computeSignature(type, { message, stack, route });
  const title = overrides.title ?? `[${signature}] ${type}: ${message.slice(0, 120)}`;
  const labels = overrides.labels ?? defaultLabels(type);
  const payload = { type, signature, title, body, labels, version };
  for (const key of ['type', 'signature', 'title', 'body', 'labels', 'version']) {
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      if (overrides[key] === undefined) delete payload[key];
      else payload[key] = overrides[key];
    }
  }
  return payload;
}

function legacyStallSignature(route) {
  return fnv1a(`stuck:event-loop|EventLoopStall|${route.slice(0, 80)}`);
}

function makeStallPayload({
  signature = CANONICAL_STALL_SIGNATURE,
  route = null,
  version = '1.20.0',
  platform = 'linux',
  node = 'v24.19.0',
  duration = '38s',
  classification = 'ambiguous',
  cpuRatio = '0.0207',
  tabs = '2',
  contexts = '1',
  external = '1250',
  arrayBuffers = '1250',
  message = defaultMessage('stuck:event-loop'),
} = {}) {
  const lines = [
    '## Resources',
    '- **node RSS:** 1300 MB',
    '- **node heap:** 40 / 60 MB',
    `- **node external:** ${external} MB`,
    `- **node arrayBuffers:** ${arrayBuffers} MB`,
    `- **browser contexts:** ${contexts}`,
    `- **active tabs:** ${tabs}`,
    '',
    '## Stall Details',
    `- **stall duration:** ${duration}`,
    `- **classification:** ${classification}`,
    `- **CPU/wall ratio:** ${cpuRatio}`,
  ];
  if (route) lines.push(`- **last route:** ${route}`);
  return makePayload({
    type: 'stuck:event-loop',
    version,
    platform,
    node,
    message,
    signature,
    title: `[${signature}] stuck:event-loop: ${message}`,
    extra: lines.join('\n'),
  });
}

// ============================================================================
// Payload validation
// ============================================================================

describe('payload validation', () => {

  test('accepts valid crash report (Error type from client)', () => {
    const result = validatePayload(makePayload({ type: 'Error' }));
    expect(result).not.toBeNull();
    expect(result.type).toBe('Error');
    expect(result.labels).toEqual(['crash', 'auto-report']);
  });

  test('accepts crash type', () => {
    const result = validatePayload(makePayload({ type: 'crash' }));
    expect(result).not.toBeNull();
    expect(result.type).toBe('crash');
  });

  test('accepts hang:navigate type', () => {
    expect(validatePayload(makePayload({ type: 'hang:navigate' }))).not.toBeNull();
  });

  test('accepts stuck:event-loop type', () => {
    expect(validatePayload(makePayload({ type: 'stuck:event-loop' }))).not.toBeNull();
  });

  test('accepts stuck:tab-lock type', () => {
    expect(validatePayload(makePayload({ type: 'stuck:tab-lock' }))).not.toBeNull();
  });

  test('accepts signal:SIGTERM type', () => {
    expect(validatePayload(makePayload({ type: 'signal:SIGTERM' }))).not.toBeNull();
  });

  test('accepts leak:native-memory type', () => {
    expect(validatePayload(makePayload({ type: 'leak:native-memory' }))).not.toBeNull();
  });

  test('accepts JS error names from err.name', () => {
    for (const type of ['TypeError', 'RangeError', 'ReferenceError', 'TimeoutError', 'DOMException', 'AggregateError']) {
      expect(validatePayload(makePayload({ type }))).not.toBeNull();
    }
  });

  test('accepts the real #17528 leak report shape', () => {
    const message = 'Native memory grew by 436MB (baseline: 396MB, current: 832MB, high-water: 832MB) over 12min; still climbing (+80MB during window); 1 active session(s)';
    const payload = makePayload({
      type: 'leak:native-memory',
      version: '1.18.1',
      message,
      signature: '1f7ef734',
      title: '[1f7ef734] leak:native-memory: Native memory grew by 436MB (baseline: 396MB, current: 832MB, high-water: 832MB)',
      labels: ['auto-report', 'memory-leak'],
    });
    expect(validatePayload(payload)).not.toBeNull();
  });

  test('rejects the forged +1 replay (real #17528 signature/body with Version: 1.19.0)', () => {
    const message = 'Native memory grew by 436MB (baseline: 396MB, current: 832MB, high-water: 832MB) over 12min; still climbing (+80MB during window); 1 active session(s)';
    const payload = makePayload({
      type: 'leak:native-memory',
      version: '1.18.1',
      message,
      signature: '1f7ef734',
      title: '[1f7ef734] leak:native-memory: Native memory grew by 436MB (baseline: 396MB, current: 832MB, high-water: 832MB)',
      labels: ['auto-report', 'memory-leak'],
    });
    expect(validatePayload(payload)).not.toBeNull();
    expect(validatePayload({ ...payload, version: '1.19.0' })).toBeNull();
    expect(validatePayload({ ...payload, version: '1.19.0', body: 'x' })).toBeNull();
  });

  test('accepts legacy v1.7.2 stuck:event-loop signature (unknown + message)', () => {
    const message = 'Event loop stalled for 17s (threshold: 5s)';
    const sig = fnv1a(`stuck:event-loop|unknown|${message.slice(0, 80)}`);
    const payload = makePayload({
      type: 'stuck:event-loop',
      message,
      signature: sig,
      title: `[${sig}] stuck:event-loop: ${message}`,
      extra: '## Stall Details\n- **stall duration:** 17s\n- **last route:** GET [unmatched]',
    });
    const result = validatePayload(payload);
    expect(result).not.toBeNull();
    expect(result.signature).toBe(CANONICAL_STALL_SIGNATURE);
  });

  test('canonical event-loop signature is 8550d22c and accepted without a route line', () => {
    expect(CANONICAL_STALL_SIGNATURE).toBe('8550d22c');
    const payload = makeStallPayload();
    const result = validatePayload(payload);
    expect(result).not.toBeNull();
    expect(result.signature).toBe('8550d22c');
    expect(result.title.startsWith('[8550d22c] stuck:event-loop: ')).toBe(true);
  });

  test('accepts legacy route-based stall signatures and normalizes them to the canonical bucket', () => {
    const cases = [
      ['POST [unmatched]', '0dc3a45c'],
      ['GET [unmatched]', '655cbff0'],
      ['DELETE [unmatched]', 'dcac75cf'],
    ];
    for (const [route, legacy] of cases) {
      expect(legacyStallSignature(route)).toBe(legacy);
      const payload = makeStallPayload({ signature: legacy, route });
      const result = validatePayload(payload);
      expect(result).not.toBeNull();
      expect(result.signature).toBe(CANONICAL_STALL_SIGNATURE);
      expect(result.title.startsWith(`[${CANONICAL_STALL_SIGNATURE}] stuck:event-loop: `)).toBe(true);
    }
  });

  test('accepts any future METHOD [unmatched] hash recomputed from the body last route line', () => {
    const route = 'PATCH [unmatched]';
    const legacy = legacyStallSignature(route);
    const result = validatePayload(makeStallPayload({ signature: legacy, route }));
    expect(result).not.toBeNull();
    expect(result.signature).toBe(CANONICAL_STALL_SIGNATURE);
  });

  test('rejects a legacy route signature paired with a different route line in the body', () => {
    const payload = makeStallPayload({ signature: '0dc3a45c', route: 'GET [unmatched]' });
    expect(validatePayload(payload)).toBeNull();
  });

  test('rejects unknown type', () => {
    expect(validatePayload(makePayload({ type: 'xss:injection' }))).toBeNull();
  });

  test('rejects type with special characters', () => {
    expect(validatePayload(makePayload({ type: 'crash; rm -rf /' }))).toBeNull();
  });

  test('rejects non-hex signature', () => {
    expect(validatePayload(makePayload({ signature: 'not-hex!' }))).toBeNull();
  });

  test('rejects too-short signature', () => {
    expect(validatePayload(makePayload({ signature: 'aabb' }))).toBeNull();
  });

  test('rejects too-long signature', () => {
    expect(validatePayload(makePayload({ signature: 'aabb11223344' }))).toBeNull();
  });

  test('rejects uppercase signature', () => {
    expect(validatePayload(makePayload({ signature: 'AABB1122' }))).toBeNull();
  });

  test('rejects empty title', () => {
    expect(validatePayload(makePayload({ title: '' }))).toBeNull();
  });

  test('rejects title > 256 chars', () => {
    const p = makePayload();
    expect(validatePayload({ ...p, title: `[${p.signature}] ${p.type}: ${'x'.repeat(257)}` })).toBeNull();
  });

  test('rejects title not starting with [signature] type:', () => {
    const p = makePayload();
    expect(validatePayload({ ...p, title: `[ignored]` })).toBeNull();
    expect(validatePayload({ ...p, title: `[${p.signature}] wrong: boom` })).toBeNull();
  });

  test('rejects title message that does not match body error message', () => {
    const p = makePayload();
    expect(validatePayload({ ...p, title: `[${p.signature}] ${p.type}: different message` })).toBeNull();
  });

  test('rejects title with control characters', () => {
    const p = makePayload();
    expect(validatePayload({ ...p, title: `[${p.signature}] ${p.type}: boom\x00` })).toBeNull();
  });

  test('rejects body > 64KB', () => {
    const p = makePayload();
    expect(validatePayload({ ...p, body: p.body + 'x'.repeat(65537) })).toBeNull();
  });

  test('rejects body without auto-report header', () => {
    const p = makePayload();
    expect(validatePayload({ ...p, body: p.body.replace(BODY_HEADER, 'hello') })).toBeNull();
  });

  test('rejects body without Environment block', () => {
    const p = makePayload();
    expect(validatePayload({ ...p, body: p.body.replace('## Environment', '## Other') })).toBeNull();
  });

  test('rejects body with invalid node/platform/uptime', () => {
    const p = makePayload();
    expect(validatePayload({ ...p, body: p.body.replace('- **node:** v24.22.2', '- **node:** evil') })).toBeNull();
    expect(validatePayload({ ...p, body: p.body.replace('- **platform:** linux', '- **platform:** <script>') })).toBeNull();
    expect(validatePayload({ ...p, body: p.body.replace('- **uptime:** 12 min', '- **uptime:** forever') })).toBeNull();
  });

  test('rejects body with control characters', () => {
    const p = makePayload();
    expect(validatePayload({ ...p, body: p.body + '\x00' })).toBeNull();
  });

  test('rejects non-string labels', () => {
    expect(validatePayload(makePayload({ labels: [123] }))).toBeNull();
  });

  test('rejects empty labels', () => {
    expect(validatePayload(makePayload({ labels: [] }))).toBeNull();
  });

  test('rejects more than 5 labels', () => {
    expect(validatePayload(makePayload({ labels: ['auto-report', 'crash', 'bug', 'hang', 'stuck', 'memory-leak'] }))).toBeNull();
  });

  test('rejects unknown labels (incident payloads)', () => {
    for (const bad of ['pwned-by-attacker', 'judge-poc-label-30620', 'probe-lbl-43de6960', 'judge-poc-a63a95b0', 'security', 'good first issue']) {
      expect(validatePayload(makePayload({ labels: ['auto-report', 'crash', bad] }))).toBeNull();
    }
  });

  test('rejects labels that do not match the report type', () => {
    expect(validatePayload(makePayload({ type: 'Error', labels: ['auto-report', 'memory-leak'] }))).toBeNull();
    expect(validatePayload(makePayload({ type: 'hang:navigate', labels: ['auto-report', 'stuck'] }))).toBeNull();
    expect(validatePayload(makePayload({ type: 'leak:native-memory', labels: ['auto-report', 'crash'] }))).toBeNull();
    expect(validatePayload(makePayload({ type: 'stuck:tab-lock', labels: ['auto-report', 'stuck', 'likely-sleep'] }))).toBeNull();
    expect(validatePayload(makePayload({ type: 'Error', labels: ['auto-report', 'crash', 'bot-detection'] }))).toBeNull();
  });

  test('rejects labels missing auto-report', () => {
    expect(validatePayload(makePayload({ labels: ['crash'] }))).toBeNull();
  });

  test('accepts optional client labels on the right types', () => {
    expect(validatePayload(makePayload({ type: 'hang:navigate', labels: ['hang', 'auto-report', 'bot-detection'] }))).not.toBeNull();
    expect(validatePayload(makePayload({ type: 'stuck:event-loop', labels: ['stuck', 'auto-report', 'likely-sleep'] }))).not.toBeNull();
    expect(validatePayload(makePayload({ type: 'Error', labels: ['crash', 'auto-report', 'bug'] }))).not.toBeNull();
  });

  test('rejects null, string, array payloads', () => {
    expect(validatePayload(null)).toBeNull();
    expect(validatePayload('not an object')).toBeNull();
    expect(validatePayload([])).toBeNull();
  });

  test('rejects missing fields', () => {
    expect(validatePayload({ type: 'crash' })).toBeNull();
    expect(validatePayload(makePayload({ body: undefined }))).toBeNull();
    expect(validatePayload(makePayload({ labels: undefined }))).toBeNull();
    expect(validatePayload(makePayload({ version: undefined }))).toBeNull();
  });

  test('rejects unknown extra fields', () => {
    expect(validatePayload({ ...makePayload(), assignees: ['attacker'] })).toBeNull();
    expect(validatePayload({ ...makePayload(), milestone: 1 })).toBeNull();
  });

  test('rejects missing version', () => {
    expect(validatePayload(makePayload({ version: undefined }))).toBeNull();
  });

  test('rejects non-string version', () => {
    expect(validatePayload(makePayload({ version: 42 }))).toBeNull();
  });

  test('rejects malformed or too-old versions', () => {
    for (const version of ['1.9.9', '1.10', '1.10.0.1', 'v1.20.0', '1.20.0foo', 'unknown', '1.20.0-', '1.20.0+build']) {
      const p = makePayload({ version });
      expect(validatePayload(p)).toBeNull();
    }
  });

  test('accepts minimum and prerelease versions', () => {
    expect(validatePayload(makePayload({ version: '1.10.0' }))).not.toBeNull();
    expect(validatePayload(makePayload({ version: '1.20.0' }))).not.toBeNull();
    expect(validatePayload(makePayload({ version: '1.20.0-beta.1' }))).not.toBeNull();
  });

  test('rejects version that does not match the body version line', () => {
    const p = makePayload({ type: 'leak:native-memory', version: '1.18.1' });
    expect(validatePayload({ ...p, version: '1.19.0' })).toBeNull();
  });

  test('rejects replayed signature with a different body', () => {
    const p = makePayload({ type: 'leak:native-memory', version: '1.18.1' });
    const other = makePayload({
      type: 'leak:native-memory',
      version: '1.19.0',
      message: 'Native memory grew by 999MB (baseline: 100MB, current: 1099MB, high-water: 1099MB) over 5min; still climbing (+50MB during window); 2 active session(s)',
    });
    expect(validatePayload({ ...p, body: other.body })).toBeNull();
  });

  test('rejects replayed signature with a different type', () => {
    const leak = makePayload({ type: 'leak:native-memory', version: '1.18.1' });
    const crash = makePayload({ type: 'Error' });
    expect(validatePayload({ ...crash, signature: leak.signature, title: `[${leak.signature}] Error: boom` })).toBeNull();
  });
});

// ============================================================================
// Worker /report route: old-version handling
// ============================================================================

describe('/report old-version handling', () => {
  let worker;
  let ipCounter = 0;

  beforeAll(async () => {
    worker = await loadWorker();
  });

  function postReport(payload, env = {}) {
    ipCounter += 1;
    return worker.fetch(new Request('https://relay.example.com/report', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': `198.51.100.${ipCounter}`,
      },
      body: JSON.stringify(payload),
    }), {
      GH_APP_ID: '123',
      GH_INSTALL_ID: '456',
      GH_PRIVATE_KEY: 'not-used',
      ...env,
    });
  }

  async function makeTestPrivateKey() {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    );
    const der = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey);
    return Buffer.from(new Uint8Array(der)).toString('base64');
  }

  test('returns 204 with no body for valid payloads from versions below MIN_VERSION', async () => {
    const originalFetch = globalThis.fetch;
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    globalThis.fetch = async () => { throw new Error('unexpected network call'); };
    try {
      for (const version of ['1.9.9', '1.7.2', '1.9.9-beta.1']) {
        const res = await postReport(makePayload({ type: 'leak:native-memory', version }));
        expect(res.status).toBe(204);
        expect(await res.text()).toBe('');
      }
      expect(logSpy.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
        { type: 'report', version: '1.9.9', outcome: 'ignored_old_version' },
        { type: 'report', version: '1.7.2', outcome: 'ignored_old_version' },
        { type: 'report', version: '1.9.9-beta.1', outcome: 'ignored_old_version' },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      logSpy.mockRestore();
    }
  });

  test('keeps 400 for malformed versions and genuinely invalid payloads', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const version of ['1.9', 'v1.9.9', '1.9.9.9', 'unknown']) {
        const res = await postReport(makePayload({ version }));
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'invalid payload' });
      }
      const missingVersion = makePayload();
      delete missingVersion.version;
      const res = await postReport(missingVersion);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid payload' });
    } finally {
      logSpy.mockRestore();
    }
  });

  test('accepts MIN_VERSION (1.10.0) and creates an issue', async () => {
    const originalFetch = globalThis.fetch;
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    globalThis.fetch = async (url) => {
      if (String(url).includes('/access_tokens')) {
        return { ok: true, json: async () => ({ token: 'ghs_test' }) };
      }
      if (String(url).includes('/search/issues')) {
        return { ok: true, json: async () => ({ items: [] }) };
      }
      if (String(url).endsWith('/issues')) {
        return { ok: true, json: async () => ({ html_url: 'https://github.com/jo-inc/camofox-browser/issues/1' }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    try {
      const env = { GH_PRIVATE_KEY: await makeTestPrivateKey() };
      const res = await postReport(makePayload({ type: 'leak:native-memory', version: '1.10.0' }), env);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        status: 'created',
        url: 'https://github.com/jo-inc/camofox-browser/issues/1',
      });
    } finally {
      globalThis.fetch = originalFetch;
      logSpy.mockRestore();
    }
  });
});

// ============================================================================
// Existing-issue matching (+1 comment target)
// ============================================================================

describe('existing issue matching', () => {

  test('matches a telemetry issue with the same signature and type', () => {
    const p = makePayload({ type: 'leak:native-memory', version: '1.18.1' });
    expect(isMatchingIssue({ title: p.title, body: p.body }, p.signature, p.type)).toBe(true);
  });

  test('rejects an issue with the same signature but a different type', () => {
    const p = makePayload({ type: 'leak:native-memory', version: '1.18.1' });
    expect(isMatchingIssue({ title: p.title, body: p.body }, p.signature, 'Error')).toBe(false);
  });

  test('rejects a human issue that mentions the signature but is not an auto-report', () => {
    const p = makePayload({ type: 'leak:native-memory', version: '1.18.1' });
    expect(isMatchingIssue({ title: p.title, body: 'I saw this too' }, p.signature, p.type)).toBe(false);
  });

  test('rejects an issue whose title does not start with the signature prefix', () => {
    const p = makePayload({ type: 'leak:native-memory', version: '1.18.1' });
    expect(isMatchingIssue({ title: `Re: ${p.title}`, body: p.body }, p.signature, p.type)).toBe(false);
  });
});

// ============================================================================
// Worker /report stall dedup and +1 comment summary
// ============================================================================

describe('/report stall dedup and +1 comments', () => {
  let worker;
  let ipCounter = 100;

  beforeAll(async () => {
    worker = await loadWorker();
  });

  function postReport(payload, env = {}) {
    ipCounter += 1;
    return worker.fetch(new Request('https://relay.example.com/report', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': `198.51.100.${ipCounter}`,
      },
      body: JSON.stringify(payload),
    }), {
      GH_APP_ID: '123',
      GH_INSTALL_ID: '456',
      GH_PRIVATE_KEY: 'not-used',
      ...env,
    });
  }

  async function makeTestPrivateKey() {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    );
    const der = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey);
    return Buffer.from(new Uint8Array(der)).toString('base64');
  }

  function makeGithubMock() {
    const state = {
      created: [],
      comments: [],
      searches: [],
      searchItems: [],
      nextIssue: 500,
    };
    state.fetch = async (url, opts = {}) => {
      const href = String(url);
      if (href.includes('/access_tokens')) {
        return { ok: true, json: async () => ({ token: 'ghs_test' }) };
      }
      if (href.includes('/search/issues')) {
        state.searches.push(decodeURIComponent(href));
        return { ok: true, json: async () => ({ items: state.searchItems }) };
      }
      if (href.endsWith('/issues') && opts.method === 'POST') {
        const body = JSON.parse(opts.body);
        state.created.push(body);
        const item = { number: state.nextIssue++, title: body.title, body: body.body };
        state.searchItems = [item];
        return { ok: true, json: async () => ({ html_url: `https://github.com/jo-inc/camofox-browser/issues/${item.number}` }) };
      }
      const commentMatch = /\/issues\/(\d+)\/comments$/.exec(href);
      if (commentMatch && opts.method === 'POST') {
        const body = JSON.parse(opts.body);
        state.comments.push({ issue: Number(commentMatch[1]), body: body.body });
        return { ok: true };
      }
      throw new Error(`unexpected fetch ${href}`);
    };
    return state;
  }

  test('normalizes legacy signature/title to canonical, dedupes burst by version/platform, and posts rich +1 summaries', async () => {
    const originalFetch = globalThis.fetch;
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const state = makeGithubMock();
    globalThis.fetch = state.fetch;
    try {
      const env = { GH_PRIVATE_KEY: await makeTestPrivateKey() };
      const legacy = makeStallPayload({
        signature: '0dc3a45c',
        route: 'POST [unmatched]',
        version: '1.20.31',
        platform: 'linux',
      });
      const first = await postReport(legacy, env);
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({
        status: 'created',
        url: 'https://github.com/jo-inc/camofox-browser/issues/500',
      });
      expect(state.created).toHaveLength(1);
      expect(state.created[0].title.startsWith('[8550d22c] stuck:event-loop: ')).toBe(true);
      expect(state.searches[0]).toContain('[8550d22c]');

      const burstDuplicate = makeStallPayload({ version: '1.20.31', platform: 'linux' });
      const second = await postReport(burstDuplicate, env);
      expect(await second.json()).toEqual({ status: 'deduped' });
      expect(state.created).toHaveLength(1);
      expect(state.comments).toHaveLength(0);

      const otherVersion = makeStallPayload({ version: '1.20.32', platform: 'linux', node: 'v24.22.2' });
      const third = await postReport(otherVersion, env);
      expect(await third.json()).toEqual({ status: 'commented', issue: 500 });
      expect(state.comments).toHaveLength(1);
      const comment = state.comments[0].body;
      expect(comment).toContain('**+1** --');
      expect(comment).toContain('Version: 1.20.32');
      expect(comment).toContain('duration 38s');
      expect(comment).toContain('classification ambiguous');
      expect(comment).toContain('CPU ratio 0.0207');
      expect(comment).toContain('tabs 2');
      expect(comment).toContain('contexts 1');
      expect(comment).toContain('external 1250');
      expect(comment).toContain('arrayBuffers 1250');
      expect(comment).toContain('platform linux');
      expect(comment).toContain('node v24.22.2');

      const otherPlatform = makeStallPayload({ version: '1.20.32', platform: 'darwin' });
      const fourth = await postReport(otherPlatform, env);
      expect(await fourth.json()).toEqual({ status: 'commented', issue: 500 });
      expect(state.comments).toHaveLength(2);
      expect(state.comments[1].body).toContain('platform darwin');
    } finally {
      globalThis.fetch = originalFetch;
      logSpy.mockRestore();
    }
  });
});

// ============================================================================
// Client<->Worker payload compatibility
// ============================================================================

describe('client<->worker payload compatibility', () => {

  let stackSignature, anonymize, createReporter;

  beforeAll(async () => {
    const reporter = await import('../../lib/reporter.js');
    stackSignature = reporter.stackSignature;
    anonymize = reporter.anonymize;
    createReporter = reporter.createReporter;
  });

  test('stackSignature produces valid 8-char hex accepted by worker', () => {
    const err = new Error('test');
    const sig = stackSignature('crash', err);
    expect(sig).toMatch(/^[0-9a-f]{8}$/);
    const payload = makePayload({
      type: 'crash',
      signature: sig,
      message: 'test',
      stack: err.stack,
      title: `[${sig}] crash: test`,
      labels: ['crash', 'auto-report'],
    });
    expect(validatePayload(payload)).not.toBeNull();
  });

  test('hang type from client matches worker validation', () => {
    const message = 'Operation "navigate" hung for 30s';
    const sig = stackSignature('hang:navigate', { message });
    expect(validatePayload(makePayload({
      type: 'hang:navigate',
      signature: sig,
      message,
      stack: null,
      title: `[${sig}] hang:navigate: ${message}`,
      labels: ['hang', 'auto-report'],
    }))).not.toBeNull();
  });

  test('stuck type from client matches worker validation', () => {
    const message = 'Event loop stalled for 17s (threshold: 5s)';
    const sig = stackSignature('stuck:event-loop', { name: 'EventLoopStall', message: 'POST /tabs', stack: '' });
    expect(validatePayload(makePayload({
      type: 'stuck:event-loop',
      signature: sig,
      message,
      route: 'POST /tabs',
      title: `[${sig}] stuck:event-loop: ${message}`,
      labels: ['stuck', 'auto-report'],
    }))).not.toBeNull();
  });

  test('canonical route-independent stall signature from client matches worker validation', () => {
    const message = 'Event loop stalled for 17s (threshold: 5s)';
    const sig = stackSignature('stuck:event-loop', { name: 'EventLoopStall', message: 'event-loop', stack: '' });
    expect(sig).toBe('8550d22c');
    const payload = makeStallPayload({ signature: sig, message, version: '1.20.0' });
    const result = validatePayload(payload);
    expect(result).not.toBeNull();
    expect(result.signature).toBe('8550d22c');
  });

  test('leak type from client matches worker validation', () => {
    const message = 'Native memory grew by 436MB (baseline: 396MB, current: 832MB, high-water: 832MB) over 12min; still climbing (+80MB during window); 1 active session(s)';
    const sig = stackSignature('leak:native-memory', { message });
    expect(validatePayload(makePayload({
      type: 'leak:native-memory',
      signature: sig,
      message,
      stack: null,
      title: `[${sig}] leak:native-memory: ${message.slice(0, 120)}`,
      labels: ['auto-report', 'memory-leak'],
    }))).not.toBeNull();
  });

  test('signal type from client matches worker validation', () => {
    const err = new Error('killed');
    const sig = stackSignature('signal:SIGTERM', err);
    expect(validatePayload(makePayload({
      type: 'signal:SIGTERM',
      signature: sig,
      message: 'killed',
      stack: err.stack,
      title: `[${sig}] signal:SIGTERM: killed`,
      labels: ['crash', 'auto-report'],
    }))).not.toBeNull();
  });

  test('real reporter client payloads pass worker validation', async () => {
    const calls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      calls.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ status: 'created' }) };
    };
    try {
      const reporter = createReporter({ crashReportEnabled: true, version: '1.20.0' });
      await reporter.reportCrash(new Error('boom'));
      await reporter.reportCrash(new Error('killed'), { signal: 'SIGTERM' });
      await reporter.reportHang('navigate', 30000);
      await reporter.reportStuckLoop(60000);
      await reporter.stop();
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const payload of calls) {
      expect(validatePayload(payload)).not.toBeNull();
    }
  });

  test('anonymized body is within 64KB limit', () => {
    const longStack = 'Error: test\n' + '    at foo (server.js:100:10)\n'.repeat(500);
    expect(anonymize(longStack).length).toBeLessThan(65536);
  });

  test('title with anonymized message is within 256 chars', () => {
    const title = `[aabb1122] crash: ${anonymize('x'.repeat(300)).slice(0, 120)}`;
    expect(title.length).toBeLessThanOrEqual(256);
  });
});
