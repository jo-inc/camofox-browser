import {
  normalizePlaywrightProxy,
  createProxyPool,
  buildDecodoBackconnectUsername,
  buildProxyUrl,
  decodoProvider,
  proxylaneProvider,
  genericBackconnectProvider,
  getProvider,
  registerProvider,
} from '../../lib/proxy.js';

describe('normalizePlaywrightProxy', () => {
  test('decodes percent-encoded proxy credentials', () => {
    expect(normalizePlaywrightProxy({
      server: 'http://proxy.example.com:10001',
      username: 'sp6incny2a',
      password: 'u4q4iklLj3Jof0%3DIuT',
    })).toEqual({
      server: 'http://proxy.example.com:10001',
      username: 'sp6incny2a',
      password: 'u4q4iklLj3Jof0=IuT',
    });
  });

  test('preserves raw credentials', () => {
    expect(normalizePlaywrightProxy({
      server: 'http://gate.proxy.com:7000',
      username: 'sp6incny2a',
      password: 'u4q4iklLj3Jof0=IuT',
    })).toEqual({
      server: 'http://gate.proxy.com:7000',
      username: 'sp6incny2a',
      password: 'u4q4iklLj3Jof0=IuT',
    });
  });

  test('leaves malformed percent sequences unchanged', () => {
    expect(normalizePlaywrightProxy({
      server: 'http://proxy:1234',
      username: 'user%ZZ',
      password: 'pass%ZZ',
    })).toEqual({
      server: 'http://proxy:1234',
      username: 'user%ZZ',
      password: 'pass%ZZ',
    });
  });

  test('passes through null proxy', () => {
    expect(normalizePlaywrightProxy(null)).toBeNull();
  });
});

describe('decodoProvider', () => {
  test('builds sticky residential username with targeting', () => {
    expect(decodoProvider.buildSessionUsername('sp6incny2a', {
      country: 'us',
      state: 'us_california',
      sessionId: 'browser-abc123',
      sessionDurationMinutes: 10,
    })).toBe('user-sp6incny2a-country-us-state-us_california-session-browser_abc123-sessionduration-10');
  });

  test('sanitizes spaces and punctuation', () => {
    expect(decodoProvider.buildSessionUsername('User Name', {
      country: 'US',
      city: 'New York',
      sessionId: 'ctx:1',
    })).toBe('user-user_name-country-us-city-new_york-session-ctx_1');
  });

  test('declares capabilities', () => {
    expect(decodoProvider.canRotateSessions).toBe(true);
    expect(decodoProvider.launchRetries).toBe(10);
    expect(decodoProvider.launchTimeoutMs).toBe(180000);
    expect(decodoProvider.name).toBe('decodo');
  });
});

