// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import {
  MAX_CONCURRENT_JOBS,
  MAX_CONCURRENT_RENDERS,
  MAX_RAM_PCT,
  MIN_CONCURRENT_JOBS,
  MIN_CONCURRENT_RENDERS,
  MIN_RAM_PCT,
} from './resources.mjs';

export const WORKER_VERSION = '1.1.19';
export const DEFAULT_API_URL = 'https://panfluence.com';
export const DEFAULT_POLL_MS = 5000;
export const DEFAULT_MAX_BACKOFF_MS = 60000;
export const DEFAULT_LEASE_TTL_S = 180;

export function redactToken(token) {
  if (typeof token !== 'string' || !token) return '<none>';
  if (token.length <= 14) return `${token.slice(0, 4)}***`;
  return `${token.slice(0, 13)}...${token.slice(-4)}`;
}

export function usageText() {
  return [
    `panfluence-worker v${WORKER_VERSION} — Cross-platform local worker (macOS / Windows / Linux)`,
    '',
    'Usage:',
    '  npx -y github:Niknesen/panfluence-worker --token=<TOKEN> [options]',
    '  npx -y github:Niknesen/panfluence-worker --status',
    '  npx -y github:Niknesen/panfluence-worker --restart',
    '  npx -y github:Niknesen/panfluence-worker --stop',
    '  npx -y github:Niknesen/panfluence-worker --uninstall',
    '',
    'By default, running with --token saves your config securely (0600), installs a quiet',
    'background service (survives closing Terminal & reboots), creates a 1-click Desktop',
    'launcher, and confirms your computer is online.',
    '',
    'Options:',
    '  --token=<TOKEN>       Workspace-scoped worker token (or env PANFLUENCE_WORKER_TOKEN)',
    `  --api=<URL>           Panfluence API base URL (default: ${DEFAULT_API_URL}, or env PANFLUENCE_API_URL)`,
    '  --name=<NAME>         Optional display name for this machine (saved in ~/.panfluence/config.json)',
    '  --config=<PATH>       Path to saved config.json (default: ~/.panfluence/config.json)',
    '  --foreground          Run directly in the current terminal (used by the background service / debugging)',
    '  --install             Explicitly install/reinstall the auto-start background service (same as default)',
    '  --status              Show background service status, last heartbeat, and local resumable checkpoints',
    '  --stop                Stop the background worker service',
    '  --restart             Restart the background worker service',
    '  --uninstall           Stop & remove OS auto-start service, wrapper scripts, and saved worker config',
    `  --max-jobs=<N>        Override parallel claimed/authoring jobs (${MIN_CONCURRENT_JOBS}-${MAX_CONCURRENT_JOBS}, or env PANFLUENCE_MAX_JOBS)`,
    `  --max-renders=<N>     Override Stage 4 Chromium+FFmpeg render semaphore cap (${MIN_CONCURRENT_RENDERS}-${MAX_CONCURRENT_RENDERS}, or env PANFLUENCE_MAX_RENDERS)`,
    `  --max-ram-pct=<PCT>   Override RAM safety ceiling percentage (${MIN_RAM_PCT}-${MAX_RAM_PCT}, or env PANFLUENCE_MAX_RAM_PCT)`,
    `  --poll-ms=<MS>        Idle poll interval in milliseconds (default: ${DEFAULT_POLL_MS})`,
    `  --lease-ttl=<SEC>     Requested job lease TTL in seconds (default: ${DEFAULT_LEASE_TTL_S})`,
    '  --once                Run at most one claim/execute cycle in foreground and exit',
    '  --no-bootstrap        Skip auto-installing ffmpeg-static / playwright / kokoro-js into ~/.panfluence',
    '  --no-auto-update      Disable automatic idle self-updates (or env PANFLUENCE_AUTO_UPDATE=0)',
    '  --dry-run             Run local authoring/render in deterministic dry-run mode (for testing)',
    '  --help, -h            Show this help message',
    '  --version, -v         Print version',
  ].join('\n');
}

