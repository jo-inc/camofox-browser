/**
 * People hold keys about 116 ms on average (SD 24), 80-150 ms even for slow
 * typists and 104 ms for the fastest 10% (Dhakal et al., "Observations on
 * Typing from 136 Million Keystrokes", CHI 2018). Playwright's
 * keyboard.type(text, { delay }) holds every key for exactly `delay` ms, and
 * an exactly even rhythm is a sign of automation.
 */
export const KEY_HOLD_MS = Object.freeze({ mean: 110, sd: 22, min: 65, max: 170 });

function standardNormal(rand) {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

export function jitteredKeyDelay(rand = Math.random, hold = KEY_HOLD_MS) {
  const ms = Math.round(hold.mean + hold.sd * standardNormal(rand));
  return Math.min(hold.max, Math.max(hold.min, ms));
}

export async function typeKeys(keyboard, text, delay, rand = Math.random) {
  if (delay !== undefined) return keyboard.type(text, { delay });
  for (const char of text) {
    await keyboard.type(char, { delay: jitteredKeyDelay(rand) });
  }
}
