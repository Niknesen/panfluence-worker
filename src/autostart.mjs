import { execFile as execFileCb } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { atomicWriteFile, listResumableJobIds } from './checkpoint.mjs';
import { DEFAULT_API_URL, DEFAULT_LEASE_TTL_S, DEFAULT_POLL_MS, redactToken } from './cli.mjs';
import { jobsDir, panfluenceHome } from './platform.mjs';

const execFileAsync = promisify(execFileCb);

export const CONFIG_VERSION = 1;
export const LAUNCHD_LABEL = 'com.panfluence.worker';
export const WINDOWS_TASK_NAME = 'PanfluenceWorker';
export const LINUX_SERVICE_NAME = 'panfluence-worker.service';

export function configFilePath(home = panfluenceHome()) {
  return path.join(home, 'config.json');
}

export function defaultEntryPath() {
  return path.resolve(fileURLToPath(new URL('../bin/panfluence-worker.mjs', import.meta.url)));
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
  return String(value).replace(/"/g, '""');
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

export function readWorkerConfig({ home = panfluenceHome(), filePath = null } = {}) {
  const target = filePath ? path.resolve(filePath) : configFilePath(home);
  if (!existsSync(target)) return null;
  try {
    const raw = JSON.parse(readFileSync(target, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.token !== 'string' || !raw.token.trim()) return null;
    return {
      version: raw.version || CONFIG_VERSION,
      apiUrl: String(raw.apiUrl || DEFAULT_API_URL).trim().replace(/\/+$/, ''),
      token: raw.token.trim(),
      machineName: typeof raw.machineName === 'string' ? raw.machineName.trim() : '',
      pollMs: Number.isFinite(Number(raw.pollMs)) ? Number(raw.pollMs) : DEFAULT_POLL_MS,
      leaseTtlS: Number.isFinite(Number(raw.leaseTtlS)) ? Number(raw.leaseTtlS) : DEFAULT_LEASE_TTL_S,
      bootstrap: raw.bootstrap !== false,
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
    bootstrap = true,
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
  const payload = {
    version: CONFIG_VERSION,
    apiUrl: cleanApi,
    token: cleanToken,
    machineName: String(machineName || '').trim().slice(0, 120),
    pollMs: Number.isFinite(Number(pollMs)) ? Number(pollMs) : DEFAULT_POLL_MS,
    leaseTtlS: Number.isFinite(Number(leaseTtlS)) ? Number(leaseTtlS) : DEFAULT_LEASE_TTL_S,
    bootstrap: Boolean(bootstrap),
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
 * Render macOS LaunchAgent plist XML.
 * SECURITY: Never embeds raw worker token in ProgramArguments (reads ~/.panfluence/config.json at runtime).
 */
export function renderMacPlist({
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  cfgPath,
  logsDir,
  homedir = os.homedir(),
  extraArgs = [],
}) {
  assertNoControlChars(nodePath, 'nodePath');
  assertNoControlChars(entryPath, 'entryPath');
  assertNoControlChars(cfgPath, 'cfgPath');
  assertNoControlChars(logsDir, 'logsDir');
  const args = [nodePath, entryPath, '--config', cfgPath, ...extraArgs];
  for (const a of args) assertNoControlChars(a, 'plist argument');
  const argLines = args.map((a) => `    <string>${escapeXml(a)}</string>`).join('\n');
  const stdoutLog = path.join(logsDir, 'worker.stdout.log');
  const stderrLog = path.join(logsDir, 'worker.stderr.log');
  const pathCandidates = [
    path.dirname(nodePath),
    homedir ? path.join(homedir, '.local', 'bin') : null,
    homedir ? path.join(homedir, '.npm-global', 'bin') : null,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter((p) => p && !/[\r\n\0:]/.test(p));
  const macPath = [...new Set(pathCandidates)].join(':');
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
    '  <string>Background</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(stdoutLog)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(stderrLog)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${escapeXml(macPath)}</string>`,
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function renderWindowsLauncherCmd({
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  cfgPath,
  logFile,
  extraArgs = [],
}) {
  const args = [entryPath, '--config', cfgPath, ...extraArgs]
    .map((a) => `"${escapeCmdBatch(a)}"`)
    .join(' ');
  const nodeEsc = escapeCmdBatch(nodePath);
  const logEsc = escapeCmdBatch(logFile);
  return [
    '@echo off',
    'setlocal',
    ':loop',
    `"${nodeEsc}" ${args} >> "${logEsc}" 2>&1`,
    'if %ERRORLEVEL% EQU 0 goto :eof',
    'timeout /t 10 /nobreak >nul',
    'goto :loop',
    '',
  ].join('\r\n');
}

export function renderWindowsLauncherVbs({ cmdPath }) {
  const escaped = escapeVbsString(cmdPath);
  return [
    'Set sh = CreateObject("WScript.Shell")',
    `sh.Run """${escaped}""", 0, False`,
    '',
  ].join('\r\n');
}

export function renderLinuxSystemdUnit({
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  cfgPath,
  logsDir,
  extraArgs = [],
}) {
  const execParts = [nodePath, entryPath, '--config', cfgPath, ...extraArgs].map(quoteSystemdArg).join(' ');
  const stdoutLog = escapeSystemdSpecifiers(path.join(logsDir, 'worker.stdout.log'));
  const stderrLog = escapeSystemdSpecifiers(path.join(logsDir, 'worker.stderr.log'));
  return [
    '[Unit]',
    'Description=Panfluence Local Worker',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execParts}`,
    'Restart=always',
    'RestartSec=10',
    `StandardOutput=append:${stdoutLog}`,
    `StandardError=append:${stderrLog}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export async function installAutoStart({
  token,
  apiUrl = DEFAULT_API_URL,
  machineName = '',
  pollMs = DEFAULT_POLL_MS,
  leaseTtlS = DEFAULT_LEASE_TTL_S,
  bootstrap = true,
  home = panfluenceHome(),
  configPath = null,
  homedir = os.homedir(),
  appData = process.env.APPDATA || '',
  xdgConfigHome = process.env.XDG_CONFIG_HOME || '',
  platform = process.platform,
  nodePath = process.execPath,
  entryPath = defaultEntryPath(),
  execFileFn = execFileAsync,
} = {}) {
  const saved = saveWorkerConfig(
    { token, apiUrl, machineName, pollMs, leaseTtlS, bootstrap },
    { home, filePath: configPath, platform },
  );
  const logsDir = path.join(home, 'logs');
  mkdirSync(logsDir, { recursive: true });
  const extraArgs = bootstrap === false ? ['--no-bootstrap'] : [];

  if (platform === 'darwin') {
    const plistFile = macPlistPath(homedir);
    mkdirSync(path.dirname(plistFile), { recursive: true });
    const xml = renderMacPlist({ nodePath, entryPath, cfgPath: saved.path, logsDir, homedir, extraArgs });
    atomicWriteFile(plistFile, xml, { mode: 0o644, platform });

    // Best-effort unload prior agent, then load user-level LaunchAgent (zero sudo).
    try {
      await execFileFn('launchctl', ['unload', '-w', plistFile], { timeout: 10_000 });
    } catch {
      // ignore if not previously loaded
    }
    let active = false;
    let warning = null;
    try {
      await execFileFn('launchctl', ['load', '-w', plistFile], { timeout: 10_000 });
      active = true;
    } catch (err) {
      warning = `Plist written, but launchctl load reported: ${err?.message || String(err)}`;
    }
    return {
      ok: true,
      platform,
      method: 'launchd',
      installed: true,
      active,
      servicePath: plistFile,
      configPath: saved.path,
      warning,
    };
  }

  if (platform === 'win32') {
    const cmdPath = path.join(home, 'panfluence-worker-launch.cmd');
    const vbsPath = path.join(home, 'panfluence-worker-launch.vbs');
    const logFile = path.join(logsDir, 'worker.log');
    atomicWriteFile(
      cmdPath,
      renderWindowsLauncherCmd({ nodePath, entryPath, cfgPath: saved.path, logFile, extraArgs }),
      { platform },
    );
    atomicWriteFile(vbsPath, renderWindowsLauncherVbs({ cmdPath }), { platform });

    const taskCmd = `wscript.exe //B //Nologo "${vbsPath}"`;
    try {
      await execFileFn(
        'schtasks.exe',
        ['/Create', '/F', '/SC', 'ONLOGON', '/TN', WINDOWS_TASK_NAME, '/TR', taskCmd],
        { timeout: 15_000, windowsHide: true },
      );
      return {
        ok: true,
        platform,
        method: 'schtasks',
        installed: true,
        active: true,
        servicePath: vbsPath,
        taskName: WINDOWS_TASK_NAME,
        configPath: saved.path,
        warning: null,
      };
    } catch (err) {
      // Fallback: zero-privilege user Startup folder VBS launcher (works even when schtasks is restricted)
      const startupVbs = windowsStartupVbsPath(appData, homedir);
      mkdirSync(path.dirname(startupVbs), { recursive: true });
      atomicWriteFile(startupVbs, renderWindowsLauncherVbs({ cmdPath }), { platform });
      return {
        ok: true,
        platform,
        method: 'startup-folder',
        installed: true,
        active: true,
        servicePath: startupVbs,
        configPath: saved.path,
        warning: `schtasks unavailable (${err?.message || 'denied'}); installed user Startup folder launcher instead.`,
      };
    }
  }

  // Linux (systemd --user with clean fallback)
  const unitFile = linuxSystemdUnitPath(xdgConfigHome, homedir);
  mkdirSync(path.dirname(unitFile), { recursive: true });
  const unitBody = renderLinuxSystemdUnit({ nodePath, entryPath, cfgPath: saved.path, logsDir, extraArgs });
  atomicWriteFile(unitFile, unitBody, { mode: 0o644, platform });

  let active = false;
  let method = 'systemd-user';
  let warning = null;
  try {
    await execFileFn('systemctl', ['--user', 'daemon-reload'], { timeout: 10_000 });
    await execFileFn('systemctl', ['--user', 'enable', '--now', LINUX_SERVICE_NAME], { timeout: 10_000 });
    active = true;
  } catch (err) {
    method = 'systemd-user-file';
    warning = `systemd --user unavailable (${err?.message || 'not running'}); unit written to ${unitFile}.`;
  }
  return {
    ok: true,
    platform,
    method,
    installed: true,
    active,
    servicePath: unitFile,
    configPath: saved.path,
    warning,
  };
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
} = {}) {
  const removed = [];

  if (platform === 'darwin') {
    const plistFile = macPlistPath(homedir);
    try {
      await execFileFn('launchctl', ['unload', '-w', plistFile], { timeout: 10_000 });
    } catch {
      // ignore if not loaded
    }
    if (existsSync(plistFile)) {
      rmSync(plistFile, { force: true });
      removed.push(plistFile);
    }
  } else if (platform === 'win32') {
    try {
      await execFileFn('schtasks.exe', ['/Delete', '/F', '/TN', WINDOWS_TASK_NAME], {
        timeout: 15_000,
        windowsHide: true,
      });
      removed.push(`schtasks:${WINDOWS_TASK_NAME}`);
    } catch {
      // ignore if task did not exist
    }
    const candidates = [
      windowsStartupVbsPath(appData, homedir),
      path.join(home, 'panfluence-worker-launch.cmd'),
      path.join(home, 'panfluence-worker-launch.vbs'),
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
    } catch {
      // ignore if systemd --user unavailable or not enabled
    }
    if (existsSync(unitFile)) {
      rmSync(unitFile, { force: true });
      removed.push(unitFile);
    }
    try {
      await execFileFn('systemctl', ['--user', 'daemon-reload'], { timeout: 10_000 });
    } catch {
      // ignore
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
        await execFileFn('launchctl', ['list', LAUNCHD_LABEL], { timeout: 5_000 });
        active = true;
      } catch {
        active = false;
      }
    }
  } else if (platform === 'win32') {
    const startupVbs = windowsStartupVbsPath(appData, homedir);
    try {
      await execFileFn('schtasks.exe', ['/Query', '/TN', WINDOWS_TASK_NAME], {
        timeout: 5_000,
        windowsHide: true,
      });
      installed = true;
      active = true;
      method = 'schtasks';
      servicePath = path.join(home, 'panfluence-worker-launch.vbs');
    } catch {
      if (existsSync(startupVbs)) {
        installed = true;
        active = true;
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
  }

  return {
    platform,
    installed,
    active,
    method,
    servicePath,
    configExists: Boolean(cfg),
    configPath: cfgPath,
    apiUrl: cfg?.apiUrl || null,
    machineName: cfg?.machineName || null,
    tokenRedacted: cfg ? redactToken(cfg.token) : null,
    resumableJobs,
  };
}
