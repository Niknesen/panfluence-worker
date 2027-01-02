// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { execFile as execFileCb } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { atomicWriteFile } from './checkpoint.mjs';
import { buildSpawnSpec, detectCommand, isTransientExecTimeoutError, panfluenceHome } from './platform.mjs';

const execFileAsync = promisify(execFileCb);

export const AUTO_UPDATE_EXIT_CODE = 75;
export const ALREADY_RUNNING_EXIT_CODE = 76;
export const UPDATE_CRASH_ROLLBACK_WINDOW_MS = 15_000;
export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 10 * 60 * 1000;
export const DEFAULT_UPDATE_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
export const MAX_UPDATE_TARBALL_BYTES = 25 * 1024 * 1024;
export const MAX_UPDATE_EXTRACTED_BYTES = 50 * 1024 * 1024;
export const MAX_UPDATE_TAR_ENTRIES = 2000;
export const MAX_UPDATE_REDIRECTS = 3;
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 60_000;
export const UPDATE_SANITY_TIMEOUT_MS = 45_000;

export const ALLOWED_CODELOAD_TAG_URL_RE = /^https:\/\/codeload\.github\.com\/Niknesen\/panfluence-worker\/tar\.gz\/refs\/tags\/v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
export const ALLOWED_GITHUB_TAG_URL_RE = /^https:\/\/github\.com\/Niknesen\/panfluence-worker\/archive\/refs\/tags\/v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.tar\.gz$/;
export const ALLOWED_UPDATE_URL_RE = /^https:\/\/(?:codeload\.github\.com\/Niknesen\/panfluence-worker\/tar\.gz\/refs\/tags\/v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)|github\.com\/Niknesen\/panfluence-worker\/archive\/refs\/tags\/v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.tar\.gz)$/;
const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function stagedAppDir(home = panfluenceHome()) {
  return path.join(home, 'worker-app');
}

export function stagedAppPrevDir(home = panfluenceHome()) {
  return path.join(home, 'worker-app-prev');
}

export function stagedAppStagingDir(version, home = panfluenceHome()) {
  const clean = normalizeSemver(version);
  if (!clean) {
    throw new Error(`Invalid target version for staging dir: ${String(version)}`);
  }
  return path.join(home, `worker-app-staging-${clean}`);
}

export function updateStatePath(home = panfluenceHome()) {
  return path.join(home, 'update-state.json');
}

export function updateRollbackScriptPath(home = panfluenceHome()) {
  return path.join(home, 'update-rollback.mjs');
}

export function lastBootMarkerPath(home = panfluenceHome()) {
  return path.join(home, '.last-boot-ms');
}

export function normalizeSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!STRICT_SEMVER_RE.test(trimmed)) return null;
  return trimmed;
}

export function parseSemver(raw) {
  const clean = normalizeSemver(raw);
  if (!clean) return null;
  const parts = clean.split('.').map((p) => Number(p));
  if (parts.length !== 3 || parts.some((n) => !Number.isSafeInteger(n) || n < 0)) {
    return null;
  }
  return parts;
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa) throw new Error(`Invalid semver: ${String(a)}`);
  if (!pb) throw new Error(`Invalid semver: ${String(b)}`);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(candidate, current) {
  const pc = parseSemver(candidate);
  const pk = parseSemver(current);
  if (!pc || !pk) return false;
  for (let i = 0; i < 3; i += 1) {
    if (pc[i] !== pk[i]) return pc[i] > pk[i];
  }
  return false;
}

export function defaultUpdateUrlForVersion(version) {
  const clean = normalizeSemver(version);
  if (!clean) throw new Error(`Invalid semver version: ${String(version)}`);
  return `https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v${clean}`;
}

