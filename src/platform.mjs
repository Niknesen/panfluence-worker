// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { execFile as execFileCb, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { WORKER_VERSION } from './cli.mjs';
import { applyPolitePriority } from './resources.mjs';

const execFileAsync = promisify(execFileCb);

export function panfluenceHome(homedirFn = os.homedir) {
  return path.join(homedirFn(), '.panfluence');
}

export function runtimeDir(home = panfluenceHome()) {
  return path.join(home, 'runtime');
}

export function jobsDir(home = panfluenceHome()) {
  return path.join(home, 'jobs');
}

export function modelsDir(home = panfluenceHome()) {
  return path.join(home, 'models');
}

export function heartbeatFilePath(home = panfluenceHome()) {
  return path.join(home, 'heartbeat.json');
}

export function pidFilePath(home = panfluenceHome()) {
  return path.join(home, 'worker.pid');
}

export function workerLogPath(home = panfluenceHome()) {
  return path.join(home, 'worker.log');
}

export function controlStatePath(home = panfluenceHome()) {
  return path.join(home, 'control-state.json');
}

/**
 * Strictly validate a relative asset filename and resolve it inside jobDir.
 * Defends against POSIX and Windows path traversal (.., drive letters, UNC paths, NUL bytes).
 */
export function safeJobPath(jobDir, relativeName) {
  if (typeof relativeName !== 'string' || !relativeName.trim()) {
    throw new Error('Empty filename in job bundle');
  }
  if (/[\x00-\x1f]/.test(relativeName)) {
    throw new Error('Control character in filename');
  }
  if (relativeName.includes(':') || relativeName.startsWith('\\\\') || relativeName.startsWith('//') || relativeName.startsWith('/')) {
    throw new Error(`Absolute, drive-qualified, or colon path refused: ${relativeName}`);
  }
  const normalized = relativeName.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || /[ .]$/.test(seg))) {
    throw new Error(`Path traversal segment refused: ${relativeName}`);
  }
  const rootResolved = path.resolve(jobDir);
  const targetResolved = path.resolve(rootResolved, ...parts);
  const prefix = rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep;
  if (!targetResolved.startsWith(prefix)) {
    throw new Error(`Resolved path escapes job directory: ${relativeName}`);
  }
  return targetResolved;
}

/**
 * Pick best Windows executable candidate (.exe > .cmd > .bat > plain) from `where.exe` output.
 */
export function selectWindowsCandidate(lines) {
  const cleaned = lines.map((l) => String(l).trim()).filter(Boolean);
  if (!cleaned.length) return null;
  const rank = (p) => {
    const lower = p.toLowerCase();
    if (lower.endsWith('.exe')) return 0;
    if (lower.endsWith('.cmd')) return 1;
    if (lower.endsWith('.bat')) return 2;
    if (lower.endsWith('.ps1')) return 4;
    return 3;
  };
  return [...cleaned].sort((a, b) => rank(a) - rank(b))[0];
}

export const DEFAULT_DETECT_TIMEOUT_MS = 5_000;
export const DEFAULT_DETECT_RETRY_TIMEOUT_MS = 15_000;

/**
 * Distinguish a transient subprocess timeout/signal interruption (e.g. macOS DarkWake sleep
 * mid-exec) from a genuine "command not found" (ENOENT or non-zero exit code).
 */
export function isTransientExecTimeoutError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === 'ENOENT' || err.code === 'EACCES') return false;
  if (err.killed === true) return true;
  if (err.code === 'ETIMEDOUT' || err.errno === 'ETIMEDOUT') return true;
  if (typeof err.signal === 'string' && err.signal.length > 0) return true;
  if (/\btimed?\s*out\b|\betimedout\b/i.test(String(err.message || ''))) return true;
  return false;
}

export async function detectCommand(name, {
  platform = process.platform,
  execFileFn = execFileAsync,
  timeoutMs = DEFAULT_DETECT_TIMEOUT_MS,
  retryTimeoutMs = Math.max(timeoutMs * 3, DEFAULT_DETECT_RETRY_TIMEOUT_MS),
  filterCandidate = null,
} = {}) {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    return null;
  }
  const isWin = platform === 'win32';
  const locator = isWin ? 'where.exe' : 'which';
  const timeouts = [timeoutMs, retryTimeoutMs];
  for (let attempt = 0; attempt < timeouts.length; attempt += 1) {
    try {
      const { stdout } = await execFileFn(locator, [name], { timeout: timeouts[attempt], windowsHide: true });
      let lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (typeof filterCandidate === 'function') {
        lines = lines.filter(filterCandidate);
      }
      if (!lines.length) return null;
      return isWin ? selectWindowsCandidate(lines) : lines[0];
    } catch (err) {
      if (attempt === 0 && isTransientExecTimeoutError(err)) {
        continue;
      }
      return null;
    }
  }
  return null;
}

