import { existsSync, openSync, readFileSync, readSync, closeSync, statSync, statfsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from './checkpoint.mjs';
import { WORKER_VERSION } from './cli.mjs';
import { getAiAuthHealthSnapshot } from './director.mjs';
import { controlStatePath, workerLogPath } from './platform.mjs';

export const REMOTE_CONTROL_ACTIONS = Object.freeze(new Set([
  'abort_job',
  'force_update',
  'restart',
  'pause_claims',
  'resume_claims',
  'clear_job_checkpoint',
  'fetch_diagnostics',
]));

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

function readDiskFreeMb(targetPath, statfsFn = statfsSync) {
  if (!targetPath || typeof statfsFn !== 'function') return null;
  try {
    const probe = existsSync(targetPath) ? targetPath : path.dirname(targetPath);
    const fsStats = statfsFn(probe);
    const bsize = Number(fsStats?.bsize || 0);
    const bavail = Number(fsStats?.bavail ?? fsStats?.bfree ?? 0);
    if (!Number.isFinite(bsize) || !Number.isFinite(bavail) || bsize <= 0 || bavail < 0) return null;
    return Math.round((bsize * bavail) / (1024 * 1024));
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
