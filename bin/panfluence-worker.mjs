#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  acquireSingleInstanceLock,
  ALREADY_RUNNING_EXIT_CODE,
  defaultEntryPath,
  getAutoStartStatus,
  installAutoStart,
  readWorkerConfig,
  reconcileAutoStartService,
  restartAutoStart,
  stopAutoStart,
  uninstallAutoStart,
  waitForBackgroundHeartbeat,
} from '../src/autostart.mjs';
import { ensureRuntime } from '../src/bootstrap.mjs';
import { parseArgs, redactToken, usageText, WORKER_VERSION } from '../src/cli.mjs';
import { LocalWorkerClient } from '../src/client.mjs';
import { getAiAuthHealthSnapshot } from '../src/director.mjs';
import { collectHostInfo, ensureInteractiveAiAuth, panfluenceHome } from '../src/platform.mjs';
import {
  computeFfmpegThreads,
  computeMaxConcurrentJobs,
  computeMaxConcurrentRenders,
  DEFAULT_FIRST_RENDER_RAM_RATIO,
  DEFAULT_MAX_RAM_USAGE_RATIO,
  formatConcurrencySummary,
} from '../src/resources.mjs';
import { runWithBootstrapHeartbeat, WorkerRunner } from '../src/runner.mjs';
import { AUTO_UPDATE_EXIT_CODE, ensureRollbackScript } from '../src/updater.mjs';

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

  // Verify token & connectivity immediately before interactive AI login or installing auto-start so a typo fails fast.
  const hostInfo = await collectHostInfo({ home, probeAuth: true });
  if (opts.machineName) {
    hostInfo.hostname = opts.machineName.slice(0, 120);
  }
  const maxConcurrentRenders = computeMaxConcurrentRenders({
    totalMemBytes: os.totalmem(),
    cpuCount: os.cpus().length,
    override: opts.maxRenders,
  });
  const maxConcurrentJobs = computeMaxConcurrentJobs({
    totalMemBytes: os.totalmem(),
    cpuCount: os.cpus().length,
    override: opts.maxJobs,
    minJobs: maxConcurrentRenders,
  });

  const buildSetupHeartbeat = () => ({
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
    max_concurrent_jobs: maxConcurrentJobs,
    max_concurrent_renders: maxConcurrentRenders,
    background_service: true,
    ...getAiAuthHealthSnapshot({ hostInfo }),
  });

  const client = new LocalWorkerClient({ apiUrl: opts.apiUrl, token: opts.token });
  try {
    await client.heartbeat(buildSetupHeartbeat(), { retry: false });
  } catch (err) {
    process.stderr.write(`[panfluence-worker] Could not connect to Panfluence: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const aiAuthResult = await ensureInteractiveAiAuth({ hostInfo, log });
  if (aiAuthResult.attempted) {
    await client.heartbeat(buildSetupHeartbeat(), { retry: false }).catch(() => {});
  }

  const res = await installAutoStart({
    token: opts.token,
    apiUrl: opts.apiUrl,
    machineName: opts.machineName || os.hostname(),
    pollMs: opts.pollMs,
    leaseTtlS: opts.leaseTtlS,
    maxJobs: opts.maxJobs,
    maxRenders: opts.maxRenders,
    maxRamPct: opts.maxRamPct,
    bootstrap: opts.bootstrap,
    autoUpdate: opts.autoUpdate,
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
    `  Parallel jobs:    ${formatConcurrencySummary({ maxConcurrentJobs, maxConcurrentRenders, maxRamPct: opts.maxRamPct })}`,
    `  Local AI:         ${hostInfo.has_claude ? (hostInfo.claude_auth_issue ? 'Claude Code (sign-in needed — run: claude auth login)' : 'Claude Code (ready)') : (hostInfo.has_codex ? (hostInfo.codex_auth_issue ? 'Codex CLI (sign-in needed — run: codex login)' : 'Codex CLI (ready)') : 'not detected (install Claude Code and run: claude auth login)')}`,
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
    try {
      const homeDir = panfluenceHome();
      const hi = await collectHostInfo({ home: homeDir, probeAuth: false });
      const threeCand = path.join(homeDir, 'runtime', 'node_modules', 'three', 'package.json');
      st.capabilities = {
        has_blender: Boolean(hi?.has_blender || hi?.blender_path),
        blender_path: hi?.blender_path || null,
        has_three: existsSync(threeCand),
        has_python3: Boolean(hi?.has_python3 || hi?.python3_path),
        python3_path: hi?.python3_path || null,
        has_pillow: Boolean(hi?.has_pillow),
        has_rembg: Boolean(hi?.has_rembg),
      };
    } catch {}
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
  const backgroundService = process.env.PANFLUENCE_BACKGROUND_SERVICE === '1';
  let instanceLock = { acquired: true, release: () => {} };
  if (backgroundService && !opts.once && !opts.dryRun) {
    instanceLock = await acquireSingleInstanceLock({ home });
    if (!instanceLock.acquired) {
      // Ensure any legacy v1.1.20 update-rollback.mjs on disk is upgraded to exempt RC=76
      // before this duplicate exits during an unverified auto-update boot window.
      try { ensureRollbackScript({ home }); } catch {}
      log(`Another panfluence-worker instance is already active (${instanceLock.existingPid ? `pid=${instanceLock.existingPid}` : instanceLock.reason}); exiting cleanly.`);
      process.exitCode = ALREADY_RUNNING_EXIT_CODE;
      return;
    }
  }
  try {
  log(`Starting v${WORKER_VERSION} in foreground (token=${redactToken(opts.token)}, api=${opts.apiUrl})`);
  if (!opts.once && !opts.dryRun) {
    try {
      await reconcileAutoStartService({
        home,
        configPath: explicitCfgPath || null,
        backgroundService,
        entryPath: defaultEntryPath(),
        log,
      });
    } catch (err) {
      log(`Autostart service reconcile warning (non-fatal): ${err?.message || String(err)}`);
    }
  }
  const hostInfo = await collectHostInfo({ home, probeAuth: true });
  if (opts.machineName) {
    hostInfo.hostname = opts.machineName.slice(0, 120);
  }
  const maxConcurrentRenders = computeMaxConcurrentRenders({
    totalMemBytes: os.totalmem(),
    cpuCount: os.cpus().length,
    override: opts.maxRenders,
  });
  const maxConcurrentJobs = computeMaxConcurrentJobs({
    totalMemBytes: os.totalmem(),
    cpuCount: os.cpus().length,
    override: opts.maxJobs,
    minJobs: maxConcurrentRenders,
  });
  const ffmpegThreads = computeFfmpegThreads(hostInfo.cpu_count || os.cpus().length);
  const maxRamUsageRatio = opts.maxRamPct !== null ? (opts.maxRamPct / 100) : DEFAULT_MAX_RAM_USAGE_RATIO;
  const firstRenderRamUsageRatio = opts.maxRamPct !== null ? (opts.maxRamPct / 100) : DEFAULT_FIRST_RENDER_RAM_RATIO;

  const client = new LocalWorkerClient({ apiUrl: opts.apiUrl, token: opts.token });
  // Keep Panfluence UI showing Online while first-time runtime bootstrap (kokoro-js / Playwright / Chromium) runs.
  const runtime = await runWithBootstrapHeartbeat({
    client,
    hostInfo,
    leaseTtlS: opts.leaseTtlS,
    maxConcurrentJobs,
    maxConcurrentRenders,
    backgroundService,
    home,
    log,
    task: () => ensureRuntime({ autoInstall: opts.bootstrap, log }),
  });

  log(
    `Machine: ${hostInfo.hostname} (${hostInfo.os_platform}/${hostInfo.arch}, ${hostInfo.cpu_count} CPU, ${hostInfo.ram_gb} GB RAM`
    + (hostInfo.gpu_info ? `, GPU: ${hostInfo.gpu_info}` : '')
    + `, ffmpegThreads=${ffmpegThreads}, ramGuard=${opts.maxRamPct !== null ? `${opts.maxRamPct}%` : '92%/80%'})`,
  );
  log(`Parallel jobs: ${formatConcurrencySummary({ maxConcurrentJobs, maxConcurrentRenders, maxRamPct: opts.maxRamPct })}`);
  log(
    `Local tools: claude=${hostInfo.has_claude ? (hostInfo.claude_version || 'found') : 'missing'}, `
    + `codex=${hostInfo.has_codex ? (hostInfo.codex_version || 'found') : 'missing'}, `
    + `ffmpeg=${runtime.ffmpegPath ? 'ready' : 'missing'}, `
    + `voice=${runtime.kokoroRef ? 'kokoro-82m+edge-tts' : 'edge-tts'}`,
  );
  if (!hostInfo.has_claude && !hostInfo.has_codex) {
    log('Notice: Neither `claude` nor `codex` CLI was found on PATH. Install Claude Code or Codex CLI locally for full AI authoring.');
  } else {
    if (hostInfo.claude_auth_issue) {
      log('Notice: Claude login expired on your computer — run `claude auth login` to restore Claude authoring.');
    }
    if (hostInfo.codex_auth_issue) {
      log('Notice: Codex login expired on your computer — run `codex login` to restore Codex authoring.');
    }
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
    maxConcurrentJobs,
    maxConcurrentRenders,
    maxRamUsageRatio,
    firstRenderRamUsageRatio,
    ffmpegThreads,
    backgroundService,
    autoUpdate: opts.autoUpdate,
    entryPath: defaultEntryPath(),
    home,
    log,
  });

  const onSig = (sig) => runner.stop(sig);
  process.on('SIGINT', () => onSig('SIGINT'));
  process.on('SIGTERM', () => onSig('SIGTERM'));

  try {
    await runner.run();
    if (runner.updateRestartRequested || runner.restartRequested) {
      process.exitCode = AUTO_UPDATE_EXIT_CODE;
    } else if (backgroundService && !opts.once && !runner.receivedStopSignal) {
      log('Worker loop exited unexpectedly without stop signal — exiting non-zero for supervisor recovery.');
      process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(`[panfluence-worker] Fatal: ${err.message}\n`);
    process.exitCode = 1;
  }
  } finally {
    try { instanceLock.release(); } catch {}
  }
}

main().catch((err) => {
  process.stderr.write(`[panfluence-worker] Error: ${err?.message || String(err)}\n`);
  process.exitCode = 1;
});
