// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  atomicWriteFile,
  computeFileSha256,
  createEmptyCheckpoint,
  pruneCheckpointFrom,
  pruneDownstreamStages,
  readCheckpoint,
  verifyCheckpointArtifacts,
  writeCheckpoint,
} from './checkpoint.mjs';
import {
  isJobCancelledError,
  isLeaseExpiredError,
  isTransientNetworkError,
  withRetry,
  WorkerApiError,
} from './client.mjs';
import {
  classifyProviderFailure,
  DIRECTOR_IDLE_TIMEOUT_MS,
  isDiskFullError,
  DIRECTOR_MAX_TIMEOUT_MS,
  PAUSED_MESSAGES,
  runV2Director,
  WorkerPauseError,
} from './director.mjs';
import { abortErrorFromSignal, isPathInsideRoot, safeJobPath, spawnTool, terminateProcessTree, WorkerInterruptedError, WorkerJobAbortedError } from './platform.mjs';
import { renderV2Timeline } from './render.mjs';
import { computeFfmpegThreads } from './resources.mjs';
import { buildWordsManifest, probeMedia } from './transcribe.mjs';
import { prepareVoiceTrack } from './voice.mjs';

export function shouldRetryStage5UploadError(err) {
  if (
    !err
    || err instanceof WorkerInterruptedError
    || err.interrupted
    || err.isRemoteJobAbort
    || err.name === 'AbortError'
    || isJobCancelledError(err)
    || isLeaseExpiredError(err)
  ) {
    return false;
  }
  if (err instanceof WorkerApiError) {
    if (err.status === 412) return true;
    if (err.storage && err.status === 403) return true;
  }
  return isTransientNetworkError(err);
}

export async function fileHashes(filePath) {
  const sha = createHash('sha256');
  const md5 = createHash('md5');
  let bytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    bytes += chunk.length;
    sha.update(chunk);
    md5.update(chunk);
  }
  return {
    bytes,
    sha256: sha.digest('hex'),
    md5: md5.digest('base64'),
  };
}

export { WorkerInterruptedError, WorkerJobAbortedError };

export const DEFAULT_PAUSE_DELAYS_MS = Object.freeze([60_000, 120_000, 300_000]);
export const DEFAULT_TRANSIENT_DELAYS_MS = Object.freeze([5_000, 15_000, 30_000, 60_000, 120_000]);
export const DEFAULT_QUALITY_GATE_BACKOFF_MS = 60_000;
export const DEFAULT_VOICE_POLL_TIMEOUT_MS = 25 * 60_000;
export const MAX_DETERMINISTIC_QUALITY_GATE_RETRIES = 2;

export { PAUSED_MESSAGES, WorkerPauseError, classifyProviderFailure };

export function isResumableJobError(err) {
  if (!err) return false;
  if (err instanceof WorkerJobAbortedError || err.isRemoteJobAbort) {
    return err.preserveCheckpoint !== false && err.action !== 'cancel';
  }
  if (err instanceof WorkerInterruptedError || err.interrupted || err.name === 'AbortError') return true;
  if (err instanceof WorkerApiError && err.fatal) return true;
  if (isLeaseExpiredError(err)) return true;
  if (isTransientNetworkError(err)) return true;
  return false;
}

/**
 * Classify any worker pipeline error into a clean recovery action:
 *   cancelled | fatal_auth | lease_expired | interrupted | policy_rejected |
 *   ai_login | ai_limit | disk_full | transient
 */
export function classifyWorkerError(err) {
  if (!err) return { kind: 'transient', pausedReason: null, message: 'Retrying in the studio' };
  if (err instanceof WorkerJobAbortedError || err.isRemoteJobAbort) {
    if (err.preserveCheckpoint === false || err.action === 'cancel') {
      return { kind: 'cancelled', pausedReason: null, message: 'Cancelled' };
    }
    return { kind: 'interrupted', pausedReason: null, message: 'Interrupted' };
  }
  if (isJobCancelledError(err)) return { kind: 'cancelled', pausedReason: null, message: 'Cancelled' };
  if (err instanceof WorkerApiError && err.fatal) return { kind: 'fatal_auth', pausedReason: null, message: 'Worker token expired' };
  if (isLeaseExpiredError(err)) return { kind: 'lease_expired', pausedReason: null, message: 'Reclaiming job lease' };
  if (err instanceof WorkerInterruptedError || err.interrupted || err.name === 'AbortError') {
    return { kind: 'interrupted', pausedReason: null, message: 'Interrupted' };
  }
  if (err.isCloneVoiceFailed) {
    return { kind: 'policy_rejected', pausedReason: null, message: String(err.message || 'Your own voice did not come out clear on this script.').slice(0, 240) };
  }
  if (err instanceof WorkerApiError && !err.storage && err.status === 422) {
    return { kind: 'policy_rejected', pausedReason: null, message: err.body || 'Upload verification failed' };
  }
  if (/path\s+traversal|unsafe\s+(?:job\s+)?path|escapes\s+root/i.test(String(err.message || ''))) {
    return { kind: 'policy_rejected', pausedReason: null, message: String(err.message || 'Path traversal refused').slice(0, 200) };
  }
  // Global disk_full (ENOSPC) applies across every stage (download, voice, author, render, checkpoint).
  if (isDiskFullError(err)) {
    return { kind: 'disk_full', pausedReason: 'disk_full', message: PAUSED_MESSAGES.disk_full };
  }
  // Explicit Director WorkerPauseError (ai_login | ai_limit | disk_full)
  if (err.isWorkerPause && (err.pausedReason === 'ai_login' || err.pausedReason === 'ai_limit' || err.pausedReason === 'disk_full')) {
    return { kind: err.pausedReason, pausedReason: err.pausedReason, message: PAUSED_MESSAGES[err.pausedReason] };
  }
  // Panfluence API / GCS storage / network errors MUST NEVER be misclassified as Claude/Codex ai_login or ai_limit.
  if (err instanceof WorkerApiError || isTransientNetworkError(err)) {
    return { kind: 'transient', pausedReason: null, message: 'Retrying in the studio' };
  }
  return { kind: 'transient', pausedReason: null, message: 'Retrying in the studio' };
}

const PANFLUENCE_SIGNAL_RE = /(?:panfluence[a-z0-9_.-]*|панфл(?:ю|у)[еэ]нс[а-яёіїєa-z0-9_.-]*|panfluen[a-z0-9_.-]*)/i;

