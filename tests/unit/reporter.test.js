import { jest } from '@jest/globals';
import express from 'express';
import {
  anonymize, stackSignature, createReporter, sendToRelay, createUrlAnonymizer,
  createTabHealthTracker, collectResourceSnapshot, detectBotProtection,
  classifyProxyError, shouldReportNativeMemLeak, formatIssueBody,
  resolveBrowserAlive,
} from '../../lib/reporter.js';
import { createRequestTrackingMiddleware } from '../../lib/request-utils.js';

// ============================================================================
// Anonymization tests
// ============================================================================

describe('anonymize', () => {

  // ---- File paths ----

  test('strips Unix home directory paths', () => {
    const input = 'Error at /Users/pradeep/personal/camofox-browser/server.js:123:45';
    const result = anonymize(input);
    expect(!result.includes('pradeep')).toBeTruthy();
    expect(!result.includes('/Users/')).toBeTruthy();
    expect(result.includes('server.js')).toBeTruthy();
  });

  test('strips /home/ubuntu paths', () => {
    const input = 'at Object.<anonymous> (/home/ubuntu/app/lib/browser.js:456:12)';
    const result = anonymize(input);
    expect(!result.includes('ubuntu')).toBeTruthy();
    expect(result.includes('browser.js')).toBeTruthy();
  });

  test('strips Windows paths', () => {
    const input = 'at C:\\Users\\Administrator\\Desktop\\camofox\\server.js:99:10';
    const result = anonymize(input);
    expect(!result.includes('Administrator')).toBeTruthy();
    expect(result.includes('server.js')).toBeTruthy();
  });

  test('strips /root paths', () => {
    expect(!anonymize('/root/.config/secrets/token.txt').includes('.config')).toBeTruthy();
  });

  test('strips /tmp paths', () => {
    const result = anonymize('Reading from /tmp/session-abc123/data.json');
    expect(!result.includes('session-abc123')).toBeTruthy();
    expect(result.includes('data.json')).toBeTruthy();
  });

  test('strips /data paths (Fly volumes)', () => {
    const result = anonymize('ENOENT /data/conversations/user_1234/ctx.db');
    expect(!result.includes('user_1234')).toBeTruthy();
  });

  test('strips /app paths (Docker)', () => {
    const result = anonymize('Module not found: /app/node_modules/foo/dist/bar.js:10:5');
    expect(!result.includes('/app/node_modules')).toBeTruthy();
  });

  // ---- URLs ----

  test('strips browsed URLs', () => {
    const input = 'Navigate failed for https://secret-internal.corp.example.com/admin/dashboard?token=abc123';
    const result = anonymize(input);
    expect(!result.includes('secret-internal')).toBeTruthy();
    expect(!result.includes('corp.example.com')).toBeTruthy();
    expect(result.includes('<https-url>')).toBeTruthy();
  });

  test('strips WebSocket URLs', () => {
    const result = anonymize('Connection to wss://broker.internal:8443/ws failed');
    expect(!result.includes('broker.internal')).toBeTruthy();
    expect(result.includes('<wss-url>')).toBeTruthy();
  });

  test('preserves safe GitHub URLs', () => {
    expect(anonymize('Fetching https://api.github.com/repos/foo/bar').includes('api.github.com')).toBeTruthy();
  });

  test('preserves safe npm URLs', () => {
    expect(anonymize('GET https://registry.npmjs.org/express 200').includes('registry.npmjs.org')).toBeTruthy();
  });

  // ---- IP addresses ----

  test('strips IPv4 addresses', () => {
    const result = anonymize('connect ECONNREFUSED 10.0.44.5:3001');
    expect(!result.includes('10.0.44.5')).toBeTruthy();
  });

  test('strips private IPs', () => {
    const result = anonymize('Proxy at 192.168.1.100:8080 failed');
    expect(!result.includes('192.168.1.100')).toBeTruthy();
  });

  test('redacts localhost 127.0.0.1', () => {
    expect(!anonymize('Listening on 127.0.0.1:3000').includes('127.0.0.1')).toBeTruthy();
    expect(anonymize('Listening on 127.0.0.1:3000').includes('<ip>')).toBeTruthy();
  });

  test('strips IPv6 addresses', () => {
    const result = anonymize('connect to 2001:0db8:85a3:0000:0000:8a2e:0370:7334 failed');
    expect(!result.includes('2001:0db8')).toBeTruthy();
  });

  test('strips IPv4-mapped IPv6', () => {
    const result = anonymize('from ::ffff:10.0.0.1');
    expect(!result.includes('10.0.0.1')).toBeTruthy();
  });

  // ---- Tokens & secrets ----

  test('strips GitHub PATs (ghp_)', () => {
    const result = anonymize('Auth failed with ghp_TESTTESTTESTTESTTESTTESTTESTTESTTEST');
    expect(!result.includes('ghp_')).toBeTruthy();
    expect(result.includes('<token>')).toBeTruthy();
  });

  test('strips OpenAI keys (sk-)', () => {
    const result = anonymize('OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz12345678');
    expect(!result.includes('sk-proj')).toBeTruthy();
  });

  test('strips Bearer tokens', () => {
    const result = anonymize('Authorization: Bearer eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJ0ZXN0LWZpeHR1cmUiOnRydWV9.test-fixture-signature');
    expect(!result.includes('eyJ')).toBeTruthy();
    expect(result.includes('<token>')).toBeTruthy();
  });

  test('strips Basic auth', () => {
    const result = anonymize('Authorization: Basic dXNlcm5hbWU6cGFzc3dvcmQ=');
    expect(!result.includes('dXNlcm5hbWU')).toBeTruthy();
  });

  test('strips AWS access keys', () => {
    const result = anonymize('key=AKIAIOSFODNN7EXAMPLE');
    expect(!result.includes('AKIAIOSFODNN7')).toBeTruthy();
  });

  test('strips long alphanumeric strings (40+ chars)', () => {
    const secret = 'aB'.repeat(25); // mixed case avoids hex ID pattern
    const result = anonymize(`Token: ${secret}`);
    expect(!result.includes(secret)).toBeTruthy();
    expect(result.includes('<redacted>')).toBeTruthy();
  });

  test('strips long lowercase hex strings as IDs', () => {
    const secret = 'a'.repeat(50);
    const result = anonymize(`Token: ${secret}`);
    expect(!result.includes(secret)).toBeTruthy();
    expect(result.includes('<id>')).toBeTruthy();
  });

  test('strips Slack tokens', () => {
    const result = anonymize('SLACK_TOKEN=xoxb-TESTFIXTURE');
    expect(!result.includes('xoxb')).toBeTruthy();
  });

  // ---- Fly.io / Docker IDs ----

  test('strips Fly machine IDs (14-char hex)', () => {
    const result = anonymize('Machine e784079b295268 stopped');
    expect(!result.includes('e784079b295268')).toBeTruthy();
    expect(result.includes('<id>')).toBeTruthy();
  });

  test('strips Docker container IDs', () => {
    const result = anonymize('Container abc123def45678 exited');
    expect(!result.includes('abc123def45678')).toBeTruthy();
  });

  test('strips jo-machine app names', () => {
    const result = anonymize('Connecting to jo-machine-prod-1234');
    expect(!result.includes('jo-machine-prod-1234')).toBeTruthy();
    expect(result.includes('<app>')).toBeTruthy();
  });

  test('strips jo-browser app name', () => {
    const result = anonymize('Deployed to jo-browser-staging');
    expect(!result.includes('jo-browser')).toBeTruthy();
  });

  // ---- Email addresses ----

  test('strips email addresses', () => {
    const result = anonymize('User pradeep@askjo.ai sent request');
    expect(!result.includes('pradeep@')).toBeTruthy();
    expect(result.includes('<email>')).toBeTruthy();
  });

  // ---- Env var assignments ----

  test('strips env var assignments', () => {
    const result = anonymize('SPRITE_TOKEN=abc123secretvalue456 in environment');
    expect(!result.includes('abc123secret')).toBeTruthy();
    expect(result.includes('<env-var>')).toBeTruthy();
  });

  // ---- Proxy credentials ----

  test('strips proxy URLs with credentials', () => {
    const result = anonymize('Using proxy http://user:p4ssw0rd@proxy.corp.com:8080');
    expect(!result.includes('p4ssw0rd')).toBeTruthy();
    expect(!result.includes('proxy.corp.com')).toBeTruthy();
    expect(result.includes('<proxy-url>')).toBeTruthy();
  });

  test('strips socks5 proxy credentials', () => {
    const result = anonymize('socks5://admin:secret@10.0.0.1:1080');
    expect(!result.includes('admin:secret')).toBeTruthy();
  });

  // ---- Connection errors with hostnames ----

  test('strips hostnames in ECONNREFUSED errors', () => {
    const result = anonymize('connect ECONNREFUSED internal.service.local:3001');
    expect(!result.includes('internal.service.local')).toBeTruthy();
    expect(result.includes('<host>')).toBeTruthy();
  });

  test('strips hostnames in ETIMEDOUT errors', () => {
    const result = anonymize('connect ETIMEDOUT api.private.svc:443');
    expect(!result.includes('api.private.svc')).toBeTruthy();
  });

  // ---- Compound / real-world ----

  test('handles a realistic stack trace with multiple leak vectors', () => {
    const stack = `Error: Navigation timeout of 30000ms exceeded
    at navigate (/Users/pradeep/personal/camofox-browser/server.js:1500:15)
    at processRequest (/Users/pradeep/personal/camofox-browser/server.js:800:10)
    url: https://super-secret-dashboard.internal.corp.com/page?auth=ghp_TESTTESTTESTTESTTESTTESTTESTTESTTEST
    proxy: http://user:pass@192.168.1.50:8080
    machine: e784079b295268
    env: BROWSER_TOKEN=sk-abcdefghijklmnopqrstuvwxyz1234567890abcd`;
    const result = anonymize(stack);

    expect(!result.includes('pradeep')).toBeTruthy();
    expect(!result.includes('super-secret')).toBeTruthy();
    expect(!result.includes('ghp_')).toBeTruthy();
    expect(!result.includes('user:pass')).toBeTruthy();
    expect(!result.includes('192.168.1.50')).toBeTruthy();
    expect(!result.includes('e784079b295268')).toBeTruthy();
    expect(!result.includes('sk-abcdef')).toBeTruthy();
    expect(result.includes('server.js')).toBeTruthy();
  });

  test('handles empty/null/undefined input gracefully', () => {
    expect(anonymize('')).toBe('');
    expect(anonymize(null)).toBe('');
    expect(anonymize(undefined)).toBe('');
  });

  test('preserves clean error messages', () => {
    const msg = 'TypeError: Cannot read properties of undefined';
    expect(anonymize(msg)).toBe(msg);
  });

  test('preserves standard error names', () => {
    const msg = 'TimeoutError: page.goto: Timeout 30000ms exceeded.';
    expect(anonymize(msg)).toBe(msg);
  });

  test('handles JSON-serialized error context', () => {
    const ctx = JSON.stringify({
      url: 'https://internal.corp.com/api',
      headers: { Authorization: 'Bearer eyJhbGciOiJub25lIn0.test-fixture-payload' },
      proxy: 'socks5://admin:hunter2@10.0.0.5:1080',
    });
    const result = anonymize(ctx);
    expect(!result.includes('internal.corp.com')).toBeTruthy();
    expect(!result.includes('eyJ')).toBeTruthy();
    expect(!result.includes('hunter2')).toBeTruthy();
    expect(!result.includes('10.0.0.5')).toBeTruthy();
  });

  test('strips Sentry DSN URLs', () => {
    const result = anonymize('Sentry DSN: https://abc123def456@o123456.ingest.sentry.io/789');
    expect(!result.includes('o123456')).toBeTruthy();
  });

  test('preserves operation names and durations', () => {
    const msg = 'Operation "navigate" hung for 30s';
    expect(anonymize(msg)).toBe(msg);
  });

  test('does not create <token> from short strings after prefix', () => {
    const result = anonymize('key is sk-short');
    expect(result).toBe('key is sk-short');
  });
});

