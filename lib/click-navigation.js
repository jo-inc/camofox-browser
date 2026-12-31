import { isAmbiguousSelectorError, isInvalidSelectorError } from './browser-errors.js';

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

// Playwright logs these once the click was dispatched. A timeout after them is
// the wait for the navigation the click started. The call log keeps earlier
// retry lines, so a click on an element that was hidden at first and became
// visible still logs "element is not visible" next to "click action done":
// check the dispatch markers first.
const CLICK_DISPATCHED_MARKERS = [
  'performing click action',
  'click action done',
  'waiting for scheduled navigations to finish',
];

// Actionability failures mean Playwright never dispatched the click, so no
// navigation can have started from it. Normal clicks wrap them in
// "Timeout ... exceeded"; force clicks throw them directly.
const CLICK_NOT_DISPATCHED_MARKERS = [
  'intercepts pointer events',
  'not visible',
  'not enabled',
  'not stable',
  'outside of the viewport',
  'not attached',
  'detached from the dom',
  'strict mode violation',
  'waiting for locator(',
  'no bounding box',
  'not actionable',
];

export function clickWasDispatched(err) {
  const message = (err?.message || '').toLowerCase();
  if (CLICK_DISPATCHED_MARKERS.some((marker) => message.includes(marker))) return true;
  if (isInvalidSelectorError(err) || isAmbiguousSelectorError(err)) return false;
  return !CLICK_NOT_DISPATCHED_MARKERS.some((marker) => message.includes(marker));
}

/**
 * True when Playwright had already sent the click to the browser when it failed.
 *
 * It sends mouse move, down and up together right after logging "performing
 * click action". A page too busy to answer before the timeout still gets them,
 * possibly after we respond, so clicking again would click twice. The last
 * marker of the call log decides: "intercepts pointer events" after "performing
 * click action" means Playwright blocked those events.
 */
export function clickWasSent(err) {
  const message = (err?.message || '').toLowerCase();
  const last = (markers) => Math.max(...markers.map((marker) => message.lastIndexOf(marker)));
  return last(CLICK_DISPATCHED_MARKERS) > last(CLICK_NOT_DISPATCHED_MARKERS);
}

/**
 * Wrap a navigation check for a failed click. A click that never reached the
 * page (overlay interception, hidden/disabled/unstable/detached element,
 * strict mode, missing locator) cannot have started a navigation, so those
 * errors return at once instead of waiting up to 1s. Any other error may have
 * followed a dispatched click -- a timeout waiting for the navigation it
 * started, or a navigation race like "Execution context was destroyed" -- so
 * run the check and report the click as done if the page navigated. A click
 * that was sent is done even without a navigation: its handler is just slow.
 */
export function createClickNavigated(navigatedSinceClick, remainingBudget, log) {
  return async (err) => {
    if (!clickWasDispatched(err)) return false;
    const navigated = await navigatedSinceClick(Math.min(1000, remainingBudget()));
    if (!navigated && !clickWasSent(err)) return false;
    log('info', `click ${navigated ? 'navigated' : 'was sent'} despite a click error, not retrying`, { error: err?.message?.slice(0, 120) });
    return true;
  };
}
