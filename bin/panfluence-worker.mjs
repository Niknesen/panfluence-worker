#!/usr/bin/env node
import os from 'node:os';
import {
  getAutoStartStatus,
  installAutoStart,
  readWorkerConfig,
  uninstallAutoStart,
} from '../src/autostart.mjs';
import { ensureRuntime } from '../src/bootstrap.mjs';
import { parseArgs, redactToken, usageText, WORKER_VERSION } from '../src/cli.mjs';
import { LocalWorkerClient } from '../src/client.mjs';
import { collectHostInfo } from '../src/platform.mjs';
import { WorkerRunner } from '../src/runner.mjs';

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

  if (opts.install) {
    const res = await installAutoStart({
      token: opts.token,
      apiUrl: opts.apiUrl,
      machineName: opts.machineName || os.hostname(),
      pollMs: opts.pollMs,
      leaseTtlS: opts.leaseTtlS,
      bootstrap: opts.bootstrap,
      configPath: explicitCfgPath || null,
    });
    log(`Installed auto-start (${res.platform}/${res.method}): service=${res.servicePath}, config=${res.configPath}, active=${res.active}`);
    if (res.warning) {
      log(`Note: ${res.warning}`);
    }
    return;
  }

  if (opts.uninstall) {
    const res = await uninstallAutoStart({ configPath: explicitCfgPath || null });
    log(`Uninstalled auto-start (${res.platform}): removed=${res.removed.length} item(s), configRemoved=${res.configRemoved}`);
    return;
  }

  if (opts.status) {
    const st = await getAutoStartStatus({ configPath: explicitCfgPath || null });
    process.stdout.write(`${JSON.stringify(st, null, 2)}\n`);
    return;
  }

  log(`Starting v${WORKER_VERSION} (token=${redactToken(opts.token)}, api=${opts.apiUrl})`);
  const [hostInfo, runtime] = await Promise.all([
    collectHostInfo(),
    ensureRuntime({ autoInstall: opts.bootstrap, log }),
  ]);
  if (opts.machineName) {
    hostInfo.hostname = opts.machineName.slice(0, 120);
  }

  log(
    `Machine: ${hostInfo.hostname} (${hostInfo.os_platform}/${hostInfo.arch}, ${hostInfo.cpu_count} CPU, ${hostInfo.ram_gb} GB RAM`
    + (hostInfo.gpu_info ? `, GPU: ${hostInfo.gpu_info}` : '')
    + `)`,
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

  const client = new LocalWorkerClient({ apiUrl: opts.apiUrl, token: opts.token });
  const runner = new WorkerRunner({
    client,
    runtime,
    hostInfo,
    pollMs: opts.pollMs,
    maxBackoffMs: opts.maxBackoffMs,
    leaseTtlS: opts.leaseTtlS,
    once: opts.once,
    dryRun: opts.dryRun,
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

main();
