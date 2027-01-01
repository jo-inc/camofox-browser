const SUPPORTED_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'null']);

export function validateSchema(schema) {
  if (!schema || typeof schema !== 'object') {
    return { ok: false, error: 'schema must be an object' };
  }
  if (schema.type !== 'object') {
    return { ok: false, error: 'top-level schema must have type: object' };
  }
  if (!schema.properties || typeof schema.properties !== 'object') {
    return { ok: false, error: 'schema must have a properties object' };
  }
  for (const [prop, def] of Object.entries(schema.properties)) {
    if (!def || typeof def !== 'object') {
      return { ok: false, error: `property "${prop}" must be an object` };
    }
    if (def.type && !SUPPORTED_TYPES.has(def.type)) {
      return { ok: false, error: `property "${prop}" has unsupported type "${def.type}"` };
    }
  }
  return { ok: true };
}

// Accepts "1,299.50", "1 299", "1'299", ".5" and "2e3".
const NUMBER_RE = /(?:(?:\d{1,3}(?:\s\d{3})+(?!\d)|\d+(?:[,'’]\d+)*)(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+\b)?/;
// A minus before the number, with an optional currency between them: "-$5", "-EUR 5". Not "COVID-19" or "Inbox - 5".
const MINUS_RE = /(?:^\s*-\s*|(?<!\w)-)(?:(?:[A-Z]{1,3}|[^\w\s])\s?|[A-Z]{1,3}\s?[^\w\s]\s?)?$/;
// "1.299" in an integer field is 1299.
const DOT_GROUPED_RE = /(?<![\d,.])\d{1,3}(?:\.\d{3})+(?!\d)/g;

function parseFirstNumber(text) {
  const match = NUMBER_RE.exec(text);
  if (!match) return null;
  const n = Number(match[0].replace(/[\s,'’]/g, ''));
  if (!Number.isFinite(n)) return null;
  return n !== 0 && MINUS_RE.test(text.slice(0, match.index)) ? -n : n;
}

function coerceValue(raw, type) {
  if (raw == null) return null;
  if (type === 'string' || !type) return String(raw).trim();
  if (type === 'number') return parseFirstNumber(String(raw));
  if (type === 'integer') {
    const n = parseFirstNumber(String(raw).replace(DOT_GROUPED_RE, (group) => group.replaceAll('.', '')));
    return n === null ? null : Math.trunc(n);
  }
  if (type === 'boolean') {
    const s = String(raw).toLowerCase().trim();
    if (s === 'true' || s === 'yes' || s === '1') return true;
    if (s === 'false' || s === 'no' || s === '0') return false;
    return null;
  }
  return raw;
}

function extractFromRef(refs, refId) {
  const info = refs.get(refId);
  if (!info) return null;
  return info.name || null;
}

export function extractDeterministic({ schema, refs }) {
  const check = validateSchema(schema);
  if (!check.ok) throw new Error(check.error);

  const result = {};
  for (const [prop, def] of Object.entries(schema.properties)) {
    const refId = def['x-ref'];

    let value = null;
    if (refId) {
      value = extractFromRef(refs, refId);
      if (value != null && def.type && def.type !== 'object') {
        value = coerceValue(value, def.type);
      }
    }

    if (value == null && Array.isArray(schema.required) && schema.required.includes(prop)) {
      throw new Error(`required property "${prop}" could not be extracted (x-ref=${refId || 'n/a'})`);
    }

    result[prop] = value;
  }

  return result;
}
