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
import { createNavigationCheck, createClickNavigated, clickWasSent } from '../../lib/click-navigation.js';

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

  // Real Playwright 1.62.1 messages captured against Camoufox 158.0.1-beta.41
  // (ANSI color codes stripped).
  const interceptedTimeout = () => new Error([
    'locator.click: Timeout 1000ms exceeded.',
    'Call log:',
    "  - waiting for locator('#btn')",
    '    - locator resolved to <button id="btn">Click</button>',
    '  - attempting click action',
    '    2 × waiting for element to be visible, enabled and stable',
    '      - element is visible, enabled and stable',
    '      - scrolling into view if needed',
    '      - done scrolling',
    '      - <div class="overlay"></div> intercepts pointer events',
    '    - retrying click action',
    '    - waiting 20ms',
  ].join('\n'));

  const notVisibleTimeout = () => new Error([
    'locator.click: Timeout 1000ms exceeded.',
    'Call log:',
    "  - waiting for locator('#hidden')",
    '    - locator resolved to <button id="hidden">Hidden</button>',
    '  - attempting click action',
    '    2 × waiting for element to be visible, enabled and stable',
    '      - element is not visible',
    '    - retrying click action',
    '    - waiting 20ms',
  ].join('\n'));

  const forceClickNotVisible = () => new Error([
    'locator.click: Element is not visible',
    'Call log:',
    "  - waiting for locator('#hidden')",
    '    - locator resolved to <button id="hidden">Hidden</button>',
    '  - attempting click action',
    '    - scrolling into view if needed',
  ].join('\n'));

  const slowNavigationTimeout = () => new Error([
    'locator.click: Timeout 1000ms exceeded.',
    'Call log:',
    "  - waiting for locator('#slow')",
    '    - locator resolved to <button id="slow">Slow</button>',
    '  - attempting click action',
    '    - waiting for element to be visible, enabled and stable',
    '    - element is visible, enabled and stable',
    '    - scrolling into view if needed',
    '    - done scrolling',
    '    - performing click action',
    '    - click action done',
    '    - waiting for scheduled navigations to finish',
  ].join('\n'));

  const executionContextDestroyed = () => new Error(
    'locator.click: Error: Execution context was destroyed, most likely because of a navigation'
  );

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
    ['overlay intercepted (timeout-wrapped)', interceptedTimeout],
    ['element not visible (timeout-wrapped)', notVisibleTimeout],
    ['force click on a hidden element (non-timeout)', forceClickNotVisible],
    ['strict mode violation', () => new Error("locator.click: Error: strict mode violation: locator('button') resolved to 2 elements:\n    1) <button id=\"a\">A</button>\n    2) <button id=\"b\">B</button>")],
    ['missing locator', () => new Error("locator.click: Timeout 1000ms exceeded.\nCall log:\n  - waiting for locator('#missing')")],
  ])('a click that was never dispatched (%s) does not wait', async (_label, makeError) => {
    const navigatedSinceClick = jest.fn(async () => true);
    const log = jest.fn();
    const clickNavigated = createClickNavigated(navigatedSinceClick, () => 5000, log);
    await expect(clickNavigated(makeError())).resolves.toBe(false);
    expect(navigatedSinceClick).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  test('a slow-navigation timeout waits for the navigation and reports it', async () => {
    const page = fakePage('https://a.example/', { commitTo: 'https://b.example/', commitAfterMs: 400 });
    const navigatedSinceClick = createNavigationCheck(page);
    const log = jest.fn();
    const clickNavigated = createClickNavigated(navigatedSinceClick, () => 5000, log);
    await expect(clickNavigated(slowNavigationTimeout())).resolves.toBe(true);
    expect(page.waits).toEqual([{ timeout: 1000, waitUntil: 'commit' }]);
    expect(log).toHaveBeenCalledWith('info', 'click navigated despite a click error, not retrying', {
      error: slowNavigationTimeout().message.slice(0, 120),
    });
  });

  test('a non-timeout navigation error with a changed URL counts as navigated', async () => {
    const page = fakePage('https://a.example/');
    const navigatedSinceClick = createNavigationCheck(page);
    page.current = 'https://b.example/';
    const clickNavigated = createClickNavigated(navigatedSinceClick, () => 5000, jest.fn());
    await expect(clickNavigated(executionContextDestroyed())).resolves.toBe(true);
    expect(page.waits).toHaveLength(0);
  });

  test('a non-timeout navigation error with no navigation is not treated as navigated', async () => {
    const navigatedSinceClick = jest.fn(async () => false);
    const log = jest.fn();
    const clickNavigated = createClickNavigated(navigatedSinceClick, () => 5000, log);
    await expect(clickNavigated(executionContextDestroyed())).resolves.toBe(false);
    expect(navigatedSinceClick).toHaveBeenCalledWith(1000);
    expect(log).not.toHaveBeenCalled();
  });

  test('a click that was hidden at first and then dispatched still waits for its navigation', async () => {
    // The call log keeps earlier retry lines: "element is not visible" appears
    // before "click action done", so the dispatch marker must win.
    const message = [
      'locator.click: Timeout 1500ms exceeded.',
      'Call log:',
      "  - waiting for locator('#late')",
      '    - locator resolved to <button id="late">Late</button>',
      '  - attempting click action',
      '    2 × waiting for element to be visible, enabled and stable',
      '      - element is not visible',
      '    - retrying click action',
      '    - waiting 20ms',
      '    - waiting for element to be visible, enabled and stable',
      '    - element is visible, enabled and stable',
      '    - scrolling into view if needed',
      '    - done scrolling',
      '    - performing click action',
      '    - click action done',
      '    - waiting for scheduled navigations to finish',
    ].join('\n');
    const navigatedSinceClick = jest.fn(async () => true);
    const clickNavigated = createClickNavigated(navigatedSinceClick, () => 5000, jest.fn());
    await expect(clickNavigated(new Error(message))).resolves.toBe(true);
    expect(navigatedSinceClick).toHaveBeenCalledWith(1000);
  });
});

