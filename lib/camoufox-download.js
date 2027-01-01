import { CamoufoxFetcher, listInstalled, OS_NAME } from 'camoufox';
import { allowGeoip, downloadMmdb } from 'camoufox/dist/geolocation.js';
import { ensureModel } from 'fpgen-js';
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// The browser release the official camoufox@0.5.9 package is stamped with
// (its browser-pin.json). Each browser release bundles its default addons.
export const BUNDLED_CAMOUFOX_RELEASE = '158.0.1-beta.41';

export class CompatibleCamoufoxFetcher extends CamoufoxFetcher {
  checkAsset(asset, release) {
    if (!asset.name.startsWith(`camoufox-${BUNDLED_CAMOUFOX_RELEASE}-`)) return null;
    return super.checkAsset(asset, release);
  }
}

// The official package installs each browser under
// <cache>/camoufox/browsers/<repo>/<version>-<build>-<sha8>/ and records the
// active one in <cache>/camoufox/config.json, so ask it rather than looking
// for a flat <cache>/camoufox/version.json.
export function isBundledCamoufoxInstalled({ installed = listInstalled } = {}) {
  return installed().some(({ version }) => version.fullString === BUNDLED_CAMOUFOX_RELEASE);
}

export function listInstalledInDir(installDir) {
  const browsersDir = join(installDir, 'browsers');
  const installed = [];
  let repos;
  try {
    repos = readdirSync(browsersDir, { withFileTypes: true });
  } catch {
    return installed;
  }
  for (const repo of repos) {
    if (!repo.isDirectory() || repo.name.startsWith('.')) continue;
    const repoDir = join(browsersDir, repo.name);
    let versions;
    try {
      versions = readdirSync(repoDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const versionEntry of versions) {
      if (!versionEntry.isDirectory() || versionEntry.name.startsWith('.')) continue;
      const versionDir = join(repoDir, versionEntry.name);
      try {
        const data = JSON.parse(readFileSync(join(versionDir, 'version.json'), 'utf8'));
        const build = data.release ?? data.tag ?? data.build;
        if (build === undefined) continue;
        const version = data.version === undefined ? String(build) : `${data.version}-${build}`;
        installed.push({
          repoName: repo.name,
          path: versionDir,
          version: { fullString: version, version: data.version, build },
        });
      } catch {
        // Missing or corrupt version.json: not a usable install.
      }
    }
  }
  return installed;
}

export function camoufoxExecutablePathForInstall(installPath, osName = OS_NAME) {
  if (osName === 'mac') return join(installPath, 'Camoufox.app', 'Contents', 'MacOS', 'camoufox');
  if (osName === 'win') return join(installPath, 'camoufox.exe');
  return join(installPath, 'camoufox-bin');
}

export function camoufoxResourceDirForInstall(installPath, osName = OS_NAME) {
  return osName === 'mac' ? join(installPath, 'Camoufox.app', 'Contents', 'Resources') : installPath;
}

// The official package reads application.ini, properties.json and (on Linux)
// fontconfig from beside the executable, so a cache entry without them cannot
// launch even when its version.json is present.
export function validateCamoufoxInstall(installPath, { osName = OS_NAME } = {}) {
  if (!installPath) return null;
  const executablePath = camoufoxExecutablePathForInstall(installPath, osName);
  const resourceDir = camoufoxResourceDirForInstall(installPath, osName);
  try {
    if (!statSync(join(installPath, 'version.json')).isFile()) return null;
    const executableStat = statSync(executablePath);
    if (!executableStat.isFile() && !executableStat.isSymbolicLink()) return null;
    if (osName !== 'win') accessSync(executablePath, constants.X_OK);
    const properties = JSON.parse(readFileSync(join(resourceDir, 'properties.json'), 'utf8'));
    if (!Array.isArray(properties)) return null;
    const applicationIni = readFileSync(join(resourceDir, 'application.ini'), 'utf8');
    if (!/^Version=/m.test(applicationIni)) return null;
    if (osName === 'lin') {
      const fontconfig = ['fontconfig', 'fontconfigs']
        .map((name) => join(resourceDir, name, 'linux', 'fonts.conf'))
        .find((candidate) => existsSync(candidate));
      if (!fontconfig) return null;
    }
  } catch {
    return null;
  }
  return { executablePath, resourceDir, installPath };
}

export function resolveBundledCamoufoxExecutable({ installed, installDir, osName = OS_NAME } = {}) {
  const entries = installed
    ? installed()
    : installDir
      ? listInstalledInDir(installDir)
      : listInstalled();
  for (const entry of entries) {
    if (entry?.version?.fullString !== BUNDLED_CAMOUFOX_RELEASE) continue;
    const validated = validateCamoufoxInstall(entry.path, { osName });
    if (validated) return { ...validated, version: BUNDLED_CAMOUFOX_RELEASE, repoName: entry.repoName ?? null };
  }
  return null;
}

// launchOptions() downloads the fingerprint model on first use, inside the
// server's launch-options timeout. Fetch it ahead, as `npx camoufox fetch` does.
export async function downloadFingerprintModel({ downloadModel = ensureModel } = {}) {
  await downloadModel();
}

// Use the same downloader implementation as `npx camoufox fetch`, without
// spawning a shell or a second Node process during this package's lifecycle
// hook. Releases bundle their default addons, so none are downloaded.
export async function downloadBundledCamoufox({
  createFetcher = () => new CompatibleCamoufoxFetcher(),
  shouldDownloadGeoIp = allowGeoip,
  downloadGeoIp = downloadMmdb,
  downloadModel = ensureModel,
} = {}) {
  const fetcher = await createFetcher().init();
  await fetcher.install();

  if (shouldDownloadGeoIp()) await downloadGeoIp();
  await downloadFingerprintModel({ downloadModel });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  downloadBundledCamoufox().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
