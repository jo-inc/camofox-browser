import { isTimeoutError } from './browser-errors.js';

/**
 * Detects a click that took effect even though Playwright reported an error.
 *
 * A click that starts a navigation slower than the click's own timeout is
 * reported as a timeout. Retrying it with a fallback clicks a second time:
 * a second form submit, or a click on whatever is at that spot on the next
 * page. The click worked if the page URL changed since the click started, or
 * if a main-frame navigation request started since then: a form POST whose
 * response is slow commits no URL until the response arrives, but its request
 * is reported at once.
 *
 * Call dispose() when the click is over, to remove the request listener.
 */
export function createNavigationCheck(page) {
  const urlBefore = page.url();
  let requested = false;
  let wake = null;
  const onRequest = (request) => {
    let mainFrameNavigation = false;
    try {
      mainFrameNavigation = request.isNavigationRequest() && request.frame() === page.mainFrame();
    } catch {
      mainFrameNavigation = false;
    }
    if (!mainFrameNavigation) return;
    requested = true;
    wake?.(true);
  };
  const listening = typeof page.on === 'function';
  if (listening) page.on('request', onRequest);

  async function navigatedSinceClick(timeoutMs) {
    if (requested || page.url() !== urlBefore) return true;
    if (!(timeoutMs > 0)) return false;
    const started = new Promise((resolve) => { wake = resolve; });
    const committed = page
      .waitForURL((url) => url.toString() !== urlBefore, { timeout: timeoutMs, waitUntil: 'commit' })
      .then(() => true, () => requested);
    try {
      return await Promise.race([committed, started]);
    } finally {
      wake = null;
    }
  }
  navigatedSinceClick.dispose = () => {
    wake = null;
    if (listening && typeof page.off === 'function') page.off('request', onRequest);
  };
  return navigatedSinceClick;
}

/**
 * Wrap a navigation check for a failed click. Only a timeout can follow a click
 * Playwright actually dispatched: errors like "intercepts pointer events" or
 * "not visible" mean no click happened, so they return at once instead of
 * waiting up to 1s for a navigation that cannot have started.
 */
export function createClickNavigated(navigatedSinceClick, remainingBudget, log) {
  return async (err) => {
    if (!isTimeoutError(err)) return false;
    if (!(await navigatedSinceClick(Math.min(1000, remainingBudget())))) return false;
    log('info', 'click navigated despite a click error, not retrying', { error: err?.message?.slice(0, 120) });
    return true;
  };
}