export function quoteWindowsCmdArg(value) {
  const str = String(value ?? '');
  if (/[\r\n\0]/.test(str)) {
    throw new Error('Refusing control character in Windows command argument');
  }
  let out = '"';
  let bsCount = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '\\') {
      bsCount += 1;
      continue;
    }
    if (ch === '"') {
      out += '\\'.repeat(bsCount * 2);
      bsCount = 0;
      out += '"\\^""';
      continue;
    }
    if (ch === '%') {
      out += '\\'.repeat(bsCount * 2);
      bsCount = 0;
      out += '"^%"';
      continue;
    }
    if (bsCount > 0) {
      out += '\\'.repeat(bsCount);
      bsCount = 0;
    }
    out += ch;
  }
  if (bsCount > 0) {
    out += '\\'.repeat(bsCount * 2);
  }
  out += '"';
  return out;
}

export function buildSpawnSpec(commandPath, args, { platform = process.platform, polite = false } = {}) {
  const isWin = platform === 'win32';
  const lower = String(commandPath || '').toLowerCase();
  if (isWin && (lower.endsWith('.cmd') || lower.endsWith('.bat'))) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const parts = [quoteWindowsCmdArg(commandPath), ...args.map((a) => quoteWindowsCmdArg(a))];
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${parts.join(' ')}"`],
      windowsHide: true,
      windowsVerbatimArguments: true,
      polite: Boolean(polite),
    };
  }
  if (!isWin && polite) {
    return {
      command: 'nice',
      args: ['-n', '10', commandPath, ...args],
      windowsHide: true,
      windowsVerbatimArguments: false,
      polite: true,
    };
  }
  return {
    command: commandPath,
    args,
    windowsHide: true,
    windowsVerbatimArguments: false,
    polite: Boolean(polite),
  };
}

export function spawnTool(commandPath, args, options = {}) {
  const platform = options.platform || process.platform;
  const polite = Boolean(options.polite);
  const spec = buildSpawnSpec(commandPath, args, { platform, polite });
  const inheritsStdio = options.stdio === 'inherit'
    || (Array.isArray(options.stdio) && options.stdio.includes('inherit'));
  const useDetachedGroup = options.detached !== undefined
    ? Boolean(options.detached)
    : (platform !== 'win32' && !inheritsStdio);
  const child = spawn(spec.command, spec.args, {
    cwd: options.cwd,
    env: options.env || process.env,
    stdio: options.stdio || ['ignore', 'pipe', 'pipe'],
    ...(useDetachedGroup ? { detached: true } : {}),
    windowsHide: options.windowsHide !== undefined ? Boolean(options.windowsHide) : spec.windowsHide,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  });
  if (polite && child && child.pid) {
    applyPolitePriority(child.pid, { platform });
  }
  return child;
}

