import { afterEach, describe, expect, jest, test } from '@jest/globals';
import AdmZip from 'adm-zip';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { OS_NAME } from 'camoufox';
import {
  BUNDLED_CAMOUFOX_RELEASE,
  camoufoxExecutablePathForInstall,
  camoufoxResourceDirForInstall,
  listInstalledInDir,
  resolveBundledCamoufoxExecutable,
  validateCamoufoxInstall,
} from '../../lib/camoufox-download.js';
import {
  CAMOUFOX_INSTALL_SCRIPT,
  CamoufoxInstallError,
  acquireInstallLock,
  downloadArchiveWithSha256,
  ensureBundledCamoufoxExecutable,
  extractZipWithAdmZip,
  extractZipWithSystemUnzip,
  hasSystemUnzip,
  installBundledCamoufox,
  installCamoufoxRelease,
  runCamoufoxInstallChild,
} from '../../lib/camoufox-install.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..', '..');
const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'camofox-install-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function writeBundleFiles(dir, osName) {
  const executable = camoufoxExecutablePathForInstall(dir, osName);
  const resourceDir = camoufoxResourceDirForInstall(dir, osName);
  mkdirSync(dirname(executable), { recursive: true });
  mkdirSync(resourceDir, { recursive: true });
  writeFileSync(executable, '#!/bin/sh\nexit 0\n');
  chmodSync(executable, 0o755);
  writeFileSync(join(resourceDir, 'properties.json'), '[]\n');
  writeFileSync(join(resourceDir, 'application.ini'), '[App]\nVersion=158.0\n');
  if (osName === 'lin') {
    mkdirSync(join(resourceDir, 'fontconfig', 'linux'), { recursive: true });
    writeFileSync(join(resourceDir, 'fontconfig', 'linux', 'fonts.conf'), '<fontconfig/>\n');
  }
}

function makeInstalledCache(installDir, { osName = OS_NAME, release = BUNDLED_CAMOUFOX_RELEASE, sha8 = 'abc12345', writeVersion = true } = {}) {
  const [version, ...buildParts] = release.split('-');
  const build = buildParts.join('-');
  const installPath = join(installDir, 'browsers', 'official', `${release}-${sha8}`);
  writeBundleFiles(installPath, osName);
  if (writeVersion) {
    writeFileSync(join(installPath, 'version.json'), JSON.stringify({ version, build, prerelease: false }));
  }
  return installPath;
}

function makeSyntheticZip(osName = OS_NAME) {
  const zip = new AdmZip();
  const add = (name, content) => zip.addFile(name, Buffer.from(content));
  if (osName === 'mac') {
    add('Camoufox.app/Contents/MacOS/camoufox', '#!/bin/sh\nexit 0\n');
    add('Camoufox.app/Contents/Resources/properties.json', '[]\n');
    add('Camoufox.app/Contents/Resources/application.ini', '[App]\nVersion=158.0\n');
    add('Camoufox.app/Contents/Resources/addons/UBO/manifest.json', '{}\n');
  } else if (osName === 'win') {
    add('camoufox.exe', 'MZ fake executable');
    add('properties.json', '[]\n');
    add('application.ini', '[App]\nVersion=158.0\n');
    add('addons/UBO/manifest.json', '{}\n');
  } else {
    add('camoufox-bin', '#!/bin/sh\nexit 0\n');
    add('properties.json', '[]\n');
    add('application.ini', '[App]\nVersion=158.0\n');
    add('fontconfig/linux/fonts.conf', '<fontconfig/>\n');
    add('addons/UBO/manifest.json', '{}\n');
  }
  add('nested/readme.txt', 'hello\n');
  return zip.toBuffer();
}

function makeFakeFetcher({ url, digest, release = BUNDLED_CAMOUFOX_RELEASE, githubRepo = 'daijro/camoufox' }) {
  const [version, ...buildParts] = release.split('-');
  const build = buildParts.join('-');
  return {
    githubRepo,
    version,
    build,
    verstr: release,
    isPrerelease: false,
    url,
    installedSha256: digest,
    _selectedVersion: {
      sha256: digest,
      sha8: digest.slice(0, 8),
      toMetadata: () => ({ version, build, prerelease: false, sha256: digest, created_at: null, interface: 1 }),
    },
  };
}

function writeZipFile(dir, buffer = makeSyntheticZip()) {
  const zipPath = join(dir, 'synthetic.zip');
  writeFileSync(zipPath, buffer);
  return { zipPath, buffer, digest: sha256(buffer) };
}