export function parseArgs(argv = process.argv.slice(2), env = process.env, { config = null } = {}) {
  const saved = config && typeof config === 'object' ? config : {};
  const rawEnvMaxJobs = env.PANFLUENCE_MAX_JOBS !== undefined ? String(env.PANFLUENCE_MAX_JOBS).trim() : '';
  const envMaxJobs = rawEnvMaxJobs !== '' ? Number(rawEnvMaxJobs) : null;
  const savedMaxJobs = saved.maxJobs !== undefined && saved.maxJobs !== null
    ? Number(saved.maxJobs)
    : null;
  const rawEnvMaxRenders = env.PANFLUENCE_MAX_RENDERS !== undefined ? String(env.PANFLUENCE_MAX_RENDERS).trim() : '';
  const envMaxRenders = rawEnvMaxRenders !== '' ? Number(rawEnvMaxRenders) : null;
  const savedMaxRenders = saved.maxRenders !== undefined && saved.maxRenders !== null
    ? Number(saved.maxRenders)
    : null;
  const rawEnvMaxRamPct = env.PANFLUENCE_MAX_RAM_PCT !== undefined ? String(env.PANFLUENCE_MAX_RAM_PCT).trim() : '';
  const envMaxRamPct = rawEnvMaxRamPct !== '' ? Number(rawEnvMaxRamPct) : null;
  const savedMaxRamPct = saved.maxRamPct !== undefined && saved.maxRamPct !== null
    ? Number(saved.maxRamPct)
    : null;

  const opts = {
    token: (env.PANFLUENCE_WORKER_TOKEN || saved.token || '').trim(),
    apiUrl: (env.PANFLUENCE_API_URL || saved.apiUrl || DEFAULT_API_URL).trim(),
    machineName: String(env.PANFLUENCE_MACHINE_NAME || saved.machineName || '').trim(),
    configPath: null,
    pollMs: Number.isFinite(Number(saved.pollMs)) ? Number(saved.pollMs) : DEFAULT_POLL_MS,
    maxBackoffMs: DEFAULT_MAX_BACKOFF_MS,
    leaseTtlS: Number.isFinite(Number(saved.leaseTtlS)) ? Number(saved.leaseTtlS) : DEFAULT_LEASE_TTL_S,
    maxJobs: envMaxJobs !== null ? envMaxJobs : (Number.isInteger(savedMaxJobs) ? savedMaxJobs : null),
    maxRenders: envMaxRenders !== null ? envMaxRenders : (Number.isInteger(savedMaxRenders) ? savedMaxRenders : null),
    maxRamPct: envMaxRamPct !== null ? envMaxRamPct : (Number.isInteger(savedMaxRamPct) ? savedMaxRamPct : null),
    once: false,
    bootstrap: saved.bootstrap !== false,
    autoUpdate: !['0', 'false', 'off', 'no'].includes(String(env.PANFLUENCE_AUTO_UPDATE ?? '').trim().toLowerCase()) && saved.autoUpdate !== false,
    dryRun: false,
    foreground: false,
    install: false,
    uninstall: false,
    status: false,
    stop: false,
    restart: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? '');
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--version' || arg === '-v') {
      opts.version = true;
    } else if (arg === '--once') {
      opts.once = true;
    } else if (arg === '--no-bootstrap') {
      opts.bootstrap = false;
    } else if (arg === '--no-auto-update') {
      opts.autoUpdate = false;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--foreground') {
      opts.foreground = true;
    } else if (arg === '--install') {
      opts.install = true;
    } else if (arg === '--uninstall') {
      opts.uninstall = true;
    } else if (arg === '--status') {
      opts.status = true;
    } else if (arg === '--stop') {
      opts.stop = true;
    } else if (arg === '--restart') {
      opts.restart = true;
    } else if (arg === '--token' && i + 1 < argv.length) {
      opts.token = String(argv[++i]).trim();
    } else if (arg.startsWith('--token=')) {
      opts.token = arg.slice('--token='.length).trim();
    } else if (arg === '--api' && i + 1 < argv.length) {
      opts.apiUrl = String(argv[++i]).trim();
    } else if (arg.startsWith('--api=')) {
      opts.apiUrl = arg.slice('--api='.length).trim();
    } else if ((arg === '--name' || arg === '--machine-name') && i + 1 < argv.length) {
      opts.machineName = String(argv[++i]).trim();
    } else if (arg.startsWith('--name=')) {
      opts.machineName = arg.slice('--name='.length).trim();
    } else if (arg.startsWith('--machine-name=')) {
      opts.machineName = arg.slice('--machine-name='.length).trim();
    } else if (arg === '--config' && i + 1 < argv.length) {
      opts.configPath = String(argv[++i]).trim();
    } else if (arg.startsWith('--config=')) {
      opts.configPath = arg.slice('--config='.length).trim();
    } else if (arg === '--max-jobs' && i + 1 < argv.length) {
      const rawVal = String(argv[++i] ?? '').trim();
      opts.maxJobs = rawVal === '' ? NaN : Number(rawVal);
    } else if (arg.startsWith('--max-jobs=')) {
      const rawVal = arg.slice('--max-jobs='.length).trim();
      opts.maxJobs = rawVal === '' ? NaN : Number(rawVal);
    } else if (arg === '--max-renders' && i + 1 < argv.length) {
      const rawVal = String(argv[++i] ?? '').trim();
      opts.maxRenders = rawVal === '' ? NaN : Number(rawVal);
    } else if (arg.startsWith('--max-renders=')) {
      const rawVal = arg.slice('--max-renders='.length).trim();
      opts.maxRenders = rawVal === '' ? NaN : Number(rawVal);
    } else if (arg === '--max-ram-pct' && i + 1 < argv.length) {
      const rawVal = String(argv[++i] ?? '').trim();
      opts.maxRamPct = rawVal === '' ? NaN : Number(rawVal);
    } else if (arg.startsWith('--max-ram-pct=')) {
      const rawVal = arg.slice('--max-ram-pct='.length).trim();
      opts.maxRamPct = rawVal === '' ? NaN : Number(rawVal);
    } else if (arg === '--poll-ms' && i + 1 < argv.length) {
      opts.pollMs = Number(argv[++i]);
    } else if (arg.startsWith('--poll-ms=')) {
      opts.pollMs = Number(arg.slice('--poll-ms='.length));
    } else if (arg === '--lease-ttl' && i + 1 < argv.length) {
      opts.leaseTtlS = Number(argv[++i]);
    } else if (arg.startsWith('--lease-ttl=')) {
      opts.leaseTtlS = Number(arg.slice('--lease-ttl='.length));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  const actionCount =
    Number(opts.install)
    + Number(opts.uninstall)
    + Number(opts.status)
    + Number(opts.stop)
    + Number(opts.restart)
    + Number(opts.foreground);
  if (actionCount > 1) {
    throw new Error('Specify at most one of --foreground, --install, --uninstall, --status, --stop, or --restart');
  }

  if (opts.maxJobs !== null) {
    if (!Number.isInteger(opts.maxJobs) || opts.maxJobs < MIN_CONCURRENT_JOBS || opts.maxJobs > MAX_CONCURRENT_JOBS) {
      throw new Error(`--max-jobs must be an integer between ${MIN_CONCURRENT_JOBS} and ${MAX_CONCURRENT_JOBS}`);
    }
  }
  if (opts.maxRenders !== null) {
    if (!Number.isInteger(opts.maxRenders) || opts.maxRenders < MIN_CONCURRENT_RENDERS || opts.maxRenders > MAX_CONCURRENT_RENDERS) {
      throw new Error(`--max-renders must be an integer between ${MIN_CONCURRENT_RENDERS} and ${MAX_CONCURRENT_RENDERS}`);
    }
  }
  if (opts.maxRamPct !== null) {
    if (!Number.isInteger(opts.maxRamPct) || opts.maxRamPct < MIN_RAM_PCT || opts.maxRamPct > MAX_RAM_PCT) {
      throw new Error(`--max-ram-pct must be an integer between ${MIN_RAM_PCT} and ${MAX_RAM_PCT}`);
    }
  }

  const needsToken = !opts.help && !opts.version && !opts.uninstall && !opts.status && !opts.stop && !opts.restart;
  if (needsToken) {
    if (!opts.token) {
      throw new Error('Missing required --token=<TOKEN> (or PANFLUENCE_WORKER_TOKEN)');
    }
    let parsed;
    try {
      parsed = new URL(opts.apiUrl);
    } catch {
      throw new Error(`Invalid --api URL: ${opts.apiUrl}`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`Unsupported --api protocol: ${parsed.protocol}`);
    }
    opts.apiUrl = opts.apiUrl.replace(/\/+$/, '');
    if (!Number.isFinite(opts.pollMs) || opts.pollMs < 200) {
      throw new Error('--poll-ms must be a number >= 200');
    }
    if (!Number.isFinite(opts.leaseTtlS) || opts.leaseTtlS < 30 || opts.leaseTtlS > 900) {
      throw new Error('--lease-ttl must be between 30 and 900 seconds');
    }
  }
  return opts;
}