export function validateUpdateUrl(rawUrl, { expectedVersion = null } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Update URL is empty');
  }
  const trimmed = rawUrl.trim();
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new Error('Update URL contains invalid control or whitespace characters');
  }
  if (trimmed.includes('..') || trimmed.includes('/./')) {
    throw new Error(`Update URL path traversal refused: ${trimmed}`);
  }
  const codeloadMatch = ALLOWED_CODELOAD_TAG_URL_RE.exec(trimmed);
  const githubMatch = ALLOWED_GITHUB_TAG_URL_RE.exec(trimmed);
  const tagVersion = codeloadMatch?.[1] || githubMatch?.[1] || null;
  if (!tagVersion) {
    throw new Error(`Update URL refused by strict tag allowlist: ${trimmed}`);
  }
  if (expectedVersion !== null && expectedVersion !== undefined) {
    const cleanExpected = normalizeSemver(expectedVersion);
    if (!cleanExpected || tagVersion !== cleanExpected) {
      throw new Error(`Update URL tag version v${tagVersion} does not match expected target v${expectedVersion}`);
    }
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Malformed update URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Update URL must use HTTPS: ${trimmed}`);
  }
  if (parsed.hostname !== 'codeload.github.com' && parsed.hostname !== 'github.com') {
    throw new Error(`Update URL host refused: ${parsed.hostname}`);
  }
  if (parsed.username || parsed.password || parsed.port) {
    throw new Error('Update URL must not contain credentials or custom port');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Update URL must not contain query string or fragment');
  }
  if (!ALLOWED_UPDATE_URL_RE.test(parsed.href)) {
    throw new Error(`Normalized update URL refused by allowlist: ${parsed.href}`);
  }
  return parsed.href;
}

export function normalizeExpectedSha256(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw new Error('Expected SHA-256 digest must be a string');
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (!SHA256_HEX_RE.test(trimmed)) {
    throw new Error('Expected SHA-256 digest must be a 64-character hex string');
  }
  return trimmed;
}

export function verifyBufferSha256(buffer, expectedSha256) {
  const expected = normalizeExpectedSha256(expectedSha256);
  if (!expected) return true;
  const actual = createHash('sha256').update(buffer).digest('hex');
  const aBuf = Buffer.from(actual, 'hex');
  const eBuf = Buffer.from(expected, 'hex');
  if (aBuf.length !== eBuf.length || !timingSafeEqual(aBuf, eBuf)) {
    throw new Error(`Update tarball SHA-256 mismatch (expected ${expected}, got ${actual})`);
  }
  return true;
}

export function isRunningFromStagedApp({ home = panfluenceHome(), entryPath } = {}) {
  if (!home || !entryPath) return false;
  const appDir = stagedAppDir(home);
  if (!existsSync(appDir)) return false;
  const resolveCanonical = (p) => {
    const abs = path.resolve(p);
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  };
  const resolvedApp = resolveCanonical(appDir);
  const resolvedEntry = resolveCanonical(entryPath);
  const normApp = process.platform === 'win32' ? resolvedApp.toLowerCase() : resolvedApp;
  const normEntry = process.platform === 'win32' ? resolvedEntry.toLowerCase() : resolvedEntry;
  const prefix = normApp.endsWith(path.sep) ? normApp : normApp + path.sep;
  return normEntry.startsWith(prefix);
}

export function readUpdateState({ home = panfluenceHome() } = {}) {
  const p = updateStatePath(home);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeUpdateState(state, { home = panfluenceHome(), platform = process.platform } = {}) {
  const p = updateStatePath(home);
  mkdirSync(path.dirname(p), { recursive: true });
  atomicWriteFile(p, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, platform });
  return p;
}

export function markUpdateVerified({
  home = panfluenceHome(),
  currentVersion,
  platform = process.platform,
  log = () => {},
} = {}) {
  const state = readUpdateState({ home });
  if (!state || state.verified !== false || state.rolledBack === true) {
    return false;
  }
  if (currentVersion && state.to && state.to !== currentVersion) {
    return false;
  }
  const updated = {
    ...state,
    verified: true,
    verifiedAt: new Date().toISOString(),
  };
  writeUpdateState(updated, { home, platform });
  log(`Auto-update verified on live heartbeat (v${state.from || '?'} -> v${state.to || currentVersion}).`);
  return true;
}

export function isVersionBlockedByRollback({ home = panfluenceHome(), version } = {}) {
  const clean = normalizeSemver(version);
  if (!clean) return false;
  const state = readUpdateState({ home });
  if (!state || state.rolledBack !== true) return false;
  return state.failedVersion === clean;
}

export function shouldAttemptAutoUpdate({
  enabled = true,
  once = false,
  dryRun = false,
  home = panfluenceHome(),
  entryPath = null,
  currentVersion,
  latestVersion,
  activeJobCount = 0,
  env = process.env,
} = {}) {
  if (!enabled) return { allowed: false, reason: 'disabled' };
  const envFlag = String(env?.PANFLUENCE_AUTO_UPDATE ?? '').trim().toLowerCase();
  if (envFlag === '0' || envFlag === 'false' || envFlag === 'off' || envFlag === 'no') {
    return { allowed: false, reason: 'env_disabled' };
  }
  if (once) return { allowed: false, reason: 'once_mode' };
  if (dryRun) return { allowed: false, reason: 'dry_run' };
  if (activeJobCount > 0) return { allowed: false, reason: 'active_jobs' };
  if (!isRunningFromStagedApp({ home, entryPath })) {
    return { allowed: false, reason: 'not_staged_app' };
  }
  const cleanLatest = normalizeSemver(latestVersion);
  const cleanCurrent = normalizeSemver(currentVersion);
  if (!cleanLatest || !cleanCurrent) {
    return { allowed: false, reason: 'invalid_version' };
  }
  if (!isNewerVersion(cleanLatest, cleanCurrent)) {
    return { allowed: false, reason: 'up_to_date' };
  }
  if (isVersionBlockedByRollback({ home, version: cleanLatest })) {
    return { allowed: false, reason: 'previously_rolled_back' };
  }
  return { allowed: true, reason: 'upgrade_available', targetVersion: cleanLatest };
}

function parseOctalField(buf, start, end) {
  const slice = buf.subarray(start, end);
  // Handle GNU base-256 binary size if high bit set
  if (slice.length > 0 && (slice[0] & 0x80) !== 0) {
    let val = slice[0] & 0x7f;
    for (let i = 1; i < slice.length; i += 1) {
      val = val * 256 + slice[i];
      if (!Number.isSafeInteger(val)) {
        throw new Error('Tar entry size overflows safe integer');
      }
    }
    return val;
  }
  const str = slice.toString('ascii').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  if (!/^[0-7]+$/.test(str)) {
    throw new Error(`Invalid octal field in tar header: ${str}`);
  }
  return parseInt(str, 8);
}

function verifyTarHeaderChecksum(block) {
  const recorded = parseOctalField(block, 148, 156);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    const b = (i >= 148 && i < 156) ? 0x20 : block[i];
    unsignedSum += b;
    signedSum += (b > 127 ? b - 256 : b);
  }
  return recorded === unsignedSum || recorded === signedSum;
}

function parsePaxRecords(dataBuf) {
  const records = {};
  let offset = 0;
  while (offset < dataBuf.length) {
    const sp = dataBuf.indexOf(0x20, offset);
    if (sp < 0) break;
    const lenStr = dataBuf.subarray(offset, sp).toString('ascii');
    const recLen = Number(lenStr);
    if (!Number.isInteger(recLen) || recLen <= 0 || offset + recLen > dataBuf.length) {
      throw new Error('Malformed PAX extended header in tar archive');
    }
    const line = dataBuf.subarray(sp + 1, offset + recLen - 1).toString('utf8');
    const eq = line.indexOf('=');
    if (eq > 0) {
      records[line.slice(0, eq)] = line.slice(eq + 1);
    }
    offset += recLen;
  }
  return records;
}

function validateAndNormalizeTarPath(rawName, { stripComponents = 1 } = {}) {
  if (typeof rawName !== 'string' || !rawName) {
    throw new Error('Empty path in tar archive');
  }
  if (/[\x00-\x1f\x7f]/.test(rawName)) {
    throw new Error(`Control character refused in tar entry: ${rawName}`);
  }
  if (rawName.includes('\\')) {
    throw new Error(`Backslash path refused in tar entry: ${rawName}`);
  }
  if (rawName.startsWith('/') || rawName.includes(':')) {
    throw new Error(`Absolute or drive-qualified tar entry refused: ${rawName}`);
  }
  const trimmed = rawName.replace(/\/+$/, '');
  if (!trimmed) return null;
  const rawParts = trimmed.split('/');
  for (const seg of rawParts) {
    if (!seg || seg === '.' || seg === '..' || /[ .]$/.test(seg)) {
      throw new Error(`Unsafe path segment refused in tar entry: ${rawName}`);
    }
  }
  if (stripComponents > 0) {
    if (rawParts.length <= stripComponents) {
      return null;
    }
    return rawParts.slice(stripComponents);
  }
  return rawParts;
}

/**
 * Pure-Node, cross-platform, fail-closed `.tar.gz` extractor.
 * Rejects path traversal (`..`, absolute paths, drive letters, backslashes),
 * symlinks, hardlinks, device nodes, FIFOs, and zip/gzip bombs.
 */
export function extractTarGzSafe(gzBuffer, destDir, {
  stripComponents = 1,
  maxBytes = MAX_UPDATE_EXTRACTED_BYTES,
  maxEntries = MAX_UPDATE_TAR_ENTRIES,
  platform = process.platform,
} = {}) {
  if (!Buffer.isBuffer(gzBuffer) || gzBuffer.length === 0) {
    throw new Error('Empty tarball buffer');
  }
  const tarBuf = gunzipSync(gzBuffer, { maxOutputLength: maxBytes + 2 * 1024 * 1024 });
  if (tarBuf.length % 512 !== 0) {
    throw new Error('Corrupt tar archive (length not a multiple of 512 bytes)');
  }

  const rootResolved = path.resolve(destDir);
  mkdirSync(rootResolved, { recursive: true });
  const rootPrefix = rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep;

  let offset = 0;
  let entryCount = 0;
  let totalBytes = 0;
  let nextPax = null;
  let nextGnuLongName = null;
  const extractedFiles = [];

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      break;
    }

    if (!verifyTarHeaderChecksum(header)) {
      throw new Error('Tar header checksum verification failed');
    }

    const typeByte = header[156];
    const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    let size = parseOctalField(header, 124, 136);
    const mode = parseOctalField(header, 100, 108);
    const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefixRaw = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');

    const paddedSize = Math.ceil(size / 512) * 512;
    if (offset + paddedSize > tarBuf.length) {
      throw new Error('Truncated tar archive entry');
    }
    const content = tarBuf.subarray(offset, offset + size);
    offset += paddedSize;

    if (typeflag === 'x') {
      nextPax = parsePaxRecords(content);
      continue;
    }
    if (typeflag === 'g') {
      // Global PAX header (e.g. git archive commit comment): safely ignored.
      continue;
    }
    if (typeflag === 'L') {
      nextGnuLongName = content.toString('utf8').replace(/\0.*$/, '');
      continue;
    }

    if (typeflag !== '0' && typeflag !== '5') {
      throw new Error(`Unsupported or unsafe tar entry type '${typeflag}' refused`);
    }

    const pax = nextPax;
    const gnuName = nextGnuLongName;
    nextPax = null;
    nextGnuLongName = null;

    if (pax && pax.size !== undefined) {
      const paxSize = Number(pax.size);
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
        throw new Error('Invalid PAX entry size');
      }
      if (paxSize !== size) {
        throw new Error('Mismatched PAX entry size');
      }
    }

    const fullEntryPath = (pax && typeof pax.path === 'string' && pax.path)
      || gnuName
      || (prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw);

    const relParts = validateAndNormalizeTarPath(fullEntryPath, { stripComponents });
    if (!relParts || relParts.length === 0) {
      continue;
    }

    entryCount += 1;
    if (entryCount > maxEntries) {
      throw new Error(`Tar archive exceeds maximum entry count (${maxEntries})`);
    }

    const targetPath = path.resolve(rootResolved, ...relParts);
    if (!targetPath.startsWith(rootPrefix)) {
      throw new Error(`Tar entry escapes target directory: ${fullEntryPath}`);
    }

    if (typeflag === '5') {
      mkdirSync(targetPath, { recursive: true });
      continue;
    }

    totalBytes += size;
    if (totalBytes > maxBytes) {
      throw new Error(`Tar archive exceeds maximum extracted size (${maxBytes} bytes)`);
    }

    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content);
    if (platform !== 'win32') {
      const safeMode = (mode & 0o111) ? 0o755 : 0o644;
      try { chmodSync(targetPath, safeMode); } catch {}
    }
    extractedFiles.push(relParts.join('/'));
  }

  return { extractedFiles, totalBytes };
}

export async function downloadUpdateTarball(url, {
  expectedVersion = null,
  expectedSha256 = null,
  fetchFn = globalThis.fetch,
  timeoutMs = UPDATE_DOWNLOAD_TIMEOUT_MS,
  maxBytes = MAX_UPDATE_TARBALL_BYTES,
  userAgent = 'panfluence-worker-updater',
} = {}) {
  const normalizedSha = normalizeExpectedSha256(expectedSha256);
  let currentUrl = validateUpdateUrl(url, { expectedVersion });
  const safeTimeoutMs = Math.max(50, Number(timeoutMs) || UPDATE_DOWNLOAD_TIMEOUT_MS);

  for (let hop = 0; hop <= MAX_UPDATE_REDIRECTS; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Update download timed out after ${safeTimeoutMs}ms`));
    }, safeTimeoutMs);

    try {
      const res = await fetchFn(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': userAgent,
          Accept: 'application/gzip, application/octet-stream, */*',
        },
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers?.get?.('location') || '';
        if (!loc) {
          throw new Error(`Update download redirect (HTTP ${res.status}) missing Location header`);
        }
        if (hop >= MAX_UPDATE_REDIRECTS) {
          throw new Error('Update download exceeded maximum redirect count');
        }
        const nextHref = new URL(loc, currentUrl).href;
        currentUrl = validateUpdateUrl(nextHref, { expectedVersion });
        continue;
      }

      if (!res.ok) {
        throw new Error(`Update download failed (HTTP ${res.status})`);
      }

      const contentLen = Number(res.headers?.get?.('content-length') || '0');
      if (Number.isFinite(contentLen) && contentLen > maxBytes) {
        throw new Error(`Update tarball exceeds maximum allowed size (${contentLen} > ${maxBytes} bytes)`);
      }

      let buf;
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        const makeTimeoutErr = () => {
          const err = new Error(`Update download timed out after ${safeTimeoutMs}ms`);
          err.code = 'ETIMEDOUT';
          return err;
        };
        let rejectOnAbort = null;
        const abortPromise = new Promise((_, reject) => {
          rejectOnAbort = reject;
        });
        abortPromise.catch(() => {});
        const onAbort = () => {
          const err = makeTimeoutErr();
          try {
            Promise.resolve(reader.cancel(err)).catch(() => {});
          } catch {}
          if (rejectOnAbort) rejectOnAbort(err);
        };
        controller.signal.addEventListener('abort', onAbort, { once: true });
        try {
          while (true) {
            if (controller.signal.aborted) {
              throw makeTimeoutErr();
            }
            const readPromise = reader.read();
            readPromise.catch(() => {});
            const { done, value } = await Promise.race([readPromise, abortPromise]);
            if (controller.signal.aborted) {
              throw makeTimeoutErr();
            }
            if (done) break;
            const chunk = Buffer.from(value);
            total += chunk.length;
            if (total > maxBytes) {
              try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
              throw new Error(`Update tarball stream exceeded maximum allowed size (${maxBytes} bytes)`);
            }
            chunks.push(chunk);
          }
          if (controller.signal.aborted) {
            throw makeTimeoutErr();
          }
        } finally {
          controller.signal.removeEventListener('abort', onAbort);
          try { reader.releaseLock(); } catch {}
        }
        buf = Buffer.concat(chunks, total);
      } else {
        const ab = await new Promise((resolve, reject) => {
          if (controller.signal.aborted) {
            const err = new Error(`Update download timed out after ${safeTimeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            reject(err);
            return;
          }
          const onAbort = () => {
            const err = new Error(`Update download timed out after ${safeTimeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            reject(err);
          };
          controller.signal.addEventListener('abort', onAbort, { once: true });
          Promise.resolve(res.arrayBuffer()).then(
            (val) => {
              controller.signal.removeEventListener('abort', onAbort);
              resolve(val);
            },
            (err) => {
              controller.signal.removeEventListener('abort', onAbort);
              reject(err);
            },
          );
        });
        if (ab.byteLength > maxBytes) {
          throw new Error(`Update tarball exceeds maximum allowed size (${ab.byteLength} > ${maxBytes} bytes)`);
        }
        buf = Buffer.from(ab);
      }

      if (buf.length === 0) {
        throw new Error('Downloaded update tarball is empty');
      }

      verifyBufferSha256(buf, normalizedSha);
      return {
        buffer: buf,
        sha256: createHash('sha256').update(buf).digest('hex'),
        finalUrl: currentUrl,
      };
    } catch (err) {
      if (controller.signal.aborted && err?.code !== 'ETIMEDOUT') {
        const timeoutErr = new Error(`Update download timed out after ${safeTimeoutMs}ms`);
        timeoutErr.code = 'ETIMEDOUT';
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error('Update download failed after redirects');
}

function readPackageDeps(dir) {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const deps = raw?.dependencies && typeof raw.dependencies === 'object' ? raw.dependencies : {};
    const sorted = {};
    for (const k of Object.keys(deps).sort()) {
      sorted[k] = deps[k];
    }
    return { version: typeof raw?.version === 'string' ? raw.version.trim() : null, deps: sorted };
  } catch {
    return { version: null, deps: {} };
  }
}

async function renameWithRetry(src, dest, { attempts = 5, delayMs = 200 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i += 1) {
    try {
      renameSync(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      const code = String(err?.code || '');
      if (i + 1 < attempts && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) {
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/**
 * Standalone zero-dependency rollback script written to ~/.panfluence/update-rollback.mjs
 * (OUTSIDE worker-app, so even a syntax-broken update in worker-app cannot break rollback).
 */
export function renderUpdateRollbackScript() {
  return `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
let mode = '';
let home = '';
let exitCode = 1;
let elapsedMs = null;
let windowMs = ${UPDATE_CRASH_ROLLBACK_WINDOW_MS};

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--mark-start') mode = 'mark-start';
  else if (a === '--check-crash') mode = 'check-crash';
  else if (a === '--home' && i + 1 < args.length) home = args[++i];
  else if (a === '--exit-code' && i + 1 < args.length) exitCode = Number(args[++i]);
  else if (a === '--elapsed-ms' && i + 1 < args.length) elapsedMs = Number(args[++i]);
  else if (a === '--window-ms' && i + 1 < args.length) windowMs = Number(args[++i]);
}

if (!home) process.exit(1);

const bootFile = path.join(home, '.last-boot-ms');
const stateFile = path.join(home, 'update-state.json');
const appDir = path.join(home, 'worker-app');
const prevDir = path.join(home, 'worker-app-prev');

function atomicWrite(target, text) {
  const tmp = target + '.tmp.' + process.pid + '.' + Date.now();
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, target);
}

if (mode === 'mark-start') {
  try {
    atomicWrite(bootFile, String(Date.now()) + '\\n');
  } catch {}
  process.exit(0);
}

if (mode !== 'check-crash') process.exit(1);

if (exitCode === 0 || exitCode === ${AUTO_UPDATE_EXIT_CODE} || exitCode === ${ALREADY_RUNNING_EXIT_CODE} || exitCode === 130 || exitCode === 143) {
  process.exit(1);
}

if (elapsedMs === null || !Number.isFinite(elapsedMs)) {
  try {
    const startMs = Number(readFileSync(bootFile, 'utf8').trim());
    if (Number.isFinite(startMs) && startMs > 0) {
      elapsedMs = Math.max(0, Date.now() - startMs);
    }
  } catch {}
}

if (elapsedMs === null || !Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= windowMs) {
  process.exit(1);
}

let state = null;
try {
  state = JSON.parse(readFileSync(stateFile, 'utf8'));
} catch {
  process.exit(1);
}

if (!state || state.verified !== false || state.rolledBack === true) {
  process.exit(1);
}

if (!existsSync(path.join(prevDir, 'bin', 'panfluence-worker.mjs'))) {
  process.exit(1);
}

const safeFailedTag = String(state.to || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
const failedDir = path.join(home, 'worker-app-failed-' + safeFailedTag);

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function renameRetry(src, dest) {
  let lastErr;
  for (let i = 0; i < 5; i += 1) {
    try {
      renameSync(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      const code = String(err?.code || '');
      if (i + 1 < 5 && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) {
        sleepSync(200);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}
try {
  if (existsSync(failedDir)) rmSync(failedDir, { recursive: true, force: true });
  const movedBroken = existsSync(appDir);
  if (movedBroken) renameRetry(appDir, failedDir);
  try {
    renameRetry(prevDir, appDir);
  } catch (restoreErr) {
    if (movedBroken && !existsSync(appDir) && existsSync(failedDir)) {
      try { renameRetry(failedDir, appDir); } catch {}
    }
    throw restoreErr;
  }
  const nextState = {
    ...state,
    verified: false,
    rolledBack: true,
    rolledBackAt: new Date().toISOString(),
    failedVersion: state.to || null,
    exitCode,
    elapsedMs,
  };
  atomicWrite(stateFile, JSON.stringify(nextState, null, 2) + '\\n');
  process.stdout.write(
    '[panfluence-worker] Rolled back failed update v' + (state.to || '?')
    + ' -> v' + (state.from || '?') + ' after immediate crash (exit=' + exitCode
    + ', elapsed=' + elapsedMs + 'ms)\\n',
  );
  process.exit(0);
} catch (err) {
  process.stderr.write('[panfluence-worker] Rollback failed: ' + (err?.message || String(err)) + '\\n');
  process.exit(1);
}
`;
}

export function ensureRollbackScript({ home = panfluenceHome(), platform = process.platform } = {}) {
  const scriptPath = updateRollbackScriptPath(home);
  mkdirSync(path.dirname(scriptPath), { recursive: true });
  atomicWriteFile(scriptPath, renderUpdateRollbackScript(), { mode: 0o700, platform });
  if (platform !== 'win32') {
    try { chmodSync(scriptPath, 0o700); } catch {}
  }
  return scriptPath;
}

/**
 * In-process equivalent of update-rollback.mjs for direct unit testing & programmatic recovery.
 */
export function maybeRollbackFailedUpdate({
  home = panfluenceHome(),
  exitCode = 1,
  elapsedMs = 0,
  crashWindowMs = UPDATE_CRASH_ROLLBACK_WINDOW_MS,
  platform = process.platform,
  log = () => {},
} = {}) {
  if (exitCode === 0 || exitCode === AUTO_UPDATE_EXIT_CODE || exitCode === ALREADY_RUNNING_EXIT_CODE || exitCode === 130 || exitCode === 143) {
    return { rolledBack: false, reason: 'clean_or_signal_exit' };
  }
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= crashWindowMs) {
    return { rolledBack: false, reason: 'outside_crash_window' };
  }
  const state = readUpdateState({ home });
  if (!state || state.verified !== false || state.rolledBack === true) {
    return { rolledBack: false, reason: 'not_unverified_update' };
  }
  const appDir = stagedAppDir(home);
  const prevDir = stagedAppPrevDir(home);
  if (!existsSync(path.join(prevDir, 'bin', 'panfluence-worker.mjs'))) {
    return { rolledBack: false, reason: 'no_backup' };
  }

  const safeFailedTag = String(state.to || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
  const failedDir = path.join(home, `worker-app-failed-${safeFailedTag}`);
  if (existsSync(failedDir)) {
    rmSync(failedDir, { recursive: true, force: true });
  }
  const movedBroken = existsSync(appDir);
  if (movedBroken) {
    renameSync(appDir, failedDir);
  }
  try {
    renameSync(prevDir, appDir);
  } catch (err) {
    if (movedBroken && !existsSync(appDir) && existsSync(failedDir)) {
      try { renameSync(failedDir, appDir); } catch {}
    }
    throw err;
  }

  const nextState = {
    ...state,
    verified: false,
    rolledBack: true,
    rolledBackAt: new Date().toISOString(),
    failedVersion: state.to || null,
    exitCode,
    elapsedMs,
  };
  writeUpdateState(nextState, { home, platform });
  log(`Rolled back failed update v${state.to || '?'} -> v${state.from || '?'} after immediate crash (exit=${exitCode}, elapsed=${elapsedMs}ms).`);
  return {
    rolledBack: true,
    from: state.to || null,
    to: state.from || null,
    failedDir,
  };
}

function cleanupStaleStagingDirs(home, keepDir = null) {
  try {
    const entries = readdirSync(home);
    for (const name of entries) {
      if (!name.startsWith('worker-app-staging-')) continue;
      const full = path.join(home, name);
      if (keepDir && path.resolve(full) === path.resolve(keepDir)) continue;
      rmSync(full, { recursive: true, force: true });
    }
  } catch {
    // non-fatal cleanup
  }
}

/**
 * Download, verify, sanity-check, and atomically swap `~/.panfluence/worker-app` to `targetVersion`.
 * Caller MUST verify zero active jobs/leases before invoking (also enforced via `activeJobCount`).
 */
export async function performSelfUpdate({
  home = panfluenceHome(),
  currentVersion,
  targetVersion,
  updateUrl = null,
  expectedSha256 = null,
  activeJobCount = 0,
  nodePath = process.execPath,
  platform = process.platform,
  fetchFn = globalThis.fetch,
  execFileFn = execFileAsync,
  sanityTimeoutMs = UPDATE_SANITY_TIMEOUT_MS,
  log = () => {},
} = {}) {
  if (activeJobCount > 0) {
    throw new Error('Refusing auto-update while active jobs are running');
  }
  const cleanCurrent = normalizeSemver(currentVersion);
  const cleanTarget = normalizeSemver(targetVersion);
  if (!cleanCurrent || !cleanTarget) {
    throw new Error(`Invalid semver versions (current=${currentVersion}, target=${targetVersion})`);
  }
  if (!isNewerVersion(cleanTarget, cleanCurrent)) {
    throw new Error(`Target version ${cleanTarget} is not newer than ${cleanCurrent}`);
  }
  if (isVersionBlockedByRollback({ home, version: cleanTarget })) {
    throw new Error(`Target version ${cleanTarget} was previously rolled back after a startup crash`);
  }

  const resolvedUrl = validateUpdateUrl(updateUrl || defaultUpdateUrlForVersion(cleanTarget), { expectedVersion: cleanTarget });
  const appDir = stagedAppDir(home);
  const prevDir = stagedAppPrevDir(home);
  const stagingDir = stagedAppStagingDir(cleanTarget, home);

  if (!existsSync(appDir)) {
    throw new Error(`Staged worker-app directory does not exist: ${appDir}`);
  }

  log(`Downloading panfluence-worker v${cleanTarget} from ${resolvedUrl}...`);
  const { buffer, sha256 } = await downloadUpdateTarball(resolvedUrl, {
    expectedVersion: cleanTarget,
    expectedSha256,
    fetchFn,
    userAgent: `panfluence-worker/${cleanCurrent}`,
  });

  // Prepare clean staging directory
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });

  try {
    extractTarGzSafe(buffer, stagingDir, { stripComponents: 1, platform });

    const stagedEntry = path.join(stagingDir, 'bin', 'panfluence-worker.mjs');
    const stagedPkgPath = path.join(stagingDir, 'package.json');
    const stagedSrcDir = path.join(stagingDir, 'src');
    if (!existsSync(stagedEntry) || !existsSync(stagedPkgPath) || !existsSync(stagedSrcDir)) {
      throw new Error('Staged update is missing required bin/panfluence-worker.mjs, src/, or package.json');
    }

    const oldPkg = readPackageDeps(appDir);
    const newPkg = readPackageDeps(stagingDir);
    if (newPkg.version !== cleanTarget) {
      throw new Error(`Staged package.json version mismatch (expected ${cleanTarget}, got ${newPkg.version})`);
    }

    // Preserve node_modules if dependencies match, or install cleanly if runtime deps changed
    const oldNodeModules = path.join(appDir, 'node_modules');
    const newNodeModules = path.join(stagingDir, 'node_modules');
    const depsSame = JSON.stringify(oldPkg.deps) === JSON.stringify(newPkg.deps);
    const hasNewDeps = Object.keys(newPkg.deps).length > 0;
    if (depsSame && existsSync(oldNodeModules)) {
      cpSync(oldNodeModules, newNodeModules, { recursive: true, force: true });
    } else if (hasNewDeps) {
      const npmCmd = (await detectCommand('npm', { platform, execFileFn })) || (platform === 'win32' ? 'npm.cmd' : 'npm');
      const npmArgs = existsSync(path.join(stagingDir, 'package-lock.json'))
        ? ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund']
        : ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
      const npmSpec = buildSpawnSpec(npmCmd, npmArgs, { platform });
      await execFileFn(npmSpec.command, npmSpec.args, {
        cwd: stagingDir,
        timeout: 120_000,
        windowsHide: npmSpec.windowsHide,
        windowsVerbatimArguments: npmSpec.windowsVerbatimArguments,
      });
    }

    // Live sanity check: run staged worker --version and require exact match.
    // Retry once if killed by timeout/signal (e.g. macOS DarkWake sleep mid-check).
    let stdout = '';
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const res = await execFileFn(nodePath, [stagedEntry, '--version'], {
          timeout: sanityTimeoutMs,
          windowsHide: true,
        });
        stdout = String(res?.stdout || '');
        break;
      } catch (sanityErr) {
        if (attempt === 1 && isTransientExecTimeoutError(sanityErr)) {
          log(`Staged sanity check interrupted (${sanityErr?.signal || sanityErr?.code || 'timeout'}); retrying once...`);
          continue;
        }
        throw sanityErr;
      }
    }
    const reportedVersion = stdout.trim();
    if (reportedVersion !== cleanTarget) {
      throw new Error(`Staged sanity check failed (--version printed '${reportedVersion}', expected '${cleanTarget}')`);
    }

    // Ensure standalone rollback script exists outside worker-app before swapping
    ensureRollbackScript({ home, platform });

    // Atomic swap: remove older backup -> move worker-app to worker-app-prev -> move staging to worker-app
    if (existsSync(prevDir)) {
      rmSync(prevDir, { recursive: true, force: true });
    }
    await renameWithRetry(appDir, prevDir);
    try {
      await renameWithRetry(stagingDir, appDir);
    } catch (swapErr) {
      // Restore previous installation immediately on swap failure
      try {
        if (!existsSync(appDir) && existsSync(prevDir)) {
          await renameWithRetry(prevDir, appDir);
        }
      } catch {}
      throw swapErr;
    }

    writeUpdateState({
      from: cleanCurrent,
      to: cleanTarget,
      at: new Date().toISOString(),
      sha256,
      verified: false,
    }, { home, platform });

    cleanupStaleStagingDirs(home);
    log(`Staged & swapped panfluence-worker v${cleanCurrent} -> v${cleanTarget} (sha256=${sha256.slice(0, 12)}...). Restarting to apply update.`);
    return {
      ok: true,
      from: cleanCurrent,
      to: cleanTarget,
      sha256,
      appDir,
      prevDir,
    };
  } catch (err) {
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}
