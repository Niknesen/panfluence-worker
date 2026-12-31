// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WORKER_VERSION } from './cli.mjs';
import { buildSpawnSpec } from './platform.mjs';

export const CLAUDE_OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage?skip_spend=1';
export const CODEX_WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
export const DEFAULT_USAGE_TTL_MS = 4 * 60 * 1000;
export const DEFAULT_USAGE_TIMEOUT_MS = 5_000;
const STALE_CACHE_GRACE_MS = 15 * 60 * 1000;
const MAX_ISO_LEN = 40;

function clampPct(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function toIsoTimestamp(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    // Heuristic: values < 1e12 are epoch seconds; >= 1e12 are epoch milliseconds.
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return toIsoTimestamp(Number(trimmed));
    }
    const d = new Date(trimmed);
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, MAX_ISO_LEN);
  }
  return null;
}

/**
 * Strictly sanitizes a single provider usage record.
 * NEVER passes through tokens, emails, cookies, headers, raw payloads, or unknown keys.
 */
export function sanitizeProviderUsage(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const sessionPct = clampPct(raw.session_pct);
  const weekPct = clampPct(raw.week_pct);
  if (sessionPct === null && weekPct === null) return null;

  const out = {};
  if (sessionPct !== null) {
    out.session_pct = sessionPct;
    const resetIso = toIsoTimestamp(raw.session_resets_at);
    if (resetIso) out.session_resets_at = resetIso;
  }
  if (weekPct !== null) {
    out.week_pct = weekPct;
    const resetIso = toIsoTimestamp(raw.week_resets_at);
    if (resetIso) out.week_resets_at = resetIso;
  }
  out.fetched_at = toIsoTimestamp(raw.fetched_at) || new Date(nowMs).toISOString();
  return out;
}

/**
 * Strictly sanitizes the combined `ai_usage` heartbeat object.
 * Only allows `claude` and `codex` keys with bounded numeric percentages + ISO timestamps.
 */
export function sanitizeAiUsage(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const claude = sanitizeProviderUsage(raw.claude, nowMs);
  const codex = sanitizeProviderUsage(raw.codex, nowMs);
  if (!claude && !codex) return null;
  const out = {};
  if (claude) out.claude = claude;
  if (codex) out.codex = codex;
  return out;
}

/**
 * Parses Anthropic `GET /api/oauth/usage?skip_spend=1` payload
 * (matches reel_factory/ai_connections.py:claude_probe).
 */
export function parseClaudeUsageResponse(data, nowMs = Date.now()) {
  if (!data || typeof data !== 'object') return null;
  const result = { fetched_at: new Date(nowMs).toISOString() };

  const five = data.five_hour;
  if (five && typeof five === 'object') {
    if (five.utilization !== null && five.utilization !== undefined) {
      const pct = clampPct(five.utilization);
      if (pct !== null) {
        result.session_pct = pct;
        result.session_resets_at = toIsoTimestamp(five.resets_at);
      }
    } else {
      // No active 5-hour window running: 0% used in current session (same as ai_connections.py).
      result.session_pct = 0;
      result.session_resets_at = null;
    }
  }

  const week = data.seven_day;
  if (week && typeof week === 'object' && week.utilization !== null && week.utilization !== undefined) {
    const pct = clampPct(week.utilization);
    if (pct !== null) {
      result.week_pct = pct;
      result.week_resets_at = toIsoTimestamp(week.resets_at);
    }
  }

  return sanitizeProviderUsage(result, nowMs);
}

/**
 * Parses Codex usage from either:
 *  - ChatGPT `GET /backend-api/wham/usage` (`rate_limit.primary_window` / `secondary_window`), OR
 *  - `codex app-server` JSON-RPC `account/rateLimits/read` (`rateLimits.primary` / `secondary`).
 * Matches reel_factory/ai_connections.py:codex_windows / codex_probe.
 */