export async function probeCommandVersion(commandPath, {
  platform = process.platform,
  execFileFn = execFileAsync,
  timeoutMs = DEFAULT_DETECT_TIMEOUT_MS,
  retryTimeoutMs = Math.max(timeoutMs * 3, DEFAULT_DETECT_RETRY_TIMEOUT_MS),
} = {}) {
  if (!commandPath) return '';
  const spec = buildSpawnSpec(commandPath, ['--version'], { platform });
  const timeouts = [timeoutMs, retryTimeoutMs];
  for (let attempt = 0; attempt < timeouts.length; attempt += 1) {
    try {
      const { stdout, stderr } = await execFileFn(spec.command, spec.args, {
        timeout: timeouts[attempt],
        windowsHide: spec.windowsHide,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
      const first = String(stdout || stderr || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
      return first.slice(0, 80);
    } catch (err) {
      if (attempt === 0 && isTransientExecTimeoutError(err)) {
        continue;
      }
      return '';
    }
  }
  return '';
}

const AUTH_UNKNOWN_CMD_RE = /unknown\s+command|unrecognized\s+(?:option|argument|subcommand)|invalid\s+subcommand|no\s+such\s+subcommand/i;
const CLAUDE_NOT_LOGGED_IN_RE = /not\s+logged\s+in|logged\s*in["']?\s*[:=]\s*false|logged\s+out|token\s+(?:has\s+)?expired|session\s+expired|unauthorized|authentication_error|login\s+required|run\s+[`'"]?claude\s+(?:auth\s+)?login/i;
const CLAUDE_LOGGED_IN_RE = /logged\s+in|authenticated|claude\.ai|oauth|anthropic/i;
const CODEX_NOT_LOGGED_IN_RE = /not\s+logged\s+in|logged\s+out|token\s+(?:has\s+)?expired|session\s+expired|unauthorized|login\s+required|run\s+[`'"]?codex\s+login/i;
const CODEX_LOGGED_IN_RE = /logged\s+in|authenticated|chatgpt|api\s+key/i;

export async function probeClaudeAuthStatus(claudePath, {
  platform = process.platform,
  execFileFn = execFileAsync,
  timeoutMs = 5000,
} = {}) {
  if (!claudePath) {
    return { installed: false, loggedIn: false, status: 'missing', detail: '' };
  }
  let stdout = '';
  let stderr = '';
  let exitOk = false;
  try {
    const spec = buildSpawnSpec(claudePath, ['auth', 'status'], { platform });
    const res = await execFileFn(spec.command, spec.args, {
      timeout: timeoutMs,
      windowsHide: spec.windowsHide,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    stdout = String(res?.stdout || '');
    stderr = String(res?.stderr || '');
    exitOk = true;
  } catch (err) {
    stdout = String(err?.stdout || '');
    stderr = String(err?.stderr || err?.message || '');
  }
  const trimmed = stdout.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed?.loggedIn === 'boolean') {
        return parsed.loggedIn
          ? { installed: true, loggedIn: true, status: 'ok', detail: '' }
          : { installed: true, loggedIn: false, status: 'ai_login', detail: 'Claude login expired on your computer — run claude auth login' };
      }
    } catch {
      // fall through to text heuristics
    }
  }
  const combined = `${stdout}\n${stderr}`;
  if (AUTH_UNKNOWN_CMD_RE.test(combined)) {
    return { installed: true, loggedIn: null, status: 'unknown', detail: '' };
  }
  if (CLAUDE_NOT_LOGGED_IN_RE.test(combined)) {
    return { installed: true, loggedIn: false, status: 'ai_login', detail: 'Claude login expired on your computer — run claude auth login' };
  }
  if (exitOk && CLAUDE_LOGGED_IN_RE.test(combined)) {
    return { installed: true, loggedIn: true, status: 'ok', detail: '' };
  }
  return { installed: true, loggedIn: null, status: 'unknown', detail: '' };
}

export async function probeCodexAuthStatus(codexPath, {
  platform = process.platform,
  execFileFn = execFileAsync,
  timeoutMs = 5000,
} = {}) {
  if (!codexPath) {
    return { installed: false, loggedIn: false, status: 'missing', detail: '' };
  }
  let stdout = '';
  let stderr = '';
  let exitOk = false;
  try {
    const spec = buildSpawnSpec(codexPath, ['login', 'status'], { platform });
    const res = await execFileFn(spec.command, spec.args, {
      timeout: timeoutMs,
      windowsHide: spec.windowsHide,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    stdout = String(res?.stdout || '');
    stderr = String(res?.stderr || '');
    exitOk = true;
  } catch (err) {
    stdout = String(err?.stdout || '');
    stderr = String(err?.stderr || err?.message || '');
  }
  const combined = `${stdout}\n${stderr}`;
  if (AUTH_UNKNOWN_CMD_RE.test(combined)) {
    return { installed: true, loggedIn: null, status: 'unknown', detail: '' };
  }
  if (CODEX_NOT_LOGGED_IN_RE.test(combined)) {
    return { installed: true, loggedIn: false, status: 'ai_login', detail: 'Codex login expired on your computer — run codex login' };
  }
  if (exitOk && CODEX_LOGGED_IN_RE.test(combined)) {
    return { installed: true, loggedIn: true, status: 'ok', detail: '' };
  }
  return { installed: true, loggedIn: null, status: 'unknown', detail: '' };
}

export function defaultInteractivePrompt(question, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const rl = readline.createInterface({ input, output });
    rl.once('close', () => {
      if (!settled) {
        settled = true;
        resolve('n');
      }
    });
    rl.question(question, (answer) => {
      if (!settled) {
        settled = true;
        rl.close();
        resolve(String(answer || '').trim());
      }
    });
  });
}

export function sanitizeInteractiveChildEnv(env = process.env) {
  const clean = { ...(env || {}) };
  for (const key of Object.keys(clean)) {
    const upper = key.toUpperCase();
    if (upper === 'PANFLUENCE_WORKER_TOKEN' || upper === 'PANFLUENCE_TOKEN') {
      delete clean[key];
    }
  }
  return clean;
}

function defaultRunInteractiveCli(commandPath, args, { platform = process.platform, env = process.env } = {}) {
  return new Promise((resolve) => {
    try {
      const child = spawnTool(commandPath, args, {
        platform,
        env: sanitizeInteractiveChildEnv(env),
        stdio: 'inherit',
        detached: false,
        windowsHide: false,
      });
      child.on('error', () => resolve(1));
      child.on('close', (code) => resolve(typeof code === 'number' ? code : 1));
    } catch {
      resolve(1);
    }
  });
}

async function resolveNpmGlobalBin(pick, {
  npmCmd,
  platform = process.platform,
  execFileFn = execFileAsync,
  env = process.env,
  existsSyncFn = existsSync,
} = {}) {
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const candidates = [];

  if (npmCmd) {
    try {
      const spec = buildSpawnSpec(npmCmd, ['prefix', '-g'], { platform });
      const res = await execFileFn(spec.command, spec.args, {
        timeout: 4000,
        windowsHide: spec.windowsHide,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
      const prefix = String(res?.stdout || '').trim();
      if (prefix) {
        if (isWin) {
          candidates.push(pathMod.join(prefix, `${pick}.exe`), pathMod.join(prefix, `${pick}.cmd`));
        } else {
          candidates.push(pathMod.join(prefix, 'bin', pick));
        }
      }
    } catch {
      // ignore npm prefix lookup error and continue to known fallbacks
    }
  }

  if (isWin && env?.APPDATA) {
    candidates.push(
      pathMod.join(env.APPDATA, 'npm', `${pick}.exe`),
      pathMod.join(env.APPDATA, 'npm', `${pick}.cmd`),
    );
  }

  if (npmCmd && npmCmd !== 'npm' && npmCmd !== 'npm.cmd') {
    const dir = pathMod.dirname(npmCmd);
    if (isWin) {
      candidates.push(pathMod.join(dir, `${pick}.exe`), pathMod.join(dir, `${pick}.cmd`));
    } else {
      candidates.push(pathMod.join(dir, pick));
    }
  }

  for (const cand of candidates) {
    if (cand && existsSyncFn(cand)) {
      return cand;
    }
  }
  return null;
}

export const AI_CLI_INSTALL_PROMPT =
  'No AI CLI found. Which plan do you have? [1] Claude  [2] ChatGPT  [3] Skip: ';
export const AI_CLI_NEED_PLAN_NOTE = 'Need a plan? claude.ai/upgrade or chatgpt.com';

/**
 * During interactive --install setup on a TTY, guide Partners through local Claude/Codex
 * CLI auto-install + sign-in in ONE single flow (never prompts or hangs in non-interactive/test environments).
 */
export async function ensureInteractiveAiAuth({
  hostInfo,
  platform = process.platform,
  isInteractive = Boolean(
    process.stdin?.isTTY
    && process.stdout?.isTTY
    && process.env.PANFLUENCE_NONINTERACTIVE !== '1'
    && !process.env.CI
  ),
  promptFn = defaultInteractivePrompt,
  runInteractiveFn = defaultRunInteractiveCli,
  detectCommandFn = detectCommand,
  execFileFn = execFileAsync,
  env = process.env,
  existsSyncFn = existsSync,
  log = () => {},
} = {}) {
  if (!hostInfo) {
    return { prompted: false, attempted: false, provider: null, loggedIn: false, status: 'missing' };
  }
  if (hostInfo.has_claude && hostInfo.claude_auth_issue) {
    if (!isInteractive) {
      log("Note: Claude Code is installed but not signed in yet. Run 'claude auth login' on this computer to enable local AI authoring.");
      return { prompted: false, attempted: false, provider: 'claude', loggedIn: false, status: 'ai_login' };
    }
    const answer = String(await promptFn(
      'Claude Code is installed on this computer, but not signed in yet. Open browser sign-in now (claude auth login)? [Y/n] ',
    ) || '').trim();
    if (answer === '' || /^y(es)?$/i.test(answer)) {
      log('Launching `claude auth login` to connect your Claude account...');
      await runInteractiveFn(hostInfo.claude_path || 'claude', ['auth', 'login'], { platform });
      const post = await probeClaudeAuthStatus(hostInfo.claude_path || 'claude', { platform, execFileFn });
      hostInfo.claude_auth_status = post.status;
      hostInfo.claude_auth_issue = post.status === 'ai_login';
      if (post.status === 'ok') {
        log('Claude Code signed in! Finishing Panfluence setup...');
      } else if (hostInfo.claude_auth_issue) {
        log("Claude sign-in did not complete yet. You can finish anytime by running: claude auth login");
      }
      return { prompted: true, attempted: true, provider: 'claude', loggedIn: post.status === 'ok', status: post.status };
    }
    log("Skipped Claude sign-in for now. Run 'claude auth login' anytime in Terminal when ready.");
    return { prompted: true, attempted: false, provider: 'claude', loggedIn: false, status: 'ai_login' };
  }

  if (!hostInfo.has_claude && hostInfo.has_codex && hostInfo.codex_auth_issue) {
    if (!isInteractive) {
      log("Note: Codex CLI is installed but not signed in yet. Run 'codex login' on this computer to enable local AI authoring.");
      return { prompted: false, attempted: false, provider: 'codex', loggedIn: false, status: 'ai_login' };
    }
    const answer = String(await promptFn(
      'Codex CLI is installed on this computer, but not signed in yet. Open browser sign-in now (codex login)? [Y/n] ',
    ) || '').trim();
    if (answer === '' || /^y(es)?$/i.test(answer)) {
      log('Launching `codex login` to connect your Codex account...');
      await runInteractiveFn(hostInfo.codex_path || 'codex', ['login'], { platform });
      const post = await probeCodexAuthStatus(hostInfo.codex_path || 'codex', { platform, execFileFn });
      hostInfo.codex_auth_status = post.status;
      hostInfo.codex_auth_issue = post.status === 'ai_login';
      if (post.status === 'ok') {
        log('Codex CLI signed in! Finishing Panfluence setup...');
      } else if (hostInfo.codex_auth_issue) {
        log("Codex sign-in did not complete yet. You can finish anytime by running: codex login");
      }
      return { prompted: true, attempted: true, provider: 'codex', loggedIn: post.status === 'ok', status: post.status };
    }
    log("Skipped Codex sign-in for now. Run 'codex login' anytime in Terminal when ready.");
    return { prompted: true, attempted: false, provider: 'codex', loggedIn: false, status: 'ai_login' };
  }

  if (!hostInfo.has_claude && !hostInfo.has_codex) {
    if (!isInteractive) {
      log(`Note: Neither 'claude' nor 'codex' CLI was found on PATH. ${AI_CLI_NEED_PLAN_NOTE}`);
      return { prompted: false, attempted: false, installed: false, provider: null, loggedIn: false, status: 'missing' };
    }
    const answer = String(await promptFn(AI_CLI_INSTALL_PROMPT) || '').trim();
    const pick = answer === '1' || /^claude$/i.test(answer)
      ? 'claude'
      : (answer === '2' || /^(chatgpt|codex|openai)$/i.test(answer) ? 'codex' : null);

    if (!pick) {
      log(AI_CLI_NEED_PLAN_NOTE);
      return { prompted: true, attempted: false, installed: false, provider: null, loggedIn: false, status: 'missing' };
    }

    const pkgName = pick === 'claude' ? '@anthropic-ai/claude-code' : '@openai/codex';
    const label = pick === 'claude' ? 'Claude Code' : 'Codex CLI';
    const loginArgs = pick === 'claude' ? ['auth', 'login'] : ['login'];
    const loginCmdText = pick === 'claude' ? 'claude auth login' : 'codex login';

    let npmCmd = await detectCommandFn('npm', { platform, execFileFn });
    if (!npmCmd) {
      if (platform === 'win32') {
        const execNpm = path.win32.join(path.win32.dirname(process.execPath), 'npm.cmd');
        npmCmd = existsSyncFn(execNpm) ? execNpm : 'npm.cmd';
      } else {
        npmCmd = 'npm';
      }
    }
    log(`Installing ${label} (${pkgName})...`);
    const installCode = await runInteractiveFn(npmCmd, ['install', '-g', pkgName], { platform });
    if (installCode !== 0) {
      const retryHint = platform === 'win32'
        ? `Run Terminal as Administrator and execute: npm install -g ${pkgName}`
        : `Try: sudo npm install -g ${pkgName}`;
      log(`Could not auto-install ${label} (npm exited ${installCode}). ${retryHint}, then run: ${loginCmdText}`);
      return { prompted: true, attempted: true, installed: false, provider: pick, loggedIn: false, status: 'missing' };
    }

    const resolvedBin = (await detectCommandFn(pick, { platform, execFileFn }))
      || (await resolveNpmGlobalBin(pick, { npmCmd, platform, execFileFn, env, existsSyncFn }));
    const cliBin = resolvedBin || (platform === 'win32' ? `${pick}.cmd` : pick);
    if (resolvedBin) {
      log(`${label} installed! Launching \`${loginCmdText}\` to connect your account...`);
    }
    const loginCode = await runInteractiveFn(cliBin, loginArgs, { platform });

    const version = await probeCommandVersion(cliBin, { platform, execFileFn });
    const post = pick === 'claude'
      ? await probeClaudeAuthStatus(cliBin, { platform, execFileFn })
      : await probeCodexAuthStatus(cliBin, { platform, execFileFn });
    const installedOk = Boolean(resolvedBin || loginCode === 0 || version);
    const effectiveStatus = !installedOk
      ? 'missing'
      : (post.status === 'ok'
        ? 'ok'
        : ((post.status === 'ai_login' || loginCode !== 0) ? 'ai_login' : post.status));
    const authIssue = installedOk && effectiveStatus === 'ai_login';

    if (pick === 'claude') {
      if (installedOk) {
        hostInfo.has_claude = true;
        hostInfo.claude_path = resolvedBin || cliBin;
        if (version) hostInfo.claude_version = version;
      }
      hostInfo.claude_auth_status = effectiveStatus;
      hostInfo.claude_auth_issue = authIssue;
    } else {
      if (installedOk) {
        hostInfo.has_codex = true;
        hostInfo.codex_path = resolvedBin || cliBin;
        if (version) hostInfo.codex_version = version;
      }
      hostInfo.codex_auth_status = effectiveStatus;
      hostInfo.codex_auth_issue = authIssue;
    }

    if (installedOk && effectiveStatus === 'ok') {
      log(`${label} signed in! Finishing Panfluence setup...`);
    } else if (authIssue) {
      log(`${label} sign-in did not complete yet. You can finish anytime by running: ${loginCmdText}`);
    } else if (!installedOk) {
      log(`${label} was installed, but wasn't found on PATH yet. Open a new terminal and run: ${loginCmdText}`);
    }

    return {
      prompted: true,
      attempted: true,
      installed: installedOk,
      provider: pick,
      loggedIn: installedOk && effectiveStatus === 'ok',
      status: effectiveStatus,
    };
  }

  return {
    prompted: false,
    attempted: false,
    provider: hostInfo.has_claude ? 'claude' : 'codex',
    loggedIn: true,
    status: 'ok',
  };
}

