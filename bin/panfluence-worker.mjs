#!/usr/bin/env node
import os from 'node:os';
import {
  getAutoStartStatus,
  installAutoStart,
  readWorkerConfig,
  restartAutoStart,
  stopAutoStart,
  uninstallAutoStart,
  waitForBackgroundHeartbeat,
} from '../src/autostart.mjs';
import { ensureRuntime } from '../src/bootstrap.mjs';
import { parseArgs, redactToken, usageText, WORKER_VERSION } from '../src/cli.mjs';
import { LocalWorkerClient } from '../src/client.mjs';
import { collectHostInfo, panfluenceHome } from '../src/platform.mjs';
import {
  computeFfmpegThreads,
  computeMaxConcurrentRenders,
  DEFAULT_FIRST_RENDER_RAM_RATIO,
  DEFAULT_MAX_RAM_USAGE_RATIO,
} from '../src/resources.mjs';
import { runWithBootstrapHeartbeat, WorkerRunner } from '../src/runner.mjs';

function log(msg) {
  const ts = new Date().toISOString();
  process.stdout.write(`[${ts}] [panfluence-worker] ${msg}\n`);
}

function findConfigPathArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] ?? '');
    if (a === '--config' && i + 1 < argv.length) return String(argv[i + 1]).trim();
    if (a.startsWith('--config=')) return a.slice('--config='.length).trim();
  }
  return null;
}