export function parseCodexUsageResponse(data, nowMs = Date.now()) {
  if (!data || typeof data !== 'object') return null;
  const result = { fetched_at: new Date(nowMs).toISOString() };

  const windows = [];
  const rl = data.rate_limit && typeof data.rate_limit === 'object' ? data.rate_limit : null;
  if (rl) {
    if (rl.primary_window && typeof rl.primary_window === 'object') windows.push(rl.primary_window);
    if (rl.secondary_window && typeof rl.secondary_window === 'object') windows.push(rl.secondary_window);
  }
  const appLimits = data.rateLimits && typeof data.rateLimits === 'object' ? data.rateLimits : data;
  for (const slot of ['primary', 'secondary']) {
    if (appLimits[slot] && typeof appLimits[slot] === 'object') {
      windows.push(appLimits[slot]);
    }
  }

  for (const w of windows) {
    const usedRaw = w.used_percent ?? w.usedPercent;
    const pct = clampPct(usedRaw);
    if (pct === null) continue;

    const minsRaw = w.windowDurationMins ?? w.window_minutes;
    const secsRaw = w.limit_window_seconds ?? w.window_seconds;
    const hasMins = minsRaw !== null && minsRaw !== undefined && minsRaw !== '' && typeof minsRaw !== 'boolean' && Number.isFinite(Number(minsRaw));
    const hasSecs = secsRaw !== null && secsRaw !== undefined && secsRaw !== '' && typeof secsRaw !== 'boolean' && Number.isFinite(Number(secsRaw));
    const mins = hasMins
      ? Math.round(Number(minsRaw))
      : (hasSecs ? Math.round(Number(secsRaw) / 60) : null);

    const resetIso = toIsoTimestamp(w.resetsAt ?? w.resets_at ?? w.reset_at);

    if (mins === 300) {
      result.session_pct = pct;
      if (resetIso) result.session_resets_at = resetIso;
    } else if (mins === 10080) {
      result.week_pct = pct;
      if (resetIso) result.week_resets_at = resetIso;
    }
  }

  return sanitizeProviderUsage(result, nowMs);
}

function decodeMaybeHexKeychainSecret(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('{')) return s;
  if (/^(?:0x)?[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0) {
    const hex = s.startsWith('0x') ? s.slice(2) : s;
    try {
      const decoded = Buffer.from(hex, 'hex').toString('utf8').trim();
      if (decoded.startsWith('{')) return decoded;
    } catch {
      // ignore
    }
  }
  return s;
}

function extractClaudeOauth(rawText, nowMs) {
  if (!rawText) return null;
  let parsed;
  try {
    parsed = JSON.parse(decodeMaybeHexKeychainSecret(rawText));
  } catch {
    return null;
  }
  const oauth = parsed?.claudeAiOauth;
  if (!oauth || typeof oauth !== 'object') return null;
  const token = typeof oauth.accessToken === 'string' ? oauth.accessToken.trim() : '';
  if (!token) return null;
  if (oauth.expiresAt !== null && oauth.expiresAt !== undefined) {
    const exp = Number(oauth.expiresAt);
    if (Number.isFinite(exp)) {
      const expMs = exp < 1e12 ? exp * 1000 : exp;
      if (expMs < nowMs) return null;
    }
  }
  return token;
}