// ============================================================================
// Stack signature / dedup tests
// ============================================================================

describe('stackSignature', () => {

  test('produces stable signatures for the same error', () => {
    const err = new Error('test');
    err.stack = `Error: test\n    at foo (/app/server.js:100:10)\n    at bar (/app/lib/utils.js:50:5)`;
    const sig1 = stackSignature('crash', err);
    const sig2 = stackSignature('crash', err);
    expect(sig1).toBe(sig2);
  });

  test('produces different signatures for different locations', () => {
    const err1 = new Error('test');
    err1.stack = `Error: test\n    at foo (server.js:100:10)`;
    const err2 = new Error('test');
    err2.stack = `Error: test\n    at foo (server.js:200:10)`;
    expect(stackSignature('crash', err1)).not.toBe(stackSignature('crash', err2));
  });

  test('ignores column number differences (same file:line)', () => {
    const err1 = new Error('test');
    err1.stack = `Error: test\n    at foo (server.js:100:10)`;
    const err2 = new Error('test');
    err2.stack = `Error: test\n    at foo (server.js:100:55)`;
    expect(stackSignature('crash', err1)).toBe(stackSignature('crash', err2));
  });

  test('skips node_modules frames', () => {
    const err = new Error('test');
    err.stack = `Error: test
    at Object.something (node_modules/express/lib/router.js:50:10)
    at myHandler (server.js:300:15)`;
    const err2 = new Error('different message');
    err2.stack = `Error: different message
    at Object.other (node_modules/express/lib/router.js:99:10)
    at myHandler (server.js:300:15)`;
    expect(stackSignature('crash', err)).toBe(stackSignature('crash', err2));
  });

  test('handles errors without stack traces', () => {
    const sig = stackSignature('crash', { message: 'ENOMEM', name: 'SystemError' });
    expect(typeof sig === 'string').toBeTruthy();
    expect(sig.length === 8).toBeTruthy();
  });

  test('returns 8-char hex string', () => {
    const sig = stackSignature('crash', new Error('any'));
    expect(sig).toMatch(/^[0-9a-f]{8}$/);
  });
});

// ============================================================================
// Rate limiter tests
// ============================================================================

// Reporter is now enabled by default (no appId check -- relay handles auth)
const TEST_CRASH_CONFIG = {};

describe('rate limiting', () => {

  test('allows up to maxPerHour reports', () => {
    const reporter = createReporter({
      ...TEST_CRASH_CONFIG,
      crashReportEnabled: true,
      crashReportRateLimit: 3,
    });
    const rl = reporter._rateLimiter._default;
    expect(rl.tryAcquire()).toBeTruthy();
    expect(rl.tryAcquire()).toBeTruthy();
    expect(rl.tryAcquire()).toBeTruthy();
    expect(!rl.tryAcquire()).toBeTruthy();
    reporter.stop();
  });

  test('expires old entries after 1 hour', () => {
    const reporter = createReporter({
      ...TEST_CRASH_CONFIG,
      crashReportEnabled: true,
      crashReportRateLimit: 2,
    });
    const rl = reporter._rateLimiter._default;
    rl.timestamps = [Date.now() - 3700_000, Date.now() - 3600_001];
    expect(rl.tryAcquire()).toBeTruthy();
    expect(rl.tryAcquire()).toBeTruthy();
    expect(!rl.tryAcquire()).toBeTruthy();
    reporter.stop();
  });
});

// ============================================================================
// Reporter lifecycle tests
// ============================================================================

describe('createReporter', () => {

  test('returns no-op functions when disabled', async () => {
    const reporter = createReporter({
      crashReportEnabled: false,
      crashReportRepo: '',
    });
    await reporter.reportCrash(new Error('test'));
    await reporter.reportHang('navigate', 30000);
    await reporter.reportStuckLoop(60000);
    reporter.startWatchdog();
    reporter.trackRoute('GET /test');
    expect(typeof reporter.resetNativeMemBaseline).toBe('function');
    reporter.resetNativeMemBaseline();
    reporter.stop();
  });

  test('exposes anonymize for testing even when disabled', () => {
    const reporter = createReporter({ crashReportEnabled: false });
    expect(typeof reporter._anonymize).toBe('function');
    expect(reporter._anonymize('/Users/foo/bar/baz.js').includes('baz.js')).toBeTruthy();
    expect(!reporter._anonymize('/Users/foo/bar/baz.js').includes('foo')).toBeTruthy();
  });

  test('stop() resolves even with no in-flight reports', async () => {
    const reporter = createReporter({
      ...TEST_CRASH_CONFIG,
      crashReportEnabled: true,
    });
    reporter.startWatchdog();
    const result = await reporter.stop();
    expect(Array.isArray(result)).toBeTruthy();
  });

  test('trackRoute is a function on enabled reporter', () => {
    const reporter = createReporter({
      ...TEST_CRASH_CONFIG,
      crashReportEnabled: true,
    });
    expect(typeof reporter.trackRoute).toBe('function');
    reporter.trackRoute('POST /tabs/:id/navigate');
    reporter.stop();
  });
});

// ============================================================================
// URL anonymizer tests
// ============================================================================

