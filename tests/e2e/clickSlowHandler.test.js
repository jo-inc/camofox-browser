import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

// No jest.retryTimes here: a click that is sometimes repeated is the bug.
describe('Click on a button with a slow handler', () => {
  const { serverUrl, testSiteUrl } = getSharedEnv();

  const act = (client, tabId) => client.request('POST', '/act', {
    kind: 'click', userId: client.userId, targetId: tabId, selector: '#slowHandler',
  });
  const click = (client, tabId) => client.click(tabId, { selector: '#slowHandler' });

  test.each([
    ['/click', click, 0],
    ['/act', act, 0],
    ['/click, covered at first', click, 1500],
    ['/act, covered at first', act, 1500],
  ])('%s: a handler slower than the click timeout runs once', async (_label, send, overlay) => {
    const client = createClient(serverUrl);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/slow-handler?id=${id}&overlay=${overlay}`);
      const result = await send(client, tabId);
      expect(result.ok).toBe(true);

      const count = async () => (await (await fetch(`${testSiteUrl}/slow-handler-count?id=${id}`)).json()).count;
      // The click may land after the response; a repeated one queues behind it.
      for (let i = 0; i < 60 && !(await count()); i++) await new Promise((r) => setTimeout(r, 250));
      await client.evaluate(tabId, '1');
      await new Promise((r) => setTimeout(r, 500));
      expect(await count()).toBe(1);
    } finally {
      await client.cleanup();
    }
  }, 60000);
});