async function startZipServer(buffer) {
  const server = createServer((req, res) => {
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': String(buffer.length),
    });
    res.end(buffer);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/camoufox.zip`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function fakeDownloadFrom(zipPath, digest) {
  return async ({ filePath }) => {
    copyFileSync(zipPath, filePath);
    return { sha256: digest, bytes: statSync(zipPath).size };
  };
}

describe('installed Camoufox pre-check', () => {
  test('resolves the pinned executable for each supported platform layout', () => {
    for (const osName of ['lin', 'mac', 'win']) {
      const installDir = makeTempDir();
      const installPath = makeInstalledCache(installDir, { osName });
      const resolved = resolveBundledCamoufoxExecutable({ installDir, osName });

      expect(resolved).not.toBeNull();
      expect(resolved.installPath).toBe(installPath);
      expect(resolved.executablePath).toBe(camoufoxExecutablePathForInstall(installPath, osName));
      expect(resolved.resourceDir).toBe(camoufoxResourceDirForInstall(installPath, osName));
      expect(resolved.version).toBe(BUNDLED_CAMOUFOX_RELEASE);
      expect(validateCamoufoxInstall(installPath, { osName })).not.toBeNull();
    }
  });

  test('returns null when no pinned release is installed', () => {
    const installDir = makeTempDir();
    makeInstalledCache(installDir, { release: '152.0.4-beta.30' });
    expect(resolveBundledCamoufoxExecutable({ installDir, osName: OS_NAME })).toBeNull();
  });

  test('rejects incomplete bundles (missing executable, resources, or fontconfig)', () => {
    for (const osName of ['lin', 'mac', 'win']) {
      const missingExecutable = makeTempDir();
      const execInstall = makeInstalledCache(missingExecutable, { osName });
      rmSync(camoufoxExecutablePathForInstall(execInstall, osName));
      expect(resolveBundledCamoufoxExecutable({ installDir: missingExecutable, osName })).toBeNull();

      const missingProperties = makeTempDir();
      const propInstall = makeInstalledCache(missingProperties, { osName });
      rmSync(join(camoufoxResourceDirForInstall(propInstall, osName), 'properties.json'));
      expect(resolveBundledCamoufoxExecutable({ installDir: missingProperties, osName })).toBeNull();

      const missingIni = makeTempDir();
      const iniInstall = makeInstalledCache(missingIni, { osName });
      rmSync(join(camoufoxResourceDirForInstall(iniInstall, osName), 'application.ini'));
      expect(resolveBundledCamoufoxExecutable({ installDir: missingIni, osName })).toBeNull();

      const missingVersion = makeTempDir();
      makeInstalledCache(missingVersion, { osName, writeVersion: false });
      expect(resolveBundledCamoufoxExecutable({ installDir: missingVersion, osName })).toBeNull();
    }

    const missingFontconfig = makeTempDir();
    const linInstall = makeInstalledCache(missingFontconfig, { osName: 'lin' });
    rmSync(join(linInstall, 'fontconfig'), { recursive: true, force: true });
    expect(resolveBundledCamoufoxExecutable({ installDir: missingFontconfig, osName: 'lin' })).toBeNull();
  });

  test('requires an executable bit on POSIX bundles', () => {
    if (process.platform === 'win32') return;
    const installDir = makeTempDir();
    const installPath = makeInstalledCache(installDir, { osName: 'lin' });
    chmodSync(camoufoxExecutablePathForInstall(installPath, 'lin'), 0o644);
    expect(resolveBundledCamoufoxExecutable({ installDir, osName: 'lin' })).toBeNull();
  });

  test('listInstalledInDir ignores staging and corrupt entries', () => {
    const installDir = makeTempDir();
    const validPath = makeInstalledCache(installDir, { osName: 'lin' });
    mkdirSync(join(installDir, 'browsers', 'official', '.staging-hidden'), { recursive: true });
    mkdirSync(join(installDir, 'browsers', 'official', 'broken-version'), { recursive: true });
    writeFileSync(join(installDir, 'browsers', 'official', 'broken-version', 'version.json'), 'not json');

    const installed = listInstalledInDir(installDir);
    expect(installed).toHaveLength(1);
    expect(installed[0].path).toBe(validPath);
    expect(installed[0].version.fullString).toBe(BUNDLED_CAMOUFOX_RELEASE);
  });
});

describe('install lock', () => {
  test('creates the lock file and releases only its own lock', async () => {
    const dir = makeTempDir();
    const lockPath = join(dir, '.install.lock');
    const lock = await acquireInstallLock({ lockPath, token: 'owner' });
    const info = JSON.parse(readFileSync(lockPath, 'utf8'));
    expect(info.pid).toBe(process.pid);
    expect(info.token).toBe('owner');

    writeFileSync(lockPath, JSON.stringify({ pid: 1, hostname: 'other', startedAt: Date.now(), token: 'foreign' }));
    lock.release();
    expect(existsSync(lockPath)).toBe(true);

    rmSync(lockPath);
    const second = await acquireInstallLock({ lockPath, token: 'second' });
    second.release();
    second.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  test('waits for a live lock holder and acquires after release', async () => {
    const dir = makeTempDir();
    const lockPath = join(dir, '.install.lock');
    const first = await acquireInstallLock({ lockPath, token: 'first' });
    let acquired = false;
    const waiting = acquireInstallLock({ lockPath, token: 'second', waitMs: 1000, pollMs: 10 })
      .then((lock) => {
        acquired = true;
        return lock;
      });

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(acquired).toBe(false);
    first.release();
    const second = await waiting;
    expect(acquired).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).token).toBe('second');
    second.release();
  });

  test('takes over a stale lock whose owner process is dead', async () => {
    const dir = makeTempDir();
    const lockPath = join(dir, '.install.lock');
    writeFileSync(lockPath, JSON.stringify({
      pid: 123456,
      hostname: 'test-host',
      startedAt: Date.now(),
      token: 'dead',
    }));
    const lock = await acquireInstallLock({
      lockPath,
      hostname: 'test-host',
      isAlive: () => false,
      token: 'replacement',
    });
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).token).toBe('replacement');
    lock.release();
  });

  test('takes over a lock older than the stale threshold', async () => {
    const dir = makeTempDir();
    const lockPath = join(dir, '.install.lock');
    writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      hostname: 'test-host',
      startedAt: Date.now() - 10_000,
      token: 'old',
    }));
    const lock = await acquireInstallLock({
      lockPath,
      hostname: 'test-host',
      staleMs: 1_000,
      token: 'fresh',
    });
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).token).toBe('fresh');
    lock.release();
  });

  test('fails fast with a clear error when a live lock never releases', async () => {
    const dir = makeTempDir();
    const lockPath = join(dir, '.install.lock');
    const holder = await acquireInstallLock({ lockPath, token: 'holder' });
    await expect(acquireInstallLock({
      lockPath,
      token: 'waiter',
      waitMs: 30,
      pollMs: 5,
    })).rejects.toMatchObject({
      name: 'CamoufoxInstallError',
      code: 'CAMOUFOX_INSTALL_ERROR',
      fatalInstall: true,
    });
    await expect(acquireInstallLock({
      lockPath,
      token: 'waiter',
      waitMs: 30,
      pollMs: 5,
    })).rejects.toThrow(/Timed out waiting for another Camoufox install/);
    holder.release();
  });
});

describe('installCamoufoxRelease', () => {
  test('downloads, verifies, extracts to staging, and atomically installs without touching other versions', async () => {
    const dir = makeTempDir();
    const installDir = join(dir, 'cache');
    mkdirSync(installDir, { recursive: true });
    const otherVersion = join(installDir, 'browsers', 'official', '152.0.4-beta.30-old');
    mkdirSync(otherVersion, { recursive: true });
    writeFileSync(join(otherVersion, 'sentinel'), 'keep me');

    const { zipPath, digest } = writeZipFile(dir);
    const fetcher = makeFakeFetcher({ url: 'https://example.invalid/camoufox.zip', digest });
    const downloadArchive = jest.fn(fakeDownloadFrom(zipPath, digest));
    const logs = [];
    const result = await installCamoufoxRelease({
      fetcher,
      installDir,
      osName: OS_NAME,
      downloadArchive,
      hasSystemUnzipImpl: () => false,
      log: (level, message, fields) => logs.push({ level, message, fields }),
    });

    expect(downloadArchive).toHaveBeenCalledTimes(1);
    expect(result.installed).toBe(true);
    expect(result.alreadyInstalled).toBe(false);
    expect(result.version).toBe(BUNDLED_CAMOUFOX_RELEASE);
    expect(existsSync(result.executablePath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(result.executablePath).mode & 0o111).not.toBe(0);
    }
    const metadata = JSON.parse(readFileSync(join(result.installPath, 'version.json'), 'utf8'));
    expect(metadata).toMatchObject({ version: '158.0.1', build: 'beta.41', sha256: digest });
    expect(JSON.parse(readFileSync(join(installDir, 'config.json'), 'utf8')).active_version)
      .toBe(`browsers/official/${BUNDLED_CAMOUFOX_RELEASE}-${digest.slice(0, 8)}`);
    expect(existsSync(join(installDir, '.0.5_FLAG'))).toBe(true);
    expect(existsSync(join(otherVersion, 'sentinel'))).toBe(true);
    expect(readdirSync(installDir).filter((name) => name.startsWith('.staging-'))).toEqual([]);
    expect(existsSync(join(installDir, '.install.lock'))).toBe(false);
    expect(logs.some((entry) => entry.message === 'Camoufox installed')).toBe(true);
  });

  test('uses system unzip when available', async () => {
    const dir = makeTempDir();
    const installDir = join(dir, 'cache');
    const { zipPath, digest } = writeZipFile(dir);
    const fetcher = makeFakeFetcher({ url: 'https://example.invalid/camoufox.zip', digest });
    const extractWithSystemUnzipImpl = jest.fn(extractZipWithSystemUnzip);
    const extractWithAdmZipImpl = jest.fn(extractZipWithAdmZip);

    const result = await installCamoufoxRelease({
      fetcher,
      installDir,
      osName: OS_NAME,
      downloadArchive: fakeDownloadFrom(zipPath, digest),
      hasSystemUnzipImpl: () => true,
      extractWithSystemUnzip: extractWithSystemUnzipImpl,
      extractWithAdmZip: extractWithAdmZipImpl,
    });

    expect(result.installed).toBe(true);
    expect(extractWithSystemUnzipImpl).toHaveBeenCalledTimes(1);
    expect(extractWithAdmZipImpl).not.toHaveBeenCalled();
  });

  test('falls back to AdmZip in the installer process when system unzip is unavailable', async () => {
    const dir = makeTempDir();
    const installDir = join(dir, 'cache');
    const { zipPath, digest } = writeZipFile(dir);
    const fetcher = makeFakeFetcher({ url: 'https://example.invalid/camoufox.zip', digest });
    const extractWithAdmZipImpl = jest.fn(extractZipWithAdmZip);

    const result = await installCamoufoxRelease({
      fetcher,
      installDir,
      osName: OS_NAME,
      downloadArchive: fakeDownloadFrom(zipPath, digest),
      hasSystemUnzipImpl: () => false,
      extractWithAdmZip: extractWithAdmZipImpl,
    });

    expect(result.installed).toBe(true);
    expect(extractWithAdmZipImpl).toHaveBeenCalledTimes(1);
  });

  test('is a no-op when the pinned browser is already installed and valid', async () => {
    const dir = makeTempDir();
    const installDir = join(dir, 'cache');
    makeInstalledCache(installDir, { osName: OS_NAME });
    const fetcher = makeFakeFetcher({ url: 'https://example.invalid/camoufox.zip', digest: 'a'.repeat(64) });
    const downloadArchive = jest.fn();

    const result = await installCamoufoxRelease({
      fetcher,
      installDir,
      osName: OS_NAME,
      downloadArchive,
    });

    expect(result.alreadyInstalled).toBe(true);
    expect(result.installed).toBe(false);
    expect(downloadArchive).not.toHaveBeenCalled();
  });

  test('cleans up staging and lock on download failure without touching existing installs', async () => {
    const dir = makeTempDir();
    const installDir = join(dir, 'cache');
    const existing = makeInstalledCache(installDir, { osName: OS_NAME, release: '152.0.4-beta.30' });
    const fetcher = makeFakeFetcher({ url: 'https://example.invalid/camoufox.zip', digest: 'b'.repeat(64) });

    await expect(installCamoufoxRelease({
      fetcher,
      installDir,
      osName: OS_NAME,
      downloadArchive: async ({ filePath }) => {
        writeFileSync(filePath, 'partial');
        throw new Error('network down');
      },
    })).rejects.toMatchObject({
      name: 'CamoufoxInstallError',
      fatalInstall: true,
    });

    expect(existsSync(existing)).toBe(true);
    expect(existsSync(join(installDir, 'browsers', 'official', `${BUNDLED_CAMOUFOX_RELEASE}-${'b'.repeat(8)}`))).toBe(false);
    expect(readdirSync(installDir).filter((name) => name.startsWith('.staging-'))).toEqual([]);
    expect(existsSync(join(installDir, '.install.lock'))).toBe(false);
  });

  test('leaves an incomplete target in place until a new extraction succeeds, then replaces it', async () => {
    const dir = makeTempDir();
    const installDir = join(dir, 'cache');
    const { zipPath, digest } = writeZipFile(dir);
    const fetcher = makeFakeFetcher({ url: 'https://example.invalid/camoufox.zip', digest });
    const targetPath = join(installDir, 'browsers', 'official', `${BUNDLED_CAMOUFOX_RELEASE}-${digest.slice(0, 8)}`);
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(targetPath, 'version.json'), JSON.stringify({ version: '158.0.1', build: 'beta.41' }));
    writeFileSync(join(targetPath, 'sentinel'), 'incomplete');

    const failing = installCamoufoxRelease({
      fetcher,
      installDir,
      osName: OS_NAME,
      downloadArchive: fakeDownloadFrom(zipPath, digest),
      hasSystemUnzipImpl: () => false,
      extractWithAdmZip: async () => {
        throw new Error('extract failed');
      },
    });
    await expect(failing).rejects.toThrow(/extract failed/);
    expect(existsSync(join(targetPath, 'sentinel'))).toBe(true);
    expect(readdirSync(installDir).filter((name) => name.startsWith('.staging-'))).toEqual([]);
    expect(existsSync(join(installDir, '.install.lock'))).toBe(false);

    const replaced = await installCamoufoxRelease({
      fetcher,
      installDir,
      osName: OS_NAME,
      downloadArchive: fakeDownloadFrom(zipPath, digest),
      hasSystemUnzipImpl: () => false,
    });
    expect(replaced.installed).toBe(true);
    expect(existsSync(join(targetPath, 'sentinel'))).toBe(false);
    expect(existsSync(replaced.executablePath)).toBe(true);
  });

  test('fails fast when the extracted archive is not a valid Camoufox bundle', async () => {
    const dir = makeTempDir();
    const installDir = join(dir, 'cache');
    const { zipPath, digest } = writeZipFile(dir);
    const fetcher = makeFakeFetcher({ url: 'https://example.invalid/camoufox.zip', digest });

    await expect(installCamoufoxRelease({
      fetcher,
      installDir,
      osName: OS_NAME,
      downloadArchive: fakeDownloadFrom(zipPath, digest),
      hasSystemUnzipImpl: () => false,
      extractWithAdmZip: async ({ destDir }) => {
        writeFileSync(join(destDir, 'not-a-browser.txt'), 'nope');
      },
    })).rejects.toThrow(/did not contain a valid .* browser bundle/);

    expect(readdirSync(installDir).filter((name) => name.startsWith('.staging-'))).toEqual([]);
    expect(existsSync(join(installDir, '.install.lock'))).toBe(false);
  });

  test('times out and fails fast when another process holds the lock', async () => {
    const dir = makeTempDir();
    const installDir = join(dir, 'cache');
    mkdirSync(installDir, { recursive: true });
    const lockPath = join(installDir, '.install.lock');
    const holder = await acquireInstallLock({ lockPath, token: 'holder' });
    const fetcher = makeFakeFetcher({ url: 'https://example.invalid/camoufox.zip', digest: 'c'.repeat(64) });

    await expect(installCamoufoxRelease({
      fetcher,
      installDir,
      osName: OS_NAME,
      lockOptions: { waitMs: 30, pollMs: 5 },
      downloadArchive: jest.fn(),
    })).rejects.toThrow(/Timed out waiting for another Camoufox install/);
    expect(existsSync(lockPath)).toBe(true);
    holder.release();
  });
});

describe('archive download and extraction helpers', () => {
  test('downloadArchiveWithSha256 streams to disk and verifies the hash', async () => {
    const buffer = makeSyntheticZip();
    const server = await startZipServer(buffer);
    const dir = makeTempDir();
    const filePath = join(dir, 'download.zip');
    try {
      const result = await downloadArchiveWithSha256({
        url: server.url,
        filePath,
        expectedSha256: sha256(buffer),
      });
      expect(result.bytes).toBe(buffer.length);
      expect(result.sha256).toBe(sha256(buffer));
      expect(readFileSync(filePath)).toEqual(buffer);
    } finally {
      await server.close();
    }
  });

  test('downloadArchiveWithSha256 rejects a checksum mismatch and HTTP errors', async () => {
    const buffer = makeSyntheticZip();
    const server = await startZipServer(buffer);
    const dir = makeTempDir();
    try {
      await expect(downloadArchiveWithSha256({
        url: server.url,
        filePath: join(dir, 'wrong.zip'),
        expectedSha256: '0'.repeat(64),
      })).rejects.toThrow(/Checksum mismatch/);
    } finally {
      await server.close();
    }

    const errorServer = createServer((req, res) => {
      res.writeHead(500);
      res.end('nope');
    });
    await new Promise((resolve) => errorServer.listen(0, '127.0.0.1', resolve));
    const { port } = errorServer.address();
    try {
      await expect(downloadArchiveWithSha256({
        url: `http://127.0.0.1:${port}/camoufox.zip`,
        filePath: join(dir, 'error.zip'),
        expectedSha256: '0'.repeat(64),
      })).rejects.toThrow(/HTTP 500/);
    } finally {
      await new Promise((resolve) => errorServer.close(resolve));
    }
  });

  test('extracts a synthetic zip with AdmZip and system unzip when available', () => {
    const dir = makeTempDir();
    const { zipPath } = writeZipFile(dir);
    const admDir = join(dir, 'adm');
    mkdirSync(admDir);
    extractZipWithAdmZip({ zipPath, destDir: admDir });
    expect(existsSync(join(admDir, 'nested', 'readme.txt'))).toBe(true);

    if (hasSystemUnzip()) {
      const sysDir = join(dir, 'sys');
      mkdirSync(sysDir);
      extractZipWithSystemUnzip({ zipPath, destDir: sysDir });
      expect(existsSync(join(sysDir, 'nested', 'readme.txt'))).toBe(true);
    }
  });
});