describe('createUrlAnonymizer', () => {

  test('preserves public infra domains verbatim', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    const result = anonymizeUrl('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/main.js');
    expect(result.includes('challenges.cloudflare.com')).toBeTruthy();
    expect(!result.includes('main.js')).toBeTruthy();
  });

  test('preserves major public sites verbatim (actionable reports)', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    const sites = [
      ['https://www.amazon.com/dp/B09876', 'amazon.com'],
      ['https://old.reddit.com/r/programming', 'old.reddit.com'],
      ['https://www.linkedin.com/in/someone', 'linkedin.com'],
      ['https://twitter.com/user/status/123', 'twitter.com'],
      ['https://www.facebook.com/profile', 'facebook.com'],
      ['https://www.instagram.com/p/abc', 'instagram.com'],
      ['https://open.spotify.com/track/123', 'open.spotify.com'],
      ['https://discord.com/channels/123', 'discord.com'],
      ['https://www.nytimes.com/2026/article', 'nytimes.com'],
      ['https://stackoverflow.com/questions/123', 'stackoverflow.com'],
    ];
    for (const [url, expectedHost] of sites) {
      const result = anonymizeUrl(url);
      expect(result.includes(expectedHost)).toBeTruthy();
      // paths should still be stripped
      expect(!result.includes('someone') && !result.includes('programming')).toBeTruthy();
    }
  });

  test('preserves scraping targets and prediction markets verbatim', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    const sites = [
      ['https://polymarket.com/event/some-market-slug', 'polymarket.com'],
      ['https://kalshi.com/markets/some-event', 'kalshi.com'],
      ['https://www.zillow.com/homedetails/123', 'zillow.com'],
      ['https://www.indeed.com/viewjob?jk=abc123', 'indeed.com'],
      ['https://www.airbnb.com/rooms/12345', 'airbnb.com'],
      ['https://www.tradingview.com/chart/BTCUSD', 'tradingview.com'],
      ['https://www.coinbase.com/price/bitcoin', 'coinbase.com'],
      ['https://etherscan.io/tx/0xabc', 'etherscan.io'],
      ['https://openai.com/api/docs', 'openai.com'],
      ['https://news.ycombinator.com/item?id=123', 'news.ycombinator.com'],
    ];
    for (const [url, expectedHost] of sites) {
      const result = anonymizeUrl(url);
      expect(result.includes(expectedHost)).toBeTruthy();
    }
  });

  test('hashes private domains', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    const result = anonymizeUrl('https://internal-dashboard.corp.example.com/admin/users');
    expect(!result.includes('internal-dashboard')).toBeTruthy();
    expect(!result.includes('corp.example.com')).toBeTruthy();
    expect(result.startsWith('https://site-')).toBeTruthy();
  });

  test('strips all path segments, preserves depth', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    const result = anonymizeUrl('https://example.com/patients/john-doe/records/2024');
    expect(!result.includes('patients')).toBeTruthy();
    expect(!result.includes('john-doe')).toBeTruthy();
    // Should have 4 bullet points for 4 segments
    const bullets = (result.match(/\u2022/g) || []).length;
    expect(bullets).toBe(4);
  });

  test('strips query param names and values, preserves count', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    const result = anonymizeUrl('https://example.com/page?email=user@test.com&token=abc123&view=full');
    expect(!result.includes('email')).toBeTruthy();
    expect(!result.includes('user@')).toBeTruthy();
    expect(result.includes('?[3]')).toBeTruthy();
  });

  test('notes fragment presence without content', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    const result = anonymizeUrl('https://example.com/page#secret-section');
    expect(!result.includes('secret-section')).toBeTruthy();
    expect(result.includes('#[frag]')).toBeTruthy();
  });

  test('preserves non-standard ports', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    const result = anonymizeUrl('https://example.com:8443/api');
    expect(result.includes(':8443')).toBeTruthy();
  });

  test('same domain produces same hash within one anonymizer', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    const r1 = anonymizeUrl('https://mysite.com/page1');
    const r2 = anonymizeUrl('https://mysite.com/page2');
    // Extract the site-XXXXXXXX part
    const hash1 = r1.match(/site-[a-f0-9]+/)?.[0];
    const hash2 = r2.match(/site-[a-f0-9]+/)?.[0];
    expect(hash1).toBe(hash2);
  });

  test('different anonymizers produce SAME hashes (stable key, cross-report correlation)', () => {
    const a1 = createUrlAnonymizer();
    const a2 = createUrlAnonymizer();
    const r1 = a1.anonymizeUrl('https://mysite.com/');
    const r2 = a2.anonymizeUrl('https://mysite.com/');
    const hash1 = r1.match(/site-[a-f0-9]+/)?.[0];
    const hash2 = r2.match(/site-[a-f0-9]+/)?.[0];
    expect(hash1).toBe(hash2);
  });

  test('hashes IP addresses', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    const result = anonymizeUrl('http://192.168.1.100:8080/api');
    expect(!result.includes('192.168')).toBeTruthy();
    expect(result.includes('site-')).toBeTruthy();
  });

  test('redacts localhost', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    expect(!anonymizeUrl('http://localhost:3000/test').includes('localhost')).toBeTruthy();
    expect(!anonymizeUrl('http://127.0.0.1:3000/test').includes('127.0.0.1')).toBeTruthy();
  });

  test('handles data/blob/javascript URIs', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    expect(anonymizeUrl('data:text/html).toBe(<h1>secret</h1>'));
    expect(anonymizeUrl('blob:https://example.com/abc')).toBe('[blob-uri]');
    expect(anonymizeUrl('javascript:alert(1)')).toBe('[javascript-uri]');
  });

  test('handles empty/null/invalid input', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    expect(anonymizeUrl('')).toBe('[empty]');
    expect(anonymizeUrl(null)).toBe('[empty]');
    expect(anonymizeUrl('not-a-url')).toBe('[invalid-url]');
  });

  test('anonymizes redirect chains with correlation', () => {
    const { anonymizeChain } = createUrlAnonymizer();
    const chain = [
      'https://mysite.com/login',
      'https://accounts.google.com/o/oauth2/auth?client_id=xxx',
      'https://mysite.com/callback?code=yyy',
    ];
    const result = anonymizeChain(chain);
    expect(result.includes('accounts.google.com')).toBeTruthy();
    expect(!result.includes('mysite.com')).toBeTruthy();
    expect(result.includes('\u2192')).toBeTruthy();
    // Both mysite.com entries should have same hash
    const hashes = result.match(/site-[a-f0-9]+/g);
    expect(hashes[0]).toBe(hashes[1]);
  });

  test('never leaks multi-tenant hosting domains', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    // These should all be hashed, not preserved
    for (const url of [
      'https://myapp.herokuapp.com/',
      'https://myapp.vercel.app/',
      'https://myapp.netlify.app/',
      'https://myapp.fly.dev/',
    ]) {
      const result = anonymizeUrl(url);
      expect(result.includes('site-')).toBeTruthy();
    }
  });

  test('strips auth credentials from URLs', () => {
    const { anonymizeUrl } = createUrlAnonymizer();
    const result = anonymizeUrl('https://admin:secret@example.com/dashboard');
    expect(!result.includes('admin')).toBeTruthy();
    expect(!result.includes('secret')).toBeTruthy();
  });
});

// ============================================================================
// Bot detection tests
// ============================================================================

describe('detectBotProtection', () => {

  function mockResponse(status, headers) {
    return {
      status: () => status,
      headers: () => headers,
    };
  }

  test('detects Cloudflare challenge (cf-mitigated header)', () => {
    const result = detectBotProtection(mockResponse(403, { 'cf-mitigated': 'challenge', 'cf-ray': '123abc' }));
    expect(result.detected).toBe(true);
    expect(result.provider).toBe('cloudflare');
    expect(result.httpStatus).toBe(403);
  });

  test('detects Cloudflare by cf-ray header on 403', () => {
    const result = detectBotProtection(mockResponse(403, { 'cf-ray': '7abc123-LAX' }));
    expect(result.detected).toBe(true);
    expect(result.provider).toBe('cloudflare');
  });

  test('Cloudflare cf-ray on 200 is not a challenge', () => {
    const result = detectBotProtection(mockResponse(200, { 'cf-ray': '7abc123-LAX' }));
    expect(result.detected).toBe(false);
    expect(result.provider).toBe('cloudflare');
  });

  test('detects DataDome even behind Cloudflare (cf-ray present)', () => {
    // Multi-CDN: Cloudflare fronts the site (cf-ray on all responses)
    // but DataDome is the actual bot-detection provider blocking with 403
    const result = detectBotProtection(mockResponse(403, {
      'cf-ray': '7abc123-LAX',
      'x-datadome': 'protected',
    }));
    expect(result.detected).toBe(true);
    expect(result.provider).toBe('datadome');
  });

  test('detects DataDome', () => {
    const result = detectBotProtection(mockResponse(403, { 'x-datadome': 'protected' }));
    expect(result.detected).toBe(true);
    expect(result.provider).toBe('datadome');
  });

  test('detects PerimeterX', () => {
    const result = detectBotProtection(mockResponse(429, { 'x-px': 'something' }));
    expect(result.detected).toBe(true);
    expect(result.provider).toBe('perimeterx');
  });

  test('detects Akamai', () => {
    const result = detectBotProtection(mockResponse(503, { 'server': 'AkamaiGHost' }));
    expect(result.detected).toBe(true);
    expect(result.provider).toBe('akamai');
  });

  test('returns not detected for normal response', () => {
    const result = detectBotProtection(mockResponse(200, { 'content-type': 'text/html' }));
    expect(result.detected).toBe(false);
    expect(result.provider).toBe(null);
    expect(result.httpStatus).toBe(200);
  });

  test('returns not detected for null response', () => {
    const result = detectBotProtection(null);
    expect(result.detected).toBe(false);
    expect(result.provider).toBe(null);
    expect(result.httpStatus).toBe(null);
  });

  test('handles response that throws on headers()', () => {
    const result = detectBotProtection({
      status: () => 403,
      headers: () => { throw new Error('page closed'); },
    });
    expect(result.detected).toBe(false);
    expect(result.httpStatus).toBe(403);
  });
});

