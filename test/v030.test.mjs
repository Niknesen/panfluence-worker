import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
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
  parseLinuxMeminfo,
  parseMacVmStat,
  readMemoryPressure,
} from '../src/resources.mjs';
import { WorkerRunner } from '../src/runner.mjs';

const GB = 1024 ** 3;

function tmpDir(prefix = 'pf-v030-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('v0.3.0 CLI parsing & flags', () => {
  it('bumps worker version to 0.3.0 and supports management + foreground + max-renders flags', () => {
    assert.equal(WORKER_VERSION, '1.0.0');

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
      assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
      assert.match(plist, /<key>NetworkState<\/key>\s*<true\/>/);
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
  it('blocks claiming when RAM >= 80% and reports max_concurrent_renders + background_service in heartbeat', async () => {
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
          availableBytes: 4 * GB,
          usedBytes: 28 * GB,
          usedRatio: 0.875,
          freeRatio: 0.125,
          source: 'vm_stat',
        }),
      });

      await runner.run();
      assert.equal(claimCalls, 0, 'Must NOT claim a render when RAM >= 80%');
      assert.ok(heartbeats.length >= 1);
      assert.equal(heartbeats[0].max_concurrent_renders, 2);
      assert.equal(heartbeats[0].background_service, true);
      assert.equal(heartbeats[0].ram_used_pct, 88);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks 2nd concurrent render when RAM >= 80% and starts it immediately once RAM drops below 80%', async () => {
    const root = tmpDir();
    try {
      let currentRam = 0.50;
      const started = [];
      let releaseJob1;
      const job1Started = new Promise((r) => { releaseJob1 = r; });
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
        home: root,
        readMemoryPressureFn: async () => ({
          totalBytes: 32 * GB,
          availableBytes: Math.round(32 * GB * (1 - currentRam)),
          usedBytes: Math.round(32 * GB * currentRam),
          usedRatio: currentRam,
          freeRatio: 1 - currentRam,
          source: 'vm_stat',
        }),
        executeJobFn: async ({ claim }) => {
          started.push(claim.job_id);
          if (claim.job_id === 'job_c1') {
            currentRam = 0.85; // simulate heavy render pushing RAM above 80%
            releaseJob1();
            await job1Gate;
          } else if (claim.job_id === 'job_c2') {
            runner.stop('TEST_DONE');
          }
        },
      });

      const loop = runner.run();
      await job1Started;
      // Wait a couple poll ticks while RAM is 85% — job_c2 MUST NOT start yet
      await new Promise((r) => setTimeout(r, 90));
      assert.deepEqual(started, ['job_c1']);

      // Drop RAM below 80% — 2nd concurrent slot MUST now start while job_c1 is still running!
      currentRam = 0.62;
      const deadline = Date.now() + 2000;
      while (started.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(started, ['job_c1', 'job_c2']);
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
        /Local AI authoring failed — check your Claude\/Codex plan limits/,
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
    assert.ok(briefPromo.includes('Made with Panfluence.'));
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
      await assert.rejects(
        () => executeJob({
          client: fakeClient,
          claim: { job_id: 'job_timeout_1', lease_token: 'lease_t1', upload_targets: {} },
          hostInfo: { claude_path: '/usr/local/bin/claude', codex_path: null },
          dryRun: false,
          runtime: { jobsDir: tmp },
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
      assert.equal(failCalls.length, 1);
      assert.match(failCalls[0].reason, /Local AI authoring failed/i);
      assert.match(failCalls[0].reason, /Process timed out/i);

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
          return { stdout: '<!doctype html><html><body>Fresh Codex</body></html>', stderr: '' };
        },
      });
      assert.equal(codexCalls, 2);
      assert.equal(res3.authoredBy, 'codex');
      assert.equal(res3.sessionId, '22222222-2222-4222-8222-222222222222');
      assert.ok(seenSessions.some((s) => s.provider === 'codex' && s.session_id === '22222222-2222-4222-8222-222222222222'));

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