describe('a click that was sent but whose handler outlasts the timeout', () => {
  const log = (...lines) => new Error(['locator.click: Timeout 3000ms exceeded.', 'Call log:', ...lines].join('\n'));
  const attempt = [
    "  - waiting for locator('#pay')",
    '    - locator resolved to <button id="pay">Pay</button>',
    '  - attempting click action',
    '    - waiting for element to be visible, enabled and stable',
  ];
  const sent = [
    '    - element is visible, enabled and stable',
    '    - scrolling into view if needed',
    '    - done scrolling',
    '    - performing click action',
  ];
  const intercepted = [
    '    - <div id="overlay">Loading</div> intercepts pointer events',
    '  - retrying click action',
    '    - waiting 500ms',
  ];

  test.each([
    ['sent on the first attempt', log(...attempt, ...sent), true],
    ['intercepted, then sent', log(...attempt, ...intercepted, ...sent), true],
    ['still intercepted', log(...attempt, ...intercepted), false],
    ['blocked by Playwright after the mouse events', log(...attempt, ...sent, ...intercepted), false],
    ['stuck before the mouse events', log(...attempt), false],
    ['no call log', new Error('locator.click: Timeout 3000ms exceeded.'), false],
    ['no error', undefined, false],
  ])('%s', async (_label, err, expected) => {
    expect(clickWasSent(err)).toBe(expected);
    const noNavigation = jest.fn(async () => false);
    await expect(createClickNavigated(noNavigation, () => 5000, jest.fn())(err)).resolves.toBe(expected);
  });

  test('/act checks it on its normal and forced clicks', () => {
    const act = serverSrc.slice(serverSrc.indexOf("app.post('/act'"));
    expect(act).toMatch(/await locator\.click\(options\);\s*\} catch \(err\) \{\s*if \(!clickWasSent\(err\)\) throw err;/);
    expect(act).toContain('await click(clickOpts);');
    expect(act).toContain('await click({ ...clickOpts, force: true });');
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

  test('the navigation check is wrapped with the dispatch gate', () => {
    expect(body).toMatch(/createClickNavigated\(navigatedSinceClick, remainingBudget, log\)/);
  });
});