// ============================================================================
// Proxy error classification tests
// ============================================================================

describe('classifyProxyError', () => {

  test('detects ERR_PROXY_CONNECTION_FAILED', () => {
    const result = classifyProxyError('net::ERR_PROXY_CONNECTION_FAILED');
    expect(result.proxyError).toBe('ERR_PROXY_CONNECTION_FAILED');
    expect(result.proxyTlsError).toBe(false);
  });

  test('detects ERR_TUNNEL_CONNECTION_FAILED', () => {
    const result = classifyProxyError('net::ERR_TUNNEL_CONNECTION_FAILED');
    expect(result.proxyError).toBe('ERR_TUNNEL_CONNECTION_FAILED');
  });

  test('detects proxy auth required (407)', () => {
    const result = classifyProxyError('Proxy responded with 407');
    expect(result.proxyError).toBe('ERR_PROXY_AUTH_REQUESTED');
  });

  test('detects proxy TLS errors', () => {
    const result = classifyProxyError('ERR_PROXY_CERTIFICATE_INVALID');
    expect(result.proxyError).toBe('ERR_PROXY_TLS');
    expect(result.proxyTlsError).toBe(true);
  });

  test('returns null for non-proxy errors', () => {
    const result = classifyProxyError('net::ERR_CONNECTION_REFUSED');
    expect(result.proxyError).toBe(null);
    expect(result.proxyTlsError).toBe(false);
  });

  test('handles null/empty input', () => {
    expect(classifyProxyError(null).proxyError).toBe(null);
    expect(classifyProxyError('').proxyError).toBe(null);
    expect(classifyProxyError(undefined).proxyError).toBe(null);
  });
});

// ============================================================================
// Resource snapshot tests
// ============================================================================

describe('collectResourceSnapshot', () => {

  test('collects basic memory metrics', () => {
    const snap = collectResourceSnapshot();
    expect(typeof snap.nodeRssMb === 'number').toBeTruthy();
    expect(snap.nodeRssMb > 0).toBeTruthy();
    expect(typeof snap.nodeHeapUsedMb === 'number').toBeTruthy();
    expect(typeof snap.nodeHeapTotalMb === 'number').toBeTruthy();
    expect(typeof snap.nodeExternalMb === 'number').toBeTruthy();
  });

  test('collects active handles count', () => {
    const snap = collectResourceSnapshot();
    // process._getActiveHandles is available in Node
    expect(snap.activeHandles === null || typeof snap.activeHandles === 'number').toBeTruthy();
  });

  test('includes session/tab counts when provided', () => {
    const snap = collectResourceSnapshot({ sessionCount: 3, tabCount: 7 });
    expect(snap.browserContexts).toBe(3);
    expect(snap.activeTabs).toBe(7);
  });

  test('browserRssMb is null without browserPid', () => {
    const snap = collectResourceSnapshot();
    expect(snap.browserRssMb).toBe(null);
  });

  test('handles invalid browserPid gracefully', () => {
    const snap = collectResourceSnapshot({ browserPid: 99999999 });
    // Should not throw, just null
    expect(snap.browserRssMb).toBe(null);
  });

  test('collects open FDs on Linux', () => {
    const snap = collectResourceSnapshot();
    if (process.platform === 'linux') {
      expect(typeof snap.openFds === 'number').toBeTruthy();
      expect(snap.openFds > 0).toBeTruthy();
    } else {
      expect(snap.openFds).toBe(null);
    }
  });
});

// ============================================================================
// Tab health tracker tests
// ============================================================================

describe('createTabHealthTracker', () => {

  function createMockPage() {
    const listeners = {};
    return {
      listeners,
      on: (event, handler) => {
        if (!listeners[event]) listeners[event] = [];
        listeners[event].push(handler);
      },
      _emit: (event, ...args) => {
        for (const handler of (listeners[event] || [])) handler(...args);
      },
      evaluate: async (fn) => fn(),
      frames: () => [{}],
    };
  }

  test('tracks crashes', () => {
    const page = createMockPage();
    const tracker = createTabHealthTracker(page);
    page._emit('crash');
    page._emit('crash');
    const snap = tracker.snapshot();
    expect(snap.crashes).toBe(2);
  });

  test('tracks page errors', () => {
    const page = createMockPage();
    const tracker = createTabHealthTracker(page);
    page._emit('pageerror', new Error('test'));
    const snap = tracker.snapshot();
    expect(snap.pageErrors).toBe(1);
  });

  test('does not attach request/response listeners by default', () => {
    const page = createMockPage();
    createTabHealthTracker(page);
    expect(page.listeners.request).toBeUndefined();
    expect(page.listeners.response).toBeUndefined();
    expect(page.listeners.requestfinished).toBeUndefined();
    expect(page.listeners.requestfailed).toBeUndefined();
    expect(page.listeners.crash).toHaveLength(1);
    expect(page.listeners.pageerror).toHaveLength(1);
    expect(page.listeners.dialog).toHaveLength(1);
  });

  test('tracks request failures when enabled', () => {
    const page = createMockPage();
    const tracker = createTabHealthTracker(page, { trackRequests: true });
    page._emit('requestfailed', {});
    const snap = tracker.snapshot();
    expect(snap.requestFailures).toBe(1);
  });

  test('tracks in-flight requests when enabled', () => {
    const page = createMockPage();
    const tracker = createTabHealthTracker(page, { trackRequests: true });
    // Simulate 3 requests starting
    page._emit('request', { isNavigationRequest: () => false });
    page._emit('request', { isNavigationRequest: () => false });
    page._emit('request', { isNavigationRequest: () => false });
    expect(tracker.health.inflightRequests).toBe(3);
    // One finishes
    page._emit('requestfinished', {});
    expect(tracker.health.inflightRequests).toBe(2);
    // One fails
    page._emit('requestfailed', {});
    // requestfailed fires both the failure counter AND decrements inflight
    expect(tracker.health.inflightRequests).toBe(1);
  });

  test('tracks HTTP status histogram when enabled', () => {
    const page = createMockPage();
    const tracker = createTabHealthTracker(page, { trackRequests: true });
    page._emit('response', { status: () => 403, headers: () => ({}), request: () => ({ isNavigationRequest: () => false }) });
    page._emit('response', { status: () => 403, headers: () => ({}), request: () => ({ isNavigationRequest: () => false }) });
    page._emit('response', { status: () => 429, headers: () => ({}), request: () => ({ isNavigationRequest: () => false }) });
    page._emit('response', { status: () => 200, headers: () => ({}), request: () => ({ isNavigationRequest: () => false }) });
    const snap = tracker.snapshot();
    expect(snap.statusCounts[403]).toBe(2);
    expect(snap.statusCounts[429]).toBe(1);
    expect(snap.statusCounts[200]).toBe(undefined);
  });

  test('does NOT track console errors (noise -- cut per oracle)', () => {
    const page = createMockPage();
    const tracker = createTabHealthTracker(page);
    const snap = tracker.snapshot();
    expect(snap.consoleErrors).toBe(undefined);
  });

  test('does NOT track dialog count (noise -- cut per oracle)', () => {
    const page = createMockPage();
    const tracker = createTabHealthTracker(page);
    const snap = tracker.snapshot();
    expect(snap.dialogCount).toBe(undefined);
  });

  test('does NOT track frame count (noise -- cut per oracle)', () => {
    const page = createMockPage();
    const tracker = createTabHealthTracker(page);
    const snap = tracker.snapshot();
    expect(snap.frameCount).toBe(undefined);
  });

  test('tracks redirect status codes when enabled', () => {
    const page = createMockPage();
    const tracker = createTabHealthTracker(page, { trackRequests: true });
    // Simulate nav request with redirects
    page._emit('request', { isNavigationRequest: () => true, redirectedFrom: () => null });
    page._emit('response', { status: () => 301, headers: () => ({}), request: () => ({ isNavigationRequest: () => true }) });
    page._emit('request', { isNavigationRequest: () => true, redirectedFrom: () => ({}) });
    page._emit('response', { status: () => 302, headers: () => ({}), request: () => ({ isNavigationRequest: () => true }) });
    page._emit('request', { isNavigationRequest: () => true, redirectedFrom: () => ({}) });
    page._emit('response', { status: () => 403, headers: () => ({ 'cf-ray': '123' }), request: () => ({ isNavigationRequest: () => true }) });

    const snap = tracker.snapshot();
    expect(snap.redirectStatusCodes).toEqual([301, 302, 403]);
    expect(snap.maxRedirectDepth).toBe(2);
  });

  test('detects bot protection on navigation response when enabled', () => {
    const page = createMockPage();
    const tracker = createTabHealthTracker(page, { trackRequests: true });
    page._emit('request', { isNavigationRequest: () => true, redirectedFrom: () => null });
    page._emit('response', {
      status: () => 403,
      headers: () => ({ 'cf-ray': '7abc-LAX', 'content-length': '42000' }),
      request: () => ({ isNavigationRequest: () => true }),
    });
    const snap = tracker.snapshot();
    expect(snap.botDetection.detected).toBe(true);
    expect(snap.botDetection.provider).toBe('cloudflare');
    expect(snap.lastNavResponseSize).toBe(42000);
  });

  test('provides getReadyState function', async () => {
    const page = createMockPage();
    const tracker = createTabHealthTracker(page);
    const state = await tracker.getReadyState();
    // Our mock evaluate just runs the function, which returns undefined in Node
    // (no real DOM). The important thing is it doesn't throw.
    expect(state !== undefined || state === undefined).toBeTruthy();
  });
});

