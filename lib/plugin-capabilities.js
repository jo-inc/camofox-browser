export function createVirtualDisplayRegistry(defaultFactory) {
  let provider = { name: 'core', factory: defaultFactory };

  return {
    register(pluginName, factory) {
      if (typeof factory !== 'function') {
        throw new TypeError(`virtual display provider for plugin "${pluginName}" must be a function`);
      }
      if (provider.name !== 'core') {
        const error = new Error(
          `virtual display provider conflict: "${provider.name}" already owns the capability; "${pluginName}" cannot also provide it`
        );
        error.code = 'plugin_capability_conflict';
        throw error;
      }
      provider = { name: pluginName, factory };
    },

    create() {
      return provider.factory();
    },

    get owner() {
      return provider.name;
    },
  };
}

const VIRTUAL_DISPLAY_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_RUNTIME_DIR'];

// Xvfb only needs a minimal environment; inheriting the server's env would hand
// it API keys, proxy credentials and the rest.
export function virtualDisplayServerEnv(env = process.env) {
  const out = {};
  for (const key of VIRTUAL_DISPLAY_ENV_KEYS) {
    if (env[key] !== undefined) out[key] = env[key];
  }
  out.__GLX_VENDOR_LIBRARY_NAME = 'mesa';
  out.LIBGL_ALWAYS_SOFTWARE = '1';
  return out;
}

/** Caps the fingerprint's screen at the Xvfb screen, so the browser window Camoufox sizes from it fits on the display. */
export function virtualDisplayScreen(display) {
  const args = display?.xvfbArgs;
  if (!Array.isArray(args)) return undefined;
  const idx = args.indexOf('-screen');
  if (idx < 0) return undefined;
  const [maxWidth, maxHeight] = String(args[idx + 2] ?? '').split('x').map(Number);
  if (!(maxWidth > 1) || !(maxHeight > 1)) return undefined;
  return { maxWidth, maxHeight };
}
