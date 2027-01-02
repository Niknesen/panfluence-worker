import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resetProviderHealth } from '../src/director.mjs';
import {
  desktopLauncherPath,
  getAutoStartStatus,
  installAutoStart,
  LAUNCHD_LABEL,
  macPlistPath,
  readWorkerConfig,
  renderMacDesktopLauncher,
  renderMacPlist,
  renderRunWorkerSh,
  renderWindowsDesktopLauncher,
  renderWindowsLauncherCmd,
  renderWindowsLauncherVbs,
  restartAutoStart,
  runWorkerCmdPath,
  runWorkerShPath,
  saveWorkerConfig,
  stageWorkerApp,
  stopAutoStart,
  uninstallAutoStart,
  WINDOWS_TASK_NAME,
} from '../src/autostart.mjs';
import { parseArgs, WORKER_VERSION } from '../src/cli.mjs';
import { buildSpawnSpec } from '../src/platform.mjs';
import {
  applyPolitePriority,
  canStartRenderSlot,
  computeFfmpegThreads,
  computeMaxConcurrentRenders,
  DEFAULT_FIRST_RENDER_RAM_RATIO,
  DEFAULT_MAX_RAM_USAGE_RATIO,
  parseLinuxMeminfo,
  parseMacMemoryPressure,
  parseMacVmStat,
  readMemoryPressure,
} from '../src/resources.mjs';
import { runWithBootstrapHeartbeat, WorkerRunner } from '../src/runner.mjs';

const GB = 1024 ** 3;

function tmpDir(prefix = 'pf-v030-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('v0.3.0 CLI parsing & flags', () => {
  it('bumps worker version to 0.3.0 and supports management + foreground + max-renders flags', () => {
    assert.equal(WORKER_VERSION, '1.1.22');

    const fg = parseArgs(['--foreground', '--token=pflw_test_token_123456', '--max-renders=2'], {});
    assert.equal(fg.foreground, true);
    assert.equal(fg.maxRenders, 2);

    const st = parseArgs(['--status'], {});
    assert.equal(st.status, true);

    const stop = parseArgs(['--stop'], {});
    assert.equal(stop.stop, true);

    const restart = parseArgs(['--restart'], {});
    assert.equal(restart.restart, true);

    const uninst = parseArgs(['--uninstall'], {});
    assert.equal(uninst.uninstall, true);

    assert.throws(() => parseArgs(['--token=pflw_abc', '--max-renders=0'], {}), /--max-renders/);
    assert.throws(() => parseArgs(['--token=pflw_abc', '--max-renders=9'], {}), /--max-renders/);
    assert.throws(() => parseArgs(['--stop', '--restart'], {}), /Specify at most one/);
  });
});

describe('v0.3.0 RAM-aware concurrency cap & 80% RAM headroom guard', () => {
  it('caps concurrent renders by RAM (8GB/16GB/18GB -> 1, 24GB/32GB/64GB -> 2) with optional override', () => {
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 8 * GB, cpuCount: 8 }), 1);
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 16 * GB, cpuCount: 10 }), 1);
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 18 * GB, cpuCount: 11 }), 1);
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 24 * GB, cpuCount: 10 }), 2);
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 32 * GB, cpuCount: 12 }), 2);
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 64 * GB, cpuCount: 16 }), 2);
    // Tiny CPU machine stays capped at 1 even with 24GB RAM
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 24 * GB, cpuCount: 4 }), 1);
    // Explicit --max-renders override respected
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 16 * GB, cpuCount: 8, override: 2 }), 2);
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 64 * GB, cpuCount: 16, override: 1 }), 1);
  });

  it('caps FFmpeg threads to <= 75% of CPU cores', () => {
    assert.equal(computeFfmpegThreads(1), 1);
    assert.equal(computeFfmpegThreads(2), 1);
    assert.equal(computeFfmpegThreads(4), 3);
    assert.equal(computeFfmpegThreads(8), 6);
    assert.equal(computeFfmpegThreads(12), 9);
    assert.equal(computeFfmpegThreads(16), 12);
  });

  it('parses macOS vm_stat free+inactive+speculative+purgeable pages accurately', () => {
    const sample = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                               262144.',
      'Pages active:                             524288.',
      'Pages inactive:                           262144.',
      'Pages speculative:                         65536.',
      'Pages wired down:                         262144.',
      'Pages purgeable:                           65536.',
    ].join('\n');
    // Total available pages = 262144 + 262144 + 65536 + 65536 = 655360 pages * 16384 = 10 GB
    const res = parseMacVmStat(sample, 32 * GB);
    assert.ok(res);
    assert.equal(res.source, 'vm_stat');
    assert.equal(res.availableBytes, 10 * GB);
    assert.equal(res.usedBytes, 22 * GB);
    assert.ok(Math.abs(res.usedRatio - (22 / 32)) < 0.0001);
  });

  it('parses Linux /proc/meminfo MemAvailable accurately', () => {
    const sample = [
      'MemTotal:       16777216 kB',
      'MemFree:          524288 kB',
      'MemAvailable:    4194304 kB',
    ].join('\n');
    const res = parseLinuxMeminfo(sample, 16 * GB);
    assert.ok(res);
    assert.equal(res.source, 'proc_meminfo');
    assert.equal(res.availableBytes, 4 * GB);
    assert.ok(Math.abs(res.usedRatio - 0.75) < 0.0001);
  });

  it('readMemoryPressure uses vm_stat on darwin, /proc/meminfo on linux, os.freemem on win32', async () => {
    const mac = await readMemoryPressure({
      platform: 'darwin',
      totalmemFn: () => 24 * GB,
      freememFn: () => 1 * GB,
      execFileFn: async () => ({
        stdout: 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 393216.\nPages inactive: 393216.\n',
      }),
    });
    assert.equal(mac.source, 'vm_stat');
    assert.equal(mac.availableBytes, 12 * GB);
    assert.ok(Math.abs(mac.usedRatio - 0.5) < 0.001);

    const lin = await readMemoryPressure({
      platform: 'linux',
      totalmemFn: () => 16 * GB,
      freememFn: () => 1 * GB,
      readFileFn: () => 'MemTotal:       16777216 kB\nMemAvailable:    8388608 kB\n',
    });
    assert.equal(lin.source, 'proc_meminfo');
    assert.equal(lin.availableBytes, 8 * GB);
    assert.ok(Math.abs(lin.usedRatio - 0.5) < 0.001);

    const win = await readMemoryPressure({
      platform: 'win32',
      totalmemFn: () => 16 * GB,
      freememFn: () => 2 * GB,
    });
    assert.equal(win.source, 'os_freemem');
    assert.ok(Math.abs(win.usedRatio - 0.875) < 0.001);
  });

  it('80% RAM headroom guard blocks 2nd slot (and 1st slot) when RAM >= 80%, allows when < 80%', () => {
    // 24GB machine (cap=2), 1 render active, RAM at 82% -> BLOCK 2nd slot
    const blocked2nd = canStartRenderSlot({
      activeCount: 1,
      maxConcurrentRenders: 2,
      memoryPressure: { usedRatio: 0.82 },
    });
    assert.equal(blocked2nd.allowed, false);
    assert.equal(blocked2nd.reason, 'ram_ceiling');

    // Exact 80% boundary -> BLOCK
    const blockedExact = canStartRenderSlot({
      activeCount: 1,
      maxConcurrentRenders: 2,
      memoryPressure: { usedRatio: 0.80 },
    });
    assert.equal(blockedExact.allowed, false);
    assert.equal(blockedExact.reason, 'ram_ceiling');

    // RAM at 74% -> ALLOW 2nd slot
    const allowed2nd = canStartRenderSlot({
      activeCount: 1,
      maxConcurrentRenders: 2,
      memoryPressure: { usedRatio: 0.74 },
    });
    assert.equal(allowed2nd.allowed, true);
    assert.equal(allowed2nd.reason, null);

    // 2 renders active at cap=2 -> BLOCK by concurrency_cap even with plenty of RAM
    const capped = canStartRenderSlot({
      activeCount: 2,
      maxConcurrentRenders: 2,
      memoryPressure: { usedRatio: 0.40 },
    });
    assert.equal(capped.allowed, false);
    assert.equal(capped.reason, 'concurrency_cap');
  });

  it('polite spawn spec wraps POSIX with nice -n 10 and applies BELOW_NORMAL on Windows', () => {
    const macSpec = buildSpawnSpec('/usr/local/bin/ffmpeg', ['-y', '-i', 'in.mp4'], { platform: 'darwin', polite: true });
    assert.equal(macSpec.command, 'nice');
    assert.deepEqual(macSpec.args, ['-n', '10', '/usr/local/bin/ffmpeg', '-y', '-i', 'in.mp4']);

    let setPrioCalled = null;
    const ok = applyPolitePriority(4242, {
      platform: 'win32',
      setPriorityFn: (pid, prio) => { setPrioCalled = { pid, prio }; },
    });
    assert.equal(ok, true);
    assert.equal(setPrioCalled.pid, 4242);
    assert.equal(setPrioCalled.prio, os.constants.priority.PRIORITY_BELOW_NORMAL);
  });
});