export async function detectGpu({
  platform = process.platform,
  cpusFn = os.cpus,
  execFileFn = execFileAsync,
} = {}) {
  if (platform === 'darwin') {
    const model = cpusFn()?.[0]?.model || '';
    if (/apple/i.test(model)) {
      return `${model} (Unified Metal GPU)`.slice(0, 180);
    }
    try {
      const { stdout } = await execFileFn('system_profiler', ['SPDisplaysDataType'], { timeout: 4000 });
      const m = String(stdout || '').match(/Chipset Model:\s*(.+)/i);
      if (m) return m[1].trim().slice(0, 180);
    } catch {
      // ignore
    }
    return model.slice(0, 180);
  }
  try {
    const { stdout } = await execFileFn(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader'],
      { timeout: 3000, windowsHide: true },
    );
    const line = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (line) return line.slice(0, 180);
  } catch {
    // no NVIDIA GPU or nvidia-smi unavailable
  }
  if (platform === 'win32') {
    try {
      const { stdout } = await execFileFn(
        'powershell.exe',
        ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController | Select-Object -First 1 -ExpandProperty Name)'],
        { timeout: 4000, windowsHide: true },
      );
      const line = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      if (line) return line.slice(0, 180);
    } catch {
      // ignore
    }
  }
  return '';
}

