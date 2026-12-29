import { execFile as execFileCb, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

export async function detectCommand(name, {
  platform = process.platform,
  execFileFn = execFileAsync,
  timeoutMs = 5000,
} = {}) {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    return null;
  }
  const isWin = platform === 'win32';
  const locator = isWin ? 'where.exe' : 'which';
  try {
    const { stdout } = await execFileFn(locator, [name], { timeout: timeoutMs, windowsHide: true });
    const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return null;
    return isWin ? selectWindowsCandidate(lines) : lines[0];
  } catch {
    return null;
  }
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
  const child = spawn(spec.command, spec.args, {
    cwd: options.cwd,
    env: options.env || process.env,
    stdio: options.stdio || ['ignore', 'pipe', 'pipe'],
    windowsHide: spec.windowsHide,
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
  timeoutMs = 5000,
} = {}) {
  if (!commandPath) return '';
  try {
    const spec = buildSpawnSpec(commandPath, ['--version'], { platform });
    const { stdout, stderr } = await execFileFn(spec.command, spec.args, {
      timeout: timeoutMs,
      windowsHide: spec.windowsHide,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    const first = String(stdout || stderr || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
    return first.slice(0, 80);
  } catch {
    return '';
  }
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

export async function collectHostInfo({
  home = panfluenceHome(),
  platform = process.platform,
  arch = process.arch,
  hostnameFn = os.hostname,
  cpusFn = os.cpus,
  totalmemFn = os.totalmem,
  execFileFn = execFileAsync,
} = {}) {
  const [claudePath, codexPath, gpuInfo] = await Promise.all([
    detectCommand('claude', { platform, execFileFn }),
    detectCommand('codex', { platform, execFileFn }),
    detectGpu({ platform, cpusFn, execFileFn }),
  ]);
  const [claudeVersion, codexVersion] = await Promise.all([
    probeCommandVersion(claudePath, { platform, execFileFn }),
    probeCommandVersion(codexPath, { platform, execFileFn }),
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
    claude_path: claudePath,
    codex_path: codexPath,
    claude_version: claudeVersion,
    codex_version: codexVersion,
    worker_version: WORKER_VERSION,
  };
}

export class WorkerInterruptedError extends Error {
  constructor(message = 'Worker interrupted before job completion') {
    super(message);
    this.name = 'WorkerInterruptedError';
    this.interrupted = true;
  }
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
  try { child.kill('SIGTERM'); } catch {}
  if (graceMs > 0) {
    const t = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, graceMs);
    if (typeof t.unref === 'function') t.unref();
  }
}
