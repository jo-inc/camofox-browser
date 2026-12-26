/**
 * Tests for the /click guard against retrying a click that already navigated.
 *
 * Regression: a click that starts a navigation slower than the click's 3s
 * timeout is reported by Playwright as a timeout. The handler then ran its
 * force / DOM / mouse-sequence fallbacks, which clicked again: a second form
 * submit, or a click on whatever sat at that spot on the next page.
 *
 * The fix checks whether the page URL changed, or a main-frame navigation
 * request started, since the click started (waiting up to 1s, bounded by the
 * remaining budget) before any fallback, and treats the click as done if so.
 * The request counts because a form POST whose response is slow commits no
 * URL until the response arrives.
 */
import { describe, test, expect, jest } from '@jest/globals';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { createNavigationCheck, createClickNavigated } from '../../lib/click-navigation.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverSrc = readFileSync(join(__dirname, '../../server.js'), 'utf8');

function fakePage(url, { commitTo = null, commitAfterMs = 0 } = {}) {
  const page = {
    current: url,
    waits: [],
    url() { return page.current; },
    waitForURL(predicate, options) {
      page.waits.push(options);
      if (commitTo !== null && commitAfterMs <= options.timeout) {
        page.current = commitTo;
        if (predicate(new URL(commitTo))) return Promise.resolve();
      }
      return Promise.reject(new Error(`page.waitForURL: Timeout ${options.timeout}ms exceeded.`));
    },
  };
  return page;
}

describe('createNavigationCheck', () => {
  test('a URL that already changed counts as navigated without waiting', async () => {
    const page = fakePage('https://a.example/');
    const navigated = createNavigationCheck(page);
    page.current = 'https://b.example/';
    await expect(navigated(1000)).resolves.toBe(true);
    expect(page.waits).toHaveLength(0);
  });

  test('a navigation that commits within the wait counts as navigated', async () => {
    const page = fakePage('https://a.example/', { commitTo: 'https://b.example/', commitAfterMs: 400 });
    const navigated = createNavigationCheck(page);
    await expect(navigated(1000)).resolves.toBe(true);
    expect(page.waits).toEqual([{ timeout: 1000, waitUntil: 'commit' }]);
  });

  test('no navigation means the click did not take effect', async () => {
    const page = fakePage('https://a.example/');
    const navigated = createNavigationCheck(page);
    await expect(navigated(1000)).resolves.toBe(false);
  });

  test('no budget left: checks the URL but does not wait', async () => {
    const page = fakePage('https://a.example/', { commitTo: 'https://b.example/' });
    const navigated = createNavigationCheck(page);
    await expect(navigated(0)).resolves.toBe(false);
    expect(page.waits).toHaveLength(0);
  });

  test('the URL is taken when the check is created, before the click', async () => {
    const page = fakePage('https://a.example/');
    const navigated = createNavigationCheck(page);
    page.current = 'https://a.example/#section';
    await expect(navigated(1000)).resolves.toBe(true);
  });
});

function listeningPage(url, { hangWait = false } = {}) {
  const page = fakePage(url);
  const main = { name: 'main' };
  page.listeners = new Map();
  page.mainFrame = () => main;
  page.on = (event, fn) => { page.listeners.set(event, fn); };
  page.off = (event, fn) => { if (page.listeners.get(event) === fn) page.listeners.delete(event); };
  page.emitRequest = ({ navigation = true, frame = main } = {}) => {
    page.listeners.get('request')?.({ isNavigationRequest: () => navigation, frame: () => frame });
  };
  if (hangWait) {
    page.waitForURL = (predicate, options) => {
      page.waits.push(options);
      return new Promise(() => {});
    };
  }
  return page;
}

