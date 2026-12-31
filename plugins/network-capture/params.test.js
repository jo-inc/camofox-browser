import { describe, test, expect } from '@jest/globals';
import {
  compileUrlPattern,
  parseCaptureParams,
  MAX_URL_PATTERN_LENGTH,
} from './params.js';

// Guards for /capture-network and /capture-requests. The routes import these
// same functions, so there is no copy to drift.

describe('compileUrlPattern', () => {
  test('compiles a valid case-insensitive pattern', () => {
    const result = compileUrlPattern('graphql|/api/v2');
    expect(result.ok).toBe(true);
    expect(result.regex.test('https://x.test/API/V2/list')).toBe(true);
    expect(result.regex.test('https://x.test/static/app.js')).toBe(false);
  });

  test('rejects an empty alternative', () => {
    const result = compileUrlPattern('graphql||api');
    expect(result.ok).toBe(false);
    expect(result.code).toBe('invalid_url_pattern');
    expect(result.error).toMatch(/empty alternative/i);
  });

  test('matches * as any run of characters, in order', () => {
    const { regex } = compileUrlPattern('/api/*/users');
    expect(regex.test('https://x.test/API/v2/users?id=1')).toBe(true);
    expect(regex.test('https://x.test/users/api/v2')).toBe(false);
    expect(compileUrlPattern('*').regex.test('https://x.test/')).toBe(true);
  });

  test.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['non-string', 42],
    ['null', null],
  ])('rejects %s', (_label, value) => {
    const result = compileUrlPattern(value);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/non-empty string/i);
  });

  test('rejects a pattern longer than the cap', () => {
    const result = compileUrlPattern('a'.repeat(MAX_URL_PATTERN_LENGTH + 1));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/too long/i);
  });

  test('treats regex syntax as literal text, so no pattern can backtrack', () => {
    // '((a+))+$' got past the old nested-quantifier check; as a regex, 26 'a's then '!'
    // blocked the event loop for seconds. The literal match comes first so the old
    // regex fails here instead of hanging on the inputs below.
    const { ok, regex } = compileUrlPattern('((a+))+$');
    expect(ok).toBe(true);
    expect(regex.test('https://x.test/((a+))+$')).toBe(true);
    const started = Date.now();
    expect(regex.test('https://x.test/' + 'a'.repeat(26) + '!')).toBe(false);
    expect(regex.test('a'.repeat(100000) + '!')).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('parseCaptureParams', () => {
  test('applies documented defaults', () => {
    const result = parseCaptureParams({ userId: 'u1' });
    expect(result.ok).toBe(true);
    expect(result.params).toMatchObject({
      urlPattern: 'graphql',
      durationMs: 15000,
      maxCaptures: 100,
      maxBodyBytes: 1000000,
      includeHeaders: false,
    });
  });

  test('includes headers only when explicitly requested', () => {
    const result = parseCaptureParams({ userId: 'u1', includeHeaders: true });
    expect(result.ok).toBe(true);
    expect(result.params.includeHeaders).toBe(true);
  });

  test('honours the per-route maxBodyBytes default', () => {
    const result = parseCaptureParams({ userId: 'u1' }, { maxBodyBytesDefault: 200000 });
    expect(result.params.maxBodyBytes).toBe(200000);
  });

  test.each([
    ['durationMs above cap', { durationMs: 120000 }, /durationMs out of range/],
    ['durationMs below floor', { durationMs: 10 }, /durationMs out of range/],
    ['maxCaptures above cap', { maxCaptures: 5000 }, /maxCaptures out of range/],
    ['maxCaptures zero', { maxCaptures: 0 }, /maxCaptures out of range/],
    ['maxBodyBytes above cap', { maxBodyBytes: 50000000 }, /maxBodyBytes out of range/],
    ['maxBodyBytes as string', { maxBodyBytes: '1000' }, /finite number/],
    ['an empty alternative', { urlPattern: 'graphql|' }, /empty alternative/],
    ['non-boolean includeHeaders', { includeHeaders: 'yes' }, /must be a boolean/],
  ])('rejects %s', (_label, body, expected) => {
    const result = parseCaptureParams({ userId: 'u1', ...body });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(expected);
  });
});