describe('runCamoufoxInstallChild', () => {
  function makeFakeChild() {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = jest.fn(() => true);
    return child;
  }

  test('spawns the installer script and resolves on exit 0', async () => {
    const child = makeFakeChild();
    const spawnImpl = jest.fn(() => child);
    const logs = [];
    const resultPromise = runCamoufoxInstallChild({
      spawnImpl,
      execPath: '/fake/node',
      scriptPath: '/fake/install.js',
      env: { TEST_ENV: '1' },
      log: (level, message, fields) => logs.push({ level, message, fields }),
    });

    expect(existsSync(CAMOUFOX_INSTALL_SCRIPT)).toBe(true);
    expect(spawnImpl).toHaveBeenCalledWith('/fake/node', ['/fake/install.js'], expect.objectContaining({
      env: { TEST_ENV: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }));
    child.stdout.write('line one\nline two');
    child.stderr.write('warning line\n');
    child.emit('close', 0, null);

    await expect(resultPromise).resolves.toMatchObject({
      code: 0,
      signal: null,
      stdout: 'line one\nline two',
      stderr: 'warning line\n',
    });
    expect(logs).toEqual(expect.arrayContaining([
      { level: 'info', message: 'camoufox installer', fields: { line: 'line one' } },
      { level: 'warn', message: 'camoufox installer', fields: { line: 'warning line' } },
    ]));
  });

  test('rejects with a CamoufoxInstallError on non-zero exit and includes stderr', async () => {
    const child = makeFakeChild();
    const resultPromise = runCamoufoxInstallChild({
      spawnImpl: () => child,
      timeoutMs: 0,
    });
    child.stderr.write('download failed: socket hang up\n');
    child.emit('close', 1, null);

    const error = await resultPromise.catch((err) => err);
    expect(error).toBeInstanceOf(CamoufoxInstallError);
    expect(error.fatalInstall).toBe(true);
    expect(error.message).toMatch(/exit code 1/);
    expect(error.message).toMatch(/socket hang up/);
    expect(error.remediation).toMatch(/npx camoufox fetch/);
  });

  test('rejects when the child cannot be spawned', async () => {
    const child = makeFakeChild();
    const resultPromise = runCamoufoxInstallChild({
      spawnImpl: () => child,
      timeoutMs: 0,
    });
    child.emit('error', new Error('ENOENT'));
    await expect(resultPromise).rejects.toThrow(/Failed to start Camoufox installer: ENOENT/);

    await expect(runCamoufoxInstallChild({
      spawnImpl: () => {
        throw new Error('spawn refused');
      },
      timeoutMs: 0,
    })).rejects.toThrow(/Failed to start Camoufox installer: spawn refused/);
  });

  test('kills the child and fails fast on timeout', async () => {
    const child = makeFakeChild();
    const error = await runCamoufoxInstallChild({
      spawnImpl: () => child,
      timeoutMs: 20,
      killGraceMs: 5,
    }).catch((err) => err);
    expect(error).toBeInstanceOf(CamoufoxInstallError);
    expect(error.message).toMatch(/timed out/);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });
});

describe('ensureBundledCamoufoxExecutable', () => {
  test('returns an already-valid install without spawning the installer', async () => {
    const installed = { executablePath: '/cache/camoufox-bin', installPath: '/cache' };
    const runInstaller = jest.fn();
    await expect(ensureBundledCamoufoxExecutable({
      resolveInstalled: () => installed,
      runInstaller,
    })).resolves.toBe(installed);
    expect(runInstaller).not.toHaveBeenCalled();
  });

  test('runs the installer once when the browser is missing and re-checks', async () => {
    let installed = null;
    const runInstaller = jest.fn(async () => {
      installed = { executablePath: '/cache/camoufox-bin', installPath: '/cache' };
    });
    const result = await ensureBundledCamoufoxExecutable({
      resolveInstalled: () => installed,
      runInstaller,
    });
    expect(runInstaller).toHaveBeenCalledTimes(1);
    expect(result.executablePath).toBe('/cache/camoufox-bin');
  });

  test('fails fast if the installer exits but binaries remain missing', async () => {
    const runInstaller = jest.fn().mockResolvedValue(undefined);
    const error = await ensureBundledCamoufoxExecutable({
      resolveInstalled: () => null,
      runInstaller,
    }).catch((err) => err);
    expect(runInstaller).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(CamoufoxInstallError);
    expect(error.fatalInstall).toBe(true);
    expect(error.message).toMatch(/still not installed/);
    expect(error.remediation).toMatch(/npx camoufox fetch/);
  });

  test('wraps unexpected installer errors as fatal install errors', async () => {
    await expect(ensureBundledCamoufoxExecutable({
      resolveInstalled: () => null,
      runInstaller: async () => {
        throw new Error('boom');
      },
    })).rejects.toMatchObject({
      name: 'CamoufoxInstallError',
      fatalInstall: true,
    });
  });
});

describe('installBundledCamoufox', () => {
  test('wraps release metadata failures and treats optional asset failures as warnings', async () => {
    await expect(installBundledCamoufox({
      createFetcher: () => ({ init: async () => { throw new Error('github unreachable'); } }),
    })).rejects.toMatchObject({
      name: 'CamoufoxInstallError',
      fatalInstall: true,
    });

    const dir = makeTempDir();
    const installDir = join(dir, 'cache');
    const { zipPath, digest } = writeZipFile(dir);
    const fetcher = makeFakeFetcher({ url: 'https://example.invalid/camoufox.zip', digest });
    const logs = [];
    const result = await installBundledCamoufox({
      createFetcher: () => ({ init: async () => fetcher }),
      installDir,
      osName: OS_NAME,
      downloadArchive: fakeDownloadFrom(zipPath, digest),
      hasSystemUnzipImpl: () => false,
      shouldDownloadGeoIp: () => true,
      downloadGeoIp: async () => { throw new Error('geoip down'); },
      downloadModel: async () => { throw new Error('model down'); },
      log: (level, message) => logs.push({ level, message }),
    });
    expect(result.installed).toBe(true);
    expect(logs.some((entry) => entry.level === 'warn' && /GeoIP/.test(entry.message))).toBe(true);
    expect(logs.some((entry) => entry.level === 'warn' && /fingerprint model/.test(entry.message))).toBe(true);
  });
});

describe('child-process installer integration', () => {
  function runInstallerChild(script, env = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        cwd: repoRoot,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
  }

  test('installs a synthetic zip in a child process without blocking the parent event loop', async () => {
    const buffer = makeSyntheticZip(OS_NAME);
    const digest = sha256(buffer);
    let server;
    const installDir = join(makeTempDir(), 'cache');
    // Delay the response slightly so the parent has time to observe its loop.
    server = createServer((req, res) => {
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(buffer.length),
      });
      const mid = Math.floor(buffer.length / 2);
      res.write(buffer.subarray(0, mid));
      setTimeout(() => res.end(buffer.subarray(mid)), 120);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/camoufox.zip`;
    const moduleUrl = new URL('../../lib/camoufox-install.js', import.meta.url).href;
    const script = `
      import { installBundledCamoufox } from ${JSON.stringify(moduleUrl)};
      const fetcher = {
        githubRepo: 'daijro/camoufox',
        version: '158.0.1',
        build: 'beta.41',
        verstr: '158.0.1-beta.41',
        isPrerelease: false,
        url: ${JSON.stringify(url)},
        installedSha256: ${JSON.stringify(digest)},
        _selectedVersion: {
          sha256: ${JSON.stringify(digest)},
          sha8: ${JSON.stringify(digest.slice(0, 8))},
          toMetadata: () => ({ version: '158.0.1', build: 'beta.41', prerelease: false, sha256: ${JSON.stringify(digest)}, created_at: null, interface: 1 }),
        },
      };
      const result = await installBundledCamoufox({
        createFetcher: () => ({ init: async () => fetcher }),
        installDir: ${JSON.stringify(installDir)},
        osName: ${JSON.stringify(OS_NAME)},
        shouldDownloadGeoIp: () => false,
        downloadModel: async () => {},
        log: (level, message) => console.log('CHILD_LOG', level, message),
      });
      console.log('CHILD_RESULT', JSON.stringify({ installed: result.installed, executablePath: result.executablePath }));
    `;

    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 10);
    let result;
    try {
      result = await runInstallerChild(script);
    } finally {
      clearInterval(ticker);
      await new Promise((resolve) => server.close(resolve));
    }

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/CHILD_RESULT/);
    expect(ticks).toBeGreaterThan(2);
    const resolved = resolveBundledCamoufoxExecutable({ installDir, osName: OS_NAME });
    expect(resolved).not.toBeNull();
    expect(existsSync(resolved.executablePath)).toBe(true);
    expect(readdirSync(installDir).filter((name) => name.startsWith('.staging-'))).toEqual([]);
    expect(existsSync(join(installDir, '.install.lock'))).toBe(false);
  }, 30000);

  test('falls back to AdmZip in the child process when system unzip is unavailable', async () => {
    const dir = makeTempDir();
    const installDir = join(dir, 'cache');
    const { zipPath, digest } = writeZipFile(dir, makeSyntheticZip(OS_NAME));
    const moduleUrl = new URL('../../lib/camoufox-install.js', import.meta.url).href;
    const script = `
      import { installBundledCamoufox } from ${JSON.stringify(moduleUrl)};
      const fetcher = {
        githubRepo: 'daijro/camoufox',
        version: '158.0.1',
        build: 'beta.41',
        verstr: '158.0.1-beta.41',
        isPrerelease: false,
        url: 'https://example.invalid/camoufox.zip',
        installedSha256: ${JSON.stringify(digest)},
        _selectedVersion: {
          sha256: ${JSON.stringify(digest)},
          sha8: ${JSON.stringify(digest.slice(0, 8))},
          toMetadata: () => ({ version: '158.0.1', build: 'beta.41', prerelease: false, sha256: ${JSON.stringify(digest)}, created_at: null, interface: 1 }),
        },
      };
      const result = await installBundledCamoufox({
        createFetcher: () => ({ init: async () => fetcher }),
        installDir: ${JSON.stringify(installDir)},
        osName: ${JSON.stringify(OS_NAME)},
        downloadArchive: async ({ filePath }) => {
          const { copyFileSync } = await import('node:fs');
          copyFileSync(${JSON.stringify(zipPath)}, filePath);
          return { sha256: ${JSON.stringify(digest)}, bytes: ${readFileSync(zipPath).length} };
        },
        hasSystemUnzipImpl: () => false,
        shouldDownloadGeoIp: () => false,
        downloadModel: async () => {},
      });
      console.log('CHILD_RESULT', JSON.stringify({ installed: result.installed, executablePath: result.executablePath }));
    `;

    const result = await runInstallerChild(script);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/CHILD_RESULT/);
    expect(resolveBundledCamoufoxExecutable({ installDir, osName: OS_NAME })).not.toBeNull();
  }, 30000);

  test('fails fast in the child when another live process holds the install lock', async () => {
    const dir = makeTempDir();
    const installDir = join(dir, 'cache');
    mkdirSync(installDir, { recursive: true });
    const lockPath = join(installDir, '.install.lock');
    writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      hostname: (await import('node:os')).hostname(),
      startedAt: Date.now(),
      token: 'parent-holder',
    }));
    const moduleUrl = new URL('../../lib/camoufox-install.js', import.meta.url).href;
    const script = `
      import { installBundledCamoufox } from ${JSON.stringify(moduleUrl)};
      try {
        await installBundledCamoufox({
          createFetcher: () => ({ init: async () => ({}) }),
          installDir: ${JSON.stringify(installDir)},
          lockOptions: { waitMs: 50, pollMs: 10 },
        });
        process.exit(2);
      } catch (error) {
        console.error('CHILD_ERROR', error.name, error.message);
        process.exit(1);
      }
    `;
    const result = await runInstallerChild(script);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/CamoufoxInstallError/);
    expect(result.stderr).toMatch(/Timed out waiting for another Camoufox install/);
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).token).toBe('parent-holder');
  }, 30000);
});
