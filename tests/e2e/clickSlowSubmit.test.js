import { jest } from '@jest/globals';
import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

jest.retryTimes(2, { logErrorsBeforeRetry: true });

describe('Click on a slow form submit', () => {
  let serverUrl;
  let testSiteUrl;

  beforeAll(() => {
    const env = getSharedEnv();
    serverUrl = env.serverUrl;
    testSiteUrl = env.testSiteUrl;
  });

  test('a form POST slower than the click timeout is submitted once', async () => {
    const client = createClient(serverUrl);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/slow-form?id=${id}`);
      let clickError = null;
      try {
        await client.click(tabId, { selector: '#slowSubmit' });
      } catch (err) {
        clickError = err;
      }

      const res = await fetch(`${testSiteUrl}/slow-submit-count?id=${id}`);
      const { count } = await res.json();
      expect(count).toBe(1);
      expect(clickError).toBeNull();

      const snapshot = await client.waitForUrl(tabId, '/slow-submit', { maxWait: 15000 });
      expect(snapshot.snapshot).toContain('Slow Submitted');
    } finally {
      await client.cleanup();
    }
  }, 60000);
});
