import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

describe('POST /tabs/:tabId/wait with a selector', () => {
  let serverUrl;
  let testSiteUrl;

  beforeAll(() => {
    const env = getSharedEnv();
    serverUrl = env.serverUrl;
    testSiteUrl = env.testSiteUrl;
  });

  async function wait(client, tabId, body) {
    return client.request('POST', `/tabs/${tabId}/wait`, { userId: client.userId, ...body });
  }

  async function waitError(client, tabId, body) {
    try {
      await wait(client, tabId, body);
    } catch (err) {
      return err;
    }
    throw new Error('expected /wait to fail');
  }

  test('waits until an element added after load is visible', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/late-element?delay=2500`);
      const result = await wait(client, tabId, { selector: '#late', timeout: 10000 });
      expect(result.ok).toBe(true);
      const present = await client.evaluate(tabId, "document.querySelector('#late')?.textContent");
      expect(present.result).toBe('Arrived');
    } finally {
      await client.cleanup();
    }
  });

  test('times out with 408 when the element never appears, and keeps the tab', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/late-element`);
      const err = await waitError(client, tabId, { selector: '#never-there', timeout: 1500 });
      expect(err.status).toBe(408);
      expect(err.data.code).toBe('selector_timeout');
      expect(err.data.selector).toBe('#never-there');
      const after = await client.evaluate(tabId, '1 + 1');
      expect(after.result).toBe(2);
    } finally {
      await client.cleanup();
    }
  });

  test('honours state: attached accepts a hidden element, visible does not', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/late-element`);
      const attached = await wait(client, tabId, { selector: '#hidden-box', state: 'attached', timeout: 3000 });
      expect(attached.ok).toBe(true);
      const err = await waitError(client, tabId, { selector: '#hidden-box', timeout: 1000 });
      expect(err.status).toBe(408);
      expect(err.data.state).toBe('visible');
    } finally {
      await client.cleanup();
    }
  });

  test('rejects an unknown state with 400', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/late-element`);
      const err = await waitError(client, tabId, { selector: '#late', state: 'shown' });
      expect(err.status).toBe(400);
    } finally {
      await client.cleanup();
    }
  });

  test('rejects a malformed selector with 400 instead of a server error', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/late-element`);
      const err = await waitError(client, tabId, { selector: '#!!', timeout: 1000 });
      expect(err.status).toBe(400);
      expect(err.data.code).toBe('invalid_selector');
    } finally {
      await client.cleanup();
    }
  });

  test('treats a null or empty selector as no selector', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/late-element`);
      expect((await wait(client, tabId, { selector: null, timeout: 5000 })).ok).toBe(true);
      expect((await wait(client, tabId, { selector: '', timeout: 5000 })).ok).toBe(true);
    } finally {
      await client.cleanup();
    }
  });

  test('with dismissConsent the selector still gets its time budget', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/late-element?delay=1500`);
      const result = await wait(client, tabId, { selector: '#late', dismissConsent: true, timeout: 8000 });
      expect(result.ok).toBe(true);
    } finally {
      await client.cleanup();
    }
  });

  test('without a selector it still just waits for the page to be ready', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/late-element`);
      const result = await wait(client, tabId, { timeout: 5000 });
      expect(result.ok).toBe(true);
      expect(typeof result.ready).toBe('boolean');
    } finally {
      await client.cleanup();
    }
  });
});
