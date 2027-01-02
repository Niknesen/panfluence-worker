// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { execFile as execFileCb, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { atomicWriteFile, listResumableJobIds } from './checkpoint.mjs';
import { DEFAULT_API_URL, DEFAULT_LEASE_TTL_S, DEFAULT_POLL_MS, redactToken } from './cli.mjs';
import { heartbeatFilePath, jobsDir, panfluenceHome, pidFilePath, workerLogPath } from './platform.mjs';
import {
  ALREADY_RUNNING_EXIT_CODE,
  AUTO_UPDATE_EXIT_CODE,
  ensureRollbackScript,
  isRunningFromStagedApp,
  lastBootMarkerPath,
  UPDATE_CRASH_ROLLBACK_WINDOW_MS,
  updateRollbackScriptPath,
  updateStatePath,
} from './updater.mjs';
import {
  computeMaxConcurrentJobs,
  computeMaxConcurrentRenders,
  formatConcurrencySummary,
  MAX_CONCURRENT_JOBS,
  MAX_CONCURRENT_RENDERS,
  MAX_RAM_PCT,
  MIN_CONCURRENT_JOBS,
  MIN_CONCURRENT_RENDERS,
  MIN_RAM_PCT,
} from './resources.mjs';

const execFileAsync = promisify(execFileCb);

export const CONFIG_VERSION = 1;
export const LAUNCHD_LABEL = 'com.panfluence.worker';
export const WINDOWS_TASK_NAME = 'PanfluenceWorker';
export const LINUX_SERVICE_NAME = 'panfluence-worker.service';
export { ALREADY_RUNNING_EXIT_CODE };

export function configFilePath(home = panfluenceHome()) {
  return path.join(home, 'config.json');
}

export function runWorkerShPath(home = panfluenceHome()) {
  return path.join(home, 'run-worker.sh');
}

export function runWorkerCmdPath(home = panfluenceHome()) {
  return path.join(home, 'run-worker.cmd');
}

export function runWorkerCmdV2Path(home = panfluenceHome()) {
  return path.join(home, 'run-worker-v2.cmd');
}

export function desktopLauncherMarkerPath(home = panfluenceHome()) {
  return path.join(home, '.desktop-launcher-created');
}

export function stopSentinelPath(home = panfluenceHome()) {
  return path.join(home, '.stop');
}

export function windowsTaskXmlPath(home = panfluenceHome()) {
  return path.join(home, 'panfluence-worker-task.xml');
}

export function windowsTaskVbsPath(home = panfluenceHome()) {
  return path.join(home, 'panfluence-worker-task.vbs');
}

export function windowsTaskSyncStatePath(home = panfluenceHome()) {
  return path.join(home, '.win-task-synced.sha256');
}

export function windowsInstancePipePath(home = panfluenceHome()) {
  const norm = path.resolve(home).toLowerCase();
  const hash = createHash('sha256').update(norm).digest('hex').slice(0, 16);
  return `\\\\.\\pipe\\panfluence-worker-${hash}`;
}

export function resolveWindowsUserId({ env = process.env, userInfoFn = os.userInfo } = {}) {
  const rawUser = String(env?.USERNAME || '').trim();
  const rawDomain = String(env?.USERDOMAIN || '').trim();
  let user = rawUser;
  if (!user) {
    try {
      user = String(userInfoFn()?.username || '').trim();
    } catch {
      user = '';
    }
  }
  if (!user) return '';
  const full = rawDomain && !user.includes('\\') ? `${rawDomain}\\${user}` : user;
  assertNoControlChars(full, 'Windows UserId');
  return full;
}

function writeUtf16LeBomAtomic(filePath, text, { platform = process.platform } = {}) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(String(text), 'utf16le')]);
  try {
    writeFileSync(tmp, buf);
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        renameSync(tmp, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (platform !== 'win32' || (err?.code !== 'EPERM' && err?.code !== 'EBUSY')) {
          throw err;
        }
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
        } catch {}
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function readUtf16LeIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const buf = readFileSync(filePath);
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      return buf.subarray(2).toString('utf16le');
    }
    return null;
  } catch {
    return null;
  }
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function buildExtraArgsFromConfig(cfg = {}) {
  const extraArgs = [];
  if (cfg?.bootstrap === false) extraArgs.push('--no-bootstrap');
  if (cfg?.autoUpdate === false) extraArgs.push('--no-auto-update');
  if (cfg?.maxJobs !== undefined && cfg?.maxJobs !== null) extraArgs.push(`--max-jobs=${cfg.maxJobs}`);
  if (cfg?.maxRenders !== undefined && cfg?.maxRenders !== null) extraArgs.push(`--max-renders=${cfg.maxRenders}`);
  if (cfg?.maxRamPct !== undefined && cfg?.maxRamPct !== null) extraArgs.push(`--max-ram-pct=${cfg.maxRamPct}`);
  return extraArgs;
}

export function defaultEntryPath() {
  return path.resolve(fileURLToPath(new URL('../bin/panfluence-worker.mjs', import.meta.url)));
}

export function desktopLauncherPath({ homedir = os.homedir(), platform = process.platform } = {}) {
  const desktop = path.join(homedir, 'Desktop');
  if (platform === 'darwin') return path.join(desktop, 'Panfluence Worker.command');
  if (platform === 'win32') return path.join(desktop, 'Panfluence Worker.cmd');
  return null;
}