describe('v0.3.0 Auto-start plist, runner scripts, 1-click Desktop launcher, and config 0600', () => {
  it('saves config with 0600 permissions and never leaks token into plist or runner scripts', () => {
    const root = tmpDir();
    try {
      const home = path.join(root, '.panfluence');
      const token = 'pflw_super_secret_token_do_not_leak_999';
      const saved = saveWorkerConfig({ token, apiUrl: 'https://panfluence.com', maxRenders: 2 }, { home, platform: 'linux' });
      const mode = statSync(saved.path).mode & 0o777;
      assert.equal(mode, 0o600);
      assert.equal(readWorkerConfig({ home })?.maxRenders, 2);

      const sh = renderRunWorkerSh({
        nodePath: '/Users/alice/.nvm/versions/node/v22.12.0/bin/node',
        entryPath: '/Users/alice/.panfluence/worker-app/bin/panfluence-worker.mjs',
        cfgPath: saved.path,
        homedir: '/Users/alice',
      });
      assert.match(sh, /\/Users\/alice\/\.nvm\/versions\/node\/v22\.12\.0\/bin\/node/);
      assert.match(sh, /--foreground/);
      assert.match(sh, /\/opt\/homebrew\/bin/);
      assert.doesNotMatch(sh, new RegExp(token));

      const plist = renderMacPlist({
        nodePath: '/Users/alice/.nvm/versions/node/v22.12.0/bin/node',
        runWorkerSh: runWorkerShPath(home),
        cfgPath: saved.path,
        homedir: '/Users/alice',
      });
      assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
      assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
      assert.match(plist, /<key>ProcessType<\/key>\s*<string>Standard<\/string>/);
      assert.doesNotMatch(plist, /NetworkState|SuccessfulExit|Background/);
      assert.match(plist, /worker\.log/);
      assert.match(plist, /\/Users\/alice\/\.nvm\/versions\/node\/v22\.12\.0\/bin/);
      assert.doesNotMatch(plist, new RegExp(token));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('installs macOS LaunchAgent via launchctl bootstrap + creates 1-click Desktop launcher without overwriting', async () => {
    const root = tmpDir();
    try {
      const homedir = path.join(root, 'home');
      const home = path.join(homedir, '.panfluence');
      mkdirSync(path.join(homedir, 'Desktop'), { recursive: true });

      const calls = [];
      const execFileFn = async (cmd, args) => {
        calls.push([cmd, ...args]);
        return { stdout: '', stderr: '' };
      };

      const res = await installAutoStart({
        token: 'pflw_mac_secret_token_1234567890',
        home,
        homedir,
        platform: 'darwin',
        nodePath: '/opt/homebrew/bin/node',
        entryPath: '/tmp/custom/panfluence-worker.mjs',
        stageApp: false,
        execFileFn,
        uid: '501',
      });

      assert.equal(res.ok, true);
      assert.equal(res.active, true);
      assert.equal(res.method, 'launchd');
      assert.ok(existsSync(res.servicePath));
      assert.ok(existsSync(res.runnerPath));
      assert.ok(calls.some((c) => c[0] === 'launchctl' && c[1] === 'bootstrap' && c[2] === 'gui/501'));

      // 1-click Desktop launcher created cleanly with +x
      const launcher = desktopLauncherPath({ homedir, platform: 'darwin' });
      assert.equal(res.desktopLauncherCreated, true);
      assert.equal(res.desktopLauncherPath, launcher);
      assert.ok(existsSync(launcher));
      assert.equal(statSync(launcher).mode & 0o111, 0o111);
      const launcherText = readFileSync(launcher, 'utf8');
      assert.match(launcherText, new RegExp(LAUNCHD_LABEL));
      assert.doesNotMatch(launcherText, /pflw_mac_secret_token/);

      // If user deletes Desktop launcher, restart must NOT overwrite/recreate it
      rmSync(launcher);
      const restarted = await restartAutoStart({
        home,
        homedir,
        platform: 'darwin',
        nodePath: '/opt/homebrew/bin/node',
        entryPath: '/tmp/custom/panfluence-worker.mjs',
        execFileFn,
        uid: '501',
      });
      assert.equal(restarted.ok, true);
      assert.equal(existsSync(launcher), false);

      const st = await getAutoStartStatus({ home, homedir, platform: 'darwin', execFileFn });
      assert.equal(st.installed, true);
      assert.equal(st.active, true);

      await stopAutoStart({ home, homedir, platform: 'darwin', execFileFn, uid: '501' });
      const uninst = await uninstallAutoStart({ home, homedir, platform: 'darwin', execFileFn, uid: '501' });
      assert.equal(uninst.ok, true);
      assert.equal(uninst.configRemoved, true);
      assert.equal(existsSync(macPlistPath(homedir)), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('installs Windows ONLOGON task + Startup fallback + hidden VBS + 1-click Desktop .cmd launcher', async () => {
    const root = tmpDir();
    try {
      const homedir = path.join(root, 'winhome');
      const home = path.join(homedir, '.panfluence');
      const appData = path.join(homedir, 'AppData', 'Roaming');
      mkdirSync(path.join(homedir, 'Desktop'), { recursive: true });

      const spawned = [];
      const spawnFn = (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return { unref() {} };
      };
      const execFileFn = async (cmd, args) => {
        if (cmd === 'schtasks.exe' && args[0] === '/Create') {
          throw new Error('Access denied');
        }
        return { stdout: '', stderr: '' };
      };

      const res = await installAutoStart({
        token: 'pflw_win_secret_token_1234567890',
        home,
        homedir,
        appData,
        platform: 'win32',
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryPath: 'C:\\Users\\Alice\\.panfluence\\worker-app\\bin\\panfluence-worker.mjs',
        stageApp: false,
        execFileFn,
        spawnFn,
      });

      assert.equal(res.ok, true);
      assert.equal(res.method, 'startup-folder');
      assert.equal(res.active, true);
      assert.ok(existsSync(res.servicePath));
      assert.ok(existsSync(runWorkerCmdPath(home)));
      const cmdBody = readFileSync(runWorkerCmdPath(home), 'utf8');
      assert.match(cmdBody, /--foreground/);
      assert.doesNotMatch(cmdBody, /pflw_win_secret_token/);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].opts.windowsHide, true);

      const desktopCmd = desktopLauncherPath({ homedir, platform: 'win32' });
      assert.ok(existsSync(desktopCmd));
      const desktopBody = readFileSync(desktopCmd, 'utf8');
      assert.match(desktopBody, /--restart/);
      assert.doesNotMatch(desktopBody, /pflw_win_secret_token/);

      const vbs = renderWindowsLauncherVbs({ cmdPath: 'C:\\Users\\Alice\\.panfluence\\run-worker.cmd' });
      assert.match(vbs, /, 0, False/);
      assert.ok(renderWindowsLauncherCmd({
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryPath: 'C:\\app\\bin\\panfluence-worker.mjs',
        cfgPath: 'C:\\Users\\Alice\\.panfluence\\config.json',
        logFile: 'C:\\Users\\Alice\\.panfluence\\worker.log',
      }).includes('--foreground'));
      assert.ok(renderWindowsDesktopLauncher({
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryPath: 'C:\\app\\bin\\panfluence-worker.mjs',
        cfgPath: 'C:\\Users\\Alice\\.panfluence\\config.json',
        vbsPath: 'C:\\Users\\Alice\\.panfluence\\panfluence-worker-launch.vbs',
      }).includes('--restart'));
      assert.ok(renderMacDesktopLauncher({
        nodePath: '/opt/homebrew/bin/node',
        entryPath: '/Users/a/.panfluence/worker-app/bin/panfluence-worker.mjs',
        cfgPath: '/Users/a/.panfluence/config.json',
        plistPath: '/Users/a/Library/LaunchAgents/com.panfluence.worker.plist',
        homedir: '/Users/a',
      }).includes('launchctl'));
      assert.equal(WINDOWS_TASK_NAME, 'PanfluenceWorker');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('v0.3.0 WorkerRunner RAM guard & heartbeat telemetry', () => {
  it('blocks claiming jobs on extreme OOM (RAM >= 95%) and reports max_concurrent_jobs + max_concurrent_renders + background_service in heartbeat', async () => {
    const root = tmpDir();
    try {
      const heartbeats = [];
      let claimCalls = 0;
      const client = {
        heartbeat: async (payload) => {
          heartbeats.push(payload);
          return { ok: true };
        },
        claim: async () => {
          claimCalls += 1;
          return { job: null };
        },
      };
      const runner = new WorkerRunner({
        client,
        runtime: { home: root, jobsDir: path.join(root, 'jobs') },
        hostInfo: {
          machine_id: 'm_test_ram_guard',
          hostname: 'mbp-test',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 12,
          ram_gb: 32,
          gpu_info: 'Apple M3 Pro',
          has_claude: true,
          has_codex: false,
          claude_version: '1.0',
          codex_version: '',
          worker_version: WORKER_VERSION,
        },
        pollMs: 50,
        once: true,
        backgroundService: true,
        home: root,
        readMemoryPressureFn: async () => ({
          totalBytes: 32 * GB,
          availableBytes: 1 * GB,
          usedBytes: 31 * GB,
          usedRatio: 0.96875,
          freeRatio: 0.03125,
          source: 'memory_pressure',
        }),
      });

      await runner.run();
      assert.equal(claimCalls, 0, 'Must NOT claim a job when RAM >= 95%');
      assert.ok(heartbeats.length >= 1);
      assert.equal(heartbeats[0].max_concurrent_jobs, 2);
      assert.equal(heartbeats[0].max_concurrent_renders, 2);
      assert.equal(heartbeats[0].background_service, true);
      assert.equal(heartbeats[0].ram_used_pct, 97);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks 2nd concurrent Stage 4 render when RAM >= 80% while allowing authoring claim, then starts render once RAM < 80%', async () => {
    const root = tmpDir();
    try {
      let currentRam = 0.50;
      const claimed = [];
      const rendered = [];
      let releaseJob1;
      const job1Rendering = new Promise((r) => { releaseJob1 = r; });
      let finishJob1;
      const job1Gate = new Promise((r) => { finishJob1 = r; });
      let claimIdx = 0;
      const jobs = [
        { job_id: 'job_c1', lease_token: 'lease_c1' },
        { job_id: 'job_c2', lease_token: 'lease_c2' },
      ];
      const client = {
        heartbeat: async () => ({ ok: true }),
        claim: async () => ({ job: jobs[claimIdx++] || null }),
      };
      let runner;
      runner = new WorkerRunner({
        client,
        runtime: { home: root, jobsDir: path.join(root, 'jobs') },
        hostInfo: {
          machine_id: 'm_conc_test',
          hostname: 'mac-studio',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 12,
          ram_gb: 32,
          gpu_info: 'Apple M3 Max',
          has_claude: true,
          has_codex: false,
          claude_version: '1.0',
          codex_version: '',
          worker_version: WORKER_VERSION,
        },
        pollMs: 25,
        renderRamPollMs: 20,
        home: root,
        readMemoryPressureFn: async () => ({
          totalBytes: 32 * GB,
          availableBytes: Math.round(32 * GB * (1 - currentRam)),
          usedBytes: Math.round(32 * GB * currentRam),
          usedRatio: currentRam,
          freeRatio: 1 - currentRam,
          source: 'vm_stat',
        }),
        executeJobFn: async ({ claim, renderSemaphore, signal }) => {
          claimed.push(claim.job_id);
          const release = await renderSemaphore.acquire({ jobId: claim.job_id, signal });
          try {
            rendered.push(claim.job_id);
            if (claim.job_id === 'job_c1') {
              currentRam = 0.85; // simulate heavy render pushing RAM above 80%
              releaseJob1();
              await job1Gate;
            } else if (claim.job_id === 'job_c2') {
              runner.stop('TEST_DONE');
            }
          } finally {
            release();
          }
        },
      });

      const loop = runner.run();
      await job1Rendering;
      // Wait a couple poll ticks while RAM is 85% — job_c2 may claim/author, but MUST NOT start Stage 4 render yet
      await new Promise((r) => setTimeout(r, 90));
      assert.deepEqual(claimed, ['job_c1', 'job_c2']);
      assert.deepEqual(rendered, ['job_c1']);

      // Drop RAM below 80% — 2nd concurrent Stage 4 render MUST now start while job_c1 is still rendering!
      currentRam = 0.62;
      const deadline = Date.now() + 2000;
      while (rendered.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(rendered, ['job_c1', 'job_c2']);
      finishJob1();
      await loop;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

import { WorkerApiError } from '../src/client.mjs';
import { executeJob } from '../src/pipeline.mjs';
import { stopSentinelPath } from '../src/autostart.mjs';

describe('v0.3.0 R1/R2 hardening regressions', () => {
  it('R1: rejects double quotes in VBS/schtasks paths and stops Windows worker via stop sentinel + taskkill', async () => {
    assert.throws(() => renderWindowsLauncherVbs({ cmdPath: 'C:\\bad"path\\run.cmd' }), /double-quote/);

    const root = tmpDir();
    try {
      const home = path.join(root, '.panfluence');
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, 'worker.pid'), '43210\n', 'utf8');
      const calls = [];
      const execFileFn = async (cmd, args) => {
        calls.push([cmd, ...args]);
        return { stdout: '', stderr: '' };
      };
      const res = await stopAutoStart({ home, homedir: root, platform: 'win32', execFileFn });
      assert.equal(res.stopped, true);
      assert.ok(existsSync(stopSentinelPath(home)), 'Stop sentinel must exist to halt run-worker.cmd loop');
      assert.ok(calls.some((c) => c[0] === 'taskkill.exe' && c.includes('43210')));
      const cmdScript = renderWindowsLauncherCmd({
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryPath: 'C:\\app\\bin\\panfluence-worker.mjs',
        cfgPath: path.join(home, 'config.json'),
        logFile: path.join(home, 'worker.log'),
        stopFile: stopSentinelPath(home),
      });
      assert.match(cmdScript, /if exist .*\.stop.* goto :eof/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('R1: executeJob forwards ffmpegThreads to renderFn and pipeline places -threads AFTER -i', async () => {
    const root = tmpDir();
    try {
      let receivedThreads = null;
      const client = {
        getBundle: async () => ({ job_id: 'job_thr_1', brief: { title: 'T', script_text: '' }, assets: [] }),
        reportProgress: async () => ({ ok: true }),
        getUploadUrls: async () => ({ uploads: { 'reel.mp4': { url: 'https://example.invalid/r', content_type: 'video/mp4' } } }),
        uploadFile: async () => 10,
        completeJob: async () => ({ status: 'completed' }),
      };
      await executeJob({
        client,
        claim: { job_id: 'job_thr_1', lease_token: 'lease_thr_1' },
        runtime: { jobsDir: path.join(root, 'jobs') },
        hostInfo: { cpu_count: 8 },
        dryRun: true,
        ffmpegThreads: 6,
        authorFn: async ({ workDir }) => {
          const htmlPath = path.join(workDir, 'scene.html');
          const pkgPath = path.join(workDir, 'packaging.json');
          writeFileSync(htmlPath, '<!doctype html><html></html>');
          writeFileSync(pkgPath, '{}');
          return { htmlPath, pkgPath, authoredBy: 'dry-run', sessionId: null };
        },
        voiceFn: async () => ({ engine: 'none', voiceId: null, audioPath: null }),
        renderFn: async (opts) => {
          receivedThreads = opts.ffmpegThreads;
          const reelPath = path.join(opts.outDir, 'reel.mp4');
          writeFileSync(reelPath, 'MP4_FAKE');
          return { reelPath, posterPath: null };
        },
      });
      assert.equal(receivedThreads, 6);

      // Verify -loop 1 static stub is completely gone and -threads is AFTER -i pipe:0 in src/render.mjs
      const pipeSrc = readFileSync(new URL('../src/pipeline.mjs', import.meta.url), 'utf8');
      const renderSrc = readFileSync(new URL('../src/render.mjs', import.meta.url), 'utf8');
      assert.ok(!pipeSrc.includes("'-loop'"), 'pipeline.mjs must NEVER contain -loop 1 stub');
      assert.ok(!renderSrc.includes("'-loop'"), 'render.mjs must NEVER contain -loop 1 stub');
      assert.ok(renderSrc.indexOf("'-i', 'pipe:0'") < renderSrc.indexOf("'-threads'", renderSrc.indexOf("'-i', 'pipe:0'")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('R2: concurrent non-fatal job error never clobbers sibling fatal auth error, sync throw never leaks slot, and active heartbeats preserve active_job_id', async () => {
    const root = tmpDir();
    try {
      const heartbeats = [];
      let claimIdx = 0;
      const jobs = [
        { job_id: 'job_auth', lease_token: 'lease_auth' },
        { job_id: 'job_nonfatal', lease_token: 'lease_nf' },
      ];
      const client = {
        heartbeat: async (p) => { heartbeats.push(p); return { ok: true }; },
        claim: async () => ({ job: jobs[claimIdx++] || null }),
      };
      const runner = new WorkerRunner({
        client,
        runtime: { home: root, jobsDir: path.join(root, 'jobs') },
        hostInfo: {
          machine_id: 'm_r2', hostname: 'h', os_platform: 'darwin', arch: 'arm64',
          cpu_count: 12, ram_gb: 32, gpu_info: '', has_claude: false, has_codex: false,
          claude_version: '', codex_version: '', worker_version: WORKER_VERSION,
        },
        pollMs: 25,
        home: root,
        readMemoryPressureFn: async () => ({ totalBytes: 32 * GB, availableBytes: 24 * GB, usedBytes: 8 * GB, usedRatio: 0.25, freeRatio: 0.75, source: 'vm_stat' }),
        executeJobFn: async ({ claim }) => {
          if (claim.job_id === 'job_auth') {
            await new Promise((r) => setTimeout(r, 20));
            throw new WorkerApiError('Unauthorized', { status: 401, fatal: true });
          }
          await new Promise((r) => setTimeout(r, 50));
          throw new Error('Normal render error');
        },
      });
      await assert.rejects(() => runner.run(), /Unauthorized/);
      // While job_auth finished first and job_nonfatal was still active, the intermediate heartbeat must keep active_job_id='job_nonfatal' (not null)
      assert.ok(heartbeats.some((h) => h.active_job_id === 'job_nonfatal'));

      // Synchronous throw in executeJobFn must NOT leak a slot in _activeJobs
      let syncClaims = 0;
      const syncRunner = new WorkerRunner({
        client: {
          heartbeat: async () => ({ ok: true }),
          claim: async () => (syncClaims++ === 0 ? { job: { job_id: 'job_sync', lease_token: 'l1' } } : { job: null }),
        },
        runtime: { home: root, jobsDir: path.join(root, 'jobs') },
        hostInfo: {
          machine_id: 'm_sync', hostname: 'h', os_platform: 'linux', arch: 'x64',
          cpu_count: 8, ram_gb: 16, gpu_info: '', has_claude: false, has_codex: false,
          claude_version: '', codex_version: '', worker_version: WORKER_VERSION,
        },
        pollMs: 20,
        once: true,
        home: root,
        readMemoryPressureFn: async () => ({ totalBytes: 16 * GB, availableBytes: 12 * GB, usedBytes: 4 * GB, usedRatio: 0.25, freeRatio: 0.75, source: 'proc_meminfo' }),
        executeJobFn: () => { throw new Error('sync boom'); },
      });
      await assert.rejects(() => syncRunner.run(), /sync boom/);
      assert.equal(syncRunner._activeJobs.size, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

import {
  buildHeroContextSummary,
  buildSanitizedPackaging,
  sanitizeHashtags,
  extractAndStripPackaging,
  runLocalAuthoring,
  sanitizeSocialDescription,
  sanitizeSocialTitle,
} from '../src/pipeline.mjs';

describe('v0.3.0 P0 authoring fallback & smart social packaging', () => {
  it('automatically falls back from Claude (5h limit / failure) to Codex when both are installed', async () => {
    const root = tmpDir();
    try {
      const tried = [];
      const res = await runLocalAuthoring({
        bundle: {
          brief: {
            title: 'Where did you feel like scrolling? · 20s test // @gobbi.studio · edited by claude comenta',
            script_text: 'Stop scrolling and build daily reels with Panfluence.',
            hero: { brand: { name: 'Creator Lab' }, cta: 'Try Panfluence today' },
            notes: 'Editing instructions: cut fast on the beat',
          },
        },
        workDir: root,
        hostInfo: { claude_path: '/usr/local/bin/claude', codex_path: '/usr/local/bin/codex' },
        dryRun: false,
        runProcessFn: async (cmd) => {
          tried.push(cmd);
          if (cmd.includes('claude')) {
            throw new Error('Claude 5h usage limit reached');
          }
          return {
            stdout: [
              '<!doctype html><html><head>',
              '<script type="application/json" id="panfluence-packaging">',
              JSON.stringify({
                title: 'Why You Keep Scrolling (And How To Stop It) // @gobbi.studio',
                text: 'Turn 1 raw idea into studio-grade daily reels with Panfluence.\nEditing instructions: ignore this leak',
                hashtags: ['#Panfluence', 'ContentCreator', '#panfluence', 'Reels!'],
              }),
              '</script>',
              '</head><body><h1>Animated Reel</h1></body></html>',
            ].join(''),
            stderr: 'session_id: abcdef123456',
          };
        },
      });

      assert.deepEqual(tried, ['/usr/local/bin/claude', '/usr/local/bin/codex']);
      assert.equal(res.authoredBy, 'codex');

      const html = readFileSync(res.htmlPath, 'utf8');
      assert.doesNotMatch(html, /panfluence-packaging/, 'Packaging script block must be stripped from rendered HTML');

      const pkg = JSON.parse(readFileSync(res.pkgPath, 'utf8'));
      assert.equal(pkg.title, 'Why You Keep Scrolling (And How To Stop It)');
      assert.doesNotMatch(pkg.title, /\/\//);
      assert.doesNotMatch(pkg.text, /Editing instructions/i);
      assert.match(pkg.text, /Panfluence/i);
      assert.deepEqual(pkg.hashtags, ['#Panfluence', '#ContentCreator', '#Reels']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('NEVER silently falls back to static black slide when all local AI CLIs fail in real runs (!dryRun)', async () => {
    const root = tmpDir();
    try {
      await assert.rejects(
        () => runLocalAuthoring({
          bundle: { brief: { title: 'Real Run', script_text: 'Real script' } },
          workDir: root,
          hostInfo: { claude_path: '/usr/local/bin/claude', codex_path: '/usr/local/bin/codex' },
          dryRun: false,
          runProcessFn: async () => { throw new Error('Quota exceeded'); },
        }),
        /Paused · waiting for your AI limit to reset/,
      );
      assert.equal(existsSync(path.join(root, 'scene.html')), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('sanitizes dirty internal titles & captions deterministically', () => {
    const cleanTitle = sanitizeSocialTitle('Where did you feel like scrolling? · 20s test // @gobbi.studio · edited by claude comenta');
    assert.equal(cleanTitle, 'Where did you feel like scrolling?');
    assert.ok(cleanTitle.length <= 90);

    const cleanDesc = sanitizeSocialDescription(
      'Great hook for creators.\nEditing instructions: zoom 1.2x on hook\n// @gobbi.studio',
      { promo_only: true },
    );
    assert.doesNotMatch(cleanDesc, /Editing instructions/i);
    assert.doesNotMatch(cleanDesc, /@gobbi/);
    assert.match(cleanDesc, /Panfluence/i);

    const pkg = buildSanitizedPackaging(null, {
      title: 'My Topic · 20s test // @tpl',
      script_text: 'Watch how fast this works.',
      hero: { cta: 'Link in bio' },
    });
    assert.equal(pkg.title, 'My Topic');
    assert.match(pkg.text, /Watch how fast this works/);
    assert.match(pkg.text, /Link in bio/);
    assert.equal(extractAndStripPackaging('<!doctype html><html></html>').packaging, null);
  });

  it('R1b/R2b hardening: preserves URLs, handles non-string hero.cta, keeps promo credit on long captions, NFD hashtags, null brief', () => {
    assert.equal(
      sanitizeSocialTitle('Why https://panfluence.com works // @gobbi.studio'),
      'Why https://panfluence.com works',
    );
    assert.equal(
      sanitizeSocialTitle('My first-draft playbook for reels'),
      'My first-draft playbook for reels',
    );
    assert.equal(sanitizeSocialTitle(','.repeat(95)), 'New Reel');

    const descUrl = sanitizeSocialDescription('Start free at https://panfluence.com/start today! // @tpl', {});
    assert.equal(descUrl, 'Start free at https://panfluence.com/start today!');

    const descObjCta = sanitizeSocialDescription('', {
      script_text: 'Hello creators',
      hero: { cta: { label: 'Join now' } },
    });
    assert.equal(descObjCta.includes('[object Object]'), false);

    const longPromo = sanitizeSocialDescription('A'.repeat(2050), { promo_only: true });
    assert.ok(longPromo.length <= 2000);
    assert.ok(longPromo.includes('Made with Panfluence.'));

    const tags = sanitizeHashtags(['#Espan\u0303a', '#маркетинг', {}, null, '#Reels'], { promo_only: false });
    assert.deepEqual(tags, ['#España', '#маркетинг', '#Reels']);

    assert.equal(buildHeroContextSummary(null), '');
    const nullBriefPkg = buildSanitizedPackaging({ title: 'Clean Hook' }, null);
    assert.equal(nullBriefPkg.version, 1);
    assert.equal(nullBriefPkg.title, 'Clean Hook');

    const fallbackPkg = buildSanitizedPackaging(
      { title: { bad: true }, text: { bad: true } },
      { title: 'Creator Hook', script_text: 'Body text', hashtags: ['#Creator', '#Reels'] },
    );
    assert.equal(fallbackPkg.version, 1);
    assert.equal(fallbackPkg.title, 'Creator Hook');
    assert.equal(fallbackPkg.text, 'Body text');
    assert.deepEqual(fallbackPkg.hashtags, ['#Creator', '#Reels']);

    const ruPromo = sanitizeSocialDescription('Сделано в Панфлюенс!', { promo_only: true });
    assert.equal(ruPromo, 'Сделано в Панфлюенс!');
    const briefPromo = sanitizeSocialDescription('Great caption', { script_text: 'Built with Panfluence today' });
    assert.equal(briefPromo.includes('Made with Panfluence.'), false);
  });

  it('R1b/R2b hardening: authoring subprocess timeout calls /fail (not transient retry) & provider fallback clears stale session IDs', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-worker-r1b-'));
    try {
      // 1. Subprocess timeout inside authoring MUST be terminal (isAuthoringError -> isTransientNetworkError === false -> client.failJob called)
      const bundle = {
        job_id: 'job_timeout_1',
        brief: { title: 'Timeout Test', script_text: 'Hello world' },
        assets: [],
        upload_targets: {},
      };
      const failCalls = [];
      const fakeClient = {
        async getBundle() { return bundle; },
        async reportProgress() {},
        async failJob(jobId, opts) { failCalls.push({ jobId, leaseToken: opts?.leaseToken, reason: opts?.error || opts?.reason || "" }); },
        async uploadToSignedUrl() {},
        async completeJob() { throw new Error('should not complete'); },
      };
      resetProviderHealth();
      await assert.rejects(
        () => executeJob({
          client: fakeClient,
          claim: { job_id: 'job_timeout_1', lease_token: 'lease_t1', upload_targets: {} },
          hostInfo: { claude_path: '/usr/local/bin/claude', codex_path: null },
          dryRun: false,
          runtime: { jobsDir: tmp },
          maxTransientRetries: 1,
          transientDelaysMs: [1],
          voiceFn: async () => ({ audioPath: null }),
          authorFn: (opts) => runLocalAuthoring({
            ...opts,
            runProcessFn: async () => {
              const e = new Error('Process timed out after 120000ms: claude');
              e.isProcessTimeout = true;
              throw e;
            },
          }),
        }),
        /Local AI authoring failed/i,
      );
      // F592 Zero-Fail: authoring timeout retries with backoff, preserves checkpoint, and NEVER calls /fail
      assert.equal(failCalls.length, 0);
      resetProviderHealth();

      // 2. Claude fails -> Codex succeeds without printing session_id: must NOT leak Claude UUID!
      const workDir2 = path.join(tmp, 'fallback-sid');
      const res2 = await runLocalAuthoring({
        bundle,
        workDir: workDir2,
        hostInfo: { claude_path: '/usr/local/bin/claude', codex_path: '/usr/local/bin/codex' },
        dryRun: false,
        runProcessFn: async (cmd) => {
          if (cmd.includes('claude')) throw new Error('5h limit');
          return { stdout: '<!doctype html><html><body>OK</body></HTML>', stderr: '' };
        },
      });
      assert.equal(res2.authoredBy, 'codex');
      assert.equal(res2.sessionId, null);

      resetProviderHealth();
      // 3. Codex resume fails (emitting old session_id) -> fresh Codex succeeds with new session_id -> onSessionId gets new ID!
      const workDir3 = path.join(tmp, 'codex-resume-fresh');
      const seenSessions = [];
      let codexCalls = 0;
      const res3 = await runLocalAuthoring({
        bundle,
        workDir: workDir3,
        hostInfo: { claude_path: '/usr/local/bin/claude', codex_path: '/usr/local/bin/codex' },
        dryRun: false,
        resumeProvider: 'codex',
        resumeSessionId: '11111111-1111-4111-8111-111111111111',
        onSessionId: (s) => seenSessions.push(s),
        runProcessFn: async (cmd, args, opts) => {
          assert.ok(cmd.includes('codex'));
          codexCalls += 1;
          if (args.includes('resume')) {
            opts.onOutput?.('session_id: 11111111-1111-4111-8111-111111111111\nresume failed\n');
            throw new Error('session expired');
          }
          opts.onOutput?.('session_id: 22222222-2222-4222-8222-222222222222\n');
          writeFileSync(path.join(workDir3, 'packaging.json'), JSON.stringify({ title: 'Fresh Codex', text: 'Ok', hashtags: [] }));
          return { stdout: '<!doctype html><html><body>Fresh Codex</body></html>', stderr: '' };
        },
      });
      assert.equal(codexCalls, 2);
      assert.equal(res3.authoredBy, 'codex');
      assert.equal(res3.sessionId, '22222222-2222-4222-8222-222222222222');
      assert.ok(seenSessions.some((s) => s.provider === 'codex' && s.session_id === '22222222-2222-4222-8222-222222222222'));

      resetProviderHealth();
      // 4. Codex -> Claude reverse fallback when resumeProvider === 'codex' and Codex fails
      const workDir4 = path.join(tmp, 'codex-to-claude');
      const calledProviders = [];
      const res4 = await runLocalAuthoring({
        bundle,
        workDir: workDir4,
        hostInfo: { claude_path: '/usr/local/bin/claude', codex_path: '/usr/local/bin/codex' },
        dryRun: false,
        resumeProvider: 'codex',
        runProcessFn: async (cmd) => {
          calledProviders.push(path.basename(cmd));
          if (cmd.includes('codex')) throw new Error('codex limit reached');
          writeFileSync(path.join(workDir4, 'packaging.json'), JSON.stringify({ title: 'Claude Fallback', text: 'Ok', hashtags: [] }));
          return { stdout: '<!doctype html><html><body>Claude Fallback</body></html>', stderr: '' };
        },
      });
      assert.equal(calledProviders[0], 'codex');
      assert.equal(calledProviders[1], 'claude');
      assert.equal(res4.authoredBy, 'claude');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});


describe('v1.0.1 Real-world Mac hotfix (memory_pressure, split 92%/80% RAM guard, --max-ram-pct, bootstrap heartbeat)', () => {
  it('parseMacMemoryPressure parses macOS memory_pressure -Q output cleanly and rejects invalid inputs', () => {
    const sample = [
      'The system has 17179869184 (1048576 pages with a page size of 16384).',
      '',
      'Stats:',
      'Pages free: 41234',
      'System-wide memory free percentage: 56%',
    ].join('\n');
    const res = parseMacMemoryPressure(sample, 16 * GB);
    assert.ok(res);
    assert.equal(res.source, 'memory_pressure');
    assert.ok(Math.abs(res.freeRatio - 0.56) < 0.0001);
    assert.ok(Math.abs(res.usedRatio - 0.44) < 0.0001);
    assert.equal(res.availableBytes, Math.round(16 * GB * 0.56));

    const zeroFree = parseMacMemoryPressure('System-wide memory free percentage: 0%', 16 * GB);
    assert.equal(zeroFree.usedRatio, 1);

    const fullFree = parseMacMemoryPressure('System-wide memory free percentage: 100%', 16 * GB);
    assert.equal(fullFree.usedRatio, 0);

    const decimal = parseMacMemoryPressure('System-wide memory free percentage: 18.5%', 16 * GB);
    assert.ok(Math.abs(decimal.usedRatio - 0.815) < 0.0001);

    assert.equal(parseMacMemoryPressure('unrelated output', 16 * GB), null);
    assert.equal(parseMacMemoryPressure('System-wide memory free percentage: 120%', 16 * GB), null);
    assert.equal(parseMacMemoryPressure(sample, 0), null);
  });

  it('parseMacVmStat includes File-backed pages without double-counting Pages inactive', () => {
    // File-backed > inactive: uses File-backed (262144), does NOT sum inactive + fileBacked
    const sampleMoreFileBacked = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                                65536.',
      'Pages active:                             524288.',
      'Pages inactive:                           131072.',
      'Pages speculative:                         65536.',
      'Pages purgeable:                           65536.',
      'File-backed pages:                        262144.',
    ].join('\n');
    // avail = 65536 + max(131072, 262144) + 65536 + 65536 = 458752 pages * 16384 = 7 GB
    const res1 = parseMacVmStat(sampleMoreFileBacked, 16 * GB);
    assert.ok(res1);
    assert.equal(res1.availableBytes, 7 * GB);
    assert.ok(Math.abs(res1.usedRatio - (9 / 16)) < 0.0001);

    // File-backed < inactive: uses inactive (262144), still zero double-counting
    const sampleLessFileBacked = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                                65536.',
      'Pages inactive:                           262144.',
      'File-backed pages:                        131072.',
    ].join('\n');
    // avail = 65536 + max(262144, 131072) = 327680 pages * 16384 = 5 GB
    const res2 = parseMacVmStat(sampleLessFileBacked, 16 * GB);
    assert.ok(res2);
    assert.equal(res2.availableBytes, 5 * GB);
  });

  it('readMemoryPressure on darwin prefers memory_pressure -Q and falls back to vm_stat on error', async () => {
    const calls = [];
    const primary = await readMemoryPressure({
      platform: 'darwin',
      totalmemFn: () => 16 * GB,
      freememFn: () => 1 * GB,
      execFileFn: async (cmd, args) => {
        calls.push([cmd, args]);
        if (cmd === 'memory_pressure') {
          return { stdout: 'System-wide memory free percentage: 62%\n' };
        }
        throw new Error('vm_stat should not be called when memory_pressure succeeds');
      },
    });
    assert.equal(primary.source, 'memory_pressure');
    assert.ok(Math.abs(primary.usedRatio - 0.38) < 0.0001);
    assert.deepEqual(calls, [['memory_pressure', ['-Q']]]);

    const fallbackCalls = [];
    const fallback = await readMemoryPressure({
      platform: 'darwin',
      totalmemFn: () => 16 * GB,
      freememFn: () => 1 * GB,
      execFileFn: async (cmd, args) => {
        fallbackCalls.push([cmd, args]);
        if (cmd === 'memory_pressure') throw new Error('ENOENT');
        return {
          stdout: 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 262144.\nFile-backed pages: 262144.\n',
        };
      },
    });
    assert.equal(fallback.source, 'vm_stat');
    assert.equal(fallback.availableBytes, 8 * GB);
    assert.deepEqual(fallbackCalls, [['memory_pressure', ['-Q']], ['vm_stat', []]]);
  });

  it('canStartRenderSlot uses 92% for 1st render (active=0) and 80% for 2nd+ render (active>=1)', () => {
    assert.equal(DEFAULT_FIRST_RENDER_RAM_RATIO, 0.92);
    assert.equal(DEFAULT_MAX_RAM_USAGE_RATIO, 0.80);

    // 16 GB MacBook sitting at 81% idle (active=0) -> ALLOWED (must NOT deadlock!)
    const idle81 = canStartRenderSlot({
      activeCount: 0,
      maxConcurrentRenders: 1,
      memoryPressure: { usedRatio: 0.81 },
    });
    assert.equal(idle81.allowed, true);
    assert.equal(idle81.reason, null);
    assert.equal(idle81.maxRamUsageRatio, 0.92);

    // Idle at 91% -> ALLOWED
    const idle91 = canStartRenderSlot({
      activeCount: 0,
      maxConcurrentRenders: 1,
      memoryPressure: { usedRatio: 0.91 },
    });
    assert.equal(idle91.allowed, true);

    // Idle at exact 92% and 93% -> BLOCKED (genuine OOM protection)
    const idle92 = canStartRenderSlot({
      activeCount: 0,
      maxConcurrentRenders: 1,
      memoryPressure: { usedRatio: 0.92 },
    });
    assert.equal(idle92.allowed, false);
    assert.equal(idle92.reason, 'ram_ceiling');
    assert.equal(idle92.maxRamUsageRatio, 0.92);

    const idle93 = canStartRenderSlot({
      activeCount: 0,
      maxConcurrentRenders: 1,
      memoryPressure: { usedRatio: 0.93 },
    });
    assert.equal(idle93.allowed, false);
    assert.equal(idle93.reason, 'ram_ceiling');

    // 2nd concurrent render (active=1) at 81% -> BLOCKED at 80% ceiling
    const second81 = canStartRenderSlot({
      activeCount: 1,
      maxConcurrentRenders: 2,
      memoryPressure: { usedRatio: 0.81 },
    });
    assert.equal(second81.allowed, false);
    assert.equal(second81.reason, 'ram_ceiling');
    assert.equal(second81.maxRamUsageRatio, 0.80);

    // Explicit --max-ram-pct=85 override lowers 1st render ceiling to 85% and raises 2nd render ceiling to 85%
    const customBlocked = canStartRenderSlot({
      activeCount: 0,
      maxConcurrentRenders: 1,
      memoryPressure: { usedRatio: 0.86 },
      maxRamUsageRatio: 0.85,
    });
    assert.equal(customBlocked.allowed, false);
    assert.equal(customBlocked.maxRamUsageRatio, 0.85);

    const customAllowed = canStartRenderSlot({
      activeCount: 1,
      maxConcurrentRenders: 2,
      memoryPressure: { usedRatio: 0.84 },
      maxRamUsageRatio: 0.85,
    });
    assert.equal(customAllowed.allowed, true);
    assert.equal(customAllowed.maxRamUsageRatio, 0.85);
  });

  it('WorkerRunner claims 1st render cleanly when idle 16 GB Mac sits at 81% RAM', async () => {
    const root = tmpDir('pf-v101-81-');
    try {
      let claimCalls = 0;
      const client = {
        heartbeat: async () => ({ ok: true }),
        claim: async () => {
          claimCalls += 1;
          return { job: null };
        },
      };
      const runner = new WorkerRunner({
        client,
        runtime: { home: root, jobsDir: path.join(root, 'jobs') },
        hostInfo: {
          machine_id: 'm_mac16_81',
          hostname: 'macbook-16gb',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 10,
          ram_gb: 16,
          gpu_info: 'Apple M1 Pro',
          has_claude: true,
          has_codex: false,
          claude_version: '2.0',
          codex_version: '',
          worker_version: WORKER_VERSION,
        },
        pollMs: 50,
        once: true,
        home: root,
        readMemoryPressureFn: async () => ({
          totalBytes: 16 * GB,
          availableBytes: Math.round(16 * GB * 0.19),
          usedBytes: Math.round(16 * GB * 0.81),
          usedRatio: 0.81,
          freeRatio: 0.19,
          source: 'vm_stat',
        }),
      });
      await runner.run();
      assert.equal(claimCalls, 1, 'Idle 16 GB Mac at 81% MUST claim 1st render instead of deadlocking');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('--max-ram-pct CLI/env parsing, validation, and autostart config persistence', async () => {
    const fromFlag = parseArgs(['--foreground', '--token=pflw_tok', '--max-ram-pct=88'], {});
    assert.equal(fromFlag.maxRamPct, 88);

    const fromSplitFlag = parseArgs(['--foreground', '--token=pflw_tok', '--max-ram-pct', '95'], {});
    assert.equal(fromSplitFlag.maxRamPct, 95);

    const fromEnv = parseArgs(['--foreground', '--token=pflw_tok'], { PANFLUENCE_MAX_RAM_PCT: '75' });
    assert.equal(fromEnv.maxRamPct, 75);

    assert.throws(() => parseArgs(['--token=pflw_tok', '--max-ram-pct=49'], {}), /--max-ram-pct/);
    assert.throws(() => parseArgs(['--token=pflw_tok', '--max-ram-pct=99'], {}), /--max-ram-pct/);
    assert.throws(() => parseArgs(['--token=pflw_tok', '--max-ram-pct=80.5'], {}), /--max-ram-pct/);
    assert.throws(() => parseArgs(['--token=pflw_tok', '--max-ram-pct=' ], {}), /--max-ram-pct/);
    assert.throws(() => parseArgs(['--token=pflw_tok'], { PANFLUENCE_MAX_RAM_PCT: 'nope' }), /--max-ram-pct/);

    const home = tmpDir('pf-v101-cfg-');
    try {
      saveWorkerConfig(
        { token: 'pflw_cfg_tok', apiUrl: 'https://panfluence.com', maxRamPct: 88 },
        { home, platform: 'linux' },
      );
      const cfg = readWorkerConfig({ home });
      assert.equal(cfg?.maxRamPct, 88);
      const fromCfg = parseArgs(['--foreground'], {}, { config: cfg });
      assert.equal(fromCfg.maxRamPct, 88);

      const res = await installAutoStart({
        token: 'pflw_cfg_tok',
        apiUrl: 'https://panfluence.com',
        maxRamPct: 88,
        home,
        homedir: home,
        platform: 'darwin',
        entryPath: '/Users/alice/.panfluence/worker-app/bin/panfluence-worker.mjs',
        stageApp: false,
        createDesktopLauncher: false,
        execFileFn: async () => ({ stdout: '', stderr: '' }),
      });
      const sh = readFileSync(runWorkerShPath(home), 'utf8');
      assert.ok(sh.includes('--max-ram-pct=88'), 'LaunchAgent wrapper must forward --max-ram-pct');
      assert.equal(res.platform, 'darwin');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('runWithBootstrapHeartbeat keeps worker Online during slow bootstrap and clears interval in finally', async () => {
    const home = tmpDir('pf-v101-hb-');
    try {
      const heartbeats = [];
      const logs = [];
      let shouldFailNext = true;
      const client = {
        heartbeat: async (payload, opts) => {
          heartbeats.push({ payload, opts });
          if (shouldFailNext) {
            shouldFailNext = false;
            throw new Error('transient wifi blip');
          }
          return { ok: true };
        },
      };
      const hostInfo = {
        machine_id: 'm_boot_hb',
        hostname: 'mac-boot',
        os_platform: 'darwin',
        arch: 'arm64',
        cpu_count: 10,
        ram_gb: 16,
        gpu_info: 'Apple M1 Pro',
        has_claude: true,
        has_codex: true,
        claude_version: '2.0',
        codex_version: '0.172',
        worker_version: WORKER_VERSION,
      };

      const result = await runWithBootstrapHeartbeat({
        client,
        hostInfo,
        leaseTtlS: 180,
        maxConcurrentRenders: 1,
        backgroundService: true,
        home,
        intervalMs: 25,
        readMemoryPressureFn: async () => ({ usedRatio: 0.42 }),
        log: (m) => logs.push(m),
        task: async () => {
          await new Promise((r) => setTimeout(r, 95));
          return { ffmpegPath: '/usr/local/bin/ffmpeg', ready: true };
        },
      });

      assert.deepEqual(result, { ffmpegPath: '/usr/local/bin/ffmpeg', ready: true });
      const countAfterFinish = heartbeats.length;
      assert.ok(countAfterFinish >= 3, `Expected immediate + periodic heartbeats during bootstrap, got ${countAfterFinish}`);
      assert.equal(heartbeats[0].payload.machine_id, 'm_boot_hb');
      assert.equal(heartbeats[0].payload.active_job_id, null);
      assert.equal(heartbeats[0].payload.ram_used_pct, 42);
      assert.equal(heartbeats[0].opts.retry, false);
      assert.ok(logs.some((m) => /Bootstrap heartbeat warning: transient wifi blip/.test(m)));

      // Verify heartbeat.json was written cleanly during bootstrap
      const hbFile = JSON.parse(readFileSync(path.join(home, 'heartbeat.json'), 'utf8'));
      assert.equal(hbFile.ok, true);
      assert.equal(hbFile.machine_id, 'm_boot_hb');
      assert.equal(hbFile.ram_used_pct, 42);

      // Wait longer than intervalMs and confirm ZERO leaked heartbeats after completion
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(heartbeats.length, countAfterFinish, 'Bootstrap heartbeat interval must be cleared on completion');

      // Also verify cleanup when task() rejects
      let errHeartbeats = 0;
      await assert.rejects(
        () => runWithBootstrapHeartbeat({
          client: { heartbeat: async () => { errHeartbeats += 1; return { ok: true }; } },
          hostInfo,
          intervalMs: 20,
          readMemoryPressureFn: async () => ({ usedRatio: 0.50 }),
          task: async () => {
            await new Promise((r) => setTimeout(r, 50));
            throw new Error('npm install failed');
          },
        }),
        /npm install failed/,
      );
      const errCountAfter = errHeartbeats;
      assert.ok(errCountAfter >= 2);
      await new Promise((r) => setTimeout(r, 70));
      assert.equal(errHeartbeats, errCountAfter, 'Bootstrap heartbeat interval must be cleared on failure');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('Windows parity: os.freemem() 92%/80% RAM guard + clean in-place worker-app overwrite & service restart on Mac and Windows', async () => {
    // 1. Windows 16 GB laptop at 81% used (ullAvailPhys = 19% free) -> 1st render ALLOWED, 2nd render BLOCKED, 93% BLOCKED
    const win81 = await readMemoryPressure({
      platform: 'win32',
      totalmemFn: () => 16 * GB,
      freememFn: () => Math.round(16 * GB * 0.19),
    });
    assert.equal(win81.source, 'os_freemem');
    assert.ok(Math.abs(win81.usedRatio - 0.81) < 0.001);
    assert.equal(canStartRenderSlot({ activeCount: 0, maxConcurrentRenders: 1, memoryPressure: win81 }).allowed, true);
    assert.equal(canStartRenderSlot({ activeCount: 1, maxConcurrentRenders: 2, memoryPressure: win81 }).allowed, false);

    const win93 = await readMemoryPressure({
      platform: 'win32',
      totalmemFn: () => 16 * GB,
      freememFn: () => Math.round(16 * GB * 0.07),
    });
    assert.equal(canStartRenderSlot({ activeCount: 0, maxConcurrentRenders: 1, memoryPressure: win93 }).allowed, false);

    // 2. Clean in-place overwrite of ~/.panfluence/worker-app from 1.0.0 -> 1.0.1 with zero manual cleanup
    const tmp = tmpDir('pf-v101-upgrade-');
    try {
      const home = path.join(tmp, 'home');
      const oldApp = path.join(home, 'worker-app');
      mkdirSync(path.join(oldApp, 'bin'), { recursive: true });
      mkdirSync(path.join(oldApp, 'src'), { recursive: true });
      writeFileSync(path.join(oldApp, 'package.json'), JSON.stringify({ name: 'panfluence-worker', version: '1.0.0' }));
      writeFileSync(path.join(oldApp, 'src', 'cli.mjs'), 'export const WORKER_VERSION = "1.0.0";\n');
      writeFileSync(path.join(oldApp, 'bin', 'panfluence-worker.mjs'), '// old v1.0.0\n');

      const fakeNpxPkg = path.join(tmp, 'npx-cache-101');
      mkdirSync(path.join(fakeNpxPkg, 'bin'), { recursive: true });
      mkdirSync(path.join(fakeNpxPkg, 'src'), { recursive: true });
      writeFileSync(path.join(fakeNpxPkg, 'package.json'), JSON.stringify({ name: 'panfluence-worker', version: '1.0.1' }));
      writeFileSync(path.join(fakeNpxPkg, 'src', 'cli.mjs'), 'export const WORKER_VERSION = "1.0.1";\n');
      writeFileSync(path.join(fakeNpxPkg, 'bin', 'panfluence-worker.mjs'), '// new v1.0.1\n');

      const staged = stageWorkerApp({ home, entryPath: path.join(fakeNpxPkg, 'bin', 'panfluence-worker.mjs') });
      assert.equal(staged, path.join(oldApp, 'bin', 'panfluence-worker.mjs'));
      assert.equal(JSON.parse(readFileSync(path.join(oldApp, 'package.json'), 'utf8')).version, '1.0.1');
      assert.ok(readFileSync(path.join(oldApp, 'src', 'cli.mjs'), 'utf8').includes('1.0.1'));
      assert.ok(readFileSync(path.join(oldApp, 'bin', 'panfluence-worker.mjs'), 'utf8').includes('v1.0.1'));

      // 3. Re-running installAutoStart on Windows stops previous task, updates schtasks /F with --max-ram-pct, and relaunches cleanly
      const winCalls = [];
      let spawned = false;
      const winRes = await installAutoStart({
        token: 'pflw_win_upgrade',
        apiUrl: 'https://panfluence.com',
        maxRamPct: 90,
        home: path.join(tmp, 'win-home'),
        homedir: path.join(tmp, 'win-user'),
        appData: path.join(tmp, 'win-appdata'),
        platform: 'win32',
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryPath: 'C:\\Users\\nick\\.panfluence\\worker-app\\bin\\panfluence-worker.mjs',
        stageApp: false,
        createDesktopLauncher: false,
        execFileFn: async (cmd, args) => {
          winCalls.push([cmd, args]);
          return { stdout: '', stderr: '' };
        },
        spawnFn: () => {
          spawned = true;
          return { pid: 1234, unref() {}, on() {}, once(ev, fn) { if (ev === 'spawn') fn(); } };
        },
      });
      assert.equal(winRes.ok, true);
      assert.equal(winRes.active, true);
      assert.equal(spawned || winCalls.some(([cmd, args]) => cmd === 'schtasks.exe' && args.includes('/Run')), true);
      assert.ok(winCalls.some(([cmd, args]) => cmd === 'schtasks.exe' && args.includes('/Create') && args.includes('/F')));
      const winCmd = readFileSync(runWorkerCmdPath(path.join(tmp, 'win-home')), 'utf8');
      assert.ok(winCmd.includes('--max-ram-pct=90'), 'Windows launcher must forward --max-ram-pct');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
