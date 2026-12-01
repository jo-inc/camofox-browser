import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

describe('Downloads and Images', () => {
  let serverUrl;
  let testSiteUrl;

  beforeAll(() => {
    const env = getSharedEnv();
    serverUrl = env.serverUrl;
    testSiteUrl = env.testSiteUrl;
  });

  // Server lifecycle managed by globalSetup/globalTeardown

  test('GET /tabs/:tabId/images returns image sources', async () => {
    const client = createClient(serverUrl);

    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/images-page`);
      const result = await client.getImages(tabId, { includeData: true, maxBytes: 1024 * 1024, limit: 10 });

      expect(result.images).toBeDefined();
      expect(Array.isArray(result.images)).toBe(true);
      expect(result.images.length).toBeGreaterThan(0);

      const first = result.images[0];
      expect(first.src).toMatch(/^data:image\/png;base64,/);
      expect(first.alt).toBe('Sample');
      expect(first.dataUrl).toMatch(/^data:image\/png;base64,/);
      expect(first.bytes).toBeGreaterThan(0);
    } finally {
      await client.cleanup();
    }
  });

  test('GET /tabs/:tabId/downloads captures browser downloads', async () => {
    const client = createClient(serverUrl);

    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/download-page`);

      // Prefer selector click (stable for test site)
      await client.click(tabId, { selector: '#downloadLink' });

      // Poll downloads until captured
      let downloads = [];
      for (let i = 0; i < 40; i++) {
        const result = await client.getDownloads(tabId, { includeData: true, maxBytes: 1024 * 1024, consume: false });
        downloads = Array.isArray(result.downloads) ? result.downloads : [];
        if (downloads.length > 0) break;
        await new Promise((r) => setTimeout(r, 250));
      }

      expect(downloads.length).toBeGreaterThan(0);
      const first = downloads[0];
      expect(first.suggestedFilename).toBe('hello.txt');
      expect(first.bytes).toBeGreaterThan(0);
      expect(first.dataBase64).toBeDefined();
      expect(typeof first.dataBase64).toBe('string');

      // consume should clear
      const consumed = await client.getDownloads(tabId, { includeData: false, consume: true });
      expect(consumed.downloads).toBeDefined();

      const empty = await client.getDownloads(tabId, { includeData: false, consume: false });
      expect(Array.isArray(empty.downloads)).toBe(true);
      expect(empty.downloads.length).toBe(0);
    } finally {
      await client.cleanup();
    }
  });
  // Firefox's goto rejects "Download is starting" for a URL that is a file, though the listener saves it.
  const pollDownloads = async (client, tabId) => {
    for (let i = 0; i < 40; i++) {
      const { downloads } = await client.getDownloads(tabId, { includeData: false, consume: false });
      if (downloads?.length) return downloads;
      await new Promise((r) => setTimeout(r, 250));
    }
    return [];
  };

  test('POST /tabs with a URL that is a file opens the tab and saves the file as a download', async () => {
    const client = createClient(serverUrl);
    try {
      const tab = await client.createTab(`${testSiteUrl}/download-file`, { retries: 0 });
      expect(tab.tabId).toBeDefined();
      expect(tab.download).toBe(true);
      expect(tab.navigationOk).toBe(true);
      const downloads = await pollDownloads(client, tab.tabId);
      expect(downloads.map((d) => d.suggestedFilename)).toEqual(['hello.txt']);
    } finally {
      await client.cleanup();
    }
  });

  test('POST /tabs/:tabId/navigate to a file keeps the page and saves the file as a download', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/download-page`);
      const nav = await client.navigate(tabId, `${testSiteUrl}/download-file`);
      expect(nav.ok).toBe(true);
      expect(nav.download).toBe(true);
      expect(nav.url).toBe(`${testSiteUrl}/download-page`);
      const downloads = await pollDownloads(client, tabId);
      expect(downloads.map((d) => d.suggestedFilename)).toEqual(['hello.txt']);
    } finally {
      await client.cleanup();
    }
  });

  test('POST /tabs/:tabId/fetch-current-resource saves an inline PDF as a download', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/inline-document.pdf`);
      const result = await client.fetchCurrentResource(tabId);
      expect(result.download.mimeType).toBe('application/pdf');
      expect(result.download.suggestedFilename).toBe('inline-document.pdf');
      expect(result.download.bytes).toBeGreaterThan(0);

      const downloads = await client.getDownloads(tabId, { includeData: true, maxBytes: 1024 * 1024 });
      expect(downloads.downloads).toHaveLength(1);
      expect(Buffer.from(downloads.downloads[0].dataBase64, 'base64').subarray(0, 5).toString()).toBe('%PDF-');
    } finally {
      await client.cleanup();
    }
  });
});