export function getOrCreateMachineId(home = panfluenceHome()) {
  mkdirSync(home, { recursive: true });
  const idFile = path.join(home, 'machine-id');
  if (existsSync(idFile)) {
    const existing = readFileSync(idFile, 'utf8').trim();
    if (existing.length >= 8) return existing.slice(0, 80);
  }
  const fresh = `m_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  writeFileSync(idFile, `${fresh}\n`, 'utf8');
  return fresh;
}

export async function detectBlender({
  platform = process.platform,
  execFileFn = execFileAsync,
  homeDir = os.homedir(),
  env = process.env,
  existsSyncFn = existsSync,
  readdirSyncFn = readdirSync,
} = {}) {
  const fromPath = await detectCommand('blender', { platform, execFileFn });
  if (fromPath) return fromPath;
  if (platform === 'darwin') {
    const cands = [
      '/Applications/Blender.app/Contents/MacOS/Blender',
      path.join(homeDir || '', 'Applications', 'Blender.app', 'Contents', 'MacOS', 'Blender'),
    ];
    for (const c of cands) {
      if (c && existsSyncFn(c)) return c;
    }
  }
  if (platform === 'win32') {
    const pfBases = [
      env?.ProgramFiles || 'C:\\Program Files',
      env?.['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    ];
    for (const base of pfBases) {
      const bfDir = path.join(base, 'Blender Foundation');
      try {
        if (!existsSyncFn(bfDir)) continue;
        const dirs = readdirSyncFn(bfDir)
          .filter((d) => /^Blender/i.test(String(d)))
          .sort()
          .reverse();
        for (const d of dirs) {
          const exe = path.join(bfDir, d, 'blender.exe');
          if (existsSyncFn(exe)) return exe;
        }
      } catch {}
    }
  }
  return null;
}

export async function probePythonPackages(pythonPath, { platform = process.platform, execFileFn = execFileAsync, timeoutMs = 4000 } = {}) {
  if (!pythonPath) return { has_pillow: false, has_rembg: false };
  try {
    const spec = buildSpawnSpec(
      pythonPath,
      ['-c', 'import importlib.util as u; print(int(bool(u.find_spec("PIL"))), int(bool(u.find_spec("rembg"))))'],
      { platform },
    );
    const { stdout } = await execFileFn(spec.command, spec.args, {
      timeout: timeoutMs,
      windowsHide: spec.windowsHide,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    const parts = String(stdout || '').trim().split(/\s+/);
    return { has_pillow: parts[0] === '1', has_rembg: parts[1] === '1' };
  } catch {
    return { has_pillow: false, has_rembg: false };
  }
}

export async function collectHostInfo({
  home = panfluenceHome(),
  platform = process.platform,
  arch = process.arch,
  hostnameFn = os.hostname,
  cpusFn = os.cpus,
  totalmemFn = os.totalmem,
  execFileFn = execFileAsync,
  probeAuth = false,
} = {}) {
  // On Windows 10/11, %LOCALAPPDATA%\Microsoft\WindowsApps\python*.exe are non-functional MS Store stubs.
  // Filter them BEFORE selectWindowsCandidate so a real C:\Python312\python.exe on line 2 is selected!
  const notWinStorePyStub = (p) => !(platform === 'win32' && /[\\/]microsoft[\\/]windowsapps[\\/]python3?(?:\.exe)?$/i.test(String(p || '')));
  const [claudePath, codexPath, gpuInfo, blenderPath, python3Cand, pythonCand] = await Promise.all([
    detectCommand('claude', { platform, execFileFn }),
    detectCommand('codex', { platform, execFileFn }),
    detectGpu({ platform, cpusFn, execFileFn }),
    detectBlender({ platform, execFileFn }),
    detectCommand('python3', { platform, execFileFn, filterCandidate: notWinStorePyStub }),
    platform === 'win32' ? detectCommand('python', { platform, execFileFn, filterCandidate: notWinStorePyStub }) : Promise.resolve(null),
  ]);
  const python3Path = platform === 'win32' ? (pythonCand || python3Cand || null) : (python3Cand || pythonCand || null);
  const [claudeVersion, codexVersion, blenderVersion, pyPkgs, claudeAuth, codexAuth] = await Promise.all([
    probeCommandVersion(claudePath, { platform, execFileFn }),
    probeCommandVersion(codexPath, { platform, execFileFn }),
    probeCommandVersion(blenderPath, { platform, execFileFn }),
    probePythonPackages(python3Path, { platform, execFileFn }),
    probeAuth ? probeClaudeAuthStatus(claudePath, { platform, execFileFn }) : Promise.resolve(null),
    probeAuth ? probeCodexAuthStatus(codexPath, { platform, execFileFn }) : Promise.resolve(null),
  ]);
  const cpuList = cpusFn() || [];
  return {
    machine_id: getOrCreateMachineId(home),
    hostname: String(hostnameFn() || '').slice(0, 120),
    os_platform: ['darwin', 'win32', 'linux'].includes(platform) ? platform : 'unknown',
    arch: String(arch || '').slice(0, 32),
    cpu_count: cpuList.length,
    ram_gb: Math.round((Number(totalmemFn() || 0) / (1024 ** 3)) * 100) / 100,
    gpu_info: gpuInfo,
    has_claude: Boolean(claudePath),
    has_codex: Boolean(codexPath),
    has_blender: Boolean(blenderPath),
    has_python3: Boolean(python3Path),
    has_pillow: Boolean(pyPkgs.has_pillow),
    has_rembg: Boolean(pyPkgs.has_rembg),
    claude_path: claudePath,
    codex_path: codexPath,
    blender_path: blenderPath,
    python3_path: python3Path,
    claude_version: claudeVersion,
    codex_version: codexVersion,
    blender_version: blenderVersion,
    ...(claudeAuth ? { claude_auth_status: claudeAuth.status, claude_auth_issue: claudeAuth.status === 'ai_login' } : {}),
    ...(codexAuth ? { codex_auth_status: codexAuth.status, codex_auth_issue: codexAuth.status === 'ai_login' } : {}),
    worker_version: WORKER_VERSION,
  };
}

/**
 * Re-detect any missing local AI CLI (Claude Code / Codex) on an existing hostInfo snapshot.
 * Mutates hostInfo in place when a missing CLI is found, and preserves a valid binary path
 * even if `--version` times out (e.g. across macOS DarkWake sleep).
 */
export async function refreshMissingAiTools(hostInfo, {
  platform = (hostInfo?.os_platform && hostInfo.os_platform !== 'unknown') ? hostInfo.os_platform : process.platform,
  execFileFn = execFileAsync,
  detectCommandFn = detectCommand,
  probeCommandVersionFn = probeCommandVersion,
  probeAuth = false,
  log = () => {},
} = {}) {
  if (!hostInfo || typeof hostInfo !== 'object') {
    return { refreshed: false, foundClaude: false, foundCodex: false };
  }
  const needClaude = !hostInfo.has_claude || hostInfo.claude_path === null || hostInfo.claude_path === '';
  const needCodex = !hostInfo.has_codex || hostInfo.codex_path === null || hostInfo.codex_path === '';
  if (!needClaude && !needCodex) {
    return { refreshed: false, foundClaude: false, foundCodex: false };
  }

  const [claudePath, codexPath] = await Promise.all([
    needClaude ? detectCommandFn('claude', { platform, execFileFn }).catch(() => null) : Promise.resolve(null),
    needCodex ? detectCommandFn('codex', { platform, execFileFn }).catch(() => null) : Promise.resolve(null),
  ]);

  let foundClaude = false;
  let foundCodex = false;

  if (needClaude && claudePath) {
    hostInfo.has_claude = true;
    hostInfo.claude_path = claudePath;
    const version = await probeCommandVersionFn(claudePath, { platform, execFileFn }).catch(() => '');
    if (version) hostInfo.claude_version = version;
    if (probeAuth) {
      const auth = await probeClaudeAuthStatus(claudePath, { platform, execFileFn }).catch(() => null);
      if (auth) {
        hostInfo.claude_auth_status = auth.status;
        hostInfo.claude_auth_issue = auth.status === 'ai_login';
      }
    } else if (hostInfo.claude_auth_status === 'missing') {
      hostInfo.claude_auth_status = 'unknown';
      hostInfo.claude_auth_issue = false;
    }
    foundClaude = true;
    log(`Recovered missing local CLI: claude=${hostInfo.claude_version || claudePath}`);
  }

  if (needCodex && codexPath) {
    hostInfo.has_codex = true;
    hostInfo.codex_path = codexPath;
    const version = await probeCommandVersionFn(codexPath, { platform, execFileFn }).catch(() => '');
    if (version) hostInfo.codex_version = version;
    if (probeAuth) {
      const auth = await probeCodexAuthStatus(codexPath, { platform, execFileFn }).catch(() => null);
      if (auth) {
        hostInfo.codex_auth_status = auth.status;
        hostInfo.codex_auth_issue = auth.status === 'ai_login';
      }
    } else if (hostInfo.codex_auth_status === 'missing') {
      hostInfo.codex_auth_status = 'unknown';
      hostInfo.codex_auth_issue = false;
    }
    foundCodex = true;
    log(`Recovered missing local CLI: codex=${hostInfo.codex_version || codexPath}`);
  }

  return { refreshed: true, foundClaude, foundCodex };
}

export class WorkerInterruptedError extends Error {
  constructor(message = 'Worker interrupted before job completion') {
    super(message);
    this.name = 'WorkerInterruptedError';
    this.interrupted = true;
  }
}

export class WorkerJobAbortedError extends WorkerInterruptedError {
  constructor(action = 'abort', message = null, { preserveCheckpoint = undefined } = {}) {
    const normalized = String(action || 'abort').trim().toLowerCase();
    const defaultPreserve = normalized !== 'cancel';
    super(message || `Job aborted remotely (${normalized})`);
    this.name = 'WorkerJobAbortedError';
    this.action = normalized;
    this.preserveCheckpoint = preserveCheckpoint === undefined ? defaultPreserve : Boolean(preserveCheckpoint);
    this.isRemoteJobAbort = true;
    this.isJobCancel = normalized === 'cancel';
  }
}

/**
 * Extract a deterministic WorkerJobAbortedError / WorkerInterruptedError from an aborted AbortSignal.
 */
export function abortErrorFromSignal(signal, fallbackMessage = 'Operation aborted') {
  const reason = signal?.reason;
  if (reason instanceof WorkerJobAbortedError || reason instanceof WorkerInterruptedError) {
    return reason;
  }
  if (reason && typeof reason === 'object' && reason.isRemoteJobAbort) {
    return new WorkerJobAbortedError(reason.action || 'abort', reason.message || fallbackMessage, {
      preserveCheckpoint: reason.preserveCheckpoint,
    });
  }
  const msg = reason instanceof Error && reason.message ? reason.message : fallbackMessage;
  return new WorkerInterruptedError(msg);
}

/**
 * Link multiple AbortSignals cleanly without retaining listeners on long-lived parent signals.
 * Always call cleanup() in a finally block.
 */
export function linkAbortSignals(...signals) {
  const valid = signals.filter(Boolean);
  const controller = new AbortController();
  const listeners = [];
  for (const sig of valid) {
    if (sig.aborted) {
      controller.abort(sig.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
  }
  for (const sig of valid) {
    const onAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(sig.reason);
      }
    };
    sig.addEventListener('abort', onAbort, { once: true });
    listeners.push([sig, onAbort]);
  }
  const cleanup = () => {
    for (const [sig, onAbort] of listeners) {
      try { sig.removeEventListener('abort', onAbort); } catch {}
    }
    listeners.length = 0;
  };
  return { signal: controller.signal, cleanup };
}

export function isPathInsideRoot(targetPath, rootPath, platform = process.platform) {
  if (!targetPath || !rootPath) return false;
  const norm = (val) => (platform === 'win32' ? String(val).toLowerCase() : String(val));
  const target = norm(path.resolve(targetPath));
  const rootDir = norm(path.resolve(rootPath));
  const prefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  return target === rootDir || target.startsWith(prefix);
}

export function terminateProcessTree(child, { platform = process.platform, graceMs = 2000 } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (platform === 'win32' && pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {});
    } catch {}
    try { child.kill(); } catch {}
    return;
  }
  const killPosixTree = (sig) => {
    let sentGroup = false;
    if (pid) {
      try {
        process.kill(-pid, sig);
        sentGroup = true;
      } catch {}
    }
    if (!sentGroup) {
      try { child.kill(sig); } catch {}
    }
  };
  killPosixTree('SIGTERM');
  if (graceMs > 0) {
    const t = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        killPosixTree('SIGKILL');
      }
    }, graceMs);
    if (typeof t.unref === 'function') t.unref();
  }
}
