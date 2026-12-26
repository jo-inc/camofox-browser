import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

// POST /tabs registers the tab before it validates or loads the URL. A failed
// creation must not leave that tab open under an id the client never received.
describe('Tab create cleanup', () => {
  let serverUrl;
  let testSiteUrl;

  beforeAll(() => {
    const env = getSharedEnv();
    serverUrl = env.serverUrl;
    testSiteUrl = env.testSiteUrl;
  });

  async function listTabIds(client) {
    const { tabs } = await client.request('GET', `/tabs?userId=${encodeURIComponent(client.userId)}`);
    return tabs.map(tab => tab.tabId);
  }

  function createTabRequest(client, url, options = {}) {
    return client.request('POST', '/tabs', {
      userId: client.userId, sessionKey: client.sessionKey, url,
    }, options);
  }

  test('a blocked URL scheme leaves no tab behind', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId: sentinel } = await client.createTab(`${testSiteUrl}/pageA`);

      await expect(createTabRequest(client, 'ftp://example.com/')).rejects.toMatchObject({ status: 400 });

      expect(await listTabIds(client)).toEqual([sentinel]);
    } finally {
      await client.cleanup();
    }
  });

  test('a navigation that outlives the route deadline leaves no tab behind', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId: sentinel } = await client.createTab(`${testSiteUrl}/pageA`);

      // The browser is already up (the sentinel tab opened), so a page that never
      // finishes loading is a navigation timeout, not a cold start: the client
      // gets a retriable 504 with its own code, never "Browser is warming up".
      // When the route deadline's abort carries NS_BINDING_ABORTED it can surface
      // as 409 navigation_race instead; either way the tab must be cleaned up.
      const err = await createTabRequest(client, `${testSiteUrl}/slow-navigation`, { timeout: 60000 })
        .then(() => null, e => e);
      if (err.status === 409) {
        expect(err.data).toMatchObject({ code: 'navigation_race' });
      } else {
        expect(err).toMatchObject({
          status: 504,
          data: { code: 'tab_create_timeout', retryable: true, recovery: 'retry' },
        });
      }
      expect(err.data.error).not.toMatch(/warming/i);

      expect(await listTabIds(client)).toEqual([sentinel]);

      // Recheck after a short delay for a leftover registration.
      await new Promise(resolve => setTimeout(resolve, 2000));
      expect(await listTabIds(client)).toEqual([sentinel]);
    } finally {
      await client.cleanup();
    }
  }, 60000);
});
