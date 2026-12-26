import { describe, expect, test } from '@jest/globals';
import { createVirtualDisplayRegistry, virtualDisplayServerEnv } from '../../lib/plugin-capabilities.js';

describe('virtual display plugin capability', () => {
  test('uses the registered plugin provider instead of the default provider', () => {
    const registry = createVirtualDisplayRegistry(() => ({ owner: 'core' }));

    registry.register('vnc', () => ({ owner: 'vnc' }));

    expect(registry.owner).toBe('vnc');
    expect(registry.create()).toEqual({ owner: 'vnc' });
  });

  test('rejects a second plugin provider instead of relying on load order', () => {
    const registry = createVirtualDisplayRegistry(() => ({ owner: 'core' }));
    registry.register('vnc', () => ({ owner: 'vnc' }));

    expect(() => registry.register('other-display', () => ({ owner: 'other' }))).toThrow(
      '"vnc" already owns the capability; "other-display" cannot also provide it'
    );
  });
});

describe('virtualDisplayServerEnv', () => {
  test('keeps only the display whitelist and forces Mesa software GLX', () => {
    const env = virtualDisplayServerEnv({
      PATH: '/usr/bin',
      HOME: '/home/camofox',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      TMPDIR: '/tmp',
      XDG_RUNTIME_DIR: '/run/user/1000',
      CAMOFOX_API_KEY: 'secret',
      CAMOFOX_ACCESS_KEY: 'secret',
      HTTPS_PROXY: 'http://user:pass@proxy',
      DISPLAY: ':99',
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/camofox',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      TMPDIR: '/tmp',
      XDG_RUNTIME_DIR: '/run/user/1000',
      __GLX_VENDOR_LIBRARY_NAME: 'mesa',
      LIBGL_ALWAYS_SOFTWARE: '1',
    });
  });

  test('omits unset optional variables', () => {
    const env = virtualDisplayServerEnv({ PATH: '/usr/bin' });
    expect(env).toEqual({
      PATH: '/usr/bin',
      __GLX_VENDOR_LIBRARY_NAME: 'mesa',
      LIBGL_ALWAYS_SOFTWARE: '1',
    });
  });
});
