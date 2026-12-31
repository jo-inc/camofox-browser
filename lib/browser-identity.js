const DEFAULT_LOCALE = 'en-US';

function localeLaunchConfig(locale) {
  const parsed = new Intl.Locale(locale);
  const { language, script, region } = parsed;
  const tag = [language, script, region].filter(Boolean).join('-');
  const languages = tag === language ? [tag] : [tag, language];
  const acceptLanguage = languages.length === 2
    ? `${languages[0]},${languages[1]};q=0.5`
    : languages[0];
  const posixLocale = `${language}${region ? `_${region}` : ''}.UTF-8`;
  const config = {
    'navigator.language': tag,
    'locale:all': languages.join(', '),
    'locale:language': language,
    'headers.Accept-Language': acceptLanguage,
  };
  if (script) config['locale:script'] = script;
  if (region) config['locale:region'] = region;
  return { config, posixLocale };
}

export function contextIdentityOptions({ hasProxy, directIdentity }) {
  if (hasProxy) return { permissions: ['geolocation'] };
  return directIdentity ? { timezoneId: directIdentity.timezoneId } : {};
}

export function launchIdentityOptions({ hasProxy, directIdentity, env = process.env }) {
  if (hasProxy) return {};
  const locale = directIdentity?.locale || DEFAULT_LOCALE;
  const { config, posixLocale } = localeLaunchConfig(locale);
  const launchEnv = { ...env, LANG: posixLocale, LC_ALL: posixLocale };
  if (!directIdentity) return { env: launchEnv };
  return { config, i_know_what_im_doing: true, env: launchEnv };
}