describe('createNavigationCheck: navigation requests', () => {
  test('a main-frame navigation request counts before any URL commits', async () => {
    const page = listeningPage('https://a.example/');
    const navigated = createNavigationCheck(page);
    page.emitRequest();
    await expect(navigated(0)).resolves.toBe(true);
    expect(page.waits).toHaveLength(0);
  });

  test('a request that starts during the wait ends the wait at once', async () => {
    const page = listeningPage('https://a.example/', { hangWait: true });
    const navigated = createNavigationCheck(page);
    const result = navigated(1000);
    page.emitRequest();
    await expect(result).resolves.toBe(true);
  });

  test('subframe navigations and ordinary requests do not count', async () => {
    const page = listeningPage('https://a.example/');
    const navigated = createNavigationCheck(page);
    page.emitRequest({ frame: { name: 'child' } });
    page.emitRequest({ navigation: false });
    await expect(navigated(1000)).resolves.toBe(false);
  });

  test('a request whose frame is gone is ignored', async () => {
    const page = listeningPage('https://a.example/');
    const navigated = createNavigationCheck(page);
    page.listeners.get('request')({ isNavigationRequest: () => true, frame: () => { throw new Error('detached'); } });
    await expect(navigated(0)).resolves.toBe(false);
  });

  test('dispose removes the listener', () => {
    const page = listeningPage('https://a.example/');
    const navigated = createNavigationCheck(page);
    expect(page.listeners.has('request')).toBe(true);
    navigated.dispose();
    expect(page.listeners.has('request')).toBe(false);
  });
});

describe('createClickNavigated', () => {
  const timeoutError = () => new Error('locator.click: Timeout 3000ms exceeded.');

  test('a timeout error waits for navigation and reports it', async () => {
    const navigatedSinceClick = jest.fn(async () => true);
    const log = jest.fn();
    const clickNavigated = createClickNavigated(navigatedSinceClick, () => 5000, log);
    await expect(clickNavigated(timeoutError())).resolves.toBe(true);
    expect(navigatedSinceClick).toHaveBeenCalledWith(1000);
    expect(log).toHaveBeenCalledWith('info', 'click navigated despite a click error, not retrying', {
      error: 'locator.click: Timeout 3000ms exceeded.',
    });
  });

  test('a timeout error with no navigation is not treated as navigated', async () => {
    const navigatedSinceClick = jest.fn(async () => false);
    const log = jest.fn();
    const clickNavigated = createClickNavigated(navigatedSinceClick, () => 5000, log);
    await expect(clickNavigated(timeoutError())).resolves.toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  test('the wait is bounded by the remaining budget', async () => {
    const navigatedSinceClick = jest.fn(async () => false);
    const clickNavigated = createClickNavigated(navigatedSinceClick, () => 300, jest.fn());
    await clickNavigated(timeoutError());
    expect(navigatedSinceClick).toHaveBeenCalledWith(300);
  });

  test.each([
    ['intercepts pointer events', 'locator.click: Error: <div class="overlay"> intercepts pointer events'],
    ['not visible', 'locator.click: Error: element is not visible'],
  ])('a non-timeout click error (%s) does not wait', async (_label, message) => {
    const navigatedSinceClick = jest.fn(async () => true);
    const log = jest.fn();
    const clickNavigated = createClickNavigated(navigatedSinceClick, () => 5000, log);
    await expect(clickNavigated(new Error(message))).resolves.toBe(false);
    expect(navigatedSinceClick).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});

describe('/click handler wiring', () => {
  const start = serverSrc.indexOf('const doClick = async (locatorOrSelector, isLocator) => {');
  const body = serverSrc.slice(start, serverSrc.indexOf('\n      };', start));

  test('the check is created before the first click attempt', () => {
    expect(start).toBeGreaterThan(-1);
    const created = body.indexOf('createNavigationCheck(tabState.page)');
    expect(created).toBeGreaterThan(-1);
    expect(created).toBeLessThan(body.indexOf('await click({'));
  });

  test('every catch checks for navigation before its fallback', () => {
    const catches = body.match(/catch \((err|forceErr)\) \{\s*if \(await clickNavigated\(\1\)\) return;/g) || [];
    expect(catches).toHaveLength(4);
    expect(body.match(/catch \(/g)).toHaveLength(4);
  });

  test('the request listener is removed when the click is over', () => {
    expect(body).toMatch(/\} finally \{\s*navigatedSinceClick\.dispose\(\);\s*\}/);
  });

  test('the navigation check is wrapped with the timeout-only gate', () => {
    expect(body).toMatch(/createClickNavigated\(navigatedSinceClick, remainingBudget, log\)/);
  });
});