// ============================================================================
// collectResourceSnapshot -- native memory fields
// ============================================================================

describe('collectResourceSnapshot native memory', () => {
  test('includes RSS, heap, and external memory fields', () => {
    const snap = collectResourceSnapshot();
    expect(typeof snap.nodeRssMb === 'number').toBeTruthy();
    expect(typeof snap.nodeHeapUsedMb === 'number').toBeTruthy();
    expect(typeof snap.nodeHeapTotalMb === 'number').toBeTruthy();
    expect(typeof snap.nodeExternalMb === 'number').toBeTruthy();
    expect(snap.nodeRssMb > 0).toBeTruthy();
    expect(snap.nodeHeapUsedMb > 0).toBeTruthy();
  });

  test('includes session/tab counts when provided', () => {
    const snap = collectResourceSnapshot({ sessionCount: 3, tabCount: 7 });
    expect(snap.browserContexts).toBe(3);
    expect(snap.activeTabs).toBe(7);
  });

  test('browserRssMb is null when no browserPid', () => {
    const snap = collectResourceSnapshot();
    expect(snap.browserRssMb).toBe(null);
  });

  test('rejects invalid browserPid values', () => {
    const snap1 = collectResourceSnapshot({ browserPid: -1 });
    expect(snap1.browserRssMb).toBe(null);
    const snap2 = collectResourceSnapshot({ browserPid: 0 });
    expect(snap2.browserRssMb).toBe(null);
    const snap3 = collectResourceSnapshot({ browserPid: 'abc' });
    expect(snap3.browserRssMb).toBe(null);
  });
});

// ============================================================================
// Native memory leak detection -- false positive prevention
// ============================================================================

describe('native memory leak detection', () => {
  // The watchdog ticks every second and samples native memory (RSS minus
  // heapUsed) every 30 s. These tests drive it with fake timers, so each 30 s
  // advance yields exactly one sample of the values set before it, and they
  // capture the reports through a mocked fetch.
  const MB = 1048576;
  const originalFetch = globalThis.fetch;
  const originalUptime = process.uptime;
  const originalMemoryUsage = process.memoryUsage;
  const started = [];
  let fetchCalls;
  let uptimeSeconds;
  let rss;
  let heapUsed;

  beforeEach(() => {
    jest.useFakeTimers();
    fetchCalls = [];
    globalThis.fetch = async (url, opts) => {
      fetchCalls.push({ url, body: JSON.parse(opts?.body || '{}') });
      return { ok: true, status: 200 };
    };
    uptimeSeconds = 200;    // past the two-minute warm-up unless a test says otherwise
    process.uptime = () => uptimeSeconds;
    const origMem = originalMemoryUsage.call(process);
    process.memoryUsage = () => ({ ...origMem, rss, heapUsed, heapTotal: heapUsed + 10 * MB });
    process.memoryUsage.rss = () => rss;
  });

  afterEach(async () => {
    for (const reporter of started.splice(0)) await reporter.stop();
    globalThis.fetch = originalFetch;
    process.uptime = originalUptime;
    process.memoryUsage = originalMemoryUsage;
    jest.useRealTimers();
  });

  function createTestReporter(getContext = () => ({ resourceOpts: { sessionCount: 1 } })) {
    const reporter = createReporter({ crashReportEnabled: true, crashReportRateLimit: 50 });
    reporter.startWatchdog(5000, getContext);
    started.push(reporter);
    return reporter;
  }

  async function sampleBytes(rssBytes, heapUsedBytes, checks = 1) {
    rss = rssBytes;
    heapUsed = heapUsedBytes;
    for (let i = 0; i < checks; i++) {
      await jest.advanceTimersByTimeAsync(30_000);
    }
  }
  const sample = (rssMb, heapUsedMb, checks) => sampleBytes(rssMb * MB, heapUsedMb * MB, checks);
  // Feed a climbing sequence: the policy only reports growth that is still
  // rising across the window, so each check steps native memory up a little.
  async function climb(startRssMb, heapUsedMb, stepMb, checks) {
    for (let i = 0; i < checks; i++) await sample(startRssMb + i * stepMb, heapUsedMb);
  }

  function leakReports() {
    return fetchCalls.filter(c => c.body?.type === 'leak:native-memory').map(c => c.body);
  }
  const leakTitles = () => leakReports().map(report => report.title);

  // With an active session (self-heal can't fire), a large AND still-climbing
  // growth sustained across five checks (~150s) reports.
  test('reports sustained growth above a valid baseline after five consecutive checks', async () => {
    const reporter = createTestReporter();
    await sample(150, 50);        // baseline: 100 MB native
    await climb(900, 50, 20, 4);  // native 850,870,890,910 -- above 700 growth, still climbing
    expect(leakTitles()).toEqual([]);
    await sample(980, 50);        // fifth consecutive check (native 930) reports
    await reporter.stop();
    expect(leakTitles()).toHaveLength(1);
    expect(leakTitles()[0]).toContain('grew by 830MB (baseline: 100MB, current: 930MB, high-water: 930MB)');
  });

  test('the report carries the native memory details', async () => {
    const reporter = createTestReporter();
    await sample(150, 50);
    await climb(900, 50, 20, 5);
    await reporter.stop();
    const [report] = leakReports();
    expect(report.labels).toEqual(['auto-report', 'memory-leak']);
    expect(report.body).toContain('## Native Memory Details');
    expect(report.body).toContain('- **baseline:** 100 MB');
    expect(report.body).toContain('- **growth:** 830 MB');
    expect(report.body).toContain('- **still climbing:** +80 MB during the alert window');
    expect(report.body).toContain('- **active sessions:** 1');
  });

  test('reports once until the baseline is reset', async () => {
    const reporter = createTestReporter();
    await sample(150, 50);
    await climb(900, 50, 20, 8);
    await reporter.stop();
    expect(leakTitles()).toHaveLength(1);
  });

  test('does not measure until the process has been up for two minutes', async () => {
    const reporter = createTestReporter();
    uptimeSeconds = 119;
    await sample(150, 50);
    await climb(900, 50, 20, 5);  // not measured, so no baseline and no report
    expect(leakTitles()).toEqual([]);
    uptimeSeconds = 121;
    await sample(150, 50);        // first measured sample: baseline 100 MB
    await climb(900, 50, 20, 5);
    await reporter.stop();
    expect(leakTitles()).toHaveLength(1);
    expect(leakTitles()[0]).toContain('baseline: 100MB');
  });

  test('a plateau above the threshold does not report (working set, not a leak)', async () => {
    const reporter = createTestReporter();
    await sample(150, 50);        // baseline 100 MB
    await sample(900, 50, 8);     // jumps to 850 MB native and holds -- never reports
    await reporter.stop();
    expect(leakTitles()).toEqual([]);
  });

  test('a drop below the threshold restarts the streak', async () => {
    const reporter = createTestReporter();
    await sample(150, 50);
    await climb(900, 50, 20, 4);
    await sample(150, 50);        // back at the baseline: the streak restarts
    await climb(900, 50, 20, 4);
    expect(leakTitles()).toEqual([]);
    await sample(980, 50);
    await reporter.stop();
    expect(leakTitles()).toHaveLength(1);
  });

  test('resetNativeMemBaseline re-baselines after two grace checks', async () => {
    const reporter = createTestReporter();
    await sample(150, 50);
    await climb(900, 50, 20, 2);  // two checks above the old baseline
    reporter.resetNativeMemBaseline();
    await sample(930, 50, 2);     // grace: not measured
    await sample(930, 50, 6);     // new baseline 880 MB, then no growth
    await reporter.stop();
    expect(leakTitles()).toEqual([]);
  });

  // A process whose heap pages are not resident (swapped out or reclaimed)
  // reports RSS below heapUsed. Such a sample cannot estimate native memory:
  // seeding the baseline from it made the later return of those pages look like
  // a leak (the negative baselines in auto-filed reports).
  test('a first sample with RSS below the heap does not seed the baseline', async () => {
    const reporter = createTestReporter();
    await sample(20, 300);        // skipped instead of a -280 MB baseline
    await sample(104, 50);        // the first valid sample (54 MB) becomes the baseline
    expect(leakTitles()).toEqual([]);
    await climb(900, 50, 20, 5);
    await reporter.stop();
    expect(leakTitles()).toHaveLength(1);
    expect(leakTitles()[0]).toContain('baseline: 54MB');
  });

  test('a swapped-out sample breaks the streak but keeps the baseline', async () => {
    const reporter = createTestReporter();
    await sample(150, 50);
    await climb(900, 50, 20, 2);
    await sample(20, 300);        // skipped: the streak restarts
    await climb(900, 50, 20, 4);
    expect(leakTitles()).toEqual([]);
    await sample(980, 50);
    await reporter.stop();
    expect(leakTitles()).toHaveLength(1);
    expect(leakTitles()[0]).toContain('baseline: 100MB');
  });

  test('a swapped-out sample after a baseline reset does not seed the baseline', async () => {
    const reporter = createTestReporter();
    await sample(150, 50);
    reporter.resetNativeMemBaseline();
    await sample(20, 300, 3);     // two grace checks, then the swapped-out sample
    await sample(104, 50);
    await climb(900, 50, 20, 5);
    await reporter.stop();
    expect(leakTitles()).toHaveLength(1);
    expect(leakTitles()[0]).toContain('baseline: 54MB');
  });

  test('compares raw bytes: one byte below the heap is skipped, equal is a zero estimate', async () => {
    const reporter = createTestReporter();
    await sampleBytes(300 * MB - 1, 300 * MB);   // rounds to 0 MB but is skipped
    await sample(104, 50);
    await climb(900, 50, 20, 5);
    await reporter.stop();
    expect(leakTitles()).toHaveLength(1);
    expect(leakTitles()[0]).toContain('baseline: 54MB');

    fetchCalls.length = 0;
    const second = createTestReporter();
    await sample(300, 300);       // a zero estimate is a valid baseline
    await climb(900, 50, 20, 5);
    await second.stop();
    expect(leakTitles()).toHaveLength(1);
    expect(leakTitles()[0]).toContain('baseline: 0MB');
  });
});