describe('proxylaneProvider', () => {
  test('builds sticky residential username with uppercase country, hyphenated city, zip, and seconds ttl', () => {
    expect(proxylaneProvider.buildSessionUsername('acct01', {
      country: 'us',
      state: 'California',
      city: 'Los Angeles',
      zip: '90001',
      sessionId: 'browser-abc123',
      sessionDurationMinutes: 10,
    })).toBe('acct01_c_US_city_Los-Angeles_zip_90001_s_browserabc123_ttl_600s');
  });

  test('includes numeric gateway region code, parses string duration, clamps up to 72h, and omits ttl when <= 0', () => {
    expect(proxylaneProvider.buildSessionUsername('acct01', {
      country: 'US',
      state: '12',
      sessionId: 'ctx-1',
      sessionDurationMinutes: 5000,
    })).toBe('acct01_c_US_sd_12_s_ctx1_ttl_72h');
    expect(proxylaneProvider.buildSessionUsername('acct01', {
      country: 'us',
      sessionId: 'ctx-1',
      sessionDurationMinutes: '10',
    })).toBe('acct01_c_US_s_ctx1_ttl_600s');
    expect(proxylaneProvider.buildSessionUsername('acct01', {
      sessionId: 'ctx-1',
      sessionDurationMinutes: 0,
    })).toBe('acct01_s_ctx1');
  });

  test('normalizes dashboard-pasted suffixes without duplicating _c_ or _s_ and sanitizes unsafe city characters', () => {
    expect(proxylaneProvider.buildSessionUsername('acct01_c_US_city_Chicago_os_macos_s_session1_rotm_2', {
      sessionId: 'ctx-2',
      sessionDurationMinutes: 10,
    })).toBe('acct01_c_US_city_Chicago_os_macos_s_ctx2_ttl_600s_rotm_2');
    expect(proxylaneProvider.buildSessionUsername('acct01_c_US_s_session1', {
      country: 'de',
      city: 'New York?foo#bar',
      sessionId: 'ctx-2',
      sessionDurationMinutes: 10,
    })).toBe('acct01_c_DE_city_New-Yorkfoobar_s_ctx2_ttl_600s');
    expect(proxylaneProvider.buildSessionUsername('acct01', {
      country: 'ch',
      city: 'Biel/Bienne–East `St. John‘s`',
      sessionId: 'ctx-4',
    })).toBe("acct01_c_CH_city_Biel-Bienne-East-'St.-John's'_s_ctx4");
    expect(proxylaneProvider.buildSessionUsername('user_s_01_c_US', {
      country: 'gb',
      sessionId: 'ctx-3',
    })).toBe('user_s_01_c_GB_s_ctx3');
  });

  test('omits sub-country fields (region, city, zip) without a valid 2-letter country and omits ttl without a session', () => {
    expect(proxylaneProvider.buildSessionUsername('acct01', {
      state: '1906',
      city: 'Chicago',
      zip: '10001',
      sessionDurationMinutes: 15,
    })).toBe('acct01');
    expect(proxylaneProvider.buildSessionUsername('acct01', {
      country: 'de',
      sessionDurationMinutes: 15,
    })).toBe('acct01_c_DE');
  });

  test('bounds sessionId to 64 alphanumeric chars and returns empty without base username', () => {
    const longId = `browser-${'x'.repeat(80)}`;
    expect(proxylaneProvider.buildSessionUsername(' acct01 ', {
      sessionId: longId,
    })).toBe(`acct01_s_browser${'x'.repeat(57)}`);
    expect(proxylaneProvider.buildSessionUsername('', { sessionId: 's1' })).toBe('');
  });

  test('declares capabilities and builds encoded proxy URL', () => {
    expect(proxylaneProvider.canRotateSessions).toBe(true);
    expect(proxylaneProvider.launchRetries).toBe(5);
    expect(proxylaneProvider.launchTimeoutMs).toBe(120000);
    expect(proxylaneProvider.name).toBe('proxylane');
    expect(proxylaneProvider.buildProxyUrl(
      { username: 'acct01_c_US_s_ctx1' },
      { protocol: 'socks5', password: 'p@ss', backconnectHost: 'us.gw.proxylane.dev', backconnectPort: 10000 },
    )).toBe('socks5://acct01_c_US_s_ctx1:p%40ss@us.gw.proxylane.dev:10000');
  });
});

describe('genericBackconnectProvider', () => {
  test('passes through username with session suffix', () => {
    expect(genericBackconnectProvider.buildSessionUsername('myuser', {
      sessionId: 'sess-123',
    })).toBe('myuser-sess-123');
  });

  test('returns bare username when no session', () => {
    expect(genericBackconnectProvider.buildSessionUsername('myuser', {})).toBe('myuser');
  });

  test('declares capabilities', () => {
    expect(genericBackconnectProvider.canRotateSessions).toBe(true);
    expect(genericBackconnectProvider.launchRetries).toBe(5);
    expect(genericBackconnectProvider.launchTimeoutMs).toBe(120000);
    expect(genericBackconnectProvider.name).toBe('generic');
  });
});