function execFileText(cmd, args, { timeoutMs = 3000, execFileFn = execFile } = {}) {
  return new Promise((resolve) => {
    try {
      execFileFn(cmd, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 256 * 1024, windowsHide: true }, (err, stdout) => {
        if (err) return resolve(null);
        resolve(typeof stdout === 'string' ? stdout : String(stdout || ''));
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * Strictly READ-ONLY lookup of local Claude Code OAuth access token.
 * Checks ~/.claude/.credentials.json (or $CLAUDE_CONFIG_DIR/.credentials.json) first,
 * then macOS Keychain service "Claude Code-credentials".
 * NEVER writes, refreshes, or logs credentials.
 */
export async function readClaudeAccessToken({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  readFileFn = (p) => readFileSync(p, 'utf8'),
  execFileFn = execFile,
  nowMs = Date.now(),
} = {}) {
  const configDir = (env?.CLAUDE_CONFIG_DIR && String(env.CLAUDE_CONFIG_DIR).trim())
    || path.join(homeDir, '.claude');
  const credPath = path.join(configDir, '.credentials.json');
  try {
    const raw = readFileFn(credPath);
    const token = extractClaudeOauth(raw, nowMs);
    if (token) return token;
  } catch {
    // file missing or unreadable — fall through
  }

  if (platform === 'darwin') {
    const keychainRaw = await execFileText(
      '/usr/bin/security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { timeoutMs: 3000, execFileFn },
    );
    const token = extractClaudeOauth(keychainRaw, nowMs);
    if (token) return token;
  }

  return null;
}

/**
 * Strictly READ-ONLY lookup of local Codex CLI OAuth auth.json.
 * Checks ~/.codex/auth.json (or $CODEX_HOME/auth.json).
 * Returns null for API-key-only setups (API keys have no plan windows).
 */
export function readCodexAuthMeta({
  homeDir = os.homedir(),
  env = process.env,
  readFileFn = (p) => readFileSync(p, 'utf8'),
} = {}) {
  const codexHome = (env?.CODEX_HOME && String(env.CODEX_HOME).trim())
    || path.join(homeDir, '.codex');
  const authPath = path.join(codexHome, 'auth.json');
  try {
    const parsed = JSON.parse(readFileFn(authPath));
    const tokens = parsed?.tokens;
    if (!tokens || typeof tokens !== 'object') return null;
    const accessToken = typeof tokens.access_token === 'string' ? tokens.access_token.trim() : '';
    if (!accessToken) return null;
    const accountId = typeof tokens.account_id === 'string' ? tokens.account_id.trim() : '';
    return { accessToken, accountId: accountId || null };
  } catch {
    return null;
  }
}

async function fetchJsonWithTimeout(url, headers, { fetchFn = globalThis.fetch, timeoutMs = DEFAULT_USAGE_TIMEOUT_MS } = {}) {
  if (typeof fetchFn !== 'function') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(250, timeoutMs));
  timer?.unref?.();
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!res || !res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches Claude 5-hour session & weekly usage percentages strictly read-only.
 * Fails open silently (returns null on any error or expired token).
 */
export async function probeClaudeUsage({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  readFileFn = (p) => readFileSync(p, 'utf8'),
  execFileFn = execFile,
  fetchFn = globalThis.fetch,
  timeoutMs = DEFAULT_USAGE_TIMEOUT_MS,
  nowMs = Date.now(),
} = {}) {
  const token = await readClaudeAccessToken({ platform, homeDir, env, readFileFn, execFileFn, nowMs });
  if (!token) return null;
  const data = await fetchJsonWithTimeout(
    CLAUDE_OAUTH_USAGE_URL,
    {
      Authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'Content-Type': 'application/json',
    },
    { fetchFn, timeoutMs },
  );
  if (!data) return null;
  return parseClaudeUsageResponse(data, nowMs);
}

/**
 * Fallback Codex read-only probe via `codex app-server` JSON-RPC (`account/rateLimits/read`),
 * matching reel_factory/ai_connections.py:codex_probe.
 */
export function probeCodexAppServer({
  codexPath = 'codex',
  platform = process.platform,
  spawnFn = spawn,
  timeoutMs = DEFAULT_USAGE_TIMEOUT_MS,
  nowMs = Date.now(),
  env = process.env,
} = {}) {
  return new Promise((resolve) => {
    if (!codexPath) return resolve(null);
    let settled = false;
    let proc = null;
    let termTimer = null;
    let killTimer = null;
    let outBuf = '';

    const clearExitTimers = () => {
      if (termTimer) { clearTimeout(termTimer); termTimer = null; }
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
    };

    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (proc) {
        try { proc.stdin?.end(); } catch {}
        termTimer = setTimeout(() => {
          termTimer = null;
          try { proc.kill?.('SIGTERM'); } catch {}
          killTimer = setTimeout(() => {
            killTimer = null;
            try { proc.kill?.('SIGKILL'); } catch {}
          }, 1500);
          killTimer?.unref?.();
        }, 400);
        termTimer?.unref?.();
      }
      resolve(val);
    };

    const timeoutTimer = setTimeout(() => finish(null), Math.max(250, timeoutMs));
    timeoutTimer?.unref?.();

    try {
      const childEnv = { ...env };
      delete childEnv.PANFLUENCE_WORKER_TOKEN;
      const spec = buildSpawnSpec(codexPath, ['app-server'], { platform });
      proc = spawnFn(spec.command, spec.args, {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: childEnv,
        windowsHide: true,
        ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch {
      return finish(null);
    }

    proc.stdin?.on?.('error', () => {});
    proc.on?.('error', () => {
      clearExitTimers();
      finish(null);
    });
    proc.on?.('exit', () => {
      clearExitTimers();
      finish(null);
    });
    proc.unref?.();

    let initSent = false;
    const send = (msg) => {
      try {
        proc.stdin?.write(`${JSON.stringify(msg)}\n`);
      } catch {
        finish(null);
      }
    };

    proc.stdout?.setEncoding?.('utf8');
    proc.stdout?.on('data', (chunk) => {
      outBuf += String(chunk);
      let nl = outBuf.indexOf('\n');
      while (nl !== -1) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        nl = outBuf.indexOf('\n');
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.id === 1 && !initSent) {
          initSent = true;
          send({ method: 'initialized', params: {} });
          send({ id: 2, method: 'account/rateLimits/read', params: {} });
        } else if (msg?.id === 2) {
          const parsed = parseCodexUsageResponse(msg.result || {}, nowMs);
          return finish(parsed);
        }
      }
    });

    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'panfluence-worker', version: WORKER_VERSION } } });
  });
}

/**
 * Fetches Codex (ChatGPT) 5-hour session & weekly usage percentages strictly read-only.
 * Tries fast read-only HTTP GET first, then falls back to `codex app-server` JSON-RPC if available.
 * Fails open silently (returns null on any error).
 */
export async function probeCodexUsage({
  codexPath = null,
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  readFileFn = (p) => readFileSync(p, 'utf8'),
  fetchFn = globalThis.fetch,
  spawnFn = spawn,
  enableAppServerFallback = true,
  timeoutMs = DEFAULT_USAGE_TIMEOUT_MS,
  nowMs = Date.now(),
} = {}) {
  const auth = readCodexAuthMeta({ homeDir, env, readFileFn });
  if (!auth) return null;

  const headers = {
    Authorization: `Bearer ${auth.accessToken}`,
    Accept: 'application/json',
  };
  if (auth.accountId) {
    headers['ChatGPT-Account-Id'] = auth.accountId;
  }

  const data = await fetchJsonWithTimeout(CODEX_WHAM_USAGE_URL, headers, { fetchFn, timeoutMs });
  if (data) {
    const parsed = parseCodexUsageResponse(data, nowMs);
    if (parsed) return parsed;
  }

  if (enableAppServerFallback && codexPath) {
    return probeCodexAppServer({ codexPath, platform, spawnFn, timeoutMs, nowMs, env });
  }
  return null;
}

/**
 * In-memory TTL-cached, single-flight, non-blocking local AI usage tracker.
 * Guarantees heartbeats NEVER block on external HTTP calls and tokens NEVER leave the PC.
 */
export function createAiUsageTracker({
  hostInfo = {},
  ttlMs = DEFAULT_USAGE_TTL_MS,
  timeoutMs = DEFAULT_USAGE_TIMEOUT_MS,
  nowFn = () => Date.now(),
  probeClaudeFn = probeClaudeUsage,
  probeCodexFn = probeCodexUsage,
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const effectiveTtlMs = Math.max(1_000, Number(ttlMs) || DEFAULT_USAGE_TTL_MS);
  const effectiveTimeoutMs = Math.max(250, Number(timeoutMs) || DEFAULT_USAGE_TIMEOUT_MS);

  let cached = null;
  let lastAttemptAt = 0;
  let inFlight = null;

  function getCached() {
    if (!cached) return null;
    const now = nowFn();
    const out = {};
    for (const key of ['claude', 'codex']) {
      const entry = cached[key];
      if (!entry) continue;
      const fetchedMs = entry.fetched_at ? Date.parse(entry.fetched_at) : 0;
      if (Number.isFinite(fetchedMs) && now - fetchedMs <= STALE_CACHE_GRACE_MS) {
        out[key] = { ...entry };
      }
    }
    return sanitizeAiUsage(out, now);
  }

  async function refreshNow() {
    const now = nowFn();
    lastAttemptAt = now;
    const tasks = [];

    const wantClaude = Boolean(hostInfo?.has_claude);
    const wantCodex = Boolean(hostInfo?.has_codex);

    if (wantClaude) {
      tasks.push(
        Promise.resolve()
          .then(() => probeClaudeFn({ platform, homeDir, env, timeoutMs: effectiveTimeoutMs, nowMs: now }))
          .then((res) => ['claude', sanitizeProviderUsage(res, now)])
          .catch(() => ['claude', null]),
      );
    }
    if (wantCodex) {
      tasks.push(
        Promise.resolve()
          .then(() => probeCodexFn({
            codexPath: hostInfo?.codex_path || null,
            platform,
            homeDir,
            env,
            timeoutMs: effectiveTimeoutMs,
            nowMs: now,
          }))
          .then((res) => ['codex', sanitizeProviderUsage(res, now)])
          .catch(() => ['codex', null]),
      );
    }

    if (tasks.length === 0) {
      cached = null;
      return null;
    }

    const settled = await Promise.all(tasks);
    const next = {};
    for (const [provider, fresh] of settled) {
      if (fresh) {
        next[provider] = fresh;
      } else if (cached?.[provider]) {
        const prevMs = cached[provider].fetched_at ? Date.parse(cached[provider].fetched_at) : 0;
        if (Number.isFinite(prevMs) && now - prevMs <= STALE_CACHE_GRACE_MS) {
          next[provider] = cached[provider];
        }
      }
    }
    cached = sanitizeAiUsage(next, now);
    return getCached();
  }

  function maybeRefresh({ force = false } = {}) {
    if (inFlight) return inFlight;
    const now = nowFn();
    if (!force && lastAttemptAt > 0 && now - lastAttemptAt < effectiveTtlMs) {
      return Promise.resolve(getCached());
    }
    inFlight = refreshNow().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  return {
    getCached,
    maybeRefresh,
  };
}