function assertNoControlChars(value, label) {
  if (/[\r\n\0]/.test(String(value ?? ''))) {
    throw new Error(`Refusing control character in ${label}`);
  }
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function quotePosixSh(value) {
  assertNoControlChars(value, 'POSIX shell argument');
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function escapeCmdBatch(value) {
  assertNoControlChars(value, 'Windows batch path');
  const s = String(value);
  if (s.includes('"')) {
    throw new Error('Refusing double-quote character in Windows launcher path');
  }
  return s.replace(/%/g, '%%');
}

function escapeVbsString(value) {
  assertNoControlChars(value, 'VBScript string');
  const s = String(value);
  if (s.includes('"')) {
    throw new Error('Refusing double-quote character in VBScript path');
  }
  return s;
}

function escapeSystemdSpecifiers(value) {
  assertNoControlChars(value, 'systemd value');
  return String(value).replace(/%/g, '%%');
}

function quoteSystemdArg(value) {
  assertNoControlChars(value, 'systemd argument');
  const escaped = String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${escaped}"`;
}

function buildMacPath({ nodePath = process.execPath, homedir = os.homedir() } = {}) {
  const nodeDir = nodePath ? path.dirname(nodePath) : null;
  const pathCandidates = [
    nodeDir,
    homedir ? path.join(homedir, '.nvm', 'current', 'bin') : null,
    homedir ? path.join(homedir, '.local', 'bin') : null,
    homedir ? path.join(homedir, '.npm-global', 'bin') : null,
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter((p) => p && !/[\r\n\0:]/.test(p));
  return [...new Set(pathCandidates)].join(':');
}

export function readWorkerConfig({ home = panfluenceHome(), filePath = null } = {}) {
  const target = filePath ? path.resolve(filePath) : configFilePath(home);
  if (!existsSync(target)) return null;
  try {
    const raw = JSON.parse(readFileSync(target, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.token !== 'string' || !raw.token.trim()) return null;
    const rawMaxJobs = raw.maxJobs !== undefined && raw.maxJobs !== null ? Number(raw.maxJobs) : null;
    const maxJobs = Number.isInteger(rawMaxJobs) && rawMaxJobs >= MIN_CONCURRENT_JOBS && rawMaxJobs <= MAX_CONCURRENT_JOBS
      ? rawMaxJobs
      : null;
    const rawMaxRenders = raw.maxRenders !== undefined && raw.maxRenders !== null ? Number(raw.maxRenders) : null;
    const maxRenders = Number.isInteger(rawMaxRenders) && rawMaxRenders >= MIN_CONCURRENT_RENDERS && rawMaxRenders <= MAX_CONCURRENT_RENDERS
      ? rawMaxRenders
      : null;
    const rawMaxRamPct = raw.maxRamPct !== undefined && raw.maxRamPct !== null ? Number(raw.maxRamPct) : null;
    const maxRamPct = Number.isInteger(rawMaxRamPct) && rawMaxRamPct >= MIN_RAM_PCT && rawMaxRamPct <= MAX_RAM_PCT
      ? rawMaxRamPct
      : null;
    return {
      version: raw.version || CONFIG_VERSION,
      apiUrl: String(raw.apiUrl || DEFAULT_API_URL).trim().replace(/\/+$/, ''),
      token: raw.token.trim(),
      machineName: typeof raw.machineName === 'string' ? raw.machineName.trim() : '',
      pollMs: Number.isFinite(Number(raw.pollMs)) ? Number(raw.pollMs) : DEFAULT_POLL_MS,
      leaseTtlS: Number.isFinite(Number(raw.leaseTtlS)) ? Number(raw.leaseTtlS) : DEFAULT_LEASE_TTL_S,
      maxJobs,
      maxRenders,
      maxRamPct,
      bootstrap: raw.bootstrap !== false,
      autoUpdate: raw.autoUpdate !== false,
      updatedAt: raw.updatedAt || null,
    };
  } catch {
    return null;
  }
}

export function saveWorkerConfig(
  {
    token,
    apiUrl = DEFAULT_API_URL,
    machineName = '',
    pollMs = DEFAULT_POLL_MS,
    leaseTtlS = DEFAULT_LEASE_TTL_S,
    maxJobs = null,
    maxRenders = null,
    maxRamPct = null,
    bootstrap = true,
    autoUpdate = true,
  },
  { home = panfluenceHome(), filePath = null, platform = process.platform } = {},
) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) {
    throw new Error('Cannot save worker config without a token');
  }
  const cleanApi = String(apiUrl || DEFAULT_API_URL).trim().replace(/\/+$/, '');
  const parsed = new URL(cleanApi);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported API protocol: ${parsed.protocol}`);
  }
  const target = filePath ? path.resolve(filePath) : configFilePath(home);
  const dir = path.dirname(target);
  mkdirSync(dir, { recursive: true });
  if (platform !== 'win32') {
    try { chmodSync(dir, 0o700); } catch {}
  }
  const cleanMaxJobs = maxJobs !== null && maxJobs !== undefined && maxJobs !== ''
    && Number.isInteger(Number(maxJobs))
    && Number(maxJobs) >= MIN_CONCURRENT_JOBS
    && Number(maxJobs) <= MAX_CONCURRENT_JOBS
    ? Number(maxJobs)
    : null;
  const cleanMaxRenders = maxRenders !== null && maxRenders !== undefined && maxRenders !== ''
    && Number.isInteger(Number(maxRenders))
    && Number(maxRenders) >= MIN_CONCURRENT_RENDERS
    && Number(maxRenders) <= MAX_CONCURRENT_RENDERS
    ? Number(maxRenders)
    : null;
  const cleanMaxRamPct = maxRamPct !== null && maxRamPct !== undefined && maxRamPct !== ''
    && Number.isInteger(Number(maxRamPct))
    && Number(maxRamPct) >= MIN_RAM_PCT
    && Number(maxRamPct) <= MAX_RAM_PCT
    ? Number(maxRamPct)
    : null;
  const payload = {
    version: CONFIG_VERSION,
    apiUrl: cleanApi,
    token: cleanToken,
    machineName: String(machineName || '').trim().slice(0, 120),
    pollMs: Number.isFinite(Number(pollMs)) ? Number(pollMs) : DEFAULT_POLL_MS,
    leaseTtlS: Number.isFinite(Number(leaseTtlS)) ? Number(leaseTtlS) : DEFAULT_LEASE_TTL_S,
    ...(cleanMaxJobs !== null ? { maxJobs: cleanMaxJobs } : {}),
    ...(cleanMaxRenders !== null ? { maxRenders: cleanMaxRenders } : {}),
    ...(cleanMaxRamPct !== null ? { maxRamPct: cleanMaxRamPct } : {}),
    bootstrap: Boolean(bootstrap),
    ...(autoUpdate === false ? { autoUpdate: false } : {}),
    updatedAt: new Date().toISOString(),
  };
  atomicWriteFile(target, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600, platform });
  return { path: target, config: payload };
}

export function removeWorkerConfig({ home = panfluenceHome(), filePath = null } = {}) {
  const target = filePath ? path.resolve(filePath) : configFilePath(home);
  if (!existsSync(target)) return false;
  rmSync(target, { force: true });
  return true;
}

export function macPlistPath(homedir = os.homedir()) {
  return path.join(homedir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
}

export function windowsStartupVbsPath(appData = process.env.APPDATA || '', homedir = os.homedir()) {
  const base = appData || path.join(homedir, 'AppData', 'Roaming');
  return path.join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', `${WINDOWS_TASK_NAME}.vbs`);
}

export function linuxSystemdUnitPath(xdgConfigHome = process.env.XDG_CONFIG_HOME || '', homedir = os.homedir()) {
  const base = xdgConfigHome || path.join(homedir, '.config');
  return path.join(base, 'systemd', 'user', LINUX_SERVICE_NAME);
}

/**
 * Copy bin/, src/, package.json into ~/.panfluence/worker-app/ so background services
 * never break if an ephemeral `npx` cache directory is pruned later.
 */
export function stageWorkerApp({ home = panfluenceHome(), entryPath = defaultEntryPath() } = {}) {
  try {
    const pkgRoot = path.resolve(path.dirname(entryPath), '..');
    const pkgJson = path.join(pkgRoot, 'package.json');
    const srcDir = path.join(pkgRoot, 'src');
    const binDir = path.join(pkgRoot, 'bin');
    if (!existsSync(pkgJson) || !existsSync(srcDir) || !existsSync(binDir)) {
      return entryPath;
    }
    const destRoot = path.join(home, 'worker-app');
    if (path.resolve(pkgRoot) === path.resolve(destRoot)) {
      return entryPath;
    }
    mkdirSync(destRoot, { recursive: true });
    cpSync(pkgJson, path.join(destRoot, 'package.json'), { force: true });
    cpSync(binDir, path.join(destRoot, 'bin'), { recursive: true, force: true });
    cpSync(srcDir, path.join(destRoot, 'src'), { recursive: true, force: true });
    const stagedEntry = path.join(destRoot, 'bin', path.basename(entryPath));
    return existsSync(stagedEntry) ? stagedEntry : entryPath;
  } catch {
    return entryPath;
  }
}

/**
 * Self-contained POSIX runner wrapper (~/.panfluence/run-worker.sh).
 * Pins the resolved `node` binary path (critical for macOS launchd which has minimal PATH without nvm/homebrew).
 * SECURITY: Never embeds the worker token; reads ~/.panfluence/config.json at runtime.
 */
export function renderRunWorkerSh({
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  cfgPath,
  home = path.dirname(cfgPath),
  rollbackScript = updateRollbackScriptPath(home),
  homedir = os.homedir(),
  extraArgs = [],
}) {
  assertNoControlChars(nodePath, 'nodePath');
  assertNoControlChars(entryPath, 'entryPath');
  assertNoControlChars(cfgPath, 'cfgPath');
  assertNoControlChars(home, 'home');
  assertNoControlChars(rollbackScript, 'rollbackScript');
  const fullPath = buildMacPath({ nodePath, homedir });
  const args = [entryPath, '--foreground', '--config', cfgPath, ...extraArgs];
  for (const a of args) assertNoControlChars(a, 'runner argument');
  const crashWindowS = Math.max(1, Math.floor(UPDATE_CRASH_ROLLBACK_WINDOW_MS / 1000));
  return [
    '#!/bin/sh',
    '# Panfluence local worker background runner (auto-generated; token is read from config.json)',
    `export PATH=${quotePosixSh(fullPath)}`,
    'export PANFLUENCE_BACKGROUND_SERVICE=1',
    `NODE_BIN=${quotePosixSh(nodePath)}`,
    `HOME_DIR=${quotePosixSh(home)}`,
    `ROLLBACK_SCRIPT=${quotePosixSh(rollbackScript)}`,
    'export PANFLUENCE_SUPERVISOR_PID="$$"',
    'PID_FILE="$HOME_DIR/worker.pid"',
    'cleanup_pid() {',
    '  if [ -f "$PID_FILE" ] && [ "$(cat "$PID_FILE" 2>/dev/null)" = "$$" ]; then',
    '    rm -f "$PID_FILE" 2>/dev/null || true',
    '  fi',
    '}',
    'CHILD_PID=""',
    'STOP_REQUESTED=0',
    'handle_stop() {',
    '  STOP_REQUESTED=1',
    '  if [ -n "$CHILD_PID" ]; then',
    '    kill -TERM "$CHILD_PID" 2>/dev/null || true',
    '  fi',
    '}',
    'trap handle_stop TERM INT',
    'trap cleanup_pid EXIT',
    'while [ "$STOP_REQUESTED" -eq 0 ]; do',
    '  START_TS="$(date +%s 2>/dev/null || echo 0)"',
    `  "$NODE_BIN" ${args.map(quotePosixSh).join(' ')} &`,
    '  CHILD_PID=$!',
    '  if [ "$STOP_REQUESTED" -eq 1 ]; then',
    '    kill -TERM "$CHILD_PID" 2>/dev/null || true',
    '  fi',
    '  wait "$CHILD_PID"',
    '  RC=$?',
    '  if [ "$STOP_REQUESTED" -eq 1 ]; then',
    '    wait "$CHILD_PID" 2>/dev/null || true',
    '    exit 0',
    '  fi',
    '  CHILD_PID=""',
    `  if [ "$RC" -eq ${ALREADY_RUNNING_EXIT_CODE} ]; then`,
    '    exit 0',
    '  fi',
    '  if [ "$RC" -eq 0 ]; then',
    '    if [ "${PANFLUENCE_DETACHED_SUPERVISOR:-0}" = "1" ]; then',
    '      sleep 10 &',
    '      CHILD_PID=$!',
    '      if [ "$STOP_REQUESTED" -eq 1 ]; then kill -TERM "$CHILD_PID" 2>/dev/null || true; fi',
    '      wait "$CHILD_PID" 2>/dev/null || true',
    '      CHILD_PID=""',
    '      [ "$STOP_REQUESTED" -eq 1 ] && exit 0',
    '      continue',
    '    fi',
    '    exit 0',
    '  fi',
    `  if [ "$RC" -eq ${AUTO_UPDATE_EXIT_CODE} ]; then`,
    '    sleep 1',
    '    [ "$STOP_REQUESTED" -eq 1 ] && exit 0',
    '    continue',
    '  fi',
    '  END_TS="$(date +%s 2>/dev/null || echo 0)"',
    '  ELAPSED_S=$((END_TS - START_TS))',
    `  if [ "$ELAPSED_S" -ge 0 ] && [ "$ELAPSED_S" -lt ${crashWindowS} ] && [ -f "$ROLLBACK_SCRIPT" ] && [ -f "$HOME_DIR/update-state.json" ]; then`,
    '    if "$NODE_BIN" "$ROLLBACK_SCRIPT" --check-crash --home "$HOME_DIR" --exit-code "$RC" --elapsed-ms "$((ELAPSED_S * 1000))"; then',
    '      sleep 1',
    '      [ "$STOP_REQUESTED" -eq 1 ] && exit 0',
    '      continue',
    '    fi',
    '  fi',
    '  if [ "${PANFLUENCE_DETACHED_SUPERVISOR:-0}" = "1" ]; then',
    '    sleep 10 &',
    '    CHILD_PID=$!',
    '    if [ "$STOP_REQUESTED" -eq 1 ]; then kill -TERM "$CHILD_PID" 2>/dev/null || true; fi',
    '    wait "$CHILD_PID" 2>/dev/null || true',
    '    CHILD_PID=""',
    '    [ "$STOP_REQUESTED" -eq 1 ] && exit 0',
    '    continue',
    '  fi',
    '  exit "$RC"',
    'done',
    'exit 0',
    '',
  ].join('\n');
}

/**
 * Self-contained Windows runner wrapper (%USERPROFILE%\.panfluence\run-worker.cmd).
 * Pins the resolved `node.exe` path and runs in foreground mode inside the hidden background host.
 */
export function renderWindowsLauncherCmd({
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  cfgPath,
  logFile,
  home = path.dirname(cfgPath),
  stopFile = stopSentinelPath(home),
  rollbackScript = updateRollbackScriptPath(home),
  extraArgs = [],
}) {
  const args = [entryPath, '--foreground', '--config', cfgPath, ...extraArgs]
    .map((a) => `"${escapeCmdBatch(a)}"`)
    .join(' ');
  const nodeEsc = escapeCmdBatch(nodePath);
  const logEsc = escapeCmdBatch(logFile);
  const stopEsc = escapeCmdBatch(stopFile);
  const homeEsc = escapeCmdBatch(home);
  const rollbackEsc = escapeCmdBatch(rollbackScript);
  const updateStateEsc = escapeCmdBatch(updateStatePath(home));
  return [
    '@echo off',
    'setlocal',
    'set PANFLUENCE_BACKGROUND_SERVICE=1',
    'set "PANFLUENCE_WIN_RUNNER=%~f0"',
    ':loop',
    `if exist "${stopEsc}" goto :eof`,
    `if exist "${updateStateEsc}" if exist "${rollbackEsc}" "${nodeEsc}" "${rollbackEsc}" --mark-start --home "${homeEsc}" >> "${logEsc}" 2>&1`,
    `"${nodeEsc}" ${args} >> "${logEsc}" 2>&1`,
    'set PF_RC=%ERRORLEVEL%',
    `if exist "${stopEsc}" goto :eof`,
    `if "%PF_RC%"=="${ALREADY_RUNNING_EXIT_CODE}" goto :eof`,
    `if "%PF_RC%"=="${AUTO_UPDATE_EXIT_CODE}" goto :quick_restart`,
    'if "%PF_RC%"=="0" goto :wait_restart',
    `if exist "${updateStateEsc}" if exist "${rollbackEsc}" goto :check_rollback`,
    'goto :wait_restart',
    ':check_rollback',
    `"${nodeEsc}" "${rollbackEsc}" --check-crash --home "${homeEsc}" --exit-code %PF_RC% >> "${logEsc}" 2>&1`,
    'if not errorlevel 1 goto :quick_restart',
    ':wait_restart',
    'timeout /t 10 /nobreak >nul',
    `if exist "${stopEsc}" goto :eof`,
    'goto :loop',
    ':quick_restart',
    'timeout /t 1 /nobreak >nul',
    `if exist "${stopEsc}" goto :eof`,
    'goto :loop',
    '',
  ].join('\r\n');
}

export function renderWindowsLauncherVbs({ cmdPath, wait = false }) {
  const escaped = escapeVbsString(cmdPath);
  const waitFlag = wait ? 'True' : 'False';
  return [
    'Set sh = CreateObject("WScript.Shell")',
    `sh.Run """${escaped}""", 0, ${waitFlag}`,
    '',
  ].join('\r\n');
}

/**
 * Render hardened Windows Task Scheduler XML (zero UAC / LeastPrivilege):
 * - Starts on user logon AND repeats every 5 minutes as a self-healing watchdog
 * - MultipleInstancesPolicy=IgnoreNew prevents duplicate workers while alive
 * - Never refuses or kills on laptop battery (DisallowStartIfOnBatteries=false, StopIfGoingOnBatteries=false)
 * - No 72-hour execution timeout (ExecutionTimeLimit=PT0S)
 * - Runs regardless of transient Wi-Fi state (RunOnlyIfNetworkAvailable=false)
 * - Restarts automatically on failure (RestartOnFailure PT1M x 999)
 */
export function renderWindowsTaskXml({ vbsPath, userId = resolveWindowsUserId() }) {
  const safeVbs = escapeVbsString(vbsPath);
  const argsXml = escapeXml(`//B //Nologo "${safeVbs}"`);
  const cleanUserId = String(userId || '').trim();
  if (cleanUserId) assertNoControlChars(cleanUserId, 'Windows Task UserId');
  const triggerUserLines = cleanUserId ? [`      <UserId>${escapeXml(cleanUserId)}</UserId>`] : [];
  const principalUserLines = cleanUserId ? [`      <UserId>${escapeXml(cleanUserId)}</UserId>`] : [];
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Description>Panfluence Local Worker (continuous self-healing background service)</Description>',
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Repetition>',
    '        <Interval>PT5M</Interval>',
    '        <StopAtDurationEnd>false</StopAtDurationEnd>',
    '      </Repetition>',
    '      <Enabled>true</Enabled>',
    ...triggerUserLines,
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    ...principalUserLines,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <IdleSettings>',
    '      <StopOnIdleEnd>false</StopOnIdleEnd>',
    '      <RestartOnIdle>false</RestartOnIdle>',
    '    </IdleSettings>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>true</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '    <RestartOnFailure>',
    '      <Interval>PT1M</Interval>',
    '      <Count>999</Count>',
    '    </RestartOnFailure>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    '      <Command>wscript.exe</Command>',
    `      <Arguments>${argsXml}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

/**
 * Render macOS LaunchAgent plist XML.
 * - RunAtLoad: true
 * - KeepAlive: true (unconditional — survives sleep, Wi-Fi drops, OOM, and clean exit 0; stopped only by bootout/unload)
 * - ProcessType: Standard (prevents macOS Background App Nap / timer coalescing starvation)
 * - StandardOutPath/StandardErrorPath -> ~/.panfluence/worker.log
 * - Pins clean PATH including resolved node dir, nvm, homebrew, /usr/local/bin.
 * SECURITY: Never embeds raw worker token in ProgramArguments (reads ~/.panfluence/config.json at runtime).
 */
export function renderMacPlist({
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  runWorkerSh = null,
  cfgPath,
  logsDir = null,
  logFile = null,
  homedir = os.homedir(),
  extraArgs = [],
}) {
  assertNoControlChars(nodePath, 'nodePath');
  assertNoControlChars(entryPath, 'entryPath');
  assertNoControlChars(cfgPath, 'cfgPath');
  const resolvedLogFile = logFile || (logsDir ? path.join(logsDir, 'worker.log') : workerLogPath(path.dirname(cfgPath)));
  assertNoControlChars(resolvedLogFile, 'logFile');

  const args = runWorkerSh
    ? [runWorkerSh]
    : [nodePath, entryPath, '--foreground', '--config', cfgPath, ...extraArgs];
  for (const a of args) assertNoControlChars(a, 'plist argument');
  const argLines = args.map((a) => `    <string>${escapeXml(a)}</string>`).join('\n');
  const macPath = buildMacPath({ nodePath, homedir });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(LAUNCHD_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argLines,
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>ProcessType</key>',
    '  <string>Standard</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(resolvedLogFile)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(resolvedLogFile)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${escapeXml(macPath)}</string>`,
    '    <key>PANFLUENCE_BACKGROUND_SERVICE</key>',
    '    <string>1</string>',
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function renderLinuxSystemdUnit({
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  runWorkerSh = null,
  cfgPath,
  logsDir = null,
  logFile = null,
  extraArgs = [],
}) {
  const execParts = runWorkerSh
    ? quoteSystemdArg(runWorkerSh)
    : [nodePath, entryPath, '--foreground', '--config', cfgPath, ...extraArgs].map(quoteSystemdArg).join(' ');
  const resolvedLog = escapeSystemdSpecifiers(
    logFile || (logsDir ? path.join(logsDir, 'worker.log') : workerLogPath(path.dirname(cfgPath))),
  );
  return [
    '[Unit]',
    'Description=Panfluence Local Worker',
    'After=network-online.target',
    'Wants=network-online.target',
    'StartLimitIntervalSec=0',
    '',
    '[Service]',
    'Type=simple',
    'Environment=PANFLUENCE_BACKGROUND_SERVICE=1',
    `ExecStart=${execParts}`,
    'Restart=always',
    'RestartSec=10',
    `StandardOutput=append:${resolvedLog}`,
    `StandardError=append:${resolvedLog}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/**
 * 1-click macOS Desktop launcher (~/Desktop/Panfluence Worker.command).
 * Created locally by the worker so macOS Gatekeeper NEVER quarantines it!
 */
export function renderMacDesktopLauncher({
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  cfgPath,
  plistPath,
  homedir = os.homedir(),
}) {
  assertNoControlChars(nodePath, 'nodePath');
  assertNoControlChars(entryPath, 'entryPath');
  assertNoControlChars(cfgPath, 'cfgPath');
  assertNoControlChars(plistPath, 'plistPath');
  const macPath = buildMacPath({ nodePath, homedir });
  return [
    '#!/bin/sh',
    '# Panfluence Worker 1-Click Launcher (created locally — zero Gatekeeper quarantine)',
    `export PATH=${quotePosixSh(macPath)}`,
    'echo ""',
    'echo "Panfluence Worker — checking status..."',
    `UID_NUM="$(id -u)"`,
    `if launchctl print "gui/$UID_NUM/${LAUNCHD_LABEL}" >/dev/null 2>&1; then`,
    `  launchctl kickstart -k "gui/$UID_NUM/${LAUNCHD_LABEL}" >/dev/null 2>&1 || true`,
    'else',
    `  launchctl bootstrap "gui/$UID_NUM" ${quotePosixSh(plistPath)} >/dev/null 2>&1 || launchctl load -w ${quotePosixSh(plistPath)} >/dev/null 2>&1 || true`,
    'fi',
    'sleep 2',
    `${quotePosixSh(nodePath)} ${quotePosixSh(entryPath)} --status --config ${quotePosixSh(cfgPath)}`,
    'echo ""',
    'echo "Panfluence Worker is running quietly in the background."',
    'echo "You can safely close this window now!"',
    'echo ""',
    '',
  ].join('\n');
}

/**
 * 1-click Windows Desktop launcher (%USERPROFILE%\Desktop\Panfluence Worker.cmd).
 */
export function renderWindowsDesktopLauncher({
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  cfgPath,
}) {
  const nodeEsc = escapeCmdBatch(nodePath);
  const entryEsc = escapeCmdBatch(entryPath);
  const cfgEsc = escapeCmdBatch(cfgPath);
  return [
    '@echo off',
    'setlocal',
    'echo.',
    'echo Panfluence Worker - starting in the background...',
    `"${nodeEsc}" "${entryEsc}" --restart --config "${cfgEsc}"`,
    `"${nodeEsc}" "${entryEsc}" --status --config "${cfgEsc}"`,
    'echo.',
    'echo Panfluence Worker is running quietly in the background.',
    'echo You can safely close this window now!',
    'echo.',
    'pause',
    '',
  ].join('\r\n');
}

export function readHeartbeatState({ home = panfluenceHome() } = {}) {
  const file = heartbeatFilePath(home);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  } catch {
    return null;
  }
}

export async function waitForBackgroundHeartbeat({
  home = panfluenceHome(),
  sinceMs = 0,
  timeoutMs = 8_000,
  pollMs = 350,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const hb = readHeartbeatState({ home });
    const atMs = hb?.at ? Date.parse(hb.at) : 0;
    if (hb?.ok === true && Number.isFinite(atMs) && atMs >= sinceMs) {
      return hb;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return null;
}

function readRunningPid(home) {
  const file = pidFilePath(home);
  if (!existsSync(file)) return null;
  try {
    const pid = Number(readFileSync(file, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

function stopPidDaemon(home) {
  const file = pidFilePath(home);
  const pid = readRunningPid(home);
  if (pid) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  try { rmSync(file, { force: true }); } catch {}
  return Boolean(pid);
}

function spawnDetachedLinuxDaemon({ nodePath, entryPath, runWorkerSh = null, cfgPath, extraArgs, home, logFile, spawnFn = spawn }) {
  stopPidDaemon(home);
  mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = openSync(logFile, 'a');
  try {
    const spawnCmd = runWorkerSh ? '/bin/sh' : nodePath;
    const spawnArgs = runWorkerSh ? [runWorkerSh] : [entryPath, '--foreground', '--config', cfgPath, ...extraArgs];
    const child = spawnFn(
      spawnCmd,
      spawnArgs,
      {
        detached: true,
        stdio: ['ignore', fd, fd],
        env: { ...process.env, PANFLUENCE_BACKGROUND_SERVICE: '1', PANFLUENCE_DETACHED_SUPERVISOR: '1' },
      },
    );
    if (child && typeof child.on === 'function') {
      child.on('error', () => {});
    }
    if (child && child.pid) {
      writeFileSync(pidFilePath(home), `${child.pid}\n`, 'utf8');
    }
    if (child && typeof child.unref === 'function') {
      child.unref();
    }
    return child?.pid || null;
  } finally {
    try { closeSync(fd); } catch {}
  }
}

function maybeCreateDesktopLauncher({
  home,
  homedir,
  platform,
  nodePath,
  entryPath,
  cfgPath,
  plistPath,
  vbsPath,
}) {
  const target = desktopLauncherPath({ homedir, platform });
  if (!target) return { created: false, path: null };
  const desktopDir = path.dirname(target);
  const marker = desktopLauncherMarkerPath(home);
  if (!existsSync(desktopDir)) return { created: false, path: null };
  // Never overwrite if the user customized it, and never recreate if they previously deleted it.
  if (existsSync(target) || existsSync(marker)) {
    return { created: false, path: existsSync(target) ? target : null };
  }
  try {
    if (platform === 'darwin') {
      const content = renderMacDesktopLauncher({ nodePath, entryPath, cfgPath, plistPath, homedir });
      atomicWriteFile(target, content, { mode: 0o755, platform });
      try { chmodSync(target, 0o755); } catch {}
    } else if (platform === 'win32') {
      const content = renderWindowsDesktopLauncher({ nodePath, entryPath, cfgPath, vbsPath });
      atomicWriteFile(target, content, { platform });
    }
    atomicWriteFile(marker, `${new Date().toISOString()}\n`, { mode: 0o600, platform });
    return { created: true, path: target };
  } catch {
    return { created: false, path: null };
  }
}

function getUidString() {
  return typeof process.getuid === 'function' ? String(process.getuid()) : '';
}

export async function installAutoStart({
  token,
  apiUrl = DEFAULT_API_URL,
  machineName = '',
  pollMs = DEFAULT_POLL_MS,
  leaseTtlS = DEFAULT_LEASE_TTL_S,
  maxJobs = null,
  maxRenders = null,
  maxRamPct = null,
  bootstrap = true,
  autoUpdate = true,
  home = panfluenceHome(),
  configPath = null,
  homedir = os.homedir(),
  appData = process.env.APPDATA || '',
  xdgConfigHome = process.env.XDG_CONFIG_HOME || '',
  platform = process.platform,
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  stageApp = true,
  createDesktopLauncher = true,
  execFileFn = execFileAsync,
  spawnFn = spawn,
  uid = getUidString(),
} = {}) {
  const saved = saveWorkerConfig(
    { token, apiUrl, machineName, pollMs, leaseTtlS, maxJobs, maxRenders, maxRamPct, bootstrap, autoUpdate },
    { home, filePath: configPath, platform },
  );
  const logFile = workerLogPath(home);
  mkdirSync(home, { recursive: true });
  if (platform === 'win32') {
    // Stop any previously running Windows background instance cleanly BEFORE overwriting worker-app
    // so Windows file locks never block clean in-place upgrades (single-instance guarantee).
    await stopAutoStart({ home, homedir, platform, execFileFn, uid }).catch(() => {});
  }
  const resolvedEntry = stageApp && path.resolve(entryPath) === defaultEntryPath()
    ? stageWorkerApp({ home, entryPath })
    : entryPath;

  const rollbackScript = ensureRollbackScript({ home, platform });
  const extraArgs = buildExtraArgsFromConfig({
    ...saved.config,
    bootstrap,
    autoUpdate,
  });

  if (platform === 'darwin') {
    const shPath = runWorkerShPath(home);
    const shContent = renderRunWorkerSh({
      nodePath,
      entryPath: resolvedEntry,
      cfgPath: saved.path,
      home,
      rollbackScript,
      homedir,
      extraArgs,
    });
    atomicWriteFile(shPath, shContent, { mode: 0o700, platform });
    try { chmodSync(shPath, 0o700); } catch {}

    const plistFile = macPlistPath(homedir);
    mkdirSync(path.dirname(plistFile), { recursive: true });
    const xml = renderMacPlist({
      nodePath,
      entryPath: resolvedEntry,
      runWorkerSh: shPath,
      cfgPath: saved.path,
      logFile,
      homedir,
      extraArgs,
    });
    atomicWriteFile(plistFile, xml, { mode: 0o644, platform });

    const domain = uid ? `gui/${uid}` : null;
    // Unload any previous instance cleanly (modern bootout + legacy unload fallback).
    if (domain) {
      try {
        await execFileFn('launchctl', ['bootout', `${domain}/${LAUNCHD_LABEL}`], { timeout: 10_000 });
      } catch {
        // ignore if not loaded
      }
    }
    try {
      await execFileFn('launchctl', ['unload', '-w', plistFile], { timeout: 10_000 });
    } catch {
      // ignore
    }
    try { rmSync(heartbeatFilePath(home), { force: true }); } catch {}
    const startedAtMs = Date.now();

    let active = false;
    let warning = null;
    if (domain) {
      try {
        await execFileFn('launchctl', ['bootstrap', domain, plistFile], { timeout: 10_000 });
        active = true;
      } catch {
        // fall back to launchctl load -w
      }
    }
    if (!active) {
      try {
        await execFileFn('launchctl', ['load', '-w', plistFile], { timeout: 10_000 });
        active = true;
      } catch (err) {
        warning = `Plist written, but launchctl could not start it: ${err?.message || String(err)}`;
      }
    }

    const desktop = createDesktopLauncher
      ? maybeCreateDesktopLauncher({
          home,
          homedir,
          platform,
          nodePath,
          entryPath: resolvedEntry,
          cfgPath: saved.path,
          plistPath: plistFile,
          vbsPath: null,
        })
      : { created: false, path: null };

    return {
      ok: true,
      platform,
      method: 'launchd',
      installed: true,
      active,
      servicePath: plistFile,
      runnerPath: shPath,
      logPath: logFile,
      configPath: saved.path,
      desktopLauncherPath: desktop.path,
      desktopLauncherCreated: desktop.created,
      startedAtMs,
      warning,
    };
  }

  if (platform === 'win32') {
    try { rmSync(stopSentinelPath(home), { force: true }); } catch {}
    try { rmSync(heartbeatFilePath(home), { force: true }); } catch {}

    const cmdPath = runWorkerCmdPath(home);
    const vbsPath = path.join(home, 'panfluence-worker-launch.vbs');
    const taskVbsPath = windowsTaskVbsPath(home);
    const taskXmlPath = windowsTaskXmlPath(home);
    const stopFile = stopSentinelPath(home);
    atomicWriteFile(
      cmdPath,
      renderWindowsLauncherCmd({ nodePath, entryPath: resolvedEntry, cfgPath: saved.path, logFile, home, stopFile, rollbackScript, extraArgs }),
      { platform },
    );
    const taskXml = renderWindowsTaskXml({ vbsPath: taskVbsPath });
    atomicWriteFile(vbsPath, renderWindowsLauncherVbs({ cmdPath, wait: false }), { platform });
    atomicWriteFile(taskVbsPath, renderWindowsLauncherVbs({ cmdPath, wait: true }), { platform });
    writeUtf16LeBomAtomic(taskXmlPath, taskXml);

    let method = 'schtasks';
    let servicePath = vbsPath;
    let warning = null;
    let xmlRegistered = false;

    const safeVbsPath = escapeVbsString(vbsPath);
    const taskCmd = `wscript.exe //B //Nologo "${safeVbsPath}"`;
    try {
      await execFileFn(
        'schtasks.exe',
        ['/Create', '/F', '/TN', WINDOWS_TASK_NAME, '/XML', taskXmlPath],
        { timeout: 15_000, windowsHide: true },
      );
      xmlRegistered = true;
      atomicWriteFile(windowsTaskSyncStatePath(home), `${sha256Hex(taskXml)}\n`, { platform });
    } catch {
      try { rmSync(windowsTaskSyncStatePath(home), { force: true }); } catch {}
      try {
        await execFileFn(
          'schtasks.exe',
          ['/Create', '/F', '/SC', 'ONLOGON', '/TN', WINDOWS_TASK_NAME, '/TR', taskCmd],
          { timeout: 15_000, windowsHide: true },
        );
      } catch (err) {
        method = 'startup-folder';
        const startupVbs = windowsStartupVbsPath(appData, homedir);
        mkdirSync(path.dirname(startupVbs), { recursive: true });
        atomicWriteFile(startupVbs, renderWindowsLauncherVbs({ cmdPath, wait: false }), { platform });
        servicePath = startupVbs;
        warning = `schtasks unavailable (${err?.message || 'denied'}); installed user Startup folder launcher instead.`;
      }
    }

    // Immediately launch the background worker (prefer Task Scheduler /Run so IgnoreNew tracks the instance; zero visible CMD window).
    const startedAtMs = Date.now();
    let active = false;
    if (method === 'schtasks' && xmlRegistered) {
      try {
        await execFileFn(
          'schtasks.exe',
          ['/Run', '/TN', WINDOWS_TASK_NAME],
          { timeout: 10_000, windowsHide: true },
        );
        active = true;
      } catch {
        active = false;
      }
    }
    const launchDetached = (cmd, args, extraOpts = {}) => new Promise((resolve) => {
      try {
        const child = spawnFn(cmd, args, {
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
          ...extraOpts,
        });
        if (!child || typeof child.on !== 'function') {
          if (child && typeof child.unref === 'function') child.unref();
          resolve(true);
          return;
        }
        let settled = false;
        const done = (ok) => {
          if (settled) return;
          settled = true;
          if (ok && typeof child.unref === 'function') child.unref();
          resolve(ok);
        };
        child.once('error', () => done(false));
        child.once('spawn', () => done(true));
        setTimeout(() => done(Boolean(child.pid)), 250).unref?.();
      } catch {
        resolve(false);
      }
    });
    if (!active) {
      active = await launchDetached('wscript.exe', ['//B', '//Nologo', vbsPath]);
    }
    if (!active) {
      active = await launchDetached(nodePath, [resolvedEntry, '--foreground', '--config', saved.path, ...extraArgs], {
        env: { ...process.env, PANFLUENCE_BACKGROUND_SERVICE: '1' },
      });
      if (!active) {
        warning = warning || 'Installed auto-start, but immediate background launch could not start.';
      }
    }

    const desktop = createDesktopLauncher
      ? maybeCreateDesktopLauncher({
          home,
          homedir,
          platform,
          nodePath,
          entryPath: resolvedEntry,
          cfgPath: saved.path,
          plistPath: null,
          vbsPath,
        })
      : { created: false, path: null };

    return {
      ok: true,
      platform,
      method,
      installed: true,
      active,
      servicePath,
      runnerPath: cmdPath,
      logPath: logFile,
      taskName: method === 'schtasks' ? WINDOWS_TASK_NAME : undefined,
      configPath: saved.path,
      desktopLauncherPath: desktop.path,
      desktopLauncherCreated: desktop.created,
      startedAtMs,
      warning,
    };
  }

  // Linux (systemd --user with clean detached daemon fallback)
  const shPath = runWorkerShPath(home);
  const shContent = renderRunWorkerSh({
    nodePath,
    entryPath: resolvedEntry,
    cfgPath: saved.path,
    home,
    rollbackScript,
    homedir,
    extraArgs,
  });
  atomicWriteFile(shPath, shContent, { mode: 0o700, platform });
  try { chmodSync(shPath, 0o700); } catch {}

  const unitFile = linuxSystemdUnitPath(xdgConfigHome, homedir);
  mkdirSync(path.dirname(unitFile), { recursive: true });
  const unitBody = renderLinuxSystemdUnit({
    nodePath,
    entryPath: resolvedEntry,
    runWorkerSh: shPath,
    cfgPath: saved.path,
    logFile,
    extraArgs,
  });
  atomicWriteFile(unitFile, unitBody, { mode: 0o644, platform });

  stopPidDaemon(home);
  try { rmSync(heartbeatFilePath(home), { force: true }); } catch {}
  const startedAtMs = Date.now();
  let active = false;
  let method = 'systemd-user';
  let warning = null;
  let pid = null;
  try {
    await execFileFn('systemctl', ['--user', 'daemon-reload'], { timeout: 10_000 });
    await execFileFn('systemctl', ['--user', 'enable', LINUX_SERVICE_NAME], { timeout: 10_000 });
    await execFileFn('systemctl', ['--user', 'restart', LINUX_SERVICE_NAME], { timeout: 10_000 });
    active = true;
  } catch (err) {
    method = 'detached-daemon';
    try {
      pid = spawnDetachedLinuxDaemon({
        nodePath,
        entryPath: resolvedEntry,
        runWorkerSh: shPath,
        cfgPath: saved.path,
        extraArgs,
        home,
        logFile,
        spawnFn,
      });
      active = Boolean(pid);
    } catch (spawnErr) {
      method = 'systemd-user-file';
      warning = `systemd --user unavailable (${err?.message || 'not running'}) and detached start failed (${spawnErr?.message || 'error'}).`;
    }
  }
  return {
    ok: true,
    platform,
    method,
    installed: true,
    active,
    pid,
    servicePath: unitFile,
    runnerPath: shPath,
    logPath: logFile,
    configPath: saved.path,
    desktopLauncherPath: null,
    desktopLauncherCreated: false,
    startedAtMs,
    warning,
  };
}

export async function stopAutoStart({
  home = panfluenceHome(),
  homedir = os.homedir(),
  platform = process.platform,
  execFileFn = execFileAsync,
  uid = getUidString(),
} = {}) {
  let stopped = false;

  if (platform === 'darwin') {
    const plistFile = macPlistPath(homedir);
    const domain = uid ? `gui/${uid}` : null;
    if (domain) {
      try {
        await execFileFn('launchctl', ['bootout', `${domain}/${LAUNCHD_LABEL}`], { timeout: 10_000 });
        stopped = true;
      } catch {
        // fallback below
      }
    }
    if (!stopped) {
      try {
        await execFileFn('launchctl', ['unload', '-w', plistFile], { timeout: 10_000 });
        stopped = true;
      } catch {
        // not loaded
      }
    }
  } else if (platform === 'win32') {
    try {
      mkdirSync(home, { recursive: true });
      atomicWriteFile(stopSentinelPath(home), `${new Date().toISOString()}\n`, { platform });
    } catch {}
    try {
      await execFileFn('schtasks.exe', ['/End', '/TN', WINDOWS_TASK_NAME], {
        timeout: 10_000,
        windowsHide: true,
      });
      stopped = true;
    } catch {
      // ignore
    }
    const winPidFile = pidFilePath(home);
    if (existsSync(winPidFile)) {
      const pidVal = Number(readFileSync(winPidFile, 'utf8').trim());
      if (Number.isInteger(pidVal) && pidVal > 0) {
        try {
          await execFileFn('taskkill.exe', ['/F', '/T', '/PID', String(pidVal)], {
            timeout: 10_000,
            windowsHide: true,
          });
          stopped = true;
        } catch {
          if (stopPidDaemon(home)) stopped = true;
        }
      }
      try { rmSync(winPidFile, { force: true }); } catch {}
    }
  } else {
    try {
      await execFileFn('systemctl', ['--user', 'stop', LINUX_SERVICE_NAME], { timeout: 10_000 });
      stopped = true;
    } catch {
      // ignore
    }
    if (stopPidDaemon(home)) stopped = true;
  }

  return { ok: true, platform, stopped };
}

export async function restartAutoStart({
  home = panfluenceHome(),
  configPath = null,
  homedir = os.homedir(),
  appData = process.env.APPDATA || '',
  xdgConfigHome = process.env.XDG_CONFIG_HOME || '',
  platform = process.platform,
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  execFileFn = execFileAsync,
  spawnFn = spawn,
  uid = getUidString(),
} = {}) {
  const cfg = readWorkerConfig({ home, filePath: configPath });
  if (!cfg) {
    throw new Error('No saved worker configuration found. Run with --token=<TOKEN> first.');
  }
  await stopAutoStart({ home, homedir, platform, execFileFn, uid });
  return installAutoStart({
    token: cfg.token,
    apiUrl: cfg.apiUrl,
    machineName: cfg.machineName,
    pollMs: cfg.pollMs,
    leaseTtlS: cfg.leaseTtlS,
    maxJobs: cfg.maxJobs,
    maxRenders: cfg.maxRenders,
    maxRamPct: cfg.maxRamPct,
    bootstrap: cfg.bootstrap,
    autoUpdate: cfg.autoUpdate,
    home,
    configPath,
    homedir,
    appData,
    xdgConfigHome,
    platform,
    nodePath,
    entryPath,
    createDesktopLauncher: false,
    execFileFn,
    spawnFn,
    uid,
  });
}

export async function uninstallAutoStart({
  home = panfluenceHome(),
  configPath = null,
  homedir = os.homedir(),
  appData = process.env.APPDATA || '',
  xdgConfigHome = process.env.XDG_CONFIG_HOME || '',
  platform = process.platform,
  execFileFn = execFileAsync,
  keepConfig = false,
  uid = getUidString(),
} = {}) {
  const removed = [];

  if (platform === 'darwin') {
    const plistFile = macPlistPath(homedir);
    const domain = uid ? `gui/${uid}` : null;
    if (domain) {
      try {
        await execFileFn('launchctl', ['bootout', `${domain}/${LAUNCHD_LABEL}`], { timeout: 10_000 });
      } catch {}
    }
    try {
      await execFileFn('launchctl', ['unload', '-w', plistFile], { timeout: 10_000 });
    } catch {}
    for (const p of [plistFile, runWorkerShPath(home)]) {
      if (existsSync(p)) {
        rmSync(p, { force: true });
        removed.push(p);
      }
    }
  } else if (platform === 'win32') {
    await stopAutoStart({ home, homedir, platform, execFileFn, uid }).catch(() => {});
    try {
      await execFileFn('schtasks.exe', ['/Delete', '/F', '/TN', WINDOWS_TASK_NAME], {
        timeout: 15_000,
        windowsHide: true,
      });
      removed.push(`schtasks:${WINDOWS_TASK_NAME}`);
    } catch {}
    const candidates = [
      windowsStartupVbsPath(appData, homedir),
      runWorkerCmdPath(home),
      runWorkerCmdV2Path(home),
      stopSentinelPath(home),
      path.join(home, 'panfluence-worker-launch.cmd'),
      path.join(home, 'panfluence-worker-launch.vbs'),
      windowsTaskVbsPath(home),
      windowsTaskXmlPath(home),
      windowsTaskSyncStatePath(home),
    ];
    for (const p of candidates) {
      if (existsSync(p)) {
        rmSync(p, { force: true });
        removed.push(p);
      }
    }
  } else {
    const unitFile = linuxSystemdUnitPath(xdgConfigHome, homedir);
    try {
      await execFileFn('systemctl', ['--user', 'disable', '--now', LINUX_SERVICE_NAME], { timeout: 10_000 });
    } catch {}
    stopPidDaemon(home);
    for (const p of [unitFile, runWorkerShPath(home)]) {
      if (existsSync(p)) {
        rmSync(p, { force: true });
        removed.push(p);
      }
    }
    try {
      await execFileFn('systemctl', ['--user', 'daemon-reload'], { timeout: 10_000 });
    } catch {}
  }

  for (const extra of [heartbeatFilePath(home), pidFilePath(home), updateRollbackScriptPath(home), updateStatePath(home), lastBootMarkerPath(home)]) {
    if (existsSync(extra)) {
      rmSync(extra, { force: true });
    }
  }

  let configRemoved = false;
  if (!keepConfig) {
    const resolvedCfgPath = configPath ? path.resolve(configPath) : configFilePath(home);
    configRemoved = removeWorkerConfig({ home, filePath: configPath });
    if (configRemoved) removed.push(resolvedCfgPath);
  }

  return {
    ok: true,
    platform,
    removed,
    configRemoved,
  };
}

export async function getAutoStartStatus({
  home = panfluenceHome(),
  configPath = null,
  homedir = os.homedir(),
  appData = process.env.APPDATA || '',
  xdgConfigHome = process.env.XDG_CONFIG_HOME || '',
  platform = process.platform,
  execFileFn = execFileAsync,
} = {}) {
  const cfgPath = configPath ? path.resolve(configPath) : configFilePath(home);
  const cfg = readWorkerConfig({ home, filePath: configPath });
  const resumableJobs = listResumableJobIds(jobsDir(home));
  const lastHeartbeat = readHeartbeatState({ home });
  const desktopPath = desktopLauncherPath({ homedir, platform });

  let installed = false;
  let active = false;
  let method = 'none';
  let servicePath = null;

  if (platform === 'darwin') {
    servicePath = macPlistPath(homedir);
    installed = existsSync(servicePath);
    if (installed) {
      method = 'launchd';
      try {
        const res = await execFileFn('launchctl', ['list', LAUNCHD_LABEL], { timeout: 5_000 });
        const out = String(res?.stdout || '').trim();
        // Real macOS `launchctl list <label>` outputs `"PID" = <n>;` ONLY when running;
        // when stopped/exited (e.g. `- 0 com.panfluence.worker`), it exits 0 without a PID entry.
        active = out === '' || /"PID"\s*=\s*\d+/i.test(out);
      } catch {
        active = false;
      }
    }
  } else if (platform === 'win32') {
    const startupVbs = windowsStartupVbsPath(appData, homedir);
    const hbFresh = Boolean(lastHeartbeat?.ok && lastHeartbeat?.at && (Date.now() - Date.parse(lastHeartbeat.at) < 120_000));
    const livePid = Boolean(readRunningPid(home));
    try {
      await execFileFn('schtasks.exe', ['/Query', '/TN', WINDOWS_TASK_NAME], {
        timeout: 5_000,
        windowsHide: true,
      });
      installed = true;
      active = livePid || hbFresh;
      method = 'schtasks';
      servicePath = path.join(home, 'panfluence-worker-launch.vbs');
    } catch {
      if (existsSync(startupVbs)) {
        installed = true;
        active = livePid || hbFresh;
        method = 'startup-folder';
        servicePath = startupVbs;
      }
    }
  } else {
    servicePath = linuxSystemdUnitPath(xdgConfigHome, homedir);
    installed = existsSync(servicePath);
    if (installed) {
      method = 'systemd-user';
      try {
        const { stdout } = await execFileFn('systemctl', ['--user', 'is-active', LINUX_SERVICE_NAME], { timeout: 5_000 });
        active = String(stdout || '').trim() === 'active';
      } catch {
        active = false;
      }
    }
    if (!active) {
      const pid = readRunningPid(home);
      if (pid) {
        active = true;
        installed = true;
        method = 'detached-daemon';
      }
    }
  }

  const maxConcurrentRenders = computeMaxConcurrentRenders({ override: cfg?.maxRenders ?? null });
  const maxConcurrentJobs = computeMaxConcurrentJobs({
    override: cfg?.maxJobs ?? null,
    minJobs: maxConcurrentRenders,
  });
  const parallelJobs = formatConcurrencySummary({
    maxConcurrentJobs,
    maxConcurrentRenders,
    maxRamPct: cfg?.maxRamPct ?? null,
  });

  return {
    platform,
    installed,
    active,
    method,
    servicePath,
    logPath: workerLogPath(home),
    desktopLauncherPath: desktopPath,
    desktopLauncherExists: Boolean(desktopPath && existsSync(desktopPath)),
    configExists: Boolean(cfg),
    configPath: cfgPath,
    apiUrl: cfg?.apiUrl || null,
    machineName: cfg?.machineName || null,
    tokenRedacted: cfg ? redactToken(cfg.token) : null,
    maxConcurrentJobs,
    maxConcurrentRenders,
    parallelJobs,
    lastHeartbeat,
    resumableJobs,
  };
}

function readTextIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Zero-touch startup self-healer for ALREADY-INSTALLED background services.
 * Safely upgrades stale macOS LaunchAgent plists, Linux systemd units (+ daemon-reload),
 * Windows run-worker.cmd / Task Scheduler XML, and POSIX run-worker.sh IN PLACE without
 * killing or interrupting the currently running worker process.
 */
export async function reconcileAutoStartService({
  home = panfluenceHome(),
  configPath = null,
  homedir = os.homedir(),
  appData = process.env.APPDATA || '',
  xdgConfigHome = process.env.XDG_CONFIG_HOME || '',
  platform = process.platform,
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  backgroundService = process.env.PANFLUENCE_BACKGROUND_SERVICE === '1',
  env = process.env,
  winUserId = resolveWindowsUserId({ env }),
  execFileFn = execFileAsync,
  log = () => {},
} = {}) {
  const cfgPath = configPath ? path.resolve(configPath) : configFilePath(home);
  const cfg = readWorkerConfig({ home, filePath: cfgPath });
  if (!cfg) {
    return { reconciled: false, reason: 'no_config', changed: [] };
  }

  const staged = isRunningFromStagedApp({ home, entryPath });
  if (!backgroundService && !staged) {
    return { reconciled: false, reason: 'not_background_service', changed: [] };
  }

  const logFile = workerLogPath(home);
  const extraArgs = buildExtraArgsFromConfig(cfg);
  const changed = [];

  if (platform === 'darwin') {
    const plistFile = macPlistPath(homedir);
    const shPath = runWorkerShPath(home);
    if (!backgroundService && !existsSync(plistFile)) {
      return { reconciled: false, reason: 'not_installed', changed: [] };
    }
    const rollbackScript = ensureRollbackScript({ home, platform });
    const expectedSh = renderRunWorkerSh({
      nodePath,
      entryPath,
      cfgPath,
      home,
      rollbackScript,
      homedir,
      extraArgs,
    });
    if (readTextIfExists(shPath) !== expectedSh) {
      mkdirSync(path.dirname(shPath), { recursive: true });
      atomicWriteFile(shPath, expectedSh, { mode: 0o700, platform });
      try { chmodSync(shPath, 0o700); } catch {}
      changed.push(path.basename(shPath));
    }

    const expectedPlist = renderMacPlist({
      nodePath,
      entryPath,
      runWorkerSh: shPath,
      cfgPath,
      logFile,
      homedir,
      extraArgs,
    });
    if (readTextIfExists(plistFile) !== expectedPlist) {
      mkdirSync(path.dirname(plistFile), { recursive: true });
      atomicWriteFile(plistFile, expectedPlist, { mode: 0o644, platform });
      changed.push(path.basename(plistFile));
    }

    if (changed.length > 0) {
      log(`Self-healed macOS LaunchAgent (${changed.join(', ')}) to KeepAlive=true / ProcessType=Standard.`);
    }
    return { reconciled: changed.length > 0, platform, changed };
  }

  if (platform === 'win32') {
    const legacyCmdPath = runWorkerCmdPath(home);
    const v2CmdPath = runWorkerCmdV2Path(home);
    const vbsPath = path.join(home, 'panfluence-worker-launch.vbs');
    const taskVbsPath = windowsTaskVbsPath(home);
    const taskXmlPath = windowsTaskXmlPath(home);
    const syncStatePath = windowsTaskSyncStatePath(home);
    const startupVbs = windowsStartupVbsPath(appData, homedir);
    const hasExistingInstall = existsSync(legacyCmdPath) || existsSync(v2CmdPath) || existsSync(startupVbs) || existsSync(vbsPath);
    if (!backgroundService && !hasExistingInstall) {
      return { reconciled: false, reason: 'not_installed', changed: [] };
    }
    const rollbackScript = ensureRollbackScript({ home, platform });
    const stopFile = stopSentinelPath(home);

    // Windows cmd.exe re-opens its active .cmd file by path and seeks to its saved byte offset when node exits.
    // NEVER overwrite a currently executing .cmd file in place! When upgrading from legacy run-worker.cmd,
    // write the hardened runner to run-worker-v2.cmd and point VBS/Task Scheduler to v2 so the active cmd.exe finishes cleanly.
    const activeRunnerRaw = String(env?.PANFLUENCE_WIN_RUNNER || '').trim();
    const normWin = (p) => path.resolve(p).toLowerCase();
    const isRunningV2 = Boolean(activeRunnerRaw) && normWin(activeRunnerRaw) === normWin(v2CmdPath);
    const expectedCmd = renderWindowsLauncherCmd({
      nodePath,
      entryPath,
      cfgPath,
      logFile,
      home,
      stopFile,
      rollbackScript,
      extraArgs,
    });
    const legacyMatches = readTextIfExists(legacyCmdPath) === expectedCmd;
    let vbsTargetCmd = legacyCmdPath;
    if (isRunningV2) {
      // Already executing run-worker-v2.cmd; never mutate the active batch file in place.
      vbsTargetCmd = v2CmdPath;
    } else if (!legacyMatches) {
      // Upgrading from stale run-worker.cmd: write hardened runner to run-worker-v2.cmd without touching run-worker.cmd.
      if (readTextIfExists(v2CmdPath) !== expectedCmd) {
        mkdirSync(path.dirname(v2CmdPath), { recursive: true });
        atomicWriteFile(v2CmdPath, expectedCmd, { platform });
        changed.push(path.basename(v2CmdPath));
      }
      vbsTargetCmd = v2CmdPath;
    }

    const expectedLaunchVbs = renderWindowsLauncherVbs({ cmdPath: vbsTargetCmd, wait: false });
    if (readTextIfExists(vbsPath) !== expectedLaunchVbs) {
      atomicWriteFile(vbsPath, expectedLaunchVbs, { platform });
      changed.push(path.basename(vbsPath));
    }

    const expectedTaskVbs = renderWindowsLauncherVbs({ cmdPath: vbsTargetCmd, wait: true });
    let taskDefChanged = false;
    if (readTextIfExists(taskVbsPath) !== expectedTaskVbs) {
      atomicWriteFile(taskVbsPath, expectedTaskVbs, { platform });
      changed.push(path.basename(taskVbsPath));
      taskDefChanged = true;
    }

    const expectedTaskXml = renderWindowsTaskXml({ vbsPath: taskVbsPath, userId: winUserId });
    const expectedXmlSha = sha256Hex(expectedTaskXml);
    if (readUtf16LeIfExists(taskXmlPath) !== expectedTaskXml) {
      writeUtf16LeBomAtomic(taskXmlPath, expectedTaskXml);
      changed.push(path.basename(taskXmlPath));
      taskDefChanged = true;
    }

    if (existsSync(startupVbs) && readTextIfExists(startupVbs) !== expectedLaunchVbs) {
      atomicWriteFile(startupVbs, expectedLaunchVbs, { platform });
      changed.push(path.basename(startupVbs));
    }

    const syncedSha = readTextIfExists(syncStatePath)?.trim() || '';
    const needsTaskSync = taskDefChanged || syncedSha !== expectedXmlSha;
    let taskUpdated = false;
    if (needsTaskSync) {
      let hasScheduledTask = false;
      try {
        await execFileFn('schtasks.exe', ['/Query', '/TN', WINDOWS_TASK_NAME], {
          timeout: 10_000,
          windowsHide: true,
        });
        hasScheduledTask = true;
      } catch {
        hasScheduledTask = false;
      }
      if (hasScheduledTask || !existsSync(startupVbs)) {
        try {
          await execFileFn(
            'schtasks.exe',
            ['/Create', '/F', '/TN', WINDOWS_TASK_NAME, '/XML', taskXmlPath],
            { timeout: 15_000, windowsHide: true },
          );
          taskUpdated = true;
          atomicWriteFile(syncStatePath, `${expectedXmlSha}\n`, { platform });
          changed.push(`schtasks:${WINDOWS_TASK_NAME}`);
        } catch {
          // non-fatal: leave syncStatePath unwritten so next startup retries cleanly
        }
      }
    }

    if (changed.length > 0) {
      log(`Self-healed Windows background service (${changed.join(', ')}) for continuous recovery.`);
    }
    return { reconciled: changed.length > 0, platform, changed, taskUpdated };
  }

  // Linux (systemd --user and/or detached-daemon)
  const unitFile = linuxSystemdUnitPath(xdgConfigHome, homedir);
  const shPath = runWorkerShPath(home);
  if (!backgroundService && !existsSync(unitFile)) {
    return { reconciled: false, reason: 'not_installed', changed: [] };
  }
  const rollbackScript = ensureRollbackScript({ home, platform });
  const expectedSh = renderRunWorkerSh({
    nodePath,
    entryPath,
    cfgPath,
    home,
    rollbackScript,
    homedir,
    extraArgs,
  });
  if (readTextIfExists(shPath) !== expectedSh) {
    mkdirSync(path.dirname(shPath), { recursive: true });
    atomicWriteFile(shPath, expectedSh, { mode: 0o700, platform });
    try { chmodSync(shPath, 0o700); } catch {}
    changed.push(path.basename(shPath));
  }

  let daemonReloaded = false;
  if (existsSync(unitFile) || backgroundService) {
    const expectedUnit = renderLinuxSystemdUnit({
      nodePath,
      entryPath,
      runWorkerSh: shPath,
      cfgPath,
      logFile,
      extraArgs,
    });
    if (readTextIfExists(unitFile) !== expectedUnit) {
      mkdirSync(path.dirname(unitFile), { recursive: true });
      atomicWriteFile(unitFile, expectedUnit, { mode: 0o644, platform });
      changed.push(path.basename(unitFile));
      try {
        await execFileFn('systemctl', ['--user', 'daemon-reload'], { timeout: 10_000 });
        daemonReloaded = true;
      } catch {
        // non-fatal (e.g. headless container without systemd --user)
      }
    }
  }

  if (changed.length > 0) {
    log(`Self-healed Linux background service (${changed.join(', ')}) to Restart=always / StartLimitIntervalSec=0.`);
  }
  return { reconciled: changed.length > 0, platform, changed, daemonReloaded };
}

function isPidAlive(pid, killFn = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists (owned by another session/elevation)
    return err?.code === 'EPERM';
  }
}

/**
 * Single-instance guard for background workers (prevents duplicate concurrent workers when a
 * periodic OS watchdog like Windows Task Scheduler PT5M fires while a worker is already alive):
 * 1. Cross-platform PID + freshness check (catches legacy v1.1.20 instances while avoiding reboot PID-reuse false positives).
 * 2. Windows kernel-enforced named pipe (\\.\pipe\panfluence-worker-<hash>), automatically released by the OS on exit/crash.
 */
export async function acquireSingleInstanceLock({
  home = panfluenceHome(),
  platform = process.platform,
  currentPid = process.pid,
  env = process.env,
  heartbeatMaxAgeMs = 120_000,
  pidBootGraceMs = 60_000,
  nowFn = Date.now,
  killFn = process.kill,
  createServerFn = net.createServer,
} = {}) {
  const supRaw = String(env?.PANFLUENCE_SUPERVISOR_PID ?? '').trim();
  const supervisorPid = /^\d+$/.test(supRaw) ? Number(supRaw) : null;
  let existingPid = null;

  const pidPath = pidFilePath(home);
  if (existsSync(pidPath)) {
    try {
      const parsedPid = Number(readFileSync(pidPath, 'utf8').trim());
      if (
        Number.isInteger(parsedPid)
        && parsedPid > 0
        && parsedPid !== currentPid
        && parsedPid !== supervisorPid
        && isPidAlive(parsedPid, killFn)
      ) {
        const now = nowFn();
        const hb = readHeartbeatState({ home });
        const hbAt = hb?.at ? Date.parse(hb.at) : NaN;
        const hbFresh = Number.isFinite(hbAt) && (now - hbAt) >= -5_000 && (now - hbAt) <= heartbeatMaxAgeMs;
        let pidFileFresh = false;
        try {
          const st = statSync(pidPath);
          pidFileFresh = (now - st.mtimeMs) >= -5_000 && (now - st.mtimeMs) <= pidBootGraceMs;
        } catch {}
        if (hbFresh || pidFileFresh) {
          return {
            acquired: false,
            existingPid: parsedPid,
            reason: 'pid_active',
            release: () => {},
          };
        }
        existingPid = parsedPid;
      }
    } catch {
      // non-fatal
    }
  }

  if (platform === 'win32') {
    const pipePath = windowsInstancePipePath(home);
    return await new Promise((resolve) => {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };
      try {
        const server = createServerFn();
        server.unref?.();
        server.once('error', (err) => {
          try { server.close(); } catch {}
          if (err?.code === 'EADDRINUSE' || err?.code === 'EACCES') {
            done({
              acquired: false,
              existingPid,
              reason: 'pipe_in_use',
              release: () => {},
            });
          } else {
            // Fail-open on exotic sandbox pipe errors so we never strand a legitimate worker
            done({ acquired: true, existingPid: null, reason: 'pipe_error_failopen', release: () => {} });
          }
        });
        server.once('listening', () => {
          done({
            acquired: true,
            existingPid: null,
            reason: 'pipe_acquired',
            release: () => {
              try { server.close(); } catch {}
            },
          });
        });
        server.listen({ path: pipePath, exclusive: true });
      } catch {
        done({ acquired: true, existingPid: null, reason: 'pipe_throw_failopen', release: () => {} });
      }
    });
  }

  return { acquired: true, existingPid: null, reason: 'pid_clear', release: () => {} };
}