describe('buildDecodoBackconnectUsername (legacy alias)', () => {
  test('delegates to decodoProvider', () => {
    expect(buildDecodoBackconnectUsername('sp6incny2a', {
      country: 'us',
      sessionId: 'test-1',
    })).toBe('user-sp6incny2a-country-us-session-test_1');
  });
});

describe('getProvider / registerProvider', () => {
  test('returns built-in providers', () => {
    expect(getProvider('decodo')).toBe(decodoProvider);
    expect(getProvider('proxylane')).toBe(proxylaneProvider);
    expect(getProvider('generic')).toBe(genericBackconnectProvider);
  });

  test('returns null for unknown provider', () => {
    expect(getProvider('nonexistent')).toBeNull();
  });

  test('registers custom provider', () => {
    const custom = {
      name: 'brightdata',
      canRotateSessions: true,
      launchRetries: 3,
      launchTimeoutMs: 90000,
      buildSessionUsername: (base, opts) => `${base}_${opts.sessionId || 'default'}`,
      buildProxyUrl: () => null,
    };
    registerProvider('brightdata', custom);
    expect(getProvider('brightdata')).toBe(custom);
  });
});

describe('createProxyPool', () => {
  test('returns null when no host for round robin', () => {
    expect(createProxyPool({ strategy: 'round_robin', host: '', ports: [10001], username: 'u', password: 'p' })).toBeNull();
  });

  test('returns null when no ports for round robin', () => {
    expect(createProxyPool({ strategy: 'round_robin', host: 'proxy.example.com', ports: [], username: 'u', password: 'p' })).toBeNull();
  });

  test('single port pool', () => {
    const pool = createProxyPool({ strategy: 'round_robin', host: 'proxy.example.com', ports: [7000], username: 'u', password: 'p' });
    expect(pool).not.toBeNull();
    expect(pool.mode).toBe('round_robin');
    expect(pool.canRotateSessions).toBe(false);
    expect(pool.launchRetries).toBe(1);
    expect(pool.launchTimeoutMs).toBe(60000);
    expect(pool.size).toBe(1);
    expect(pool.getLaunchProxy()).toEqual({ server: 'http://proxy.example.com:7000', username: 'u', password: 'p' });
  });

  test('uses SOCKS protocol for both Playwright and CLI proxy URLs', () => {
    const config = {
      strategy: 'round_robin', protocol: 'socks5', host: 'proxy.example.com', ports: [1080], username: 'user', password: 'pass',
    };
    const pool = createProxyPool(config);
    expect(pool.getLaunchProxy().server).toBe('socks5://proxy.example.com:1080');
    expect(buildProxyUrl(pool, config)).toBe('socks5://user:pass@proxy.example.com:1080');
  });

  test('multi-port round-robin', () => {
    const pool = createProxyPool({ strategy: 'round_robin', host: 'proxy.example.com', ports: [10001, 10002, 10003], username: 'u', password: 'p' });
    expect(pool.size).toBe(3);
    expect(pool.getLaunchProxy().server).toBe('http://proxy.example.com:10001');
    expect(pool.getNext().server).toBe('http://proxy.example.com:10001');
    expect(pool.getNext().server).toBe('http://proxy.example.com:10002');
    expect(pool.getNext().server).toBe('http://proxy.example.com:10003');
    expect(pool.getNext().server).toBe('http://proxy.example.com:10001');
  });

  test('backconnect pool with decodo provider (default)', () => {
    const pool = createProxyPool({
      strategy: 'backconnect',
      backconnectHost: 'gate.proxy.com',
      backconnectPort: 7000,
      username: 'sp6incny2a',
      password: 'p',
      country: 'us',
      state: 'us_california',
      sessionDurationMinutes: 10,
    });

    expect(pool.mode).toBe('backconnect');
    expect(pool.canRotateSessions).toBe(true);
    expect(pool.launchRetries).toBe(10);
    expect(pool.launchTimeoutMs).toBe(180000);
    expect(pool.provider).toBe(decodoProvider);

    const launch = pool.getLaunchProxy('browser-1');
    expect(launch.server).toBe('http://gate.proxy.com:7000');
    expect(launch.username).toBe('user-sp6incny2a-country-us-state-us_california-session-browser_1-sessionduration-10');
    expect(launch.password).toBe('p');

    const next = pool.getNext('ctx-1');
    expect(next.username).toBe('user-sp6incny2a-country-us-state-us_california-session-ctx_1-sessionduration-10');
  });

  test('backconnect pool with explicit generic provider', () => {
    const pool = createProxyPool({
      strategy: 'backconnect',
      providerName: 'generic',
      backconnectHost: 'proxy.brightdata.com',
      backconnectPort: 22225,
      username: 'brd-customer-123',
      password: 'secret',
    });

    expect(pool.mode).toBe('backconnect');
    expect(pool.canRotateSessions).toBe(true);
    expect(pool.provider).toBe(genericBackconnectProvider);
    expect(pool.launchRetries).toBe(5);

    const launch = pool.getLaunchProxy('browser-1');
    expect(launch.server).toBe('http://proxy.brightdata.com:22225');
    expect(launch.username).toBe('brd-customer-123-browser-1');
  });

  test('uses SOCKS protocol for backconnect providers', () => {
    const config = {
      strategy: 'backconnect', protocol: 'socks5', providerName: 'generic', backconnectHost: 'proxy.example.com', backconnectPort: 1080, username: 'user', password: 'pass',
    };
    const pool = createProxyPool(config);
    expect(pool.getLaunchProxy('browser-1').server).toBe('socks5://proxy.example.com:1080');
    expect(buildProxyUrl(pool, config)).toMatch(/^socks5:\/\/user-ytdlp-[a-f0-9]+:pass@proxy\.example\.com:1080$/);
  });

  test('round_robin pool has null provider and no session rotation', () => {
    const pool = createProxyPool({ strategy: 'round_robin', host: 'proxy.example.com', ports: [8080], username: 'u', password: 'p' });
    expect(pool.provider).toBeNull();
    expect(pool.canRotateSessions).toBe(false);
  });
});

