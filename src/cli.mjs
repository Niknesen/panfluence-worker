export const WORKER_VERSION = '0.2.0';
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
    '  npx -y github:Niknesen/panfluence-worker --install --token=<TOKEN> [--api=<URL>] [--name=<MACHINE>]',
    '  npx -y github:Niknesen/panfluence-worker --status',
    '  npx -y github:Niknesen/panfluence-worker --uninstall',
    '',
    'Options:',
    '  --token=<TOKEN>       Workspace-scoped worker token (or env PANFLUENCE_WORKER_TOKEN)',
    `  --api=<URL>           Panfluence API base URL (default: ${DEFAULT_API_URL}, or env PANFLUENCE_API_URL)`,
    '  --name=<NAME>         Optional display name for this machine (saved in ~/.panfluence/config.json)',
    '  --config=<PATH>       Path to saved config.json (default: ~/.panfluence/config.json)',
    '  --install             Save config (0600) and install zero-privilege auto-start on boot/logon',
    '  --uninstall           Remove OS auto-start service and saved worker config',
    '  --status              Show auto-start status, saved config, and local resumable checkpoints',
    `  --poll-ms=<MS>        Idle poll interval in milliseconds (default: ${DEFAULT_POLL_MS})`,
    `  --lease-ttl=<SEC>     Requested job lease TTL in seconds (default: ${DEFAULT_LEASE_TTL_S})`,
    '  --once                Run at most one claim/execute cycle and exit',
    '  --no-bootstrap        Skip auto-installing ffmpeg-static / playwright / kokoro-js into ~/.panfluence',
    '  --dry-run             Run local authoring/render in deterministic dry-run mode (for testing)',
    '  --help, -h            Show this help message',
    '  --version, -v         Print version',
  ].join('\n');
}

export function parseArgs(argv = process.argv.slice(2), env = process.env, { config = null } = {}) {
  const saved = config && typeof config === 'object' ? config : {};
  const opts = {
    token: (env.PANFLUENCE_WORKER_TOKEN || saved.token || '').trim(),
    apiUrl: (env.PANFLUENCE_API_URL || saved.apiUrl || DEFAULT_API_URL).trim(),
    machineName: String(env.PANFLUENCE_MACHINE_NAME || saved.machineName || '').trim(),
    configPath: null,
    pollMs: Number.isFinite(Number(saved.pollMs)) ? Number(saved.pollMs) : DEFAULT_POLL_MS,
    maxBackoffMs: DEFAULT_MAX_BACKOFF_MS,
    leaseTtlS: Number.isFinite(Number(saved.leaseTtlS)) ? Number(saved.leaseTtlS) : DEFAULT_LEASE_TTL_S,
    once: false,
    bootstrap: saved.bootstrap !== false,
    dryRun: false,
    install: false,
    uninstall: false,
    status: false,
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
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--install') {
      opts.install = true;
    } else if (arg === '--uninstall') {
      opts.uninstall = true;
    } else if (arg === '--status') {
      opts.status = true;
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

  const actionCount = Number(opts.install) + Number(opts.uninstall) + Number(opts.status);
  if (actionCount > 1) {
    throw new Error('Specify at most one of --install, --uninstall, or --status');
  }

  if (!opts.help && !opts.version && !opts.uninstall && !opts.status) {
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
