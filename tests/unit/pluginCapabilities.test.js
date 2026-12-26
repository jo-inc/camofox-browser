import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from '@jest/globals';
import { INSTALL_DIR } from 'camoufox';
import { VirtualDisplay } from 'camoufox/dist/virtdisplay.js';
import { Screen, generateFingerprint, fromFpgen, clampWindowDimensions } from 'camoufox/dist/fingerprints.js';
import {
  createVirtualDisplayRegistry,
  virtualDisplayScreen,
  virtualDisplayServerEnv,
} from '../../lib/plugin-capabilities.js';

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

const fpgenModelDir = process.env.CAMOUFOX_FPGEN_DATA || path.join(INSTALL_DIR, 'fpgen');
const testWithModel = fs.existsSync(path.join(fpgenModelDir, 'values.dat')) ? test : test.skip;

describe('fingerprint screen on a virtual display', () => {
  class SizedDisplay extends VirtualDisplay {
    get xvfbArgs() {
      const args = [...super.xvfbArgs];
      args[args.indexOf('-screen') + 2] = '1920x1080x24';
      return args;
    }
  }

  test('reads the cap from the Xvfb screen argument', () => {
    expect(virtualDisplayScreen(new SizedDisplay())).toEqual({ maxWidth: 1920, maxHeight: 1080 });
  });

  test('returns undefined for missing args or the 1x1 placeholder screen', () => {
    expect(virtualDisplayScreen({})).toBeUndefined();
    expect(virtualDisplayScreen({ xvfbArgs: ['-ac'] })).toBeUndefined();
    expect(virtualDisplayScreen({ xvfbArgs: ['-screen', '0', '1x1x24'] })).toBeUndefined();
    expect(virtualDisplayScreen({ xvfbArgs: ['-screen', '0', 'garbage'] })).toBeUndefined();
    expect(virtualDisplayScreen(new VirtualDisplay())).toBeUndefined();
  });

  testWithModel('keeps every generated Linux window within the display', () => {
    const screen = virtualDisplayScreen(new SizedDisplay());
    for (let i = 0; i < 50; i++) {
      const fp = generateFingerprint({ screen: new Screen(screen), os: 'linux' });
      const config = fromFpgen(fp, '158.0');
      clampWindowDimensions(config);
      expect(config['window.outerWidth']).toBeLessThanOrEqual(screen.maxWidth);
      expect(config['window.outerHeight']).toBeLessThanOrEqual(screen.maxHeight);
    }
  });
});