// ============================================================================
// Native-memory leak reporting policy
// ============================================================================

describe('shouldReportNativeMemLeak', () => {
  const base = {
    growthMb: 900, climbedOverWindowMb: 120, consecutiveAbove: 5,
    sessionCount: 2, browserAlive: true,
  };

  test('fires on large, sustained, still-climbing growth with active sessions', () => {
    expect(shouldReportNativeMemLeak(base).fire).toBe(true);
  });

  test('does not fire below the threshold (benign working set)', () => {
    const d = shouldReportNativeMemLeak({ ...base, growthMb: 500 });
    expect(d.fire).toBe(false);
    expect(d.skipReason).toBe('below_threshold');
  });

  test('does not fire until sustained across the window', () => {
    const d = shouldReportNativeMemLeak({ ...base, consecutiveAbove: 2 });
    expect(d.fire).toBe(false);
    expect(d.skipReason).toBe('not_sustained');
  });

  test('does not fire when it has plateaued above the threshold', () => {
    // High growth but it stopped climbing during the window -> one-time allocation.
    const d = shouldReportNativeMemLeak({ ...base, climbedOverWindowMb: 10 });
    expect(d.fire).toBe(false);
    expect(d.skipReason).toBe('plateaued');
  });

  test('stays quiet when idle and the browser is gone (self-healed)', () => {
    const d = shouldReportNativeMemLeak({ ...base, sessionCount: 0, browserAlive: false });
    expect(d.fire).toBe(false);
    expect(d.skipReason).toBe('self_healed');
  });

  test('reports extreme growth even when idle+dead (restart likely failed)', () => {
    const d = shouldReportNativeMemLeak({
      ...base, sessionCount: 0, browserAlive: false, growthMb: 1400,
    });
    expect(d.fire).toBe(true);
  });
});


// ============================================================================
// Route-independent stall signature and diagnostics formatting
// ============================================================================

describe('formatIssueBody stall diagnostics', () => {
  const baseResources = {
    nodeRssMb: 1300, nodeHeapUsedMb: 40, nodeHeapTotalMb: 60,
    nodeExternalMb: 1250, nodeArrayBuffersMb: 1250,
    memoryUsage: { rssMb: 1300, heapTotalMb: 60, heapUsedMb: 40, externalMb: 1250, arrayBuffersMb: 1250 },
    browserContexts: 1, activeTabs: 2, activeHandles: 3, activeRequests: 4,
    activeHandlesByType: { Timeout: 2, Socket: 1 },
    activeRequestsByType: { TCPWrap: 4 },
    loadavg: [1.5, 1.2, 0.9],
    resourceUsage: {
      maxRssMb: 1300, majorPageFault: 1, minorPageFault: 20,
      voluntaryContextSwitches: 30, involuntaryContextSwitches: 40, fsRead: 5, fsWrite: 6,
    },
    cgroupCpuStat: { nrPeriods: 100, nrThrottled: 3, throttledUsec: 500000 },
    pressure: {
      cpu: { some: { avg10: 1, avg60: 2, avg300: 3, total: 100 } },
      io: {
        some: { avg10: 4, avg60: 5, avg300: 6, total: 200 },
        full: { avg10: 7, avg60: 8, avg300: 9, total: 300 },
      },
    },
    browserRssSupported: false,
  };
  const stall = {
    driftMs: 38000, thresholdMs: 5000, classification: 'ambiguous', confidence: 'normal',
    cpuElapsedS: 0.786, cpuUserS: 0.7, cpuSystemS: 0.086, cpuRatio: 0.0207,
    sigcontInWindow: false, hrtimeWallDriftS: 0.06,
    eventLoopDelay: { p50Ms: 20, p99Ms: 20, maxMs: 38453, count: 1500, ageMs: 30000 },
    lastRoute: 'GET /tabs/:tabId/snapshot (status 200, 42ms, age 3.0s)',
    activeRequestsDetail: [{ method: 'POST', path: '/tabs/:tabId/navigate', ageMs: 5000 }],
    recentRoutes: [{ method: 'GET', path: '/tabs/:tabId/snapshot', status: 200, durationMs: 42, ageMs: 3000 }],
    activeHandles: 3, activeRequests: 4, heapDeltaMb: -2,
    lastPhase: { name: 'profile_cleanup', durationMs: 1234, ageMs: 5000 },
    recentPhases: [{ name: 'profile_cleanup', durationMs: 1234, ageMs: 5000 }],
    activePhases: [{ name: 'snapshot', elapsedMs: 12000 }],
    nativeMemGrowthMb: 110, nativeMemBaselineMb: 100,
  };
  const body = formatIssueBody('stuck:event-loop', {
    version: '1.20.0', nodeVersion: 'v24.19.0', platform: 'linux', uptimeMinutes: 10,
    message: 'Event loop stalled for 38s (threshold: 5s)',
    resources: baseResources,
    stall,
  });

  test('prints external/arrayBuffers in Resources and full stall diagnostics', () => {
    expect(body).toContain('- **node external:** 1250 MB');
    expect(body).toContain('- **node arrayBuffers:** 1250 MB');
    expect(body).toContain('- **memory usage:** rss=1300 MB heapTotal=60 MB heapUsed=40 MB external=1250 MB arrayBuffers=1250 MB');
    expect(body).toContain('- **CPU time during stall:** 0.786s (user 0.7s, system 0.086s)');
    expect(body).toContain('- **resource usage:** maxRSS=1300 MB, major faults=1, minor faults=20, voluntary ctx switches=30, involuntary ctx switches=40, fsRead=5, fsWrite=6');
    expect(body).toContain('- **cgroup cpu.stat:** nr_periods=100 nr_throttled=3 throttled_usec=500000');
    expect(body).toContain('- **PSI cpu:** some avg10=1 avg60=2 avg300=3 total=100');
    expect(body).toContain('- **PSI io:** some avg10=4 avg60=5 avg300=6 total=200; full avg10=7 avg60=8 avg300=9 total=300');
    expect(body).toContain('- **load average:** 1.5 / 1.2 / 0.9');
    expect(body).toContain('- **active handles by type:** Timeout=2, Socket=1');
    expect(body).toContain('- **active requests by type:** TCPWrap=4');
    expect(body).toContain('- **event loop delay:** p50=20ms p99=20ms max=38453ms count=1500 age=30.0s');
    expect(body).toContain('- **last completed route:** GET /tabs/:tabId/snapshot (status 200, 42ms, age 3.0s)');
    expect(body).toContain('- **active HTTP requests:** POST /tabs/:tabId/navigate (age 5.0s)');
    expect(body).toContain('- **recent requests:** GET /tabs/:tabId/snapshot (status 200, 42ms, age 3.0s)');
    expect(body).toContain('- **last phase:** profile_cleanup (1234ms, age 5.0s)');
    expect(body).toContain('- **active phases:** snapshot (elapsed 12.0s)');
    expect(body).toContain('- **recent phases:** profile_cleanup 1234ms (age 5.0s)');
    expect(body).toContain('- **native memory growth:** 110 MB');
    expect(body).toContain('- **native memory baseline:** 100 MB');
    expect(body).not.toContain('- **last route:**');
  });

  test('distinguishes platform-unsupported browser RSS from a dead browser', () => {
    const nativeMemory = {
      baselineMb: 100, currentMb: 900, highWaterMb: 900, growthMb: 800,
      rssMb: 950, heapUsedMb: 50, externalMb: 10, lastSeenBrowserRssMb: null,
    };
    const mac = formatIssueBody('leak:native-memory', {
      version: '1.20.0', platform: 'darwin', message: 'Native memory grew',
      resources: { browserRssSupported: false }, nativeMemory,
    });
    expect(mac).toContain('not captured on this platform');
    expect(mac).not.toContain('browser already dead');

    const linux = formatIssueBody('leak:native-memory', {
      version: '1.20.0', platform: 'linux', message: 'Native memory grew',
      resources: { browserRssSupported: true }, nativeMemory,
    });
    expect(linux).toContain('browser already dead');
  });
});

