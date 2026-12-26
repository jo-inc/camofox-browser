/**
 * Fallbacks for a Playwright click that failed: a DOM element.click() and a
 * native mouse sequence (mouseover -> mouseenter -> mousedown -> mouseup ->
 * click, mirroring Swift WebView.swift). Both are bounded by the handler's
 * remaining budget so a detached element fails fast with a 422 instead of
 * eating Playwright's 30s default timeout.
 */
export function createClickFallbacks({ page, remainingBudget, log, withTimeout }) {
  const dispatchDomClick = async (locator) => {
    const timeout = Math.max(500, Math.min(3000, remainingBudget()));
    await locator.evaluate((element) => {
      if (!(element instanceof HTMLElement)) throw new Error('Element is not an HTMLElement');
      element.click();
    }, undefined, { timeout });
    log('info', 'DOM click dispatched after Playwright click failure');
  };

  const dispatchMouseSequence = async (locator) => {
    // boundingBox() with no timeout inherits Playwright's 30s default, which
    // silently eats the entire handler budget when the element detached after
    // the failed click attempt (the page changed under us). Bound it to the
    // remaining budget (capped at 3s) so the route fails fast with an
    // actionable 422 instead of blowing HANDLER_TIMEOUT_MS into a 500.
    // NOTE: the message deliberately avoids the 'timed out after' phrase so
    // isTimeoutError() doesn't classify a detached element as a navigation
    // timeout and destroy the whole session in handleRouteError().
    const bboxTimeout = Math.max(500, Math.min(3000, remainingBudget()));
    let box;
    try {
      box = await locator.boundingBox({ timeout: bboxTimeout });
    } catch (e) {
      const detachedErr = new Error(`Element not actionable: no bounding box within ${bboxTimeout}ms (element likely detached after page change). Call snapshot to refresh refs and retry.`);
      detachedErr.statusCode = 422;
      throw detachedErr;
    }
    if (!box) throw new Error('Element not visible (no bounding box)');

    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    await withTimeout(page.mouse.move(x, y), Math.max(1, remainingBudget()), 'native mouse move');
    await page.waitForTimeout(50);

    await withTimeout(page.mouse.down(), Math.max(1, remainingBudget()), 'native mouse down');
    await page.waitForTimeout(50);
    await withTimeout(page.mouse.up(), Math.max(1, remainingBudget()), 'native mouse up');

    log('info', 'mouse sequence dispatched', { x: x.toFixed(0), y: y.toFixed(0) });
  };

  const recoverForceClickFailure = async (locator) => {
    try {
      await dispatchDomClick(locator);
    } catch (domErr) {
      log('warn', 'DOM click fallback failed, trying mouse sequence', { error: domErr.message });
      await dispatchMouseSequence(locator);
    }
  };

  return { dispatchDomClick, dispatchMouseSequence, recoverForceClickFailure };
}
