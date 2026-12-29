/**
 * Client-input validation for /tabs/:tabId/capture-network and
 * /tabs/:tabId/capture-requests.
 *
 * Both routes take a user-supplied URL filter and numeric limits. Every
 * invalid value must surface as a 400 with an actionable message, never as an
 * internal error, and out-of-range durations/limits would either silently
 * clamp or blow the handler budget.
 */

import { validateRange } from '../../lib/interaction-params.js';

export const MAX_URL_PATTERN_LENGTH = 200;

export const CAPTURE_DURATION_MS = { min: 100, max: 60000, default: 15000 };
export const CAPTURE_MAX_CAPTURES = { min: 1, max: 500, default: 100 };
export const CAPTURE_MAX_BODY_BYTES = { min: 1024, max: 5000000, default: 1000000 };
// Request post-data is far smaller than a response body, so /capture-requests
// keeps a tighter default. Both stay within CAPTURE_MAX_BODY_BYTES bounds.
export const REQUEST_MAX_BODY_BYTES_DEFAULT = 200000;

function invalid(error, code) {
  return { ok: false, error, code };
}

/**
 * Validate and compile a user-supplied URL filter: case-insensitive text that
 * the URL must contain, `*` for any run of characters, `|` between
 * alternatives. Not a regex: both listeners test every URL the browser sees
 * synchronously, and no regex check rules out catastrophic backtracking
 * (`((a+))+$` passed the old nested-quantifier heuristic and blocked the
 * event loop for seconds). Matching is a left-to-right indexOf per segment,
 * linear in the URL length.
 * @returns {{ok: true, regex: {test(url: string): boolean}, urlPattern: string}|{ok: false, error: string, code: string}}
 */
export function compileUrlPattern(urlPattern) {
  if (typeof urlPattern !== 'string' || !urlPattern.trim()) {
    return invalid('urlPattern must be a non-empty string', 'invalid_url_pattern');
  }
  if (urlPattern.length > MAX_URL_PATTERN_LENGTH) {
    return invalid(`urlPattern too long (max ${MAX_URL_PATTERN_LENGTH} characters)`, 'invalid_url_pattern');
  }
  const alternatives = urlPattern.toLowerCase().split('|');
  if (alternatives.some((alt) => !alt.trim())) {
    return invalid('urlPattern has an empty alternative (check for a stray "|")', 'invalid_url_pattern');
  }
  const segmented = alternatives.map((alt) => alt.split('*').filter(Boolean));
  const test = (url) => {
    const u = String(url).toLowerCase();
    return segmented.some((segments) => {
      let from = 0;
      for (const s of segments) {
        const at = u.indexOf(s, from);
        if (at < 0) return false;
        from = at + s.length;
      }
      return true;
    });
  };
  return { ok: true, regex: { test }, urlPattern };
}

function validateOptionalBoolean(name, raw, fallback) {
  if (raw === undefined || raw === null) return { ok: true, value: fallback };
  if (typeof raw !== 'boolean') return invalid(`${name} must be a boolean`, 'invalid_param');
  return { ok: true, value: raw };
}

/**
 * Parse the shared body of /capture-network and /capture-requests.
 * @param {object} body request body
 * @param {object} [opts] per-route defaults (capture-requests keeps smaller bodies)
 * @returns {{ok: true, params: object}|{ok: false, error: string, code: string}}
 */
export function parseCaptureParams(body = {}, opts = {}) {
  const { maxBodyBytesDefault = CAPTURE_MAX_BODY_BYTES.default } = opts;

  const pattern = compileUrlPattern(body.urlPattern === undefined ? 'graphql' : body.urlPattern);
  if (!pattern.ok) return pattern;

  const duration = validateRange('durationMs', body.durationMs, CAPTURE_DURATION_MS);
  if (!duration.ok) return duration;

  const maxCaptures = validateRange('maxCaptures', body.maxCaptures, CAPTURE_MAX_CAPTURES);
  if (!maxCaptures.ok) return maxCaptures;

  const maxBodyBytes = validateRange('maxBodyBytes', body.maxBodyBytes, {
    ...CAPTURE_MAX_BODY_BYTES,
    default: maxBodyBytesDefault,
  });
  if (!maxBodyBytes.ok) return maxBodyBytes;

  // Request headers carry cookies and tokens, so they are opt-in.
  const includeHeaders = validateOptionalBoolean('includeHeaders', body.includeHeaders, false);
  if (!includeHeaders.ok) return includeHeaders;

  return {
    ok: true,
    params: {
      urlPattern: pattern.urlPattern,
      regex: pattern.regex,
      durationMs: duration.value,
      maxCaptures: maxCaptures.value,
      maxBodyBytes: maxBodyBytes.value,
      includeHeaders: includeHeaders.value,
    },
  };
}