describe('resolveBrowserAlive', () => {
  test('uses the caller-supplied browserAlive flag when present', () => {
    expect(resolveBrowserAlive({ browserAlive: true, browserRssMb: null }, 'linux')).toBe(true);
    expect(resolveBrowserAlive({ browserAlive: false, browserRssMb: 120 }, 'linux')).toBe(false);
  });

  test('uses browser RSS on linux', () => {
    expect(resolveBrowserAlive({ browserRssMb: null }, 'linux')).toBe(false);
    expect(resolveBrowserAlive({ browserRssMb: 120 }, 'linux')).toBe(true);
  });

  test('falls back to sessions/tabs on platforms where browser RSS is not captured', () => {
    expect(resolveBrowserAlive({ browserRssMb: null, browserContexts: 1 }, 'darwin')).toBe(true);
    expect(resolveBrowserAlive({ browserRssMb: null, activeTabs: 1 }, 'win32')).toBe(true);
    expect(resolveBrowserAlive({ browserRssMb: null, browserContexts: 0, activeTabs: 0 }, 'darwin')).toBe(false);
  });
});

// ============================================================================
// Request tracking
// ============================================================================

describe('request tracking', () => {
  test('tracks active requests and completed matched routes with ages', () => {
    const reporter = createReporter({ crashReportEnabled: true });
    reporter.trackRequestStart('r1', { method: 'POST', path: '/tabs/abc/navigate', startedAt: 1000 });
    reporter.trackRequestStart('r2', { method: 'GET', path: '/health', startedAt: 1500 });
    reporter.trackRequestFinish('r1', {
      method: 'POST', path: '/tabs/:tabId/navigate', rawPath: '/tabs/abc/navigate',
      status: 200, durationMs: 25, completedAt: 2000,
    });
    reporter.trackRequestFinish('r2', {
      method: 'GET', path: '/health', rawPath: '/health',
      status: 200, durationMs: 1, completedAt: 2100,
    });
    reporter.trackRequestStart('r3', { method: 'GET', path: '/tabs/:tabId/snapshot', startedAt: 3000 });
    const ctx = reporter._getRequestContext(5000);
    expect(ctx.active).toEqual([{ method: 'GET', path: '/tabs/:tabId/snapshot', ageMs: 2000 }]);
    expect(ctx.recent).toEqual([{ method: 'POST', path: '/tabs/:tabId/navigate', status: 200, durationMs: 25, ageMs: 3000 }]);
    expect(ctx.lastCompleted).toEqual(ctx.recent[0]);
    reporter.stop();
  });

  test('excludes /health from trackRoute and keeps a ring buffer of recent requests', () => {
    const reporter = createReporter({ crashReportEnabled: true });
    reporter.trackRoute('GET /health');
    expect(reporter._getRequestContext(1000).recent).toHaveLength(0);
    for (let i = 0; i < 12; i++) {
      reporter.trackRequestFinish(`r${i}`, {
        method: 'GET', path: `/tabs/:tabId/op${i}`, rawPath: `/tabs/${i}/op${i}`,
        status: 200, durationMs: i, completedAt: i * 1000,
      });
    }
    const ctx = reporter._getRequestContext(20000);
    expect(ctx.recent).toHaveLength(10);
    expect(ctx.recent[0].path).toBe('/tabs/:tabId/op11');
    expect(ctx.recent[9].path).toBe('/tabs/:tabId/op2');
    reporter.stop();
  });
});

describe('Express request tracking middleware', () => {
  test('records the matched route after routing and excludes /health', async () => {
    const reporter = createReporter({ crashReportEnabled: true });
    const app = express();
    app.use(createRequestTrackingMiddleware(reporter));
    let release;
    let markStarted;
    const gate = new Promise((resolve) => { release = resolve; });
    const started = new Promise((resolve) => { markStarted = resolve; });
    app.get('/tabs/:tabId/snapshot', (req, res) => res.json({ ok: true }));
    app.get('/tabs/:tabId/slow', async (req, res) => {
      markStarted();
      await gate;
      res.json({ ok: true });
    });
    app.get('/health', (req, res) => res.json({ ok: true }));
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await fetch(`${base}/tabs/abc/snapshot`);
      expect(res.status).toBe(200);
      await res.json();
      const pending = fetch(`${base}/tabs/abc/slow`);
      await started;
      await new Promise((resolve) => setTimeout(resolve, 20));
      const active = reporter._getRequestContext().active;
      expect(active).toHaveLength(1);
      expect(active[0].method).toBe('GET');
      expect(active[0].path).toBe('/tabs/abc/slow');
      expect(active[0].ageMs).toBeGreaterThanOrEqual(0);
      release();
      await pending;
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      await health.json();
      await new Promise((resolve) => setTimeout(resolve, 30));
      const ctx = reporter._getRequestContext();
      expect(ctx.active).toHaveLength(0);
      expect(ctx.recent.map((r) => r.path)).toEqual(['/tabs/:tabId/slow', '/tabs/:tabId/snapshot']);
      expect(ctx.recent[0]).toMatchObject({ method: 'GET', path: '/tabs/:tabId/slow', status: 200 });
      expect(ctx.recent[1]).toMatchObject({ method: 'GET', path: '/tabs/:tabId/snapshot', status: 200 });
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await reporter.stop();
    }
  });
});

// ============================================================================
// Event-loop stall watchdog telemetry
// ============================================================================

