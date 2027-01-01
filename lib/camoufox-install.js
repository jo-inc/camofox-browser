/**
 * Runtime installer for the pinned Camoufox browser.
 *
 * The server spawns this module as a child process when the browser is
 * missing, so downloading, checksum verification and extraction never block
 * the server event loop or inflate its external memory. Installs are
 * serialized with a lock file, extracted into a staging directory and moved
 * into place with a rename only after the archive is verified and extracted.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { INSTALL_DIR, OS_NAME, RepoConfig } from 'camoufox';
import { allowGeoip, downloadMmdb } from 'camoufox/dist/geolocation.js';
import { unzip as unzipWithAdmZip } from 'camoufox/dist/pkgman.js';
import { ensureModel } from 'fpgen-js';
import {
  BUNDLED_CAMOUFOX_RELEASE,
  CompatibleCamoufoxFetcher,
  resolveBundledCamoufoxExecutable,
  validateCamoufoxInstall,
} from './camoufox-download.js';

export const CAMOUFOX_INSTALL_REMEDIATION =
  'run `npx camoufox fetch` (or `npm run fetch-bin`) then restart the server';

const LOCK_FILE_NAME = '.install.lock';
const LOCK_STALE_MS = 30 * 60 * 1000;
const LOCK_WAIT_MS = 15 * 60 * 1000;
const LOCK_POLL_MS = 500;

export class CamoufoxInstallError extends Error {
  constructor(message, { remediation = CAMOUFOX_INSTALL_REMEDIATION, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CamoufoxInstallError';
    this.code = 'CAMOUFOX_INSTALL_ERROR';
    this.fatalInstall = true;
    this.remediation = remediation;
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function defaultIsProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readLockInfo(lockPath) {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function lockIsStale({ lockPath, info, nowMs, staleMs, isAlive, hostname }) {
  let stat;
  try {
    stat = statSync(lockPath);
  } catch {
    return false;
  }
  const startedAt = Number(info?.startedAt) || stat.mtimeMs;
  if (nowMs - startedAt > staleMs) return true;
  if (info && info.hostname === hostname && Number.isInteger(info.pid) && !isAlive(info.pid)) {
    return true;
  }
  if (!info && nowMs - stat.mtimeMs > 5000) return true;
  return false;
}

export async function acquireInstallLock({
  lockPath,
  staleMs = LOCK_STALE_MS,
  waitMs = LOCK_WAIT_MS,
  pollMs = LOCK_POLL_MS,
  now = Date.now,
  isAlive = defaultIsProcessAlive,
  hostname = os.hostname(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  token = randomUUID(),
} = {}) {
  if (!lockPath) throw new Error('acquireInstallLock requires a lockPath');
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify({
          pid: process.pid,
          hostname,
          startedAt: now(),
          token,
        }));
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        lockPath,
        token,
        release() {
          if (released) return;
          released = true;
          const current = readLockInfo(lockPath);
          if (current?.token !== token) return;
          try {
            unlinkSync(lockPath);
          } catch {
            // Already removed.
          }
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const info = readLockInfo(lockPath);
      if (lockIsStale({ lockPath, info, nowMs: now(), staleMs, isAlive, hostname })) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Another waiter removed it first.
        }
        continue;
      }
      if (now() >= deadline) {
        const holder = info?.pid
          ? ` (pid ${info.pid}${info.hostname ? ` on ${info.hostname}` : ''})`
          : '';
        throw new CamoufoxInstallError(
          `Timed out waiting for another Camoufox install to finish${holder}; lock file: ${lockPath}`,
          { remediation: `wait for the other install to finish, or remove ${lockPath} if it is stale, then restart the server` },
        );
      }
      await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
    }
  }
}

function repoNameFor(fetcher) {
  const repo = fetcher.githubRepo;
  try {
    for (const config of RepoConfig.loadRepos()) {
      if (config.repos.includes(repo)) return config.name.toLowerCase();
    }
  } catch {
    // Fall through to the repository owner.
  }
  return String(repo || 'official').split('/')[0].toLowerCase();
}

function versionFolderFor(fetcher) {
  const sha256 = fetcher._selectedVersion?.sha256 ?? fetcher.installedSha256 ?? null;
  const sha8 = fetcher._selectedVersion?.sha8 ?? (sha256 ? sha256.slice(0, 8) : '');
  return {
    versionFolder: `${fetcher.version}-${fetcher.build}${sha8 ? `-${sha8}` : ''}`,
    expectedSha256: sha256,
  };
}

export async function downloadArchiveWithSha256({
  url,
  filePath,
  expectedSha256,
  fetchImpl = globalThis.fetch,
  log = () => {},
}) {
  let response;
  try {
    response = await fetchImpl(url, { redirect: 'follow' });
  } catch (error) {
    throw new CamoufoxInstallError(`Failed to download Camoufox from ${url}: ${errorMessage(error)}`, { cause: error });
  }
  if (!response?.ok || !response.body) {
    throw new CamoufoxInstallError(
      `Failed to download Camoufox from ${url}: HTTP ${response?.status ?? 'unknown'} ${response?.statusText ?? ''}`.trim(),
    );
  }
  const hash = createHash('sha256');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(filePath));
  const sha256 = hash.digest('hex');
  if (expectedSha256) {
    if (sha256 !== expectedSha256.toLowerCase()) {
      throw new CamoufoxInstallError(
        `Checksum mismatch for Camoufox download: expected sha256 ${expectedSha256.toLowerCase()}, got ${sha256}`,
        { remediation: 'retry the install; if it persists, run `npx camoufox fetch` and restart the server' },
      );
    }
  } else {
    log('warn', 'no sha256 published for Camoufox asset; skipping checksum verification', { url });
  }
  return { sha256, bytes };
}

export function hasSystemUnzip() {
  if (process.platform === 'win32') return false;
  const result = spawnSync('unzip', ['-v'], { stdio: 'ignore', windowsHide: true });
  return result.status === 0;
}

export function extractZipWithSystemUnzip({ zipPath, destDir }) {
  const result = spawnSync('unzip', ['-q', '-o', zipPath, '-d', destDir], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) {
    throw new CamoufoxInstallError(`Failed to run system unzip: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().slice(-1000);
    throw new CamoufoxInstallError(
      `System unzip failed with exit code ${result.status}${detail ? `: ${detail}` : ''}`,
    );
  }
}

export function extractZipWithAdmZip({ zipPath, destDir }) {
  unzipWithAdmZip(zipPath, destDir, '', false);
}

function chmodTreeSync(dir, mode) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      chmodSync(entryPath, mode);
      chmodTreeSync(entryPath, mode);
    } else {
      chmodSync(entryPath, mode);
    }
  }
  chmodSync(dir, mode);
}

export function makeInstallExecutable(dir) {
  if (process.platform === 'win32') return;
  const result = spawnSync('chmod', ['-R', '755', dir], { stdio: 'ignore', windowsHide: true });
  if (result.error || result.status !== 0) {
    chmodTreeSync(dir, 0o755);
  }
}

function writeActiveVersion(installDir, relativePath) {
  const configPath = path.join(installDir, 'config.json');
  let config = {};
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed;
  } catch {
    // Missing or corrupt config: start fresh.
  }
  config.active_version = relativePath;
  const tempPath = `${configPath}.${process.pid}.tmp`;
  writeFileSync(tempPath, JSON.stringify(config, null, 2));
  renameSync(tempPath, configPath);
}

export async function installCamoufoxRelease({
  fetcher,
  installDir = INSTALL_DIR,
  osName = OS_NAME,
  lockPath = path.join(installDir, LOCK_FILE_NAME),
  lockOptions = {},
  fetchImpl = globalThis.fetch,
  downloadArchive = downloadArchiveWithSha256,
  hasSystemUnzipImpl = hasSystemUnzip,
  extractWithSystemUnzip = extractZipWithSystemUnzip,
  extractWithAdmZip = extractZipWithAdmZip,
  makeExecutable = makeInstallExecutable,
  log = () => {},
  now = Date.now,
} = {}) {
  if (!fetcher) throw new Error('installCamoufoxRelease requires a fetcher');
  mkdirSync(installDir, { recursive: true });
  const lock = await acquireInstallLock({ lockPath, ...lockOptions });
  const stagingDirs = [];
  try {
    const alreadyInstalled = resolveBundledCamoufoxExecutable({ installDir, osName });
    if (alreadyInstalled) {
      log('info', 'Camoufox browser already installed', { executablePath: alreadyInstalled.executablePath });
      return { ...alreadyInstalled, installed: false, alreadyInstalled: true };
    }
    const repoName = repoNameFor(fetcher);
    const { versionFolder, expectedSha256 } = versionFolderFor(fetcher);
    const installPath = path.join(installDir, 'browsers', repoName, versionFolder);
    const relativePath = `browsers/${repoName}/${versionFolder}`;
    const stagingDir = path.join(installDir, `.staging-${process.pid}-${randomUUID().slice(0, 8)}`);
    stagingDirs.push(stagingDir);
    const extractDir = path.join(stagingDir, 'extract');
    mkdirSync(extractDir, { recursive: true });
    const zipPath = path.join(stagingDir, 'camoufox.zip');

    log('info', 'downloading Camoufox archive', { url: fetcher.url, release: fetcher.verstr, installPath });
    const downloadStarted = now();
    const download = await downloadArchive({
      url: fetcher.url,
      filePath: zipPath,
      expectedSha256,
      fetchImpl,
      log,
    });
    log('info', 'downloaded Camoufox archive', {
      bytes: download.bytes,
      sha256: download.sha256,
      ms: now() - downloadStarted,
    });

    log('info', 'extracting Camoufox archive', { installPath });
    const extractStarted = now();
    if (hasSystemUnzipImpl()) {
      await extractWithSystemUnzip({ zipPath, destDir: extractDir });
    } else {
      log('info', 'system unzip unavailable; extracting with AdmZip in installer process');
      await extractWithAdmZip({ zipPath, destDir: extractDir });
    }
    log('info', 'extracted Camoufox archive', { ms: now() - extractStarted });

    const metadata = fetcher._selectedVersion?.toMetadata
      ? fetcher._selectedVersion.toMetadata()
      : {
          version: fetcher.version,
          build: fetcher.build,
          prerelease: fetcher.isPrerelease ?? false,
          sha256: expectedSha256,
          created_at: fetcher.installedCreatedAt ?? null,
          interface: fetcher.installedInterface ?? 1,
        };
    writeFileSync(path.join(extractDir, 'version.json'), JSON.stringify(metadata));
    if (osName !== 'win') makeExecutable(extractDir);
    const validated = validateCamoufoxInstall(extractDir, { osName });
    if (!validated) {
      throw new CamoufoxInstallError(
        `Camoufox archive did not contain a valid ${osName} browser bundle (missing executable, properties.json, application.ini, or fontconfig)`,
        { remediation: 'retry the install; if it persists, run `npx camoufox fetch` and restart the server' },
      );
    }

    if (existsSync(installPath)) {
      const existing = validateCamoufoxInstall(installPath, { osName });
      if (existing) {
        log('info', 'Camoufox browser already installed at target path', { installPath });
        return { ...existing, version: fetcher.verstr, installed: false, alreadyInstalled: true };
      }
      log('warn', 'removing incomplete Camoufox install before replacing it', { installPath });
      rmSync(installPath, { recursive: true, force: true });
    }
    mkdirSync(path.dirname(installPath), { recursive: true });
    renameSync(extractDir, installPath);
    writeActiveVersion(installDir, relativePath);
    writeFileSync(path.join(installDir, '.0.5_FLAG'), '');
    const installed = validateCamoufoxInstall(installPath, { osName });
    if (!installed) {
      throw new CamoufoxInstallError(`Camoufox installed at ${installPath} but failed validation`);
    }
    log('info', 'Camoufox installed', { installPath, executablePath: installed.executablePath });
    return { ...installed, version: fetcher.verstr, installed: true, alreadyInstalled: false };
  } catch (error) {
    if (error instanceof CamoufoxInstallError) throw error;
    throw new CamoufoxInstallError(`Camoufox install failed: ${errorMessage(error)}`, { cause: error });
  } finally {
    lock.release();
    for (const dir of stagingDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

export async function installBundledCamoufox({
  createFetcher = () => new CompatibleCamoufoxFetcher(),
  shouldDownloadGeoIp = allowGeoip,
  downloadGeoIp = downloadMmdb,
  downloadModel = ensureModel,
  log = () => {},
  ...installOptions
} = {}) {
  let fetcher;
  try {
    fetcher = await createFetcher().init();
  } catch (error) {
    throw new CamoufoxInstallError(
      `Failed to resolve Camoufox ${BUNDLED_CAMOUFOX_RELEASE} release metadata: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  const result = await installCamoufoxRelease({ fetcher, log, ...installOptions });
  try {
    if (shouldDownloadGeoIp()) await downloadGeoIp();
  } catch (error) {
    log('warn', 'failed to download GeoIP database', { error: errorMessage(error) });
  }
  try {
    await downloadModel();
  } catch (error) {
    log('warn', 'failed to download fingerprint model', { error: errorMessage(error) });
  }
  return result;
}

export const CAMOUFOX_INSTALL_SCRIPT = fileURLToPath(new URL('./camoufox-install.js', import.meta.url));

export function runCamoufoxInstallChild({
  spawnImpl = spawn,
  execPath = process.execPath,
  scriptPath = CAMOUFOX_INSTALL_SCRIPT,
  env = process.env,
  timeoutMs = 30 * 60 * 1000,
  killGraceMs = 5000,
  log = () => {},
} = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(execPath, [scriptPath], {
        env: { ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      reject(new CamoufoxInstallError(
        `Failed to start Camoufox installer: ${errorMessage(error)}`,
        { cause: error },
      ));
      return;
    }
    let settled = false;
    let timer = null;
    let stdout = '';
    let stderr = '';
    const lineBuffers = { stdout: '', stderr: '' };
    const finish = (callback) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      callback();
    };
    const emitLines = (streamName, chunk) => {
      const combined = lineBuffers[streamName] + chunk.toString();
      const lines = combined.split(/\r?\n/);
      lineBuffers[streamName] = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
          log(streamName === 'stderr' ? 'warn' : 'info', 'camoufox installer', { line: trimmed });
        }
      }
    };
    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString();
      stdout = (stdout + text).slice(-8192);
      emitLines('stdout', chunk);
    });
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString();
      stderr = (stderr + text).slice(-8192);
      emitLines('stderr', chunk);
    });
    child.on('error', (error) => {
      finish(() => reject(new CamoufoxInstallError(
        `Failed to start Camoufox installer: ${errorMessage(error)}`,
        { cause: error },
      )));
    });
    child.on('close', (code, signal) => {
      finish(() => {
        if (code === 0) {
          resolve({ code, signal, stdout, stderr });
          return;
        }
        const detail = (stderr || stdout || '').trim().slice(-1000);
        const status = signal ? `signal ${signal}` : `exit code ${code}`;
        reject(new CamoufoxInstallError(
          `Camoufox installer failed (${status})${detail ? `: ${detail}` : ''}`,
        ));
      });
    });
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const timeoutError = new CamoufoxInstallError(
          `Camoufox installer timed out after ${Math.round(timeoutMs / 1000)}s`,
        );
        try {
          child.kill('SIGTERM');
        } catch {
          // Already gone.
        }
        const hardKill = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already gone.
          }
        }, killGraceMs);
        hardKill.unref?.();
        finish(() => reject(timeoutError));
      }, timeoutMs);
    }
  });
}

export async function ensureBundledCamoufoxExecutable({
  resolveInstalled = resolveBundledCamoufoxExecutable,
  runInstaller = runCamoufoxInstallChild,
  log = () => {},
} = {}) {
  const existing = resolveInstalled();
  if (existing) return existing;
  log('info', 'Camoufox browser not installed; running installer in child process');
  try {
    await runInstaller({ log });
  } catch (error) {
    if (error instanceof CamoufoxInstallError) throw error;
    throw new CamoufoxInstallError(`Camoufox install failed: ${errorMessage(error)}`, { cause: error });
  }
  const installed = resolveInstalled();
  if (!installed) {
    throw new CamoufoxInstallError(
      `Camoufox ${BUNDLED_CAMOUFOX_RELEASE} is still not installed after running the installer; ${CAMOUFOX_INSTALL_REMEDIATION}`,
    );
  }
  return installed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const childLog = (level, message, fields = {}) => {
    const suffix = Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : '';
    const stream = level === 'info' ? process.stdout : process.stderr;
    stream.write(`[camoufox-install] ${message}${suffix}\n`);
  };
  installBundledCamoufox({ log: childLog })
    .then((result) => {
      process.stdout.write(`[camoufox-install] ready: ${result.executablePath}\n`);
    })
    .catch((error) => {
      process.stderr.write(`[camoufox-install] error: ${errorMessage(error)}\n`);
      if (error?.remediation) {
        process.stderr.write(`[camoufox-install] remediation: ${error.remediation}\n`);
      }
      process.exitCode = 1;
    });
}