async function runBackgroundSetup(opts, explicitCfgPath) {
  const home = panfluenceHome();
  log(`Setting up Panfluence Worker v${WORKER_VERSION} in background mode (token=${redactToken(opts.token)}, api=${opts.apiUrl})...`);

  // Verify token & connectivity immediately before installing auto-start so a typo fails fast.
  const hostInfo = await collectHostInfo({ home });
  if (opts.machineName) {
    hostInfo.hostname = opts.machineName.slice(0, 120);
  }
  const maxConcurrentRenders = computeMaxConcurrentRenders({
    totalMemBytes: os.totalmem(),
    cpuCount: os.cpus().length,
    override: opts.maxRenders,
  });

  const client = new LocalWorkerClient({ apiUrl: opts.apiUrl, token: opts.token });
  try {
    await client.heartbeat({
      machine_id: hostInfo.machine_id,
      hostname: hostInfo.hostname,
      os_platform: hostInfo.os_platform,
      arch: hostInfo.arch,
      cpu_count: hostInfo.cpu_count,
      ram_gb: hostInfo.ram_gb,
      gpu_info: hostInfo.gpu_info,
      has_claude: hostInfo.has_claude,
      has_codex: hostInfo.has_codex,
      claude_version: hostInfo.claude_version,
      codex_version: hostInfo.codex_version,
      worker_version: hostInfo.worker_version,
      active_job_id: null,
      lease_token: null,
      lease_ttl_s: opts.leaseTtlS,
      max_concurrent_renders: maxConcurrentRenders,
      background_service: true,
    }, { retry: false });
  } catch (err) {
    process.stderr.write(`[panfluence-worker] Could not connect to Panfluence: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const res = await installAutoStart({
    token: opts.token,
    apiUrl: opts.apiUrl,
    machineName: opts.machineName || os.hostname(),
    pollMs: opts.pollMs,
    leaseTtlS: opts.leaseTtlS,
    maxRenders: opts.maxRenders,
    maxRamPct: opts.maxRamPct,
    bootstrap: opts.bootstrap,
    home,
    configPath: explicitCfgPath || null,
  });

  if (res.warning) {
    log(`Note: ${res.warning}`);
  }

  // Wait up to 8s to confirm the newly launched background service checked in cleanly (strictly after stop+start).
  const hb = res.active
    ? await waitForBackgroundHeartbeat({ home, sinceMs: res.startedAtMs || Date.now(), timeoutMs: 8_000 })
    : null;

  const summary = [
    '',
    'Your computer is now connected and running quietly in the background! You can safely close this Terminal window — Panfluence will stay online even after you restart your computer.',
    '',
    `  Machine:          ${hostInfo.hostname} (${hostInfo.os_platform}/${hostInfo.arch}, ${hostInfo.ram_gb} GB RAM)`,
    `  Render cap:       ${maxConcurrentRenders} simultaneous render${maxConcurrentRenders === 1 ? '' : 's'} (${opts.maxRamPct ? `${opts.maxRamPct}%` : '92%/80%'} RAM safety guard active)`,
    `  Background mode:  ${res.method}${hb ? ' (verified live heartbeat)' : (res.active ? ' (starting up)' : ' (installed)')}`,
    `  Logs:             ${res.logPath}`,
    ...(res.desktopLauncherPath ? [`  1-Click Launcher: ${res.desktopLauncherPath}`] : []),
    '',
    'Useful commands:',
    '  npx -y github:Niknesen/panfluence-worker --status',
    '  npx -y github:Niknesen/panfluence-worker --restart',
    '  npx -y github:Niknesen/panfluence-worker --stop',
    '  npx -y github:Niknesen/panfluence-worker --uninstall',
    '',
  ].join('\n');
  process.stdout.write(summary);
}

async function main() {
  const argv = process.argv.slice(2);
  const explicitCfgPath = findConfigPathArg(argv);
  const savedConfig = readWorkerConfig({ filePath: explicitCfgPath || null });

  let opts;
  try {
    opts = parseArgs(argv, process.env, { config: savedConfig });
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n\n${usageText()}\n`);
    process.exitCode = 2;
    return;
  }

  if (opts.help) {
    process.stdout.write(`${usageText()}\n`);
    return;
  }
  if (opts.version) {
    process.stdout.write(`${WORKER_VERSION}\n`);
    return;
  }

  if (opts.uninstall) {
    const res = await uninstallAutoStart({ configPath: explicitCfgPath || null });
    log(`Uninstalled auto-start (${res.platform}): removed=${res.removed.length} item(s), configRemoved=${res.configRemoved}`);
    return;
  }

  if (opts.stop) {
    const res = await stopAutoStart();
    log(`Stopped background worker (${res.platform}, stopped=${res.stopped}).`);
    return;
  }

  if (opts.restart) {
    const res = await restartAutoStart({ configPath: explicitCfgPath || null });
    const hb = res.active
      ? await waitForBackgroundHeartbeat({ sinceMs: res.startedAtMs || Date.now(), timeoutMs: 8_000 })
      : null;
    log(`Restarted background worker (${res.platform}/${res.method}, active=${res.active}, heartbeat=${Boolean(hb)}).`);
    return;
  }

  if (opts.status) {
    const st = await getAutoStartStatus({ configPath: explicitCfgPath || null });
    process.stdout.write(`${JSON.stringify(st, null, 2)}\n`);
    return;
  }

  // Default behavior (and --install): set up quiet auto-start background service + 1-click Desktop launcher!
  // Use --foreground (used by launchd/systemd/Windows wrapper), --once, or --dry-run to run directly in this terminal.
  const runInBackgroundSetup = opts.install || (!opts.foreground && !opts.once && !opts.dryRun);
  if (runInBackgroundSetup) {
    await runBackgroundSetup(opts, explicitCfgPath);
    return;
  }

  const home = panfluenceHome();
  log(`Starting v${WORKER_VERSION} in foreground (token=${redactToken(opts.token)}, api=${opts.apiUrl})`);
  const hostInfo = await collectHostInfo({ home });
  if (opts.machineName) {
    hostInfo.hostname = opts.machineName.slice(0, 120);
  }
  const maxConcurrentRenders = computeMaxConcurrentRenders({
    totalMemBytes: os.totalmem(),
    cpuCount: os.cpus().length,
    override: opts.maxRenders,
  });
  const ffmpegThreads = computeFfmpegThreads(hostInfo.cpu_count || os.cpus().length);
  const backgroundService = process.env.PANFLUENCE_BACKGROUND_SERVICE === '1';
  const maxRamUsageRatio = opts.maxRamPct !== null ? (opts.maxRamPct / 100) : DEFAULT_MAX_RAM_USAGE_RATIO;
  const firstRenderRamUsageRatio = opts.maxRamPct !== null ? (opts.maxRamPct / 100) : DEFAULT_FIRST_RENDER_RAM_RATIO;

  const client = new LocalWorkerClient({ apiUrl: opts.apiUrl, token: opts.token });
  // Keep Panfluence UI showing Online while first-time runtime bootstrap (kokoro-js / Playwright / Chromium) runs.
  const runtime = await runWithBootstrapHeartbeat({
    client,
    hostInfo,
    leaseTtlS: opts.leaseTtlS,
    maxConcurrentRenders,
    backgroundService,
    home,
    log,
    task: () => ensureRuntime({ autoInstall: opts.bootstrap, log }),
  });

  log(
    `Machine: ${hostInfo.hostname} (${hostInfo.os_platform}/${hostInfo.arch}, ${hostInfo.cpu_count} CPU, ${hostInfo.ram_gb} GB RAM`
    + (hostInfo.gpu_info ? `, GPU: ${hostInfo.gpu_info}` : '')
    + `, maxRenders=${maxConcurrentRenders}, ffmpegThreads=${ffmpegThreads}, ramGuard=${opts.maxRamPct !== null ? `${opts.maxRamPct}%` : '92%/80%'})`,
  );
  log(
    `Local tools: claude=${hostInfo.has_claude ? (hostInfo.claude_version || 'found') : 'missing'}, `
    + `codex=${hostInfo.has_codex ? (hostInfo.codex_version || 'found') : 'missing'}, `
    + `ffmpeg=${runtime.ffmpegPath ? 'ready' : 'missing'}, `
    + `voice=${runtime.kokoroRef ? 'kokoro-82m+edge-tts' : 'edge-tts'}`,
  );
  if (!hostInfo.has_claude && !hostInfo.has_codex) {
    log('Notice: Neither `claude` nor `codex` CLI was found on PATH. Install Claude Code or Codex CLI locally for full AI authoring.');
  }

  const runner = new WorkerRunner({
    client,
    runtime,
    hostInfo,
    pollMs: opts.pollMs,
    maxBackoffMs: opts.maxBackoffMs,
    leaseTtlS: opts.leaseTtlS,
    once: opts.once,
    dryRun: opts.dryRun,
    maxConcurrentRenders,
    maxRamUsageRatio,
    firstRenderRamUsageRatio,
    ffmpegThreads,
    backgroundService,
    home,
    log,
  });

  const onSig = (sig) => runner.stop(sig);
  process.on('SIGINT', () => onSig('SIGINT'));
  process.on('SIGTERM', () => onSig('SIGTERM'));

  try {
    await runner.run();
  } catch (err) {
    process.stderr.write(`[panfluence-worker] Fatal: ${err.message}\n`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  process.stderr.write(`[panfluence-worker] Error: ${err?.message || String(err)}\n`);
  process.exitCode = 1;
});