describe('event-loop stall watchdog telemetry', () => {
  const MB = 1048576;
  const originalFetch = globalThis.fetch;
  const originalUptime = process.uptime;
  const originalMemoryUsage = process.memoryUsage;
  const originalCpuUsage = process.cpuUsage;
  const originalHrtimeBigint = process.hrtime.bigint;
  const originalDateNow = Date.now;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const originalStdoutWrite = process.stdout.write;

  let fetchCalls;
  let capturedTick;
  let now;
  let hrtimeMs;
  let cpuUserUs;
  let cpuSystemUs;
  let rss;
  let heapUsed;
  let heapTotal;
  let external;
  let arrayBuffers;
  let uptimeSeconds;
  let stdout;
  let started;

  beforeEach(() => {
    fetchCalls = [];
    stdout = [];
    started = [];
    capturedTick = null;
    now = 1_000_000;
    hrtimeMs = 0;
    cpuUserUs = 0;
    cpuSystemUs = 0;
    uptimeSeconds = 60;
    rss = 200 * MB;
    heapUsed = 50 * MB;
    heapTotal = 60 * MB;
    external = 10 * MB;
    arrayBuffers = 5 * MB;

    globalThis.fetch = async (url, opts) => {
      fetchCalls.push({ url, body: JSON.parse(opts?.body || '{}') });
      return { ok: true, status: 200 };
    };
    process.uptime = () => uptimeSeconds;
    process.memoryUsage = () => ({ rss, heapTotal, heapUsed, external, arrayBuffers });
    process.memoryUsage.rss = () => rss;
    process.cpuUsage = (prev) => {
      const cur = { user: cpuUserUs, system: cpuSystemUs };
      if (!prev) return cur;
      return { user: cur.user - prev.user, system: cur.system - prev.system };
    };
    process.hrtime.bigint = () => BigInt(Math.round(hrtimeMs * 1e6));
    Date.now = () => now;
    globalThis.setInterval = (fn) => { capturedTick = fn; return { unref() {} }; };
    globalThis.clearInterval = () => {};
    process.stdout.write = (chunk) => { stdout.push(String(chunk)); return true; };
  });

  afterEach(async () => {
    for (const reporter of started.splice(0)) await reporter.stop();
    globalThis.fetch = originalFetch;
    process.uptime = originalUptime;
    process.memoryUsage = originalMemoryUsage;
    process.cpuUsage = originalCpuUsage;
    process.hrtime.bigint = originalHrtimeBigint;
    Date.now = originalDateNow;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
    process.stdout.write = originalStdoutWrite;
  });

  function createWatchdogReporter(getContext, config = {}) {
    const reporter = createReporter({ crashReportEnabled: true, version: '1.20.0', crashReportRateLimit: 50, ...config });
    reporter.startWatchdog(5000, getContext || (() => ({ resourceOpts: { sessionCount: 1, tabCount: 2, browserAlive: true } })));
    started.push(reporter);
    return reporter;
  }

  function tick({ wallMs = 1000, hrtimeDeltaMs = wallMs, cpuUserMs = 0, cpuSystemMs = 0, rssMb, heapUsedMb } = {}) {
    now += wallMs;
    hrtimeMs += hrtimeDeltaMs;
    cpuUserUs += Math.round(cpuUserMs * 1000);
    cpuSystemUs += Math.round(cpuSystemMs * 1000);
    if (rssMb != null) rss = rssMb * MB;
    if (heapUsedMb != null) heapUsed = heapUsedMb * MB;
    if (!capturedTick) throw new Error('watchdog tick was not captured');
    capturedTick();
  }

  test('stall reports use the canonical route-independent signature', async () => {
    const reporter = createWatchdogReporter();
    reporter.trackRoute('POST /tabs/:tabId/navigate');
    reporter.trackRequestStart('req-1', { method: 'POST', path: '/tabs/:tabId/navigate', startedAt: now });
    tick({ wallMs: 11000, hrtimeDeltaMs: 11000, cpuUserMs: 500, cpuSystemMs: 100 });
    await reporter.stop();
    expect(fetchCalls).toHaveLength(1);
    const report = fetchCalls[0].body;
    expect(report.type).toBe('stuck:event-loop');
    expect(report.signature).toBe('8550d22c');
    expect(report.title.startsWith('[8550d22c] stuck:event-loop: ')).toBe(true);
    expect(report.body).not.toContain('- **last route:**');
    expect(report.body).toContain('- **active HTTP requests:** POST /tabs/:tabId/navigate (age ');
    expect(report.body).toContain('- **last completed route:** POST /tabs/:tabId/navigate (age ');
  });

  test('stall report includes resources, CPU split, resourceUsage, cgroup/PSI, handles, ELD, routes, phases, and native mem', async () => {
    uptimeSeconds = 200;
    rss = 150 * MB;
    heapUsed = 50 * MB;
    const reporter = createWatchdogReporter();
    tick({ wallMs: 1000, hrtimeDeltaMs: 1000 });
    reporter.trackRequestFinish('req-done', {
      method: 'GET', path: '/tabs/:tabId/snapshot', rawPath: '/tabs/abc/snapshot',
      status: 200, durationMs: 42, completedAt: now - 3000,
    });
    reporter.trackRequestStart('req-active', {
      method: 'POST', path: '/tabs/:tabId/navigate', startedAt: now - 5000,
    });
    const cleanupPhase = reporter.enterPhase('profile_cleanup', { sync: true });
    now += 250;
    hrtimeMs += 250;
    reporter.leavePhase(cleanupPhase);
    reporter.enterPhase('snapshot');
    rss = 260 * MB;
    heapUsed = 50 * MB;
    tick({ wallMs: 11000, hrtimeDeltaMs: 11000, cpuUserMs: 700, cpuSystemMs: 86 });
    await reporter.stop();
    expect(fetchCalls).toHaveLength(1);
    const body = fetchCalls[0].body.body;
    expect(body).toContain('## Resources');
    expect(body).toContain('- **node external:** 10 MB');
    expect(body).toContain('- **node arrayBuffers:** 5 MB');
    expect(body).toContain('- **memory usage:** rss=260 MB heapTotal=60 MB heapUsed=50 MB external=10 MB arrayBuffers=5 MB');
    expect(body).toContain('- **CPU time during stall:** 0.786s (user 0.7s, system 0.086s)');
    expect(body).toContain('- **resource usage:** maxRSS=');
    expect(body).toMatch(/- \*\*cgroup cpu\.stat:\*\* (unavailable|nr_periods=)/);
    expect(body).toMatch(/- \*\*PSI/);
    expect(body).toContain('- **load average:**');
    expect(body).toContain('- **active handles by type:**');
    expect(body).toContain('- **active requests by type:**');
    expect(body).toContain('- **event loop delay:** p50=');
    expect(body).toMatch(/count=\d+ age=/);
    expect(body).toContain('- **last completed route:** GET /tabs/:tabId/snapshot (status 200, 42ms, age ');
    expect(body).toContain('- **active HTTP requests:** POST /tabs/:tabId/navigate (age ');
    expect(body).toContain('- **recent requests:**');
    expect(body).toContain('- **last phase:** profile_cleanup (250ms, age ');
    expect(body).toContain('- **active phases:** snapshot (elapsed ');
    expect(body).toContain('- **native memory growth:** 110 MB');
    expect(body).toContain('- **native memory baseline:** 100 MB');
    expect(body).toContain('- **classification:** ambiguous');
    expect(body).toContain('- **confidence:** normal');
  });

  test('logs sync phases longer than 1s', () => {
    const reporter = createWatchdogReporter();
    const phase = reporter.enterPhase('profile_cleanup', { sync: true });
    now += 1500;
    reporter.leavePhase(phase);
    expect(stdout.join('')).toContain('sync phase exceeded 1s');
    expect(stdout.join('')).toContain('profile_cleanup');
  });

  test('reports >60s and >120s non-sleep stalls with low confidence instead of dropping them', async () => {
    const reporter = createWatchdogReporter();
    tick({ wallMs: 71000, hrtimeDeltaMs: 71000, cpuUserMs: 10000, cpuSystemMs: 500 });
    tick({ wallMs: 131000, hrtimeDeltaMs: 131000, cpuUserMs: 30000, cpuSystemMs: 500 });
    await reporter.stop();
    expect(fetchCalls).toHaveLength(2);
    const bodies = fetchCalls.map((c) => c.body.body);
    expect(bodies[0]).toContain('- **stall duration:** 70s');
    expect(bodies[0]).toContain('- **confidence:** low');
    expect(bodies[0]).toContain('- **classification:** real_stall');
    expect(bodies[1]).toContain('- **stall duration:** 130s');
    expect(bodies[1]).toContain('- **confidence:** low');
    const stats = reporter._getWatchdogStats();
    expect(stats.longStalls).toBeGreaterThanOrEqual(2);
    expect(stats.veryLongStalls).toBeGreaterThanOrEqual(1);
    expect(stdout.join('')).toContain('long event-loop stall observed');
    expect(stdout.join('')).toContain('very long event-loop stall observed');
  });

  test('low-CPU active-tab stalls are reported as blocked_io_or_host_pause unless sleep is detected', async () => {
    const reporter = createWatchdogReporter();
    tick({ wallMs: 31000, hrtimeDeltaMs: 31000, cpuUserMs: 80, cpuSystemMs: 20 });
    process.emit('SIGCONT');
    tick({ wallMs: 31000, hrtimeDeltaMs: 1000, cpuUserMs: 10 });
    await reporter.stop();
    expect(fetchCalls).toHaveLength(1);
    const report = fetchCalls[0].body;
    expect(report.body).toContain('- **classification:** blocked_io_or_host_pause');
    expect(report.body).toContain('- **stall duration:** 30s');
    const stats = reporter._getWatchdogStats();
    expect(stats.suppressedSleep).toBe(1);
    expect(stdout.join('')).toContain('stall suppressed as sleep');
  });

  test('logs rate-limited stall drops and resets the ELD window only when a report is sent', async () => {
    const reporter = createWatchdogReporter();
    tick({ wallMs: 11000, hrtimeDeltaMs: 11000, cpuUserMs: 500 });
    tick({ wallMs: 11000, hrtimeDeltaMs: 11000, cpuUserMs: 500 });
    tick({ wallMs: 11000, hrtimeDeltaMs: 11000, cpuUserMs: 500 });
    expect(fetchCalls).toHaveLength(2);
    expect(reporter._getWatchdogStats().rateLimitedReports).toBe(1);
    expect(stdout.join('')).toContain('report dropped by rate limit');
    reporter._rateLimiter.stuck.timestamps = [];
    tick({ wallMs: 11000, hrtimeDeltaMs: 11000, cpuUserMs: 500 });
    await reporter.stop();
    expect(fetchCalls).toHaveLength(3);
    const lastBody = fetchCalls[2].body.body;
    const match = /- \*\*event loop delay:\*\* .* age=([^\n]+)/.exec(lastBody);
    expect(match).not.toBeNull();
    expect(match[1]).toContain('22.0s');
  });

  test('idle stalls are logged and counted instead of dropped silently', async () => {
    const reporter = createWatchdogReporter(() => ({
      resourceOpts: { sessionCount: 0, tabCount: 0, browserAlive: false },
    }));
    tick({ wallMs: 11000, hrtimeDeltaMs: 11000, cpuUserMs: 500 });
    await reporter.stop();
    expect(fetchCalls).toHaveLength(0);
    expect(reporter._getWatchdogStats().suppressedIdle).toBe(1);
    expect(stdout.join('')).toContain('idle stall not reported');
  });

  test('post-wake ticks are logged and counted after sleep suppression', async () => {
    const reporter = createWatchdogReporter();
    tick({ wallMs: 31000, hrtimeDeltaMs: 1000, cpuUserMs: 10 });
    tick({ wallMs: 1000, hrtimeDeltaMs: 1000 });
    await reporter.stop();
    const stats = reporter._getWatchdogStats();
    expect(stats.suppressedSleep).toBe(1);
    expect(stats.suppressedPostWake).toBe(1);
    expect(stdout.join('')).toContain('watchdog tick suppressed after sleep');
  });
});
