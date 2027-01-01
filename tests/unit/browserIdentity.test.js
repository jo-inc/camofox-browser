import { describe, expect, test } from '@jest/globals';
import { contextIdentityOptions, launchIdentityOptions } from '../../lib/browser-identity.js';

describe('browser identity options', () => {
  test('leaves direct sessions without a configured identity untouched', () => {
    expect(contextIdentityOptions({ hasProxy: false, directIdentity: null })).toEqual({});
  });

  test('keeps only the timezone in context options for a configured direct identity', () => {
    const directIdentity = { locale: 'en-AU', timezoneId: 'Australia/Sydney' };
    expect(contextIdentityOptions({ hasProxy: false, directIdentity })).toEqual({
      timezoneId: 'Australia/Sydney',
    });
  });

  test('leaves proxy identity to Camoufox GeoIP', () => {
    const directIdentity = { locale: 'en-AU', timezoneId: 'Australia/Sydney' };
    const env = { PATH: '/usr/bin', LANG: 'en_AU.UTF-8' };
    expect(contextIdentityOptions({ hasProxy: true, directIdentity })).toEqual({ permissions: ['geolocation'] });
    expect(launchIdentityOptions({ hasProxy: true, directIdentity, env })).toEqual({});
  });

  test('forces the default en-US browser locale when no direct identity is configured', () => {
    const env = { PATH: '/usr/bin', HOME: '/home/user', LANG: 'en_AU.UTF-8', LC_ALL: 'en_AU.UTF-8' };
    expect(launchIdentityOptions({ hasProxy: false, directIdentity: null, env })).toEqual({
      env: {
        PATH: '/usr/bin',
        HOME: '/home/user',
        LANG: 'en_US.UTF-8',
        LC_ALL: 'en_US.UTF-8',
      },
    });
  });

  test('moves a direct locale to Camoufox launch config and the browser process environment', () => {
    const directIdentity = { locale: 'en-AU', timezoneId: 'Australia/Sydney' };
    const env = { PATH: '/usr/bin', HOME: '/home/user', DISPLAY: ':99', LANG: 'en_AU.UTF-8' };
    expect(launchIdentityOptions({ hasProxy: false, directIdentity, env })).toEqual({
      i_know_what_im_doing: true,
      config: {
        'navigator.language': 'en-AU',
        'locale:all': 'en-AU, en',
        'locale:language': 'en',
        'locale:region': 'AU',
        'headers.Accept-Language': 'en-AU,en;q=0.5',
      },
      env: {
        PATH: '/usr/bin',
        HOME: '/home/user',
        DISPLAY: ':99',
        LANG: 'en_AU.UTF-8',
        LC_ALL: 'en_AU.UTF-8',
      },
    });
  });

  test('derives script and language-only locales for the launch config', () => {
    const scripted = launchIdentityOptions({
      hasProxy: false,
      directIdentity: { locale: 'zh-Hans-CN', timezoneId: 'Asia/Shanghai' },
      env: {},
    });
    expect(scripted.config).toEqual({
      'navigator.language': 'zh-Hans-CN',
      'locale:all': 'zh-Hans-CN, zh',
      'locale:language': 'zh',
      'locale:script': 'Hans',
      'locale:region': 'CN',
      'headers.Accept-Language': 'zh-Hans-CN,zh;q=0.5',
    });
    expect(scripted.env).toEqual({ LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8' });

    const languageOnly = launchIdentityOptions({
      hasProxy: false,
      directIdentity: { locale: 'fr', timezoneId: 'Europe/Paris' },
      env: {},
    });
    expect(languageOnly.config).toEqual({
      'navigator.language': 'fr',
      'locale:all': 'fr',
      'locale:language': 'fr',
      'headers.Accept-Language': 'fr',
    });
    expect(languageOnly.env).toEqual({ LANG: 'fr.UTF-8', LC_ALL: 'fr.UTF-8' });
  });
});
