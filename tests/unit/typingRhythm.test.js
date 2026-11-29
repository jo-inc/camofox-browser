/**
 * Tests for keyboard-mode key timing (lib/typing-rhythm.js).
 */
import { describe, test, expect } from '@jest/globals';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { KEY_HOLD_MS, jitteredKeyDelay, typeKeys } from '../../lib/typing-rhythm.js';

// Seeded so the statistics are the same on every run.
function seeded(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

const serverSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../server.js'), 'utf8');

describe('keyboard mode key timing', () => {
  function fakeKeyboard() {
    const calls = [];
    return { calls, async type(text, options) { calls.push([text, options]); } };
  }

  test('without a delay, each key is held about 110ms, within 65-170ms, varied', () => {
    expect(KEY_HOLD_MS).toEqual({ mean: 110, sd: 22, min: 65, max: 170 });
    const rand = seeded(7);
    const n = 5000;
    const holds = Array.from({ length: n }, () => jitteredKeyDelay(rand));
    expect(Math.min(...holds)).toBeGreaterThanOrEqual(65);
    expect(Math.max(...holds)).toBeLessThanOrEqual(170);
    const mean = holds.reduce((a, b) => a + b, 0) / n;
    expect(Math.abs(mean - 110)).toBeLessThan(2);
    const sd = Math.sqrt(holds.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
    expect(sd).toBeGreaterThan(18);
    expect(sd).toBeLessThan(24);
    expect(new Set(holds).size).toBeGreaterThan(60);
    const seq = (...xs) => () => xs.shift();
    expect(jitteredKeyDelay(seq(1e-15, 0))).toBe(170); // far tails are clamped
    expect(jitteredKeyDelay(seq(1e-15, 0.5))).toBe(65);
  });

  test('without a delay, text is typed one character per call, in order', async () => {
    const kb = fakeKeyboard();
    await typeKeys(kb, 'a\u00f1\u{1F600}b', undefined, seeded(3));
    const expected = seeded(3);
    expect(kb.calls).toEqual(['a', '\u00f1', '\u{1F600}', 'b'].map((ch) => [ch, { delay: jitteredKeyDelay(expected) }]));
  });

  test('an explicit delay is passed through unchanged', async () => {
    const kb = fakeKeyboard();
    await typeKeys(kb, 'abc', 30);
    await typeKeys(kb, 'xy', 0);
    expect(kb.calls).toEqual([['abc', { delay: 30 }], ['xy', { delay: 0 }]]);
  });

  test('both keyboard-mode sites in server.js use typeKeys with no fixed default', () => {
    expect(serverSrc.split('await typeKeys(tabState.page.keyboard, text, delay);').length - 1).toBe(2);
    expect(serverSrc).not.toContain('keyboard.type(text, { delay })');
    expect(serverSrc).not.toMatch(/mode = 'fill', delay = 30/);
  });
});