describe('buildProxyUrl', () => {
  test('returns null when pool is null', () => {
    expect(buildProxyUrl(null, {})).toBeNull();
  });

  test('builds backconnect proxy URL via provider', () => {
    const config = {
      strategy: 'backconnect',
      username: 'sp6incny2a',
      password: 'u4q4iklLj3Jof0=IuT',
      backconnectHost: 'gate.proxy.com',
      backconnectPort: 7000,
      country: 'us',
    };
    const pool = createProxyPool(config);
    const url = buildProxyUrl(pool, config);
    expect(url).toMatch(/^http:\/\/user-sp6incny2a.*@gate\.proxy\.com:7000$/);
    expect(url).toContain(encodeURIComponent('u4q4iklLj3Jof0=IuT'));
  });

  test('builds round_robin proxy URL', () => {
    const config = {
      strategy: 'round_robin',
      host: 'us.proxy.com',
      ports: [10001, 10002],
      username: 'myuser',
      password: 'mypass',
    };
    const pool = createProxyPool(config);
    const url = buildProxyUrl(pool, config);
    expect(url).toBe('http://myuser:mypass@us.proxy.com:10001');
  });

  test('round_robin without auth', () => {
    const config = {
      strategy: 'round_robin',
      host: 'proxy.local',
      ports: [8080],
      username: '',
      password: '',
    };
    const pool = createProxyPool(config);
    const url = buildProxyUrl(pool, config);
    expect(url).toBe('http://proxy.local:8080');
  });

  test('returns null for backconnect pool with missing password', () => {
    const config = {
      strategy: 'backconnect',
      username: 'user',
      password: '',
      backconnectHost: 'gate.proxy.com',
      backconnectPort: 7000,
    };
    const pool = createProxyPool(config);
    expect(pool).toBeNull();
    expect(buildProxyUrl(pool, config)).toBeNull();
  });
});
