// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, closeSync, statSync, statfsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from './checkpoint.mjs';
import { WORKER_VERSION } from './cli.mjs';
import { getAiAuthHealthSnapshot } from './director.mjs';
import { controlStatePath, isPathInsideRoot, jobsDir as defaultJobsDir, workerLogPath } from './platform.mjs';
import { readUpdateState } from './updater.mjs';

export const REMOTE_CONTROL_ACTIONS = Object.freeze(new Set([
  'abort_job',
  'force_update',
  'restart',
  'pause_claims',
  'resume_claims',
  'clear_job_checkpoint',
  'fetch_diagnostics',
  'prune_cache',
]));

export const DEFAULT_PRUNE_MAX_AGE_HOURS = 6;
export const MIN_PRUNE_MAX_AGE_HOURS = 1;
export const MIN_INTERNAL_PRUNE_MAX_AGE_HOURS = 1 / 60;
export const MAX_PRUNE_MAX_AGE_HOURS = 168;
export const MAX_TELEMETRY_ERROR_CHARS = 200;
export const MAX_TELEMETRY_RENDERER_CHARS = 120;

export const SAFE_JOB_ID_RE = /^(?:[0-9a-f]{8,64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export const MAX_DIAGNOSTICS_BYTES = 16 * 1024;
export const MAX_DIAGNOSTICS_TAIL_LINES = 120;
export const DEFAULT_DIAGNOSTICS_TAIL_LINES = 60;
export const MAX_COMMAND_ACK_BYTES = 20 * 1024;

export function isAllowedRemoteAction(action) {
  return typeof action === 'string' && REMOTE_CONTROL_ACTIONS.has(action.trim());
}

export function isSafeJobId(jobId) {
  if (typeof jobId !== 'string') return false;
  const trimmed = jobId.trim();
  if (!trimmed || trimmed !== jobId) return false;
  return SAFE_JOB_ID_RE.test(trimmed);
}

export function clampTailLines(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_DIAGNOSTICS_TAIL_LINES;
  return Math.max(1, Math.min(MAX_DIAGNOSTICS_TAIL_LINES, Math.floor(n)));
}

/**
 * Strictly scrub credentials, bearer tokens, API keys, JWTs, cookies, passwords,
 * Authorization headers, and signed-URL signatures from diagnostic output.
 */
export function scrubDiagnosticsText(raw) {
  if (raw === null || raw === undefined) return '';
  let text = String(raw);
  if (!text) return '';

  // Worker tokens (pflw_*)
  text = text.replace(/\bpflw_[A-Za-z0-9._-]{4,}/gi, '[REDACTED_WORKER_TOKEN]');
  // Anthropic / OpenAI / Stripe / generic sk-* and sk_* keys
  text = text.replace(/\bsk[-_](?:ant|proj|live|test|or)[-_][A-Za-z0-9._-]{6,}/gi, '[REDACTED_API_KEY]');
  text = text.replace(/\bsk[-_][A-Za-z0-9._-]{16,}/g, '[REDACTED_API_KEY]');
  // GitHub / Slack / Google / AWS tokens
  text = text.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, '[REDACTED_SECRET]');
  text = text.replace(/\bgithub_pat_[A-Za-z0-9_]{16,}/g, '[REDACTED_SECRET]');
  text = text.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED_SECRET]');
  text = text.replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_SECRET]');
  text = text.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_SECRET]');
  // JWTs (header.payload.signature — payload base64 starts with ey...)
  text = text.replace(/\beyJ[A-Za-z0-9_-]{6,}\.ey[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, '[REDACTED_JWT]');
  // URL embedded credentials (scheme://user:pass@host)
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\/\s:@"'<>]+):([^\/\s@"'<>]+)@/gi, '$1[REDACTED]:[REDACTED]@');
  // Authorization / Cookie / Set-Cookie headers (plain or JSON-quoted)
  text = text.replace(/(["']?authorization["']?\s*[:=]\s*["']?)[^\r\n,;"}']+/gi, '$1[REDACTED]');
  text = text.replace(/(["']?(?:set-)?cookie["']?\s*[:=]\s*["']?)[^\r\n"}']+/gi, '$1[REDACTED]');
  // Bearer / Basic tokens anywhere in logs
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]');
  // Signed URL / query secrets
  text = text.replace(
    /([?&](?:sig|signature|token|access_token|refresh_token|id_token|apikey|api_key|key|x-goog-signature|x-goog-credential|x-amz-signature|x-amz-security-token|x-amz-credential)=)[^&\s"'<>]+/gi,
    '$1[REDACTED]',
  );
  // Space-separated CLI secret flags (--token <val>, --password <val>, --api-key <val>, etc.)
  text = text.replace(
    /(--(?:worker[_-]?token|api[_-]?key|access[_-]?token|refresh[_-]?token|oauth[_-]?token|session[_-]?token|id[_-]?token|lease[_-]?token|client[_-]?secret|app[_-]?key|password|passwd|pwd|secret|token)\s+["']?)([^\s"',;}{)\]]+)/gi,
    (match, prefix, val) => {
      const cleaned = String(val || '').replace(/^["']|["']$/g, '');
      if (!cleaned || cleaned.startsWith('-') || cleaned === '[REDACTED]' || cleaned === '<none>') {
        return match;
      }
      return `${prefix}[REDACTED]`;
    },
  );
  // Key-value secret assignments (JSON, env, CLI --flag=val, log lines)
  text = text.replace(
    /((?:--)?(?:worker[_-]?token|api[_-]?key|access[_-]?token|refresh[_-]?token|oauth[_-]?token|session[_-]?token|id[_-]?token|lease[_-]?token|client[_-]?secret|app[_-]?key|x-rf-app-key|x-rf-token|x-rf-lease-token|password|passwd|pwd|secret|token)["']?\s*[:=]\s*["']?)([^\s"',;}{)\]]+)/gi,
    (match, prefix, val) => {
      const cleaned = String(val || '').replace(/^["']|["']$/g, '');
      if (!cleaned || cleaned === '[REDACTED]' || cleaned === '<none>' || cleaned === 'null' || cleaned === 'true' || cleaned === 'false') {
        return match;
      }
      return `${prefix}[REDACTED]`;
    },
  );
  return text;
}

/**
 * Read only the tail window of worker.log (never loads huge logs into RAM),
 * split into at most `tailLines` lines, and scrub secrets on every line.
 */
export function readScrubbedLogTail(logPath, {
  tailLines = DEFAULT_DIAGNOSTICS_TAIL_LINES,
  maxReadBytes = 128 * 1024,
  maxLineChars = 400,
} = {}) {
  const limit = clampTailLines(tailLines);
  if (!logPath || !existsSync(logPath)) return [];
  let fd = null;
  try {
    const st = statSync(logPath);
    if (!st.isFile() || st.size <= 0) return [];
    const readLen = Math.min(st.size, Math.max(1024, Number(maxReadBytes) || 128 * 1024));
    const offset = Math.max(0, st.size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    fd = openSync(logPath, 'r');
    const bytesRead = readSync(fd, buf, 0, readLen, offset);
    let chunk = buf.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const firstNl = chunk.indexOf('\n');
      if (firstNl === -1) {
        return ['[log line truncated: exceeded tail read window without newline]'];
      }
      chunk = chunk.slice(firstNl + 1);
    }
    const lines = chunk
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter((line) => line.length > 0);
    const slice = lines.slice(-limit);
    return slice.map((line) => {
      const scrubbed = scrubDiagnosticsText(line);
      return scrubbed.length > maxLineChars ? `${scrubbed.slice(0, maxLineChars - 3)}...` : scrubbed;
    });
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function readControlState(home) {
  const stateFile = controlStatePath(home);
  if (!stateFile || !existsSync(stateFile)) {
    return { claims_paused: false };
  }
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    return {
      claims_paused: Boolean(parsed?.claims_paused),
      updated_at: typeof parsed?.updated_at === 'string' ? parsed.updated_at : null,
    };
  } catch {
    return { claims_paused: false };
  }
}

export function writeControlState(home, { claims_paused = false } = {}, { platform = process.platform } = {}) {
  if (!home) return;
  try {
    const payload = {
      claims_paused: Boolean(claims_paused),
      updated_at: new Date().toISOString(),
    };
    atomicWriteFile(controlStatePath(home), JSON.stringify(payload, null, 2) + '\n', {
      mode: 0o600,
      platform,
    });
  } catch {
    // Fail-open to in-memory flag if state file cannot be persisted.
  }
}

export function readDiskFreeMb(targetPath, statfsFn = statfsSync) {
  if (!targetPath || typeof statfsFn !== 'function') return null;
  try {
    let probe = path.resolve(String(targetPath));
    for (let i = 0; i < 8 && !existsSync(probe); i += 1) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const fsStats = statfsFn(probe);
    const bsize = Number(fsStats?.bsize || 0);
    const bavail = Number(fsStats?.bavail ?? fsStats?.bfree ?? 0);
    if (!Number.isFinite(bsize) || !Number.isFinite(bavail) || bsize <= 0 || bavail < 0) return null;
    return Math.max(0, Math.round((bsize * bavail) / (1024 * 1024)));
  } catch {
    return null;
  }
}

/**
 * Collect a strictly bounded (<= 16 KB UTF-8), secret-scrubbed diagnostics snapshot.
 */
export function collectDiagnostics({
  home,
  hostInfo = null,
  activeJobs = [],
  claimsPaused = false,
  wakeLock = null,
  tailLines = DEFAULT_DIAGNOSTICS_TAIL_LINES,
  logPath = null,
  nowFn = () => Date.now(),
  uptimeFn = () => process.uptime(),
  osMod = os,
  statfsFn = statfsSync,
  maxBytes = MAX_DIAGNOSTICS_BYTES,
} = {}) {
  const safeMaxBytes = Math.max(1024, Math.min(MAX_DIAGNOSTICS_BYTES, Number(maxBytes) || MAX_DIAGNOSTICS_BYTES));
  const aiHealth = getAiAuthHealthSnapshot({ hostInfo });
  const nowMs = nowFn();
  const formattedJobs = (Array.isArray(activeJobs) ? activeJobs : []).slice(0, 16).map((j) => {
    const startedAt = Number(j?.startedAt || 0);
    const elapsedS = startedAt > 0 ? Math.max(0, Math.round((nowMs - startedAt) / 1000)) : 0;
    return {
      job_id: String(j?.job_id || j?.claim?.job_id || '').slice(0, 64),
      stage: String(j?.stage || 'running').slice(0, 48),
      progress_pct: Number.isFinite(Number(j?.progressPct ?? j?.progress_pct))
        ? Math.max(0, Math.min(100, Math.round(Number(j.progressPct ?? j.progress_pct))))
        : 0,
      elapsed_s: elapsedS,
      frame: Number.isFinite(Number(j?.frame)) ? Math.max(0, Math.round(Number(j.frame))) : null,
      total_frames: Number.isFinite(Number(j?.totalFrames ?? j?.total_frames))
        ? Math.max(0, Math.round(Number(j.totalFrames ?? j.total_frames)))
        : null,
    };
  });

  const memFreeMb = typeof osMod?.freemem === 'function' ? Math.round(osMod.freemem() / (1024 * 1024)) : null;
  const memTotalMb = typeof osMod?.totalmem === 'function' ? Math.round(osMod.totalmem() / (1024 * 1024)) : null;
  const resolvedLogPath = logPath || (home ? workerLogPath(home) : null);
  let logTail = readScrubbedLogTail(resolvedLogPath, { tailLines });

  const buildPayload = (tail) => ({
    worker_version: String(hostInfo?.worker_version || WORKER_VERSION),
    platform: String(hostInfo?.os_platform || process.platform),
    arch: String(hostInfo?.arch || process.arch),
    uptime_s: Math.max(0, Math.round(Number(uptimeFn()) || 0)),
    claims_paused: Boolean(claimsPaused),
    wake_lock_active: Boolean(wakeLock?.isHeld || Number(wakeLock?.activeCount || 0) > 0),
    mem_free_mb: memFreeMb,
    mem_total_mb: memTotalMb,
    disk_free_mb: readDiskFreeMb(home, statfsFn),
    active_jobs: formattedJobs,
    ai_health: {
      claude_installed: Boolean(hostInfo?.has_claude),
      codex_installed: Boolean(hostInfo?.has_codex),
      claude_auth_issue: Boolean(aiHealth?.claude_auth_issue),
      codex_auth_issue: Boolean(aiHealth?.codex_auth_issue),
    },
    log_tail: tail,
  });

  let payload = buildPayload(logTail);
  let encodedLen = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  while (encodedLen > safeMaxBytes && logTail.length > 0) {
    const dropCount = logTail.length > 10 ? Math.max(1, Math.floor(logTail.length / 4)) : 1;
    logTail = logTail.slice(dropCount);
    payload = buildPayload(logTail);
    encodedLen = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  }
  return payload;
}


/**
 * Scrub secrets AND local filesystem paths from compact heartbeat telemetry strings,
 * collapsing newlines and bounding length strictly to `maxChars`.
 */
export function scrubTelemetryText(raw, maxChars = MAX_TELEMETRY_ERROR_CHARS) {
  if (raw === null || raw === undefined) return null;
  let text = scrubDiagnosticsText(String(raw));
  if (!text) return null;
  // Strip local home/filesystem paths (file:// URLs, POSIX, UNC, Windows backslash/forward-slash/escaped)
  text = text.replace(/file:\/\/[^\s"',;)]+/gi, '[PATH]');
  text = text.replace(/(?:\/Users\/|\/home\/|\/root\/|\/Volumes\/|\/private\/var\/|\/var\/tmp\/|\/tmp\/|\/var\/folders\/)[^\s"',;)]+/gi, '[PATH]');
  text = text.replace(/(?<![A-Za-z0-9_])[A-Za-z]:(?:\\+|\/)[^\s"',;)]+/g, '[PATH]');
  text = text.replace(/\\\\[^\s"',;)]+/g, '[PATH]');
  text = text.replace(/[\r\n\x00\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const cap = Math.max(16, Number(maxChars) || MAX_TELEMETRY_ERROR_CHARS);
  return text.length > cap ? text.slice(0, cap - 1) + '…' : text;
}

/**
 * Build the compact, zero-secret `render_telemetry` heartbeat object with ONLY safe keys:
 *   frame, total_frames, ms_per_frame, gpu_renderer, hw_encoder,
 *   disk_free_mb, last_error_summary, last_failed_version.
 */
export function buildRenderTelemetry({
  home = null,
  frame = null,
  totalFrames = null,
  msPerFrame = null,
  gpuRenderer = null,
  hwEncoder = null,
  lastErrorSummary = null,
  lastFailedVersion = undefined,
} = {}) {
  const diskFreeMb = (home && existsSync(home)) ? readDiskFreeMb(home) : null;

  let resolvedFailedVersion = lastFailedVersion;
  if (resolvedFailedVersion === undefined && home) {
    try {
      const st = readUpdateState({ home });
      if (st && st.rolledBack === true && typeof st.failedVersion === 'string' && st.failedVersion.trim()) {
        resolvedFailedVersion = st.failedVersion.trim().slice(0, 32);
      } else {
        resolvedFailedVersion = null;
      }
    } catch {
      resolvedFailedVersion = null;
    }
  }

  const safeInt = (v) => {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
  };
  const safeNum = (v) => {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 10) / 10 : null;
  };
  const safeEncoder = (typeof hwEncoder === 'string' && /^[a-z0-9_.-]{1,32}$/i.test(hwEncoder.trim()))
    ? hwEncoder.trim()
    : null;
  const failedVerTrimmed = typeof resolvedFailedVersion === 'string' ? resolvedFailedVersion.trim() : '';
  const safeFailedVer = (failedVerTrimmed.length > 0 && failedVerTrimmed.length <= 32 && /^v?[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?$/i.test(failedVerTrimmed))
    ? failedVerTrimmed
    : null;

  return {
    frame: safeInt(frame),
    total_frames: safeInt(totalFrames),
    ms_per_frame: safeNum(msPerFrame),
    gpu_renderer: scrubTelemetryText(gpuRenderer, MAX_TELEMETRY_RENDERER_CHARS),
    hw_encoder: safeEncoder,
    disk_free_mb: diskFreeMb,
    last_error_summary: scrubTelemetryText(lastErrorSummary, MAX_TELEMETRY_ERROR_CHARS),
    last_failed_version: safeFailedVer,
  };
}

function measureDirBytesNoFollow(rootDir, maxDepth = 6) {
  let total = 0;
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      let lst;
      try { lst = lstatSync(full); } catch { continue; }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(full, depth + 1);
      } else if (lst.isFile()) {
        total += lst.size;
      }
    }
  };
  walk(rootDir, 0);
  return total;
}

function hasResumableCheckpoint(jobDir) {
  const cpPath = path.join(jobDir, 'checkpoint.json');
  if (!existsSync(cpPath)) return false;
  try {
    const lst = lstatSync(cpPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    const doc = JSON.parse(readFileSync(cpPath, 'utf8'));
    if (!doc || typeof doc !== 'object') return false;
    if (doc.status === 'completed' || doc.completed === true) return false;
    return Boolean(doc.job_id || (doc.stages && typeof doc.stages === 'object'));
  } catch {
    return false;
  }
}

/**
 * Safe cache pruning confined strictly inside `panfluenceHome`:
 *  - Removes ONLY completed/orphaned `jobs/<non-active-id>` folders (no valid resumable checkpoint)
 *    older than `maxAgeHours` (default 6h, valid 1..168) AND stray `.render_proxies-*` / `.render_lanes-*`
 *    temp folders older than `maxAgeHours`.
 *  - NEVER touches active jobs, NEVER touches resumable checkpoints of queued/paused jobs,
 *    and NEVER follows symlinks or escapes `panfluenceHome`.
 */
export function pruneWorkerCache({
  home,
  jobsDir = null,
  activeJobIds = null,
  maxAgeHours = DEFAULT_PRUNE_MAX_AGE_HOURS,
  allowSubHour = false,
  nowMs = Date.now(),
  platform = process.platform,
} = {}) {
  if (!home || !existsSync(home)) {
    return { freed_mb: 0, removed_count: 0 };
  }
  const homeReal = realpathSync(home);
  const targetJobsDir = jobsDir || defaultJobsDir(home);
  const activeSet = new Set(Array.isArray(activeJobIds) ? activeJobIds : (activeJobIds instanceof Set ? [...activeJobIds] : []));
  const rawHours = Number(maxAgeHours);
  const safeHours = allowSubHour
    ? Math.max(
        MIN_INTERNAL_PRUNE_MAX_AGE_HOURS,
        Math.min(MAX_PRUNE_MAX_AGE_HOURS, Number.isFinite(rawHours) && rawHours > 0 ? rawHours : DEFAULT_PRUNE_MAX_AGE_HOURS),
      )
    : Math.max(
        MIN_PRUNE_MAX_AGE_HOURS,
        Math.min(MAX_PRUNE_MAX_AGE_HOURS, Math.floor(rawHours) || DEFAULT_PRUNE_MAX_AGE_HOURS),
      );
  const cutoffMs = Number(nowMs) - safeHours * 3_600_000;

  let freedBytes = 0;
  let removedCount = 0;

  const normCmp = (p) => {
    const resolved = path.resolve(p);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const isStrictChild = (childReal, parentReal) => (
    isPathInsideRoot(childReal, parentReal, platform)
    && normCmp(childReal) !== normCmp(parentReal)
  );
  const isTempDirName = (name) => (
    typeof name === 'string'
    && (name.startsWith('.render_proxies-') || name.startsWith('.render_lanes-') || name.startsWith('.source_contact-'))
  );

  const tryRemoveConfinedDir = (dirPath, rootReal) => {
    let lst;
    try { lst = lstatSync(dirPath); } catch { return; }
    if (lst.isSymbolicLink() || !lst.isDirectory()) return;
    let real;
    try { real = realpathSync(dirPath); } catch { return; }
    if (!isStrictChild(real, homeReal) || !isStrictChild(real, rootReal)) return;
    if (lst.mtimeMs > cutoffMs) return;
    const bytes = measureDirBytesNoFollow(real);
    try {
      rmSync(real, { recursive: true, force: true });
      freedBytes += bytes;
      removedCount += 1;
    } catch {}
  };

  // 1. Prune stray .render_proxies-* / .render_lanes-* directly under panfluenceHome (if any)
  try {
    for (const ent of readdirSync(homeReal, { withFileTypes: true })) {
      if (isTempDirName(ent.name)) {
        tryRemoveConfinedDir(path.join(homeReal, ent.name), homeReal);
      }
    }
  } catch {}

  // 2. Prune inside jobsDir (strictly confined inside homeReal)
  if (targetJobsDir && existsSync(targetJobsDir)) {
    let jobsLst;
    try { jobsLst = lstatSync(targetJobsDir); } catch { jobsLst = null; }
    if (jobsLst && !jobsLst.isSymbolicLink() && jobsLst.isDirectory()) {
      let jobsReal = null;
      try { jobsReal = realpathSync(targetJobsDir); } catch {}
      if (jobsReal && isStrictChild(jobsReal, homeReal)) {
        let entries = [];
        try { entries = readdirSync(jobsReal, { withFileTypes: true }); } catch {}
        for (const ent of entries) {
          const entryPath = path.join(jobsReal, ent.name);
          let lst;
          try { lst = lstatSync(entryPath); } catch { continue; }
          if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
          if (isTempDirName(ent.name)) {
            tryRemoveConfinedDir(entryPath, jobsReal);
            continue;
          }
          if (!isSafeJobId(ent.name)) continue;
          if (activeSet.has(ent.name)) continue;

          // Non-active job directory: NEVER remove if it has a valid resumable checkpoint!
          if (hasResumableCheckpoint(entryPath)) {
            // Still safe to prune old ephemeral .render_proxies-* / .render_lanes-* inside its out/ dir
            const outSub = path.join(entryPath, 'out');
            if (existsSync(outSub)) {
              try {
                const outLst = lstatSync(outSub);
                if (!outLst.isSymbolicLink() && outLst.isDirectory()) {
                  const outReal = realpathSync(outSub);
                  if (isPathInsideRoot(outReal, jobsReal, platform)) {
                    for (const sub of readdirSync(outReal, { withFileTypes: true })) {
                      if (isTempDirName(sub.name)) {
                        tryRemoveConfinedDir(path.join(outReal, sub.name), outReal);
                      }
                    }
                  }
                }
              } catch {}
            }
            continue;
          }

          // Completed or orphaned job directory (no resumable checkpoint) older than cutoff -> remove!
          tryRemoveConfinedDir(entryPath, jobsReal);
        }
      }
    }
  }

  return {
    freed_mb: Math.round((freedBytes / (1024 * 1024)) * 100) / 100,
    removed_count: removedCount,
  };
}