function _cleanLine(val) {
  return String(val || '').replace(/[\r\n\x00]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function _flattenBriefValue(val, out) {
  if (!val) return;
  if (typeof val === 'string') {
    const s = _cleanLine(val);
    if (s) out.push(s);
  } else if (Array.isArray(val)) {
    for (const item of val) _flattenBriefValue(item, out);
  } else if (typeof val === 'object') {
    for (const v of Object.values(val)) _flattenBriefValue(v, out);
  }
}

export function buildPromoPreservingExcerpt(brief, { maxChars = 1200, includeTitle = false } = {}) {
  const b = brief || {};
  const parts = [];
  const keys = includeTitle
    ? ['title', 'script_text', 'notes', 'director_notes', 'reel_wishes', 'wishes', 'packaging_text', 'carousel_topic', 'hashtags']
    : ['script_text', 'notes', 'director_notes', 'reel_wishes', 'wishes', 'packaging_text', 'carousel_topic', 'hashtags'];
  for (const k of keys) {
    if (b[k] !== undefined && b[k] !== null) _flattenBriefValue(b[k], parts);
  }
  const full = parts.join(' | ').trim();
  if (!full) return _cleanLine(b.title || '').slice(0, maxChars);
  if (full.length <= maxChars) return full;

  const head = full.slice(0, maxChars);
  if (PANFLUENCE_SIGNAL_RE.test(head)) return head;
  const match = PANFLUENCE_SIGNAL_RE.exec(full);
  if (!match) return head;

  const winStart = Math.max(0, match.index - 80);
  const winEnd = Math.min(full.length, match.index + match[0].length + 120);
  const snippet = full.slice(winStart, winEnd).trim();
  const sep = ' ... ';
  const headBudget = Math.max(0, maxChars - snippet.length - sep.length);
  if (headBudget <= 0) return snippet.slice(0, maxChars);
  return `${full.slice(0, headBudget).trimEnd()}${sep}${snippet}`;
}

/**
 * Bounded, symlink-safe snapshot of directory activity (max mtime, entry count, total bytes).
 * Used by the idle/stall watchdog so active Director file edits always reset the idle timer.
 */
export function snapshotWorkDirActivity(dirPath, { maxDepth = 3, maxEntries = 500 } = {}) {
  if (!dirPath || !existsSync(dirPath)) return '';
  let maxMtimeMs = 0;
  let count = 0;
  let totalBytes = 0;
  const walk = (cur, depth) => {
    if (count >= maxEntries || depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (count >= maxEntries) break;
      const full = path.join(cur, ent.name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      count += 1;
      if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
      if (st.isFile()) {
        totalBytes += st.size;
      } else if (st.isDirectory() && !st.isSymbolicLink() && depth < maxDepth) {
        walk(full, depth + 1);
      }
    }
  };
  walk(dirPath, 0);
  return `${Math.round(maxMtimeMs)}:${count}:${totalBytes}`;
}

export function runProcess(
  cmdPath,
  args,
  {
    cwd,
    input = null,
    timeoutMs = 180_000,
    idleTimeoutMs = null,
    maxTimeoutMs = null,
    watchDir = null,
    activityPollMs = null,
    isExternalWaitActive = null,
    signal = null,
    platform = process.platform,
    polite = false,
    env = null,
    onOutput = null,
    maxStdoutBytes = null,
    maxStderrBytes = null,
  } = {},
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new WorkerInterruptedError(`${path.basename(cmdPath)} aborted before start`));
      return;
    }
    const safeEnv = { ...(env || process.env) };
    delete safeEnv.PANFLUENCE_WORKER_TOKEN;
    const child = spawnTool(cmdPath, args, {
      cwd,
      env: safeEnv,
      platform,
      polite,
      stdio: [input !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const rawStdoutLimit = Number.isFinite(Number(maxStdoutBytes)) ? Math.floor(Number(maxStdoutBytes)) : 0;
    const maxStdoutChars = rawStdoutLimit >= 1 ? rawStdoutLimit : null;
    const rawStderrLimit = Number.isFinite(Number(maxStderrBytes)) ? Math.floor(Number(maxStderrBytes)) : 0;
    const maxStderrChars = rawStderrLimit >= 1 ? rawStderrLimit : null;
    const appendBounded = (buf, chunk, limit) => {
      const next = buf + chunk;
      if (limit !== null && next.length > limit * 2) {
        return next.slice(-limit);
      }
      return next;
    };
    const finalizeBounded = (buf, limit) => (limit !== null && buf.length > limit ? buf.slice(-limit) : buf);
    let settled = false;
    let lastActivityAt = Date.now();
    let lastDirSnap = watchDir ? snapshotWorkDirActivity(watchDir) : '';
    let outerTimer = null;
    let idleTimer = null;

    const cleanup = () => {
      if (outerTimer) {
        clearTimeout(outerTimer);
        outerTimer = null;
      }
      if (idleTimer) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const failOnce = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      terminateProcessTree(child, { platform });
      failOnce(new WorkerInterruptedError(`${path.basename(cmdPath)} aborted by worker shutdown`));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const useIdleWatchdog = Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0;
    const effectiveIdleMs = useIdleWatchdog ? Number(idleTimeoutMs) : null;
    const effectiveMaxMs = useIdleWatchdog
      ? (Number.isFinite(Number(maxTimeoutMs)) && Number(maxTimeoutMs) > 0
        ? Number(maxTimeoutMs)
        : Math.max(Number(timeoutMs) || 0, effectiveIdleMs))
      : (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 180_000);

    outerTimer = setTimeout(() => {
      terminateProcessTree(child, { platform });
      const timeoutErr = new Error(`Process timed out after ${effectiveMaxMs}ms: ${path.basename(cmdPath)}`);
      timeoutErr.isProcessTimeout = true;
      if (useIdleWatchdog) timeoutErr.isOuterCeilingTimeout = true;
      failOnce(timeoutErr);
    }, effectiveMaxMs);
    outerTimer.unref?.();

    if (useIdleWatchdog) {
      const pollEveryMs = Number.isFinite(Number(activityPollMs)) && Number(activityPollMs) > 0
        ? Number(activityPollMs)
        : Math.min(5_000, Math.max(50, Math.floor(effectiveIdleMs / 4)));
      idleTimer = setInterval(() => {
        if (settled) return;
        if (typeof isExternalWaitActive === 'function') {
          let waitingExternally = false;
          try { waitingExternally = Boolean(isExternalWaitActive()); } catch {}
          if (waitingExternally) {
            lastActivityAt = Date.now();
            return;
          }
        }
        if (watchDir) {
          const snap = snapshotWorkDirActivity(watchDir);
          if (snap !== lastDirSnap) {
            lastDirSnap = snap;
            lastActivityAt = Date.now();
            return;
          }
        }
        if (Date.now() - lastActivityAt >= effectiveIdleMs) {
          terminateProcessTree(child, { platform });
          const idleErr = new Error(`Process stalled with no output or file activity for ${effectiveIdleMs}ms: ${path.basename(cmdPath)}`);
          idleErr.isProcessTimeout = true;
          idleErr.isIdleTimeout = true;
          failOnce(idleErr);
        }
      }, pollEveryMs);
      idleTimer.unref?.();
    }

    if (input !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(String(input));
    }
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (d) => {
      lastActivityAt = Date.now();
      const s = typeof d === 'string' ? d : d.toString('utf8');
      stdout = appendBounded(stdout, s, maxStdoutChars);
      if (typeof onOutput === 'function') {
        try { onOutput(s, 'stdout'); } catch {}
      }
    });
    child.stderr?.on('data', (d) => {
      lastActivityAt = Date.now();
      const s = typeof d === 'string' ? d : d.toString('utf8');
      stderr = appendBounded(stderr, s, maxStderrChars);
      if (typeof onOutput === 'function') {
        try { onOutput(s, 'stderr'); } catch {}
      }
    });
    child.on('error', (err) => {
      failOnce(err);
    });
    child.on('close', (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (sig === 'SIGTERM' || sig === 'SIGINT' || sig === 'SIGKILL') {
        reject(new WorkerInterruptedError(`${path.basename(cmdPath)} interrupted by ${sig}`));
        return;
      }
      const finalStdout = finalizeBounded(stdout, maxStdoutChars);
      const finalStderr = finalizeBounded(stderr, maxStderrChars);
      if (code === 0) {
        resolve({ stdout: finalStdout, stderr: finalStderr });
      } else {
        const combined = (finalStderr || finalStdout || '').trim();
        const err = new Error(`${path.basename(cmdPath)} exited ${code}: ${combined.slice(0, 600)}`);
        err.exitCode = code;
        err.stderr = finalStderr.slice(-2048);
        err.stdout = finalStdout.slice(-2048);
        reject(err);
      }
    });
  });
}

const INTERNAL_INSTRUCTION_RE = /(?:^|\n|\|)\s*(?:editing instructions?|director(?:'s)? notes?|reel wishes?|template(?:\s+notes?)?|internal notes?)\s*[:\-].*/gim;

function _pickFirstString(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

export function sanitizeSocialTitle(rawTitle, brief = {}) {
  const safeBrief = brief && typeof brief === 'object' ? brief : {};
  const cleanCandidate = (val) => {
    let s = _cleanLine(val);
    if (!s) return '';
    s = s.replace(/(?:^|\s)\/\/.*$/, '').trim();
    s = s.replace(/(?:\s*[·•|—]\s*|\s+-\s+)(?:\d+\s*s(?:ec)?\s+test|edited\s+by\b[^·•|]*|local\s+worker\b[^·•|]*|draft\b[^·•|]*)/gi, '').trim();
    s = s.replace(/^["'“”«»]+|["'“”«»]+$/g, '').replace(/[·•|\-–—\s]+$/, '').trim();
    return s;
  };

  let title = cleanCandidate(rawTitle);
  if (!title) title = cleanCandidate(safeBrief.title);
  if (!title) {
    const firstSentence = _cleanLine(safeBrief.script_text || '').split(/[.!?\n]/)[0] || '';
    title = cleanCandidate(firstSentence);
  }
  if (!title) title = 'New Reel';
  if (title.length > 90) {
    const cut = title.slice(0, 89);
    const lastSpace = cut.lastIndexOf(' ');
    title = (lastSpace > 45 ? cut.slice(0, lastSpace) : cut).replace(/[,;:\-–—]+$/, '').trim();
  }
  if (!title || !/[\p{L}\p{N}]/u.test(title)) title = 'New Reel';
  return title;
}

export function sanitizeSocialDescription(rawText, brief = {}, fallbackTitle = '') {
  const safeBrief = brief && typeof brief === 'object' ? brief : {};
  const stripLeaks = (val) => {
    let s = String(val || '').replace(/\r\n?/g, '\n');
    s = s.replace(INTERNAL_INSTRUCTION_RE, '').trim();
    s = s.replace(/(?:^|\s)\/\/\s*@?[A-Za-z0-9_.-]+[^\n]*/g, '').trim();
    s = s.replace(/\s*·\s*edited\s+by\b[^\n]*/gi, '').trim();
    s = s.replace(/\n{3,}/g, '\n\n').trim();
    return s;
  };

  let text = stripLeaks(rawText);
  if (!text) {
    const scriptClean = stripLeaks(safeBrief.script_text || '');
    const hero = safeBrief.hero && typeof safeBrief.hero === 'object' ? safeBrief.hero : null;
    const cta = _cleanLine(_pickFirstString(hero?.cta?.text, hero?.cta, hero?.offer?.cta));
    const parts = [];
    if (scriptClean) parts.push(scriptClean.slice(0, 360));
    else if (fallbackTitle) parts.push(fallbackTitle);
    if (cta && !parts.join(' ').toLowerCase().includes(cta.toLowerCase())) {
      parts.push(cta);
    }
    text = parts.join('\n\n').trim();
  }
  if (!text) text = fallbackTitle || 'New Reel';

  const PROMO_SUFFIX = '\n\nMade with Panfluence.';
  const promoBrief = Boolean(safeBrief.promo_only);
  const needsPromo = promoBrief && !PANFLUENCE_SIGNAL_RE.test(text);
  if (needsPromo) {
    const maxBody = Math.max(0, 2000 - PROMO_SUFFIX.length);
    text = `${text.slice(0, maxBody).trimEnd()}${PROMO_SUFFIX}`.trim();
  } else if (text.length > 2000) {
    text = text.slice(0, 2000).trim();
  }
  return text;
}

export function sanitizeHashtags(rawTags, brief = {}) {
  const safeBrief = brief && typeof brief === 'object' ? brief : {};
  const list = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === 'string'
      ? rawTags.split(/[\s,]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const normalized = item.normalize('NFC');
    const clean = normalized.replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '').trim();
    if (!clean || clean.length > 40) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`#${clean}`);
    if (out.length >= 10) break;
  }
  if (safeBrief.promo_only && !seen.has('panfluence')) {
    out.push('#Panfluence');
  }
  return out;
}

export function extractAndStripPackaging(html) {
  const src = String(html || '');
  const re = /<script\b[^>]*\bid\s*=\s*["']panfluence-packaging["'][^>]*>([\s\S]*?)<\/script>/i;
  const m = src.match(re);
  if (!m) return { html: src, packaging: null };
  let packaging = null;
  try {
    const parsed = JSON.parse(m[1].trim());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      packaging = parsed;
    }
  } catch {
    packaging = null;
  }
  return { html: src.replace(re, '').trim(), packaging };
}

export function buildHeroContextSummary(brief = {}) {
  const safeBrief = brief && typeof brief === 'object' ? brief : {};
  const lines = [];
  const brand = _cleanLine(safeBrief.brand_name);
  if (brand) lines.push(`Brand: ${brand}`);
  const hero = safeBrief.hero && typeof safeBrief.hero === 'object' ? safeBrief.hero : null;
  if (hero) {
    const cleanHero = {};
    for (const [k, v] of Object.entries(hero)) {
      if (k === '_meta' || k === 'workspace_profile') continue;
      cleanHero[k] = v;
    }
    const flat = JSON.stringify(cleanHero);
    if (flat && flat !== '{}') lines.push(`Hero profile: ${flat}`);
  }
  return lines.join('\n');
}

export function buildSanitizedPackaging(aiPackaging, brief = {}) {
  const safeBrief = brief && typeof brief === 'object' ? brief : {};
  const pkg = aiPackaging && typeof aiPackaging === 'object' ? aiPackaging : {};
  const title = sanitizeSocialTitle(_pickFirstString(pkg.title), safeBrief);
  const text = sanitizeSocialDescription(_pickFirstString(pkg.text, pkg.description, pkg.caption), safeBrief, title);
  const hasAiTags = (Array.isArray(pkg.hashtags) && pkg.hashtags.length > 0)
    || (typeof pkg.hashtags === 'string' && pkg.hashtags.trim().length > 0);
  const hashtags = sanitizeHashtags(hasAiTags ? pkg.hashtags : safeBrief.hashtags, safeBrief);
  const rawCover = pkg.cover_time_s !== undefined && pkg.cover_time_s !== null && pkg.cover_time_s !== ''
    ? pkg.cover_time_s
    : pkg.hook_cover_time_s;
  let coverTimeS = null;
  if (rawCover !== undefined && rawCover !== null && rawCover !== '' && typeof rawCover !== 'boolean') {
    const parsedCover = Number(rawCover);
    if (Number.isFinite(parsedCover) && parsedCover >= 0 && parsedCover <= 3600) {
      coverTimeS = Math.round(parsedCover * 1000) / 1000;
    }
  }
  return {
    version: 1,
    title,
    text,
    hashtags,
    ...(coverTimeS !== null ? { cover_time_s: coverTimeS } : {}),
  };
}

/**
 * Stage 2 — Local V2 Agentic Director authoring (delegates to src/director.mjs).
 */
export async function runLocalAuthoring({
  bundle,
  client = null,
  jobId = null,
  leaseToken = null,
  downloadedAssets = [],
  voiceResult = null,
  wordsManifest = null,
  sourceContactPath = null,
  workDir,
  inputsDir = null,
  runtime = null,
  hostInfo,
  dryRun = false,
  platform = process.platform,
  resumeSessionId = null,
  resumeProvider = null,
  onSessionId = null,
  onProgress = null,
  idleTimeoutMs = DIRECTOR_IDLE_TIMEOUT_MS,
  maxTimeoutMs = DIRECTOR_MAX_TIMEOUT_MS,
  signal = null,
  extraDiagnostic = '',
  runProcessFn = runProcess,
  log = () => {},
}) {
  return await runV2Director({
    bundle,
    client,
    jobId,
    leaseToken,
    downloadedAssets,
    voiceResult,
    wordsManifest,
    sourceContactPath,
    workDir,
    inputsDir,
    runtime,
    hostInfo,
    dryRun,
    platform,
    resumeSessionId,
    resumeProvider,
    onSessionId,
    onProgress,
    idleTimeoutMs,
    maxTimeoutMs,
    signal,
    runProcessFn,
    isResumableJobErrorFn: isResumableJobError,
    buildSanitizedPackagingFn: buildSanitizedPackaging,
    extractAndStripPackagingFn: extractAndStripPackaging,
    buildHeroContextSummaryFn: buildHeroContextSummary,
    sanitizeSocialTitleFn: sanitizeSocialTitle,
    extraDiagnostic,
    log,
  });
}

/**
 * Stage 3 & 4 — True 30fps Deterministic Chromium Seek-Walk Compositor + Pro Audio Mix + Quality Gate.
 * ZERO -loop 1 static slideshows!
 */
export async function runLocalRender({
  bundle = null,
  htmlPath,
  workDir = null,
  inputsDir = null,
  downloadedAssets = null,
  outDir,
  runtime,
  audioPath = null,
  wordsManifest = null,
  mixManifest = null,
  durationSeconds = null,
  width = null,
  height = null,
  fps = null,
  ffmpegThreads = computeFfmpegThreads(),
  platform = process.platform,
  frameTimeoutMs = undefined,
  videoSeekTimeoutMs = undefined,
  enableFastSeekProxies = undefined,
  enableGpu = undefined,
  lanes = undefined,
  videoEncoder = undefined,
  signal = null,
  onProgress = null,
  onProxyProgress = null,
  onStage = null,
  log = () => {},
}) {
  return await renderV2Timeline({
    bundle,
    htmlPath,
    workDir,
    inputsDir,
    downloadedAssets,
    outDir,
    runtime,
    audioPath,
    wordsManifest,
    mixManifest,
    durationSeconds,
    width,
    height,
    fps,
    ffmpegThreads,
    platform,
    ...(frameTimeoutMs !== undefined ? { frameTimeoutMs } : {}),
    ...(videoSeekTimeoutMs !== undefined ? { videoSeekTimeoutMs } : {}),
    ...(enableFastSeekProxies !== undefined ? { enableFastSeekProxies } : {}),
    ...(enableGpu !== undefined ? { enableGpu } : {}),
    ...(lanes !== undefined ? { lanes } : {}),
    ...(videoEncoder !== undefined ? { videoEncoder } : {}),
    signal,
    buildPromoExcerptFn: buildPromoPreservingExcerpt,
    onProgress,
    onProxyProgress,
    onStage,
    log,
  });
}

function toRelPosix(jobRoot, fullPath) {
  const rel = path.relative(jobRoot, fullPath).split(path.sep).join('/');
  safeJobPath(jobRoot, rel);
  return rel;
}

function safeRemoveDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return;
  try {
    const lst = lstatSync(dirPath);
    if (lst.isSymbolicLink()) return;
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
}

function measureEntryBytesNoFollow(targetPath, maxDepth = 6) {
  let total = 0;
  const walk = (p, depth) => {
    if (depth > maxDepth) return;
    let lst;
    try { lst = lstatSync(p); } catch { return; }
    if (lst.isSymbolicLink()) return;
    if (lst.isFile()) {
      total += lst.size;
      return;
    }
    if (!lst.isDirectory()) return;
    let entries = [];
    try { entries = readdirSync(p, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      walk(path.join(p, ent.name), depth + 1);
    }
  };
  walk(targetPath, 0);
  return total;
}

/**
 * Symlink-confined heavy temporary artifact cleanup inside a job workspace.
 *  - When includeAllCompleted === false (right after Stage 4 render): removes only
 *    ephemeral heavy intermediates (stray .render_proxies-*, .render_lanes-*,
 *    .source_contact-*, Stage 4 PNG frames/frames dir, preview sheets & preview/ dir,
 *    video_only.mp4, master_audio.wav) while preserving all checkpoint-verified artifacts.
 *  - When includeAllCompleted === true (right after Stage 5 completeJob succeeds):
 *    additionally removes checkpoint.json, bundle.json, inputs/ (downloaded copies),
 *    work/, and out/ before the parent jobRoot itself is removed, ensuring disk space
 *    is reclaimed immediately even if a single locked file blocks rmdir.
 *  - NEVER follows symlinks or deletes anything outside realpath(jobRoot).
 */
export function cleanupJobHeavyTemps(jobRoot, {
  includeAllCompleted = false,
  keepPaths = [],
  platform = process.platform,
} = {}) {
  const result = { removedCount: 0, freedBytes: 0 };
  if (!jobRoot || typeof jobRoot !== 'string' || !existsSync(jobRoot)) return result;
  let rootLst;
  try { rootLst = lstatSync(jobRoot); } catch { return result; }
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) return result;
  let rootReal;
  try { rootReal = realpathSync(jobRoot); } catch { return result; }

  const normCmp = (p) => {
    const resolved = path.resolve(p);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const isStrictChild = (childReal) => (
    isPathInsideRoot(childReal, rootReal, platform)
    && normCmp(childReal) !== normCmp(rootReal)
  );
  const keepSet = new Set();
  if (!includeAllCompleted && Array.isArray(keepPaths)) {
    for (const kp of keepPaths) {
      if (!kp || typeof kp !== 'string') continue;
      keepSet.add(normCmp(kp));
      try { keepSet.add(normCmp(realpathSync(kp))); } catch {}
    }
  }
  const isTempDir = (name) => (
    name.startsWith('.render_proxies-')
    || name.startsWith('.render_lanes-')
    || name.startsWith('.source_contact-')
  );

  const removeConfinedEntry = (entryPath) => {
    let lst;
    try { lst = lstatSync(entryPath); } catch { return; }
    // NEVER follow or delete symlink targets (nor descend through symlinks)
    if (lst.isSymbolicLink()) return;
    let real;
    try { real = realpathSync(entryPath); } catch { return; }
    if (!isStrictChild(real)) return;
    if (!includeAllCompleted && (keepSet.has(normCmp(entryPath)) || keepSet.has(normCmp(real)))) return;
    const bytes = measureEntryBytesNoFollow(real);
    try {
      rmSync(real, { recursive: true, force: true });
      result.removedCount += 1;
      result.freedBytes += bytes;
    } catch {
      // best-effort per-entry cleanup
    }
  };

  const inspectSubdir = (subName, predicate) => {
    const subPath = path.join(rootReal, subName);
    if (!existsSync(subPath)) return;
    let subLst;
    try { subLst = lstatSync(subPath); } catch { return; }
    if (subLst.isSymbolicLink() || !subLst.isDirectory()) return;
    let subReal;
    try { subReal = realpathSync(subPath); } catch { return; }
    if (!isStrictChild(subReal)) return;
    let entries = [];
    try { entries = readdirSync(subReal, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(subReal, ent.name);
      if (predicate(ent.name, full)) {
        removeConfinedEntry(full);
      }
    }
  };

  // Ephemeral Stage 4 / Stage 3 heavy temps under out/ and work/
  inspectSubdir('out', (name) => (
    isTempDir(name)
    || name === 'frames'
    || name === 'video_only.mp4'
    || name === 'master_audio.wav'
    || /\.png$/i.test(name)
  ));
  inspectSubdir('work', (name) => (
    isTempDir(name)
    || name === 'preview'
    || /^preview_sheet(?:_\d+)?\.(?:jpg|jpeg|png)$/i.test(name)
  ));

  if (includeAllCompleted) {
    // Delete checkpoint.json & bundle.json first so even a partially locked dir is never misread as resumable.
    removeConfinedEntry(path.join(rootReal, 'checkpoint.json'));
    removeConfinedEntry(path.join(rootReal, 'bundle.json'));
    for (const sub of ['inputs', 'work', 'out']) {
      inspectSubdir(sub, () => true);
      removeConfinedEntry(path.join(rootReal, sub));
    }
  }

  return result;
}

/**
 * Zero-trace IP cleanup: immediately wipe sensitive ephemeral job files
 * (_style_ref/*, template_spec.json, brief.json, hero.json, bundle.json, inputs/template/*).
 * Call ONLY on completed, cancelled, confirmed terminal failure (requeued !== true),
 * or startup sweep of stale non-active dirs — NEVER on paused/resumable checkpoints!
 */
export function wipeSensitiveJobFiles(jobRoot) {
  if (!jobRoot || typeof jobRoot !== 'string') return;
  const targets = [
    path.join(jobRoot, '_style_ref'),
    path.join(jobRoot, 'work', '_style_ref'),
    path.join(jobRoot, 'work', 'template_spec.json'),
    path.join(jobRoot, 'work', 'brief.json'),
    path.join(jobRoot, 'work', 'hero.json'),
    path.join(jobRoot, 'bundle.json'),
    path.join(jobRoot, 'inputs', 'template'),
  ];
  for (const t of targets) {
    try {
      rmSync(t, { recursive: true, force: true });
    } catch {
      // best-effort wipe
    }
  }
}

/**
 * Startup sweep of stale/orphaned non-active job directories under jobsDir.
 * Preserves any directory listed in activeJobIds AND any valid resumable checkpoint younger than maxStaleAgeMs.
 */
export function sweepStaleJobDirs(jobsRoot, {
  activeJobIds = new Set(),
  maxStaleAgeMs = 24 * 60 * 60 * 1000,
  nowMs = Date.now(),
} = {}) {
  const swept = [];
  if (!jobsRoot || typeof jobsRoot !== 'string' || !existsSync(jobsRoot)) return swept;
  const resolvedRoot = path.resolve(jobsRoot);
  // Safety guard: NEVER sweep filesystem root, home directory, or system tmpdir!
  const forbiddenRoots = new Set([
    path.parse(resolvedRoot).root,
    path.resolve(os.tmpdir()),
    path.resolve(os.homedir()),
  ]);
  if (forbiddenRoots.has(resolvedRoot)) return swept;

  const activeSet = activeJobIds instanceof Set ? activeJobIds : new Set(activeJobIds || []);
  let entries = [];
  try {
    entries = readdirSync(resolvedRoot, { withFileTypes: true });
  } catch {
    return swept;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const jid = ent.name;
    if (activeSet.has(jid)) continue;
    const dir = path.join(resolvedRoot, jid);
    // Only sweep directories that contain at least one Panfluence job marker (never unrelated directories)
    const hasJobMarker = (
      existsSync(path.join(dir, 'checkpoint.json'))
      || existsSync(path.join(dir, 'bundle.json'))
      || existsSync(path.join(dir, 'work', 'brief.json'))
      || existsSync(path.join(dir, 'work', 'template_spec.json'))
      || existsSync(path.join(dir, 'work', '_style_ref'))
      || existsSync(path.join(dir, 'inputs', 'template'))
    );
    if (!hasJobMarker) continue;

    const ckptPath = path.join(dir, 'checkpoint.json');
    let isFreshResumable = false;
    if (existsSync(ckptPath)) {
      try {
        const st = statSync(ckptPath);
        const ageMs = Math.max(0, nowMs - st.mtimeMs);
        const raw = JSON.parse(readFileSync(ckptPath, 'utf8'));
        if (raw && typeof raw === 'object' && raw.job_id && ageMs < maxStaleAgeMs) {
          isFreshResumable = true;
        }
      } catch {
        isFreshResumable = false;
      }
    }
    if (isFreshResumable) continue;
    wipeSensitiveJobFiles(dir);
    safeRemoveDir(dir);
    swept.push(jid);
  }
  return swept;
}

function collectBundleAssets(bundle) {
  const out = [];
  for (const list of [bundle?.assets, bundle?.template_assets, bundle?.audio_assets]) {
    if (Array.isArray(list)) {
      for (const a of list) {
        if (a && typeof a === 'object' && a.url) out.push(a);
      }
    }
  }
  if (typeof bundle?.voice_audio_url === 'string' && bundle.voice_audio_url.trim()) {
    out.push({
      name: 'voice/server_voice.wav',
      kind: 'server_voice',
      url: bundle.voice_audio_url.trim(),
    });
  }
  return out;
}

function defaultAbortableSleep(ms, signal = null) {
  if (signal?.aborted) {
    return Promise.reject(abortErrorFromSignal(signal, 'Worker sleep aborted'));
  }
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(abortErrorFromSignal(signal, 'Worker sleep aborted'));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, waitMs);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function inferCheckpointPercent(verified) {
  if (verified.uploadValid) return 95;
  if (verified.renderValid) return 85;
  if (verified.authorValid) return 60;
  if (verified.voiceValid) return 28;
  if (verified.bundleValid) return 15;
  return 10;
}

/**
 * Full isolated per-job checkpointed V2 pipeline with zero-fail self-healing:
 *   bundle -> voice + word timestamps -> V2 Director (activity watchdog + auto-continue + failover) ->
 *   30fps Chromium seek-walk compositor + pro EBU R128 audio mix + hard animated quality gate ->
 *   upload -> complete -> cleanup.
 *
 * ZERO-FAIL LAW (F592):
 *   - NEVER calls /fail on ai_login, ai_limit, disk_full, or transient errors (network, 5xx,
 *     Chromium crash, ffmpeg/upload/voice/Director hiccups, timeouts).
 *   - Pauses cleanly with structured paused_reason (ai_login | ai_limit | disk_full) and
 *     automatically probes (60s -> 120s -> 300s) and resumes from the exact saved checkpoint.
 *   - Retries transient errors with exponential backoff while preserving completed stages.
 *   - Keeps raw CLI diagnostics strictly in ~/.panfluence/worker.log (never sent to Panfluence).
 */
/**
 * Smooth Stage 4 render progress reporter:
 * Emits whenever percent advances by >= minPctStep (default +2%), OR >= maxIntervalMs (default 20s)
 * has elapsed while frame count advanced, OR on the final frame if not yet at endPct.
 */
export function createRenderProgressReporter({
  startPct = 65,
  endPct = 84,
  minPctStep = 2,
  maxIntervalMs = 20_000,
  nowFn = Date.now,
  onReport = () => {},
} = {}) {
  const span = Math.max(1, endPct - startPct);
  let lastReportedPct = startPct;
  let lastReportedFrame = 0;
  let lastEmitAt = nowFn();
  return function handleFrameProgress(frame, total) {
    const safeFrame = Math.max(0, Number(frame) || 0);
    const safeTotal = Math.max(1, Number(total) || 1);
    const pct = Math.min(endPct, startPct + Math.floor((safeFrame / safeTotal) * span));
    const now = nowFn();
    const advancedEnoughPct = pct >= lastReportedPct + minPctStep;
    const reachedEnd = safeFrame >= safeTotal && pct > lastReportedPct;
    const heartbeatDue = safeFrame > lastReportedFrame && (now - lastEmitAt) >= maxIntervalMs;
    if (advancedEnoughPct || reachedEnd || heartbeatDue) {
      if (pct > lastReportedPct) lastReportedPct = pct;
      if (safeFrame > lastReportedFrame) lastReportedFrame = safeFrame;
      lastEmitAt = now;
      onReport(lastReportedPct, { frame: safeFrame, total: safeTotal });
    }
  };
}

export async function executeJob({
  client,
  claim,
  runtime,
  hostInfo,
  dryRun = false,
  ffmpegThreads = computeFfmpegThreads(hostInfo?.cpu_count),
  voiceMutex = null,
  renderSemaphore = null,
  beforeAuthoring = null,
  authorFn = runLocalAuthoring,
  voiceFn = prepareVoiceTrack,
  transcribeFn = buildWordsManifest,
  renderFn = runLocalRender,
  signal = null,
  sleepFn = defaultAbortableSleep,
  pauseDelaysMs = DEFAULT_PAUSE_DELAYS_MS,
  transientDelaysMs = DEFAULT_TRANSIENT_DELAYS_MS,
  qualityGateBackoffMs = DEFAULT_QUALITY_GATE_BACKOFF_MS,
  maxPauseCycles = Infinity,
  maxTransientRetries = 3,
  maxDeterministicQualityGateRetries = MAX_DETERMINISTIC_QUALITY_GATE_RETRIES,
  voicePollTimeoutMs = DEFAULT_VOICE_POLL_TIMEOUT_MS,
  nowFn = () => Date.now(),
  onStateChange = null,
  log = () => {},
}) {
  const { job_id: jobId, lease_token: leaseToken } = claim;
  const jobRoot = safeJobPath(runtime.jobsDir, jobId);
  const inputsDir = path.join(jobRoot, 'inputs');
  const workDir = path.join(jobRoot, 'work');
  const outDir = path.join(jobRoot, 'out');
  mkdirSync(inputsDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const startedAt = Date.now();
  let lastReportedPct = 10;
  let pauseAttempt = 0;
  let transientAttempt = 0;
  let lastQualityGateSig = null;
  let consecutiveSameQualityGate = 0;
  let qualityGateReauthorCount = 0;
  const MAX_QUALITY_GATE_REAUTHOR_RETRIES = 2;
  let qualityGateDiagnostic = '';
  let bundleRevalidateCount = 0;
  const resetAttemptCounters = () => {
    pauseAttempt = 0;
    transientAttempt = 0;
    lastQualityGateSig = null;
    consecutiveSameQualityGate = 0;
  };

  const notifyState = (patch) => {
    if (typeof onStateChange === 'function') {
      try { onStateChange(patch); } catch {}
    }
  };

  const reportBestEffort = async (stage, percent, message, checkpointStage = null, pausedReason = null) => {
    const safePct = Number.isFinite(Number(percent)) ? Math.max(0, Math.min(100, Math.round(Number(percent)))) : lastReportedPct;
    if (safePct > lastReportedPct) lastReportedPct = safePct;
    notifyState({ stage, progress_pct: safePct });
    if (signal?.aborted) return;
    try {
      await client.reportProgress(jobId, {
        leaseToken,
        stage,
        percent: safePct,
        message,
        checkpointStage,
        ...(pausedReason ? { pausedReason } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (isJobCancelledError(err) || isLeaseExpiredError(err) || (err instanceof WorkerApiError && err.fatal)) {
        throw err;
      }
      log(`Progress report warning (${stage}): ${err?.message || String(err)}`);
    }
  };

  const cleanupIfCancelledErr = (err) => {
    const effective = (
      signal?.aborted
      && !(err instanceof WorkerJobAbortedError)
      && (signal.reason instanceof WorkerJobAbortedError || signal.reason?.isRemoteJobAbort)
    )
      ? abortErrorFromSignal(signal, err?.message || 'Job aborted remotely')
      : err;
    if (classifyWorkerError(effective).kind === 'cancelled') {
      log(`Job ${jobId} was cancelled or removed on server; wiping sensitive files and cleaning up local checkpoint.`);
      wipeSensitiveJobFiles(jobRoot);
      safeRemoveDir(jobRoot);
    }
    return effective;
  };

  try {
  while (true) {
    if (signal?.aborted) {
      throw abortErrorFromSignal(signal, `Job ${jobId} interrupted by worker shutdown`);
    }

    const existingCp = readCheckpoint(jobRoot, jobId);
    const checkpoint = existingCp || createEmptyCheckpoint(jobId);
    const verified = await verifyCheckpointArtifacts(jobRoot, existingCp, { currentLeaseToken: leaseToken });
    const cpPct = inferCheckpointPercent(verified);
    if (cpPct > lastReportedPct) lastReportedPct = cpPct;

    if (existingCp) {
      let pruned = false;
      if (!verified.bundleValid) {
        pruned = pruneCheckpointFrom(checkpoint, 'bundle', { keepAuthorSession: false });
      } else if (!verified.voiceValid) {
        pruned = pruneCheckpointFrom(checkpoint, 'voice', { keepAuthorSession: false });
      } else if (!verified.authorValid) {
        pruned = pruneCheckpointFrom(checkpoint, 'author', { keepAuthorSession: true });
      } else if (!verified.renderValid) {
        pruned = pruneCheckpointFrom(checkpoint, 'render', { keepAuthorSession: true });
      } else if (!verified.uploadValid) {
        pruned = pruneCheckpointFrom(checkpoint, 'upload', { keepAuthorSession: true });
      }
      if (pruned) {
        writeCheckpoint(jobRoot, checkpoint);
      }
    }

    let currentStage = 'bundle';
    let usedCachedBundle = false;

    try {
      // ---- Stage 1: bundle (download source, template visuals/fonts, curated music/SFX, user assets)
      currentStage = 'bundle';
      let bundle;
      let downloadedAssets;
      if (verified.bundleValid) {
        usedCachedBundle = true;
        bundle = verified.bundle;
        downloadedAssets = verified.downloadedAssets;
        log(`Resuming job ${jobId}: skipping completed stage 'bundle' (checksums verified)`);
      } else {
        if (pauseAttempt === 0) await reportBestEffort('preparing', 10, 'Setting up the studio');
        if (signal?.aborted) {
          throw abortErrorFromSignal(signal, `Job ${jobId} aborted before bundle download`);
        }
        bundle = await client.getBundle(jobId, leaseToken, { signal });
        const allBundleAssets = collectBundleAssets(bundle);
        downloadedAssets = [];
        const assetCheckpoints = [];
        for (const asset of allBundleAssets) {
          if (signal?.aborted) {
            throw abortErrorFromSignal(signal, `Job ${jobId} aborted during Stage 1 asset download`);
          }
          const dest = safeJobPath(inputsDir, asset.name);
          mkdirSync(path.dirname(dest), { recursive: true });
          const expectedBytes = Number.isSafeInteger(Number(asset.size_bytes ?? asset.expected_bytes))
            && Number(asset.size_bytes ?? asset.expected_bytes) > 0
            ? Number(asset.size_bytes ?? asset.expected_bytes)
            : null;
          const expectedSha256 = typeof asset.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(asset.sha256.trim())
            ? asset.sha256.trim().toLowerCase()
            : null;
          const bytes = await client.downloadFile(asset.url, dest, {
            leaseToken,
            ...(expectedBytes !== null ? { expectedBytes } : {}),
            ...(expectedSha256 ? { expectedSha256 } : {}),
            ...(signal ? { signal } : {}),
          });
          const digest = await computeFileSha256(dest);
          if (expectedBytes !== null && digest.bytes !== expectedBytes) {
            try { rmSync(dest, { force: true }); } catch {}
            const truncErr = new Error(
              `Downloaded asset '${asset.name}' size mismatch: got ${digest.bytes} bytes, expected ${expectedBytes} bytes`,
            );
            truncErr.code = 'ERR_DOWNLOAD_TRUNCATED';
            truncErr.isDownloadTruncated = true;
            throw truncErr;
          }
          if (expectedSha256 && digest.sha256 !== expectedSha256) {
            try { rmSync(dest, { force: true }); } catch {}
            const shaErr = new Error(
              `Downloaded asset '${asset.name}' SHA-256 mismatch (expected ${expectedSha256}, got ${digest.sha256})`,
            );
            shaErr.code = 'ERR_DOWNLOAD_CHECKSUM_MISMATCH';
            shaErr.isDownloadChecksumMismatch = true;
            throw shaErr;
          }
          const { url: _dropUrl, ...metaWithoutUrl } = asset;
          downloadedAssets.push({ ...metaWithoutUrl, localPath: dest, downloadedBytes: bytes });
          assetCheckpoints.push({
            ...metaWithoutUrl,
            kind: asset.kind || 'asset',
            rel_path: toRelPosix(jobRoot, dest),
            sha256: digest.sha256,
            bytes: digest.bytes,
            ...(expectedBytes !== null ? { expected_bytes: expectedBytes } : {}),
            ...(expectedSha256 ? { expected_sha256: expectedSha256 } : {}),
          });
        }
        const bundleFilePath = path.join(jobRoot, 'bundle.json');
        const stripUrls = (arr) => (Array.isArray(arr) ? arr.map(({ url: _u, ...rest }) => rest) : []);
        const sanitizedBundle = {
          bundle_version: bundle.bundle_version || 2,
          job_id: bundle.job_id || jobId,
          render_profile: bundle.render_profile || { width: 1080, height: 1920, fps: 30 },
          ...(bundle.ai_preferences ? { ai_preferences: bundle.ai_preferences } : {}),
          ...(bundle.capabilities ? { capabilities: bundle.capabilities } : {}),
          ...(bundle.default_voice ? { default_voice: bundle.default_voice } : {}),
          ...(bundle.inferred_gender ? { inferred_gender: bundle.inferred_gender } : {}),
          ...(bundle.default_gender ? { default_gender: bundle.default_gender } : {}),
          ...(bundle.voice_status ? { voice_status: bundle.voice_status } : {}),
          ...(bundle.voice_poll_url ? { voice_poll_url: bundle.voice_poll_url } : {}),
          ...(bundle.voice_retry_after_s ? { voice_retry_after_s: bundle.voice_retry_after_s } : {}),
          ...(bundle.voice_error ? { voice_error: bundle.voice_error } : {}),
          ...(bundle.words_manifest ? { words_manifest: bundle.words_manifest } : {}),
          ...(typeof bundle.director_brief === 'string' && bundle.director_brief.trim() ? { director_brief: bundle.director_brief } : {}),
          brief: bundle.brief || {},
          template: bundle.template || null,
          assets: stripUrls(bundle.assets),
          template_assets: stripUrls(bundle.template_assets),
          audio_assets: stripUrls(bundle.audio_assets),
        };
        atomicWriteFile(bundleFilePath, JSON.stringify(sanitizedBundle, null, 2) + '\n');
        const bundleDigest = await computeFileSha256(bundleFilePath);
        checkpoint.stages.bundle = {
          completed_at: new Date().toISOString(),
          bundle_file: 'bundle.json',
          bundle_sha256: bundleDigest.sha256,
          assets: assetCheckpoints,
        };
        pruneDownstreamStages(checkpoint, 'bundle');
        writeCheckpoint(jobRoot, checkpoint);
        resetAttemptCounters();
        await reportBestEffort('preparing', 15, 'Studio ready', 'bundle');
      }

      // ---- Stage 2: voice + exact word timestamps (+ source contact sheet in Edit mode)
      currentStage = 'voice';
      let voiceResult;
      let wordsManifest = null;
      let sourceContactPath = null;
      if (verified.voiceValid) {
        voiceResult = verified.voiceResult;
        wordsManifest = voiceResult?.wordsManifest || null;
        sourceContactPath = voiceResult?.sourceContactPath || null;
        log(`Resuming job ${jobId}: skipping completed stage 'voice' (checksum verified)`);
      } else {
        let releaseVoiceSlot = null;
        if (voiceMutex) {
          releaseVoiceSlot = await voiceMutex.acquire({
            jobId,
            signal,
            createAbortError: (msg) => new WorkerInterruptedError(msg),
            onWait: (info) => {
              log(`Job ${jobId} waiting for Stage 2 voice slot (active=${info.activeCount}/1, queued=${info.queueLength}).`);
              if (pauseAttempt === 0) {
                reportBestEffort('voice', 18, 'Waiting for voice booth').catch(() => {});
              }
            },
          });
        }
        let wordsRes = null;
        try {
          if (signal?.aborted) {
            throw new WorkerInterruptedError('Worker shutdown aborted Stage 2 voice before start');
          }
          if (pauseAttempt === 0) await reportBestEffort('voice', 20, 'Voice in the booth');
          const sourceAsset = downloadedAssets.find((a) => a.kind === 'source' && a.localPath && existsSync(a.localPath));
          let serverVoiceAsset = downloadedAssets.find((a) => a.kind === 'server_voice' && a.localPath && existsSync(a.localPath));
          const requestedVoiceSpec = String(bundle?.brief?.voice || bundle?.template?.voice || '').trim();
          const isExplicitCloneVoice = /^clone:/i.test(requestedVoiceSpec);

          // P0-2 / F655: Poll decoupled async /voice endpoint up to 25m (covers cold-start + 2 full Qwen3-TTS clone attempts)
          if (!dryRun && !serverVoiceAsset && bundle.voice_status === 'pending' && client && typeof client.getJobVoice === 'function') {
            const effectiveVoicePollTimeoutMs = Number.isFinite(Number(voicePollTimeoutMs)) && Number(voicePollTimeoutMs) > 0
              ? Number(voicePollTimeoutMs)
              : DEFAULT_VOICE_POLL_TIMEOUT_MS;
            const voicePollDeadline = nowFn() + effectiveVoicePollTimeoutMs;
            let pollCount = 0;
            while (nowFn() < voicePollDeadline) {
              if (signal?.aborted) {
                throw new WorkerInterruptedError('Worker shutdown aborted Stage 2 async voice poll');
              }
              const retryMs = Math.max(2000, Math.min(10_000, (Number(bundle.voice_retry_after_s) || 5) * 1000));
              if (pollCount > 0) await sleepFn(retryMs, signal);
              pollCount += 1;
              const vPoll = await client.getJobVoice(jobId, leaseToken, { signal });
              if (!vPoll || vPoll.status === 'none') {
                bundle.voice_status = 'none';
                break;
              }
              if (vPoll.status === 'ready' && vPoll.voice_audio_url) {
                bundle.voice_status = 'ready';
                bundle.voice_audio_url = vPoll.voice_audio_url;
                if (vPoll.words_manifest) bundle.words_manifest = vPoll.words_manifest;
                const voiceDest = safeJobPath(inputsDir, 'server_voice.wav');
                mkdirSync(path.dirname(voiceDest), { recursive: true });
                const vBytes = await client.downloadFile(vPoll.voice_audio_url, voiceDest, { leaseToken, ...(signal ? { signal } : {}) });
                serverVoiceAsset = { kind: 'server_voice', name: 'server_voice.wav', localPath: voiceDest, downloadedBytes: vBytes };
                downloadedAssets.push(serverVoiceAsset);
                break;
              }
              if (vPoll.status === 'failed') {
                bundle.voice_status = 'failed';
                bundle.voice_error = String(vPoll.error || 'Cloned voice synthesis failed');
                break;
              }
              bundle.voice_retry_after_s = Number(vPoll.retry_after_s) || 5;
            }
            if (bundle.voice_status === 'pending') {
              throw new Error('Server cloned voice synthesis timed out while waiting for GPU worker; will retry automatically.');
            }
          }

          // P0-2: NEVER silently replace an explicit operator clone:* voice with Edge-TTS/Kokoro when clone failed!
          if (!dryRun && isExplicitCloneVoice && !serverVoiceAsset && !bundle.voice_audio_url && bundle.voice_status === 'failed') {
            const cloneErr = new Error(bundle.voice_error || 'Your cloned voice did not synthesize clearly for this script.');
            cloneErr.isCloneVoiceFailed = true;
            throw cloneErr;
          }

          voiceResult = await voiceFn({
            brief: bundle.brief || {},
            template: bundle.template || null,
            defaultVoice: bundle.default_voice || bundle.brief?.default_voice || null,
            gender: bundle.default_gender || bundle.inferred_gender || bundle.brief?.default_gender || bundle.brief?.inferred_gender || null,
            serverVoicePath: serverVoiceAsset ? serverVoiceAsset.localPath : null,
            voiceAudioUrl: bundle.voice_audio_url || null,
            wordsManifest: bundle.words_manifest || null,
            downloadVoiceFn: bundle.voice_audio_url && client && typeof client.downloadFile === 'function'
              ? (url, dest) => client.downloadFile(url, dest, { leaseToken, ...(signal ? { signal } : {}) })
              : null,
            sourceAudioPath: sourceAsset ? sourceAsset.localPath : null,
            workDir,
            runtime,
            dryRun,
            signal,
            log,
          });

          const fps = Number(bundle?.render_profile?.fps) || 30;
          const scriptText = String(bundle?.brief?.script_text || '').trim();
          wordsRes = await transcribeFn({
            audioPath: voiceResult?.audioPath || null,
            sourceVideoPath: sourceAsset ? sourceAsset.localPath : null,
            scriptText,
            nativeWordTimings: voiceResult?.wordTimings || null,
            language: [bundle?.brief?.language, bundle?.language, voiceResult?.language].map((v) => (typeof v === 'string' ? v.trim() : '')).find((v) => v && v.toLowerCase() !== 'source') || null,
            vocabulary: bundle?.brief?.vocabulary || null,
            fps,
            fallbackDurationS: dryRun ? 4.0 : 6.0,
            workDir,
            runtime,
            ...(dryRun ? { tryWhisperFn: null, tryOnnxWhisperFn: null } : {}),
            signal,
            log,
          });
          wordsManifest = wordsRes?.manifest || null;

          const isEditModeVoice = voiceResult?.engine === 'edit_mode' || voiceResult?.engine === 'edit_mode_silent';
          const isEditModeJob = Boolean(sourceAsset && bundle?.brief?.narration_input !== 'script_tts' && (isEditModeVoice || !scriptText));
          if (isEditModeJob && !dryRun) {
            if (voiceResult?.engine !== 'edit_mode_silent') {
              const voiceBytesCheck = voiceResult?.audioPath && existsSync(voiceResult.audioPath)
                ? statSync(voiceResult.audioPath).size
                : 0;
              if (voiceBytesCheck <= 44) {
                throw new Error(`Edit Mode Stage 2 guard: extracted audio missing or empty (${voiceBytesCheck} bytes) for ${path.basename(sourceAsset.localPath)}`);
              }
            }
            let effectiveDurS = Number(wordsManifest?.duration_s) || 0;
            const probeFailed = !(effectiveDurS > 0.2) || (wordsManifest?.duration_probed === false && Boolean(runtime?.ffmpegPath));
            if (probeFailed) {
              let recoveredDurS = Number(voiceResult?.durationS) > 0.2
                ? Number(voiceResult.durationS)
                : (Number(sourceAsset?.duration) > 0.2 ? Number(sourceAsset.duration) : 0);
              if (!(recoveredDurS > 0.2) && runtime?.ffmpegPath) {
                try {
                  const srcProbe = await probeMedia(sourceAsset.localPath, { ffmpegPath: runtime.ffmpegPath, signal });
                  if (srcProbe && Number.isFinite(srcProbe.durationS) && srcProbe.durationS > 0.2) {
                    recoveredDurS = srcProbe.durationS;
                  }
                } catch (err) {
                  if (err instanceof WorkerInterruptedError || err?.interrupted || signal?.aborted) throw err;
                }
              }
              if (recoveredDurS > 0.2) {
                effectiveDurS = Math.round(recoveredDurS * 1000) / 1000;
                if (wordsManifest) {
                  wordsManifest = {
                    ...wordsManifest,
                    duration_s: effectiveDurS,
                    duration_probed: true,
                    total_frames: Math.max(fps, Math.ceil(effectiveDurS * fps)),
                  };
                  if (wordsRes?.wordsPath) {
                    atomicWriteFile(wordsRes.wordsPath, JSON.stringify(wordsManifest, null, 2) + '\n');
                  }
                }
              } else {
                throw new Error(`Edit Mode Stage 2 guard: could not probe valid media duration (> 0.2s) for ${path.basename(sourceAsset.localPath)}; refusing 6.0s fallback`);
              }
            }
          }

          // Cloud V2 Parity (engine_v2.py:2039): do NOT auto-generate 6-frame source_contact.jpg shortcut in Edit Mode;
          // Director inspects raw source recording directly via ffmpeg.
          sourceContactPath = null;
        } finally {
          if (releaseVoiceSlot) {
            releaseVoiceSlot();
          }
        }

        let voiceRelPath = null;
        let voiceSha256 = null;
        let voiceBytes = 0;
        if (voiceResult?.audioPath && existsSync(voiceResult.audioPath)) {
          voiceRelPath = toRelPosix(jobRoot, voiceResult.audioPath);
          const vDigest = await computeFileSha256(voiceResult.audioPath);
          voiceSha256 = vDigest.sha256;
          voiceBytes = vDigest.bytes;
        }
        let wordsRelPath = null;
        let wordsSha256 = null;
        if (wordsRes?.wordsPath && existsSync(wordsRes.wordsPath)) {
          wordsRelPath = toRelPosix(jobRoot, wordsRes.wordsPath);
          wordsSha256 = (await computeFileSha256(wordsRes.wordsPath)).sha256;
        }
        let scRelPath = null;
        let scSha256 = null;
        if (sourceContactPath && existsSync(sourceContactPath)) {
          scRelPath = toRelPosix(jobRoot, sourceContactPath);
          scSha256 = (await computeFileSha256(sourceContactPath)).sha256;
        }

        checkpoint.stages.voice = {
          completed_at: new Date().toISOString(),
          engine: voiceResult?.engine || 'none',
          voice_id: voiceResult?.voiceId || '',
          rel_path: voiceRelPath,
          sha256: voiceSha256,
          bytes: voiceBytes,
          words_rel_path: wordsRelPath,
          words_sha256: wordsSha256,
          source_contact_rel_path: scRelPath,
          source_contact_sha256: scSha256,
        };
        pruneDownstreamStages(checkpoint, 'voice');
        writeCheckpoint(jobRoot, checkpoint);
        resetAttemptCounters();
        await reportBestEffort('voice', 28, 'Voiceover locked', 'voice');
      }

      // ---- Stage 3: V2 Director (agentic multi-turn Claude/Codex + activity watchdog + auto-continue)
      currentStage = 'author';
      let authored;
      if (verified.authorValid) {
        authored = verified.authored;
        log(`Resuming job ${jobId}: skipping completed stage 'author' (checksums verified)`);
      } else {
        const resumeSess = verified.authorSession;
        if (pauseAttempt === 0) {
          await reportBestEffort(
            'authoring',
            30,
            resumeSess ? 'Picking up in the edit bay' : 'Forging your reel',
          );
        }
        if (typeof beforeAuthoring === 'function') {
          await beforeAuthoring();
        }
        authored = await authorFn({
          bundle,
          client,
          jobId,
          leaseToken,
          inputsDir,
          downloadedAssets,
          voiceResult,
          wordsManifest,
          sourceContactPath,
          workDir,
          runtime,
          hostInfo,
          dryRun,
          signal,
          log,
          resumeSessionId: resumeSess?.session_id || null,
          resumeProvider: resumeSess?.provider || null,
          ...(qualityGateDiagnostic ? { extraDiagnostic: qualityGateDiagnostic } : {}),
          onProgress: (pct, msg) => {
            reportBestEffort('authoring', pct, msg).catch(() => {});
          },
          onSessionId: (sess) => {
            if (sess && sess.session_id) {
              checkpoint.author_session = {
                provider: String(sess.provider || ''),
                session_id: String(sess.session_id),
                started_at: new Date().toISOString(),
              };
              writeCheckpoint(jobRoot, checkpoint);
            }
          },
        });
        const htmlDigest = await computeFileSha256(authored.htmlPath);
        const pkgDigest = await computeFileSha256(authored.pkgPath);
        let mixRelPath = null;
        let mixSha256 = null;
        if (authored.mixPath && existsSync(authored.mixPath)) {
          mixRelPath = toRelPosix(jobRoot, authored.mixPath);
          mixSha256 = (await computeFileSha256(authored.mixPath)).sha256;
        }
        checkpoint.stages.author = {
          completed_at: new Date().toISOString(),
          authored_by: authored.authoredBy || 'local',
          session_id: authored.sessionId || checkpoint.author_session?.session_id || null,
          html_rel_path: toRelPosix(jobRoot, authored.htmlPath),
          html_sha256: htmlDigest.sha256,
          pkg_rel_path: toRelPosix(jobRoot, authored.pkgPath),
          pkg_sha256: pkgDigest.sha256,
          mix_rel_path: mixRelPath,
          mix_sha256: mixSha256,
        };
        pruneDownstreamStages(checkpoint, 'author');
        writeCheckpoint(jobRoot, checkpoint);
        resetAttemptCounters();
        await reportBestEffort('authoring', 60, 'Edit locked', 'author');
      }

      // ---- Stage 4: 30fps Chromium seek-walk compositor + pro audio mix + quality gate
      currentStage = 'render';
      let rendered;
      if (verified.renderValid) {
        rendered = verified.rendered;
        log(`Resuming job ${jobId}: skipping completed stage 'render' (checksum verified)`);
      } else {
        let releaseRenderSlot = null;
        if (renderSemaphore) {
          releaseRenderSlot = await renderSemaphore.acquire({
            jobId,
            signal,
            createAbortError: (msg) => new WorkerInterruptedError(msg),
            onWait: (info) => {
              log(`Job ${jobId} waiting for Stage 4 render slot (active=${info.activeCount}/${info.maxConcurrentRenders}, reason=${info.reason || 'busy'}).`);
              if (pauseAttempt === 0) {
                reportBestEffort('rendering', 62, 'Waiting for local render slot').catch(() => {});
              }
            },
          });
        }
        try {
          if (signal?.aborted) {
            throw new WorkerInterruptedError('Worker shutdown aborted Stage 4 render before start');
          }
          let lightingReported = false;
          let stageReportChain = Promise.resolve();
          const enqueueStageReport = (pct, msg) => {
            stageReportChain = stageReportChain
              .then(() => reportBestEffort('rendering', pct, msg))
              .catch(() => {});
          };
          const isRealRenderer = renderFn === runLocalRender;
          if (!isRealRenderer && pauseAttempt === 0) {
            lightingReported = true;
            await reportBestEffort('rendering', 65, 'Lighting the scene');
          }
          const onRenderStage = (stageName, info = null) => {
            if (stageName === 'preparing_proxies') {
              if (pauseAttempt === 0 && !lightingReported) {
                enqueueStageReport(64, 'Preparing video clips');
              }
            } else if (stageName === 'lighting_scene') {
              if (pauseAttempt === 0 && !lightingReported) {
                lightingReported = true;
                enqueueStageReport(65, 'Lighting the scene');
              }
            } else if (stageName === 'gpu_info' && info) {
              notifyState({
                gpu_renderer: info.gpuRenderer || null,
                hw_encoder: info.hwEncoder || null,
              });
            }
          };
          const onRenderProgress = createRenderProgressReporter({
            startPct: 65,
            endPct: 84,
            minPctStep: 2,
            maxIntervalMs: 20_000,
            onReport: (pct) => {
              reportBestEffort('rendering', pct, 'Rendering final frames').catch(() => {});
            },
          });
          const onTrackedRenderProgress = (frame, totalFrames, meta = null) => {
            notifyState({
              stage: 'rendering',
              frame,
              total_frames: totalFrames,
              ...(meta && Number.isFinite(Number(meta.msPerFrame)) ? { ms_per_frame: Number(meta.msPerFrame) } : {}),
              ...(meta?.gpuRenderer ? { gpu_renderer: meta.gpuRenderer } : {}),
              ...(meta?.hwEncoder ? { hw_encoder: meta.hwEncoder } : {}),
            });
            onRenderProgress(frame, totalFrames);
          };
          rendered = await renderFn({
            bundle,
            htmlPath: authored.htmlPath,
            workDir,
            inputsDir,
            downloadedAssets,
            outDir,
            runtime,
            audioPath: voiceResult?.audioPath || null,
            wordsManifest,
            mixManifest: authored.mixManifest || null,
            ffmpegThreads,
            dryRun,
            signal,
            log,
            onStage: onRenderStage,
            onProgress: onTrackedRenderProgress,
          });
          if (rendered && typeof rendered === 'object') {
            notifyState({
              ...(rendered.webglRenderer ? { gpu_renderer: rendered.webglRenderer } : {}),
              ...(rendered.videoEncoder ? { hw_encoder: rendered.videoEncoder } : {}),
            });
          }
        } finally {
          if (releaseRenderSlot) {
            releaseRenderSlot();
          }
        }
        const reelHashPre = await fileHashes(rendered.reelPath);
        let posterHashPre = null;
        if (rendered.posterPath && existsSync(rendered.posterPath)) {
          posterHashPre = await fileHashes(rendered.posterPath);
        }
        checkpoint.stages.render = {
          completed_at: new Date().toISOString(),
          reel_rel_path: toRelPosix(jobRoot, rendered.reelPath),
          reel_sha256: reelHashPre.sha256,
          reel_md5: reelHashPre.md5,
          reel_bytes: reelHashPre.bytes,
          poster_rel_path: posterHashPre ? toRelPosix(jobRoot, rendered.posterPath) : null,
          poster_sha256: posterHashPre ? posterHashPre.sha256 : null,
          poster_md5: posterHashPre ? posterHashPre.md5 : null,
          fps: rendered.fps || 30,
          width: rendered.width || 1080,
          height: rendered.height || 1920,
          duration_s: Number(rendered.durationS || 0),
          total_frames: Number(rendered.totalFrames || 0),
          audio_mix: rendered.audioMix || null,
          quality_gate: rendered.qualityGate || null,
        };
        pruneDownstreamStages(checkpoint, 'render');
        writeCheckpoint(jobRoot, checkpoint);
        cleanupJobHeavyTemps(jobRoot, {
          includeAllCompleted: false,
          keepPaths: [rendered?.reelPath, rendered?.posterPath].filter(Boolean),
        });
        resetAttemptCounters();
        await reportBestEffort('rendering', 85, 'Mastering the soundtrack', 'render');
      }

      // ---- Stage 5: upload + complete
      currentStage = 'upload';
      const reelHash = await fileHashes(rendered.reelPath);
      const hasPosterFile = Boolean(rendered.posterPath && existsSync(rendered.posterPath));
      const posterHash = hasPosterFile ? await fileHashes(rendered.posterPath) : null;
      const hasPkgFile = Boolean(authored.pkgPath && existsSync(authored.pkgPath));
      let uploadedPkg = Boolean(verified.uploadValid && checkpoint.stages.upload?.has_packaging);

      if (verified.uploadValid) {
        log(`Resuming job ${jobId}: skipping completed stage 'upload' on active lease`);
      } else {
        if (pauseAttempt === 0) await reportBestEffort('uploading', 90, 'Packing the master cut');
        const filesToRequest = ['reel.mp4'];
        if (hasPosterFile) filesToRequest.push('poster.jpg');
        if (hasPkgFile) filesToRequest.push('packaging.json');

        const uploadAll = async () => {
          if (signal?.aborted) {
            throw abortErrorFromSignal(signal, `Job ${jobId} aborted before Stage 5 upload`);
          }
          const uploadPlan = await client.getUploadUrls(jobId, { leaseToken, files: filesToRequest, signal });
          const uploads = uploadPlan.uploads || {};
          await client.uploadFile(
            uploads['reel.mp4'].url,
            rendered.reelPath,
            uploads['reel.mp4'].content_type || 'video/mp4',
            uploads['reel.mp4'].headers || {},
            { signal, maxAttempts: 1 },
          );
          if (hasPosterFile && uploads['poster.jpg']) {
            if (signal?.aborted) {
              throw abortErrorFromSignal(signal, `Job ${jobId} aborted during Stage 5 upload`);
            }
            await client.uploadFile(
              uploads['poster.jpg'].url,
              rendered.posterPath,
              uploads['poster.jpg'].content_type || 'image/jpeg',
              uploads['poster.jpg'].headers || {},
              { signal, maxAttempts: 1 },
            );
          }
          uploadedPkg = false;
          if (hasPkgFile && uploads['packaging.json']) {
            if (signal?.aborted) {
              throw abortErrorFromSignal(signal, `Job ${jobId} aborted during Stage 5 upload`);
            }
            await client.uploadFile(
              uploads['packaging.json'].url,
              authored.pkgPath,
              uploads['packaging.json'].content_type || 'application/json',
              uploads['packaging.json'].headers || {},
              { signal, maxAttempts: 1 },
            );
            uploadedPkg = true;
          }
        };

        const uploadMaxAttempts = Math.max(2, Number(client.retry?.maxAttempts) || 4);
        const uploadBaseDelayMs = Number.isFinite(Number(client.retry?.baseDelayMs))
          ? Math.max(0, Number(client.retry.baseDelayMs))
          : 500;
        const uploadMaxDelayMs = Number.isFinite(Number(client.retry?.maxDelayMs))
          ? Math.max(uploadBaseDelayMs, Number(client.retry.maxDelayMs))
          : 8_000;
        await withRetry(
          () => uploadAll(),
          {
            maxAttempts: uploadMaxAttempts,
            baseDelayMs: uploadBaseDelayMs,
            maxDelayMs: uploadMaxDelayMs,
            ...(typeof client.retry?.sleepFn === 'function' ? { sleepFn: client.retry.sleepFn } : {}),
            shouldRetry: shouldRetryStage5UploadError,
            signal,
            onRetry: (err, attempt, delay) => {
              log(
                `Stage 5 upload attempt ${attempt}/${uploadMaxAttempts} failed for ${jobId} `
                + `(${err?.message?.slice(0, 140) || err}); requesting fresh signed upload URLs in ${delay}ms...`,
              );
            },
          },
        );

        checkpoint.stages.upload = {
          completed_at: new Date().toISOString(),
          lease_token: leaseToken,
          reel_sha256: reelHash.sha256,
          poster_sha256: posterHash ? posterHash.sha256 : null,
          has_poster: Boolean(posterHash),
          has_packaging: uploadedPkg,
        };
        pruneDownstreamStages(checkpoint, 'upload');
        writeCheckpoint(jobRoot, checkpoint);
        await reportBestEffort('uploading', 95, 'Delivering your reel', 'upload');
      }

      if (signal?.aborted) {
        throw abortErrorFromSignal(signal, `Job ${jobId} aborted before completion`);
      }
      const done = await client.completeJob(jobId, {
        lease_token: leaseToken,
        reel_sha256: reelHash.sha256,
        reel_md5: reelHash.md5,
        poster_sha256: posterHash ? posterHash.sha256 : null,
        poster_md5: posterHash ? posterHash.md5 : null,
        has_poster: Boolean(posterHash),
        has_packaging: uploadedPkg,
        metrics: {
          engine_version: 'local_v2',
          local_wall_s: Math.round(((Date.now() - startedAt) / 1000) * 100) / 100,
          authored_by: authored.authoredBy || 'local',
          voice_engine: voiceResult?.engine || 'none',
          voice_id: voiceResult?.voiceId || '',
          words_method: wordsManifest?.method || 'none',
          fps: rendered.fps || 30,
          width: rendered.width || 1080,
          height: rendered.height || 1920,
          duration_s: rendered.durationS || wordsManifest?.duration_s || 0,
          total_frames: rendered.totalFrames || 0,
          has_music: Boolean(rendered.audioMix?.hasMusic),
          sfx_count: Number(rendered.audioMix?.sfxCount || 0),
          used_master_audio: Boolean(rendered.audioMix?.usedMasterAudio),
          motion_mad: Number(rendered.qualityGate?.maxMotionMad || 0),
          resumed_from_checkpoint: Boolean(existingCp),
        },
      }, signal ? { signal } : undefined);
      log(`Completed job ${jobId} -> ${done.status} (${reelHash.bytes} bytes)`);
      cleanupJobHeavyTemps(jobRoot, { includeAllCompleted: true });
      wipeSensitiveJobFiles(jobRoot);
      safeRemoveDir(jobRoot);
      return done;
    } catch (rawErr) {
      // Preserve explicit remote job abort action (cancel vs pause/abort) when lower-level
      // subprocess handlers throw generic WorkerInterruptedError or AbortError.
      let err = rawErr;
      if (
        signal?.aborted
        && !(rawErr instanceof WorkerJobAbortedError)
        && (signal.reason instanceof WorkerJobAbortedError || signal.reason?.isRemoteJobAbort)
      ) {
        err = abortErrorFromSignal(signal, rawErr?.message || 'Job aborted remotely');
      }
      const cls = classifyWorkerError(err);
      if (cls.kind !== 'interrupted' && cls.kind !== 'cancelled') {
        notifyState({ last_error_summary: `${currentStage}: ${err?.message || String(err)}` });
      }

      if (cls.kind === 'cancelled') {
        log(`Job ${jobId} was cancelled or removed on server; wiping sensitive files and cleaning up local checkpoint.`);
        wipeSensitiveJobFiles(jobRoot);
        safeRemoveDir(jobRoot);
        throw err;
      }

      if (cls.kind === 'fatal_auth' || cls.kind === 'lease_expired' || cls.kind === 'interrupted') {
        log(`Preserving local checkpoint for job ${jobId} after ${cls.kind} (${err?.message || String(err)})`);
        throw err;
      }

      if (cls.kind === 'policy_rejected') {
        // Explicit server-side HTTP 422 validation refusal on /complete (e.g., promo/safety policy).
        // Send ONLY the clean server validation message (zero CLI traceback).
        log(`Job ${jobId} rejected by server validation (${currentStage}): ${err?.message || String(err)}`);
        let failRes = null;
        try {
          failRes = await client.failJob(jobId, {
            leaseToken,
            error: cls.message,
            stage: currentStage || 'local_worker',
            retryable: false,
          });
        } catch {
          failRes = null;
        }
        if (failRes && failRes.requeued !== true) {
          wipeSensitiveJobFiles(jobRoot);
          safeRemoveDir(jobRoot);
        }
        throw err;
      }

      if (cls.kind === 'ai_login' || cls.kind === 'ai_limit' || cls.kind === 'disk_full') {
        // ZERO-FAIL PAUSE & AUTO-RESUME: NEVER call /fail! Keep checkpoint intact & probe every 60s -> 120s -> 300s.
        const diag = err?.diagnostic || err?.message || String(err);
        log(`Job ${jobId} paused (${cls.pausedReason}) at stage '${currentStage}' — keeping checkpoint intact and probing automatically. Diagnostic: ${diag}`);
        await reportBestEffort('paused', Math.max(1, lastReportedPct), cls.message, null, cls.pausedReason);

        if (pauseAttempt >= maxPauseCycles) {
          throw err instanceof WorkerPauseError
            ? err
            : new WorkerPauseError(cls.pausedReason, cls.message, { cause: err, diagnostic: diag });
        }

        const delays = Array.isArray(pauseDelaysMs) && pauseDelaysMs.length > 0 ? pauseDelaysMs : DEFAULT_PAUSE_DELAYS_MS;
        const waitMs = delays[Math.min(pauseAttempt, delays.length - 1)];
        pauseAttempt += 1;
        log(`Job ${jobId} waiting ${Math.round(waitMs / 1000)}s before probing ${cls.pausedReason} recovery...`);
        await sleepFn(waitMs, signal);
        continue;
      }

      // Transient / unexpected error (network drop, HTTP 5xx, storage hiccup, Chromium/ffmpeg crash, timeout, Director stall):
      // ZERO-FAIL SELF-HEALING: NEVER call /fail! Preserve checkpoint and retry with exponential backoff.
      const diag = err?.diagnostic || err?.message || String(err);
      const isCorruptSourceVoiceErr = (
        currentStage === 'voice'
        && usedCachedBundle
        && bundleRevalidateCount < 1
        && /Edit Mode audio\/duration check failed|moov atom not found|Invalid data found when processing input|ffmpeg exited \d+|empty or missing WAV|probed audio\/source duration is invalid/i.test(String(diag || ''))
      );
      if (isCorruptSourceVoiceErr) {
        bundleRevalidateCount += 1;
        log(`Job ${jobId} failed stage 'voice' on cached bundle asset (${diag}); invalidating bundle checkpoint and re-downloading source once.`);
        try {
          const curCkpt = readCheckpoint(jobRoot, jobId) || createEmptyCheckpoint(jobId);
          pruneCheckpointFrom(curCkpt, 'bundle', { keepAuthorSession: false });
          writeCheckpoint(jobRoot, curCkpt);
        } catch {}
        continue;
      }
      if (isTransientNetworkError(err)) {
        // Network requests already retried with backoff in client.mjs; preserve checkpoint and let WorkerRunner reclaim/retry with backoff.
        log(`Preserving local checkpoint for job ${jobId} after recoverable network interruption (${diag})`);
        throw err;
      }

      const isQualityGate = Boolean(err && (err.isQualityGateError || err.name === 'QualityGateError'));
      if (isQualityGate && currentStage === 'render' && qualityGateReauthorCount < MAX_QUALITY_GATE_REAUTHOR_RETRIES) {
        qualityGateReauthorCount += 1;
        qualityGateDiagnostic = String(err?.message || diag || 'Render failed visual quality gate');
        lastQualityGateSig = null;
        consecutiveSameQualityGate = 0;
        log(`Job ${jobId} hit Stage 4 QualityGateError; pruning author checkpoint and re-invoking Director (retry ${qualityGateReauthorCount}/${MAX_QUALITY_GATE_REAUTHOR_RETRIES}) with diagnostic: ${qualityGateDiagnostic}`);
        try {
          rmSync(path.join(workDir, 'index.html'), { force: true });
          rmSync(path.join(workDir, 'preview_qa.json'), { force: true });
        } catch {}
        try {
          const curCkpt = readCheckpoint(jobRoot) || createEmptyCheckpoint(jobId, leaseToken);
          pruneDownstreamStages(curCkpt, 'voice');
          writeCheckpoint(jobRoot, curCkpt);
        } catch {}
        continue;
      }
      if (isQualityGate) {
        // Normalize numeric metrics (e.g. mean luma 1.23 vs 1.25, MAD=0.001 vs 0.002) so metric jitter doesn't defeat deterministic detection
        const sig = String(err.message || 'QualityGateError').trim().replace(/\d+(?:\.\d+)?/g, '#');
        if (sig === lastQualityGateSig) {
          consecutiveSameQualityGate += 1;
        } else {
          lastQualityGateSig = sig;
          consecutiveSameQualityGate = 1;
        }
      } else {
        lastQualityGateSig = null;
        consecutiveSameQualityGate = 0;
      }

      const deterministicThreshold = Math.max(2, Number(maxDeterministicQualityGateRetries) || MAX_DETERMINISTIC_QUALITY_GATE_RETRIES);
      if (isQualityGate && consecutiveSameQualityGate >= deterministicThreshold) {
        const retryBackoffMs = Math.max(50, Number(qualityGateBackoffMs) || DEFAULT_QUALITY_GATE_BACKOFF_MS);
        log(
          `Job ${jobId} hit deterministic QualityGateError ${consecutiveSameQualityGate}x at stage '${currentStage}'; preserving checkpoint (zero-fail) and backing off ${Math.round(retryBackoffMs / 1000)}s to avoid tight CPU loop. Diagnostic: ${diag}`,
        );
        if (err && typeof err === 'object') {
          err.isRecoverable = true;
          err.isDeterministicQualityGate = true;
          err.retryBackoffMs = retryBackoffMs;
        }
        throw err;
      }

      if (transientAttempt >= maxTransientRetries) {
        log(`Job ${jobId} preserving local checkpoint after ${transientAttempt} in-lease retry attempts at stage '${currentStage}' (WorkerRunner will resume automatically). Diagnostic: ${diag}`);
        if (err && typeof err === 'object') err.isRecoverable = true;
        throw err;
      }
      const tDelays = Array.isArray(transientDelaysMs) && transientDelaysMs.length > 0
        ? transientDelaysMs
        : DEFAULT_TRANSIENT_DELAYS_MS;
      const waitMs = tDelays[Math.min(transientAttempt, tDelays.length - 1)];
      transientAttempt += 1;
      log(`Job ${jobId} recoverable error at stage '${currentStage}' (attempt ${transientAttempt}/${maxTransientRetries}); preserving checkpoint & retrying in ${Math.round(waitMs / 1000)}s. Diagnostic: ${diag}`);
      await sleepFn(waitMs, signal);
    }
  }
  } catch (outerErr) {
    throw cleanupIfCancelledErr(outerErr);
  }
}
