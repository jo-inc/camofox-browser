/**
 * Behavioral tests for the /click fallbacks in lib/click-fallbacks.js.
 *
 * A fake locator records the options passed to evaluate() and boundingBox(), so
 * these assert the runtime contract: both calls carry a bounded { timeout }, and
 * a detached element falls through the DOM click to the mouse sequence and its
 * 422 instead of hanging on Playwright's 30s default.
 */
import { describe, test, expect, jest } from '@jest/globals';
import { createClickFallbacks } from '../../lib/click-fallbacks.js';

function fakePage() {
  const mouse = {
    move: jest.fn(async () => {}),
    down: jest.fn(async () => {}),
    up: jest.fn(async () => {}),
  };
  return { mouse, waitForTimeout: jest.fn(async () => {}) };
}

const withTimeout = (promise) => promise;

function fallbacks({ budget = 28000, page = fakePage(), log = jest.fn() } = {}) {
  return {
    page,
    log,
    ...createClickFallbacks({ page, remainingBudget: () => budget, log, withTimeout }),
  };
}

describe('dispatchDomClick', () => {
  test('calls locator.evaluate with a bounded { timeout }', async () => {
    const { dispatchDomClick, log } = fallbacks({ budget: 28000 });
    const locator = { evaluate: jest.fn(async () => {}) };

    await dispatchDomClick(locator);

    expect(locator.evaluate).toHaveBeenCalledTimes(1);
    const [fn, arg, options] = locator.evaluate.mock.calls[0];
    expect(typeof fn).toBe('function');
    expect(arg).toBeUndefined();
    expect(options).toEqual({ timeout: 3000 });
    expect(log).toHaveBeenCalledWith('info', 'DOM click dispatched after Playwright click failure');
  });

  test('caps the timeout at 3s and floors it at 500ms', async () => {
    for (const [budget, expected] of [[28000, 3000], [1800, 1800], [0, 500], [-100, 500]]) {
      const { dispatchDomClick } = fallbacks({ budget });
      const locator = { evaluate: jest.fn(async () => {}) };
      await dispatchDomClick(locator);
      expect(locator.evaluate.mock.calls[0][2]).toEqual({ timeout: expected });
    }
  });
});

describe('recoverForceClickFailure', () => {
  test('a detached element falls through to the mouse sequence and a 422', async () => {
    const { recoverForceClickFailure, page, log } = fallbacks({ budget: 5000 });
    const locator = {
      evaluate: jest.fn(async () => { throw new Error('Element is not attached to the DOM'); }),
      boundingBox: jest.fn(async () => { throw new Error('Timeout 3000ms exceeded.'); }),
    };

    await expect(recoverForceClickFailure(locator)).rejects.toMatchObject({
      statusCode: 422,
      message: expect.stringContaining('Element not actionable: no bounding box within 3000ms'),
    });

    expect(locator.evaluate.mock.calls[0][2]).toEqual({ timeout: 3000 });
    expect(locator.boundingBox).toHaveBeenCalledWith({ timeout: 3000 });
    expect(page.mouse.move).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('warn', 'DOM click fallback failed, trying mouse sequence', {
      error: 'Element is not attached to the DOM',
    });
  });

  test('the detached-element error is not classified as a timeout', async () => {
    const { recoverForceClickFailure } = fallbacks({ budget: 5000 });
    const locator = {
      evaluate: jest.fn(async () => { throw new Error('detached'); }),
      boundingBox: jest.fn(async () => { throw new Error('detached'); }),
    };
    const err = await recoverForceClickFailure(locator).catch((e) => e);
    expect(err.statusCode).toBe(422);
    expect(err.message).not.toMatch(/timed out after|Timeout.*exceeded/);
  });

  test('when the DOM click fails but the element is still there, the mouse sequence runs', async () => {
    const { recoverForceClickFailure, page, log } = fallbacks({ budget: 5000 });
    const locator = {
      evaluate: jest.fn(async () => { throw new Error('not attached'); }),
      boundingBox: jest.fn(async () => ({ x: 10, y: 20, width: 100, height: 40 })),
    };

    await recoverForceClickFailure(locator);

    expect(locator.boundingBox).toHaveBeenCalledWith({ timeout: 3000 });
    expect(page.mouse.move).toHaveBeenCalledWith(60, 40);
    expect(page.mouse.down).toHaveBeenCalledTimes(1);
    expect(page.mouse.up).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('info', 'mouse sequence dispatched', { x: '60', y: '40' });
  });

  test('an element with no bounding box is reported as not visible', async () => {
    const { recoverForceClickFailure, page } = fallbacks({ budget: 5000 });
    const locator = {
      evaluate: jest.fn(async () => { throw new Error('not attached'); }),
      boundingBox: jest.fn(async () => null),
    };

    await expect(recoverForceClickFailure(locator)).rejects.toThrow('Element not visible (no bounding box)');
    expect(page.mouse.move).not.toHaveBeenCalled();
  });
});
