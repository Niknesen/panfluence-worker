// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseArgs, WORKER_VERSION } from '../src/cli.mjs';
import {
  canClaimJobSlot,
  computeMaxConcurrentJobs,
  computeMaxConcurrentRenders,
  DEFAULT_CONCURRENT_CLAIM_MIN_DISK_FREE_MB,
} from '../src/resources.mjs';
import { runWithBootstrapHeartbeat, WorkerRunner } from '../src/runner.mjs';
import { createWakeLock } from '../src/wake-lock.mjs';

const GIB = 1024 ** 3;

function makeTmpDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeChild() {
  const proc = new EventEmitter();
  proc.killedWith = [];
  proc.unreffed = false;
  proc.kill = (sig = 'SIGTERM') => {
    proc.killedWith.push(sig);
    proc.emit('exit', 0, sig);
    return true;
  };
  proc.unref = () => {
    proc.unreffed = true;
  };
  return proc;
}

describe('v1.1.19 F658: First-Principles Physical-RAM Concurrency Sizing & macOS caffeinate -i -m -s', () => {
  it('bumps package.json, WORKER_VERSION, and dist/cli.mjs --version to 1.1.19', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.23');
    assert.equal(WORKER_VERSION, '1.1.23');
    const distCli = new URL('../dist/cli.mjs', import.meta.url).pathname;
    if (existsSync(distCli)) {
      const out = execFileSync(process.execPath, [distCli, '--version'], { encoding: 'utf8' }).trim();
      assert.equal(out, '1.1.23');
    }
  });

  it('defaults <= 20 GiB total RAM (8 / 12 / 16 / 18 / 20 GiB laptops) to strictly 1 concurrent job (never 2)', () => {
    for (const ramGb of [4, 8, 12, 14, 16, 18, 18.5, 20]) {
      for (const cpuCount of [4, 6, 8, 10, 12, 16]) {
        assert.equal(
          computeMaxConcurrentJobs({ totalMemBytes: ramGb * GIB, cpuCount }),
          1,
          `Expected ${ramGb} GiB / ${cpuCount} cores to default to 1 concurrent job`,
        );
      }
    }
    // Fail-safe on invalid/zero totalMemBytes
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 0, cpuCount: 10 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: NaN, cpuCount: 10 }), 1);
  });

  it('defaults 21-36 GiB RAM (24 / 32 / 36 GiB) to 2 concurrent jobs and > 36 GiB (48 / 64 GiB+) to 3', () => {
    // 21-36 GiB with >= 5 cores -> 2
    for (const ramGb of [21, 24, 32, 36]) {
      assert.equal(computeMaxConcurrentJobs({ totalMemBytes: ramGb * GIB, cpuCount: 5 }), 2);
      assert.equal(computeMaxConcurrentJobs({ totalMemBytes: ramGb * GIB, cpuCount: 10 }), 2);
      assert.equal(computeMaxConcurrentJobs({ totalMemBytes: ramGb * GIB, cpuCount: 16 }), 2);
      // <= 4 cores still caps at 1
      assert.equal(computeMaxConcurrentJobs({ totalMemBytes: ramGb * GIB, cpuCount: 4 }), 1);
    }

    // > 36 GiB with >= 6 cores -> 3
    for (const ramGb of [37, 48, 64, 96, 128]) {
      assert.equal(computeMaxConcurrentJobs({ totalMemBytes: ramGb * GIB, cpuCount: 6 }), 3);
      assert.equal(computeMaxConcurrentJobs({ totalMemBytes: ramGb * GIB, cpuCount: 12 }), 3);
      assert.equal(computeMaxConcurrentJobs({ totalMemBytes: ramGb * GIB, cpuCount: 16 }), 3);
      // 5 cores -> 2; <= 4 cores -> 1
      assert.equal(computeMaxConcurrentJobs({ totalMemBytes: ramGb * GIB, cpuCount: 5 }), 2);
      assert.equal(computeMaxConcurrentJobs({ totalMemBytes: ramGb * GIB, cpuCount: 4 }), 1);
    }

    // Render caps stay consistent
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 16 * GIB, cpuCount: 10 }), 1);
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 18 * GIB, cpuCount: 11 }), 1);
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 20 * GIB, cpuCount: 10 }), 1);
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 24 * GIB, cpuCount: 10 }), 2);
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 48 * GIB, cpuCount: 12 }), 2);
  });

  it('preserves explicit user --max-jobs / PANFLUENCE_MAX_JOBS override and keeps disk-aware canClaimJobSlot guard intact', () => {
    // Explicit override works in both directions
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GIB, cpuCount: 10, override: 2 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GIB, cpuCount: 10, override: 4 }), 4);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 8 * GIB, cpuCount: 4, override: 2 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 64 * GIB, cpuCount: 16, override: 1 }), 1);

    // CLI / env parsing preserves explicit override
    const cliOpts = parseArgs(['--foreground', '--token=pflw_tok', '--max-jobs=2'], {});
    assert.equal(cliOpts.maxJobs, 2);
    const envOpts = parseArgs(['--foreground', '--token=pflw_tok'], { PANFLUENCE_MAX_JOBS: '3' });
    assert.equal(envOpts.maxJobs, 3);

    // Disk-aware guard in canClaimJobSlot remains intact even when maxConcurrentJobs is explicitly 2+
    assert.equal(DEFAULT_CONCURRENT_CLAIM_MIN_DISK_FREE_MB, 12_288);
    const blockedByDisk = canClaimJobSlot({
      activeCount: 1,
      maxConcurrentJobs: 2,
      diskFreeMb: 9_000,
      memoryPressure: { totalBytes: 16 * GIB, availableBytes: 8 * GIB, usedRatio: 0.50, source: 'memory_pressure' },
    });
    assert.equal(blockedByDisk.allowed, false);
    assert.equal(blockedByDisk.reason, 'low_disk_concurrent');

    const allowedWithDiskAndRam = canClaimJobSlot({
      activeCount: 1,
      maxConcurrentJobs: 2,
      diskFreeMb: 15_000,
      memoryPressure: { totalBytes: 24 * GIB, availableBytes: 10 * GIB, usedRatio: 0.58, source: 'memory_pressure' },
    });
    assert.equal(allowedWithDiskAndRam.allowed, true);
  });

  it('WorkerRunner E2E: 16 GiB MacBook never claims a 2nd concurrent job even with ample disk and RAM; explicit override still works', async () => {
    const tmp = makeTmpDir('pf-v1119-runner-');
    const jobsDir = path.join(tmp, 'jobs');
    mkdirSync(jobsDir, { recursive: true });
    try {
      const queue = [
        { job_id: 'job_16gb_1', lease_token: 'lt_1' },
        { job_id: 'job_16gb_2', lease_token: 'lt_2' },
      ];
      const claimed = [];
      let job1StartedResolve;
      const job1Started = new Promise((r) => { job1StartedResolve = r; });
      let releaseJob1Resolve;
      const releaseJob1 = new Promise((r) => { releaseJob1Resolve = r; });
      let job2StartedResolve;
      const job2Started = new Promise((r) => { job2StartedResolve = r; });

      const heartbeats = [];
      const client = {
        heartbeat: async (payload) => {
          heartbeats.push(payload);
          return { ok: true, lease_renewed: true };
        },
        claim: async () => {
          const next = queue.shift() || null;
          if (next) claimed.push(next.job_id);
          return { job: next };
        },
        failJob: async () => ({ ok: true }),
      };

      const macSpawns = [];
      const wakeLock = createWakeLock({
        platform: 'darwin',
        pid: 7777,
        spawnFn: (cmd, args, opts) => {
          const child = makeFakeChild();
          macSpawns.push({ cmd, args, opts, child });
          return child;
        },
      });

      const runner = new WorkerRunner({
        client,
        runtime: { home: tmp, jobsDir },
        hostInfo: {
          machine_id: 'm_mbp16',
          hostname: 'Nicks-MacBook-Pro-8.local',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 10,
          ram_gb: 16,
          worker_version: WORKER_VERSION,
        },
        pollMs: 15,
        home: tmp,
        autoUpdate: false,
        wakeLock,
        readDiskFreeMbFn: () => 50_000, // 50 GB free
        readMemoryPressureFn: async () => ({
          totalBytes: 16 * GIB,
          availableBytes: 9 * GIB,
          usedBytes: 7 * GIB,
          usedRatio: 0.44,
          freeRatio: 0.56,
          source: 'memory_pressure',
        }),
        executeJobFn: async ({ claim }) => {
          if (claim.job_id === 'job_16gb_1') {
            job1StartedResolve();
            await releaseJob1;
          } else if (claim.job_id === 'job_16gb_2') {
            job2StartedResolve();
          }
        },
        log: () => {},
      });

      assert.equal(runner.maxConcurrentJobs, 1);
      assert.equal(runner.maxConcurrentRenders, 1);

      const runPromise = runner.run();
      await job1Started;

      // Verify caffeinate -i -m -s -w 7777 is held while job 1 is running
      assert.equal(macSpawns.length, 1);
      assert.equal(macSpawns[0].cmd, '/usr/bin/caffeinate');
      assert.deepEqual(macSpawns[0].args, ['-i', '-m', '-s', '-w', '7777']);
      assert.equal(wakeLock.isHeld, true);

      // Even after multiple poll cycles with 50 GB disk and 9 GB RAM free, job 2 MUST NOT be claimed concurrently!
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(claimed, ['job_16gb_1']);
      assert.ok(heartbeats.some((h) => h.max_concurrent_jobs === 1));

      // Once job 1 finishes, job 2 claims sequentially
      releaseJob1Resolve();
      let seqTimer;
      try {
        await Promise.race([
          job2Started,
          new Promise((_, reject) => {
            seqTimer = setTimeout(() => reject(new Error('Timed out waiting for sequential job 2')), 3_000);
            seqTimer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(seqTimer);
      }
      assert.deepEqual(claimed, ['job_16gb_1', 'job_16gb_2']);

      runner.stop('test_done');
      await runPromise;
      assert.equal(wakeLock.isHeld, false);

      // Also verify runWithBootstrapHeartbeat reports max_concurrent_jobs=1 on 16 GB host
      const bootHeartbeats = [];
      let bootHbSeenResolve;
      const bootHbSeen = new Promise((r) => { bootHbSeenResolve = r; });
      await runWithBootstrapHeartbeat({
        client: {
          heartbeat: async (p) => {
            bootHeartbeats.push(p);
            bootHbSeenResolve();
            return { ok: true };
          },
        },
        hostInfo: {
          machine_id: 'm_mbp16',
          hostname: 'mbp-16',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 10,
          ram_gb: 16,
          worker_version: WORKER_VERSION,
        },
        readMemoryPressureFn: async () => null,
        task: async () => {
          await bootHbSeen;
          return 'ok';
        },
      });
      assert.equal(bootHeartbeats[0]?.max_concurrent_jobs, 1);

      // Verify other RAM tiers in WorkerRunner
      const makeRunnerForRam = (ramGb, cpuCount = 12, override = null) => new WorkerRunner({
        client,
        runtime: { home: tmp, jobsDir },
        hostInfo: { machine_id: `m_${ramGb}`, hostname: `host-${ramGb}`, os_platform: 'darwin', arch: 'arm64', cpu_count: cpuCount, ram_gb: ramGb, worker_version: WORKER_VERSION },
        maxConcurrentJobs: override,
        home: tmp,
        log: () => {},
      });
      assert.equal(makeRunnerForRam(8, 8).maxConcurrentJobs, 1);
      assert.equal(makeRunnerForRam(16, 10).maxConcurrentJobs, 1);
      assert.equal(makeRunnerForRam(18, 11).maxConcurrentJobs, 1);
      assert.equal(makeRunnerForRam(20, 10).maxConcurrentJobs, 1);
      assert.equal(makeRunnerForRam(24, 10).maxConcurrentJobs, 2);
      assert.equal(makeRunnerForRam(32, 12).maxConcurrentJobs, 2);
      assert.equal(makeRunnerForRam(36, 12).maxConcurrentJobs, 2);
      assert.equal(makeRunnerForRam(48, 14).maxConcurrentJobs, 3);
      assert.equal(makeRunnerForRam(64, 16).maxConcurrentJobs, 3);
      // Explicit override on 16 GB is respected
      assert.equal(makeRunnerForRam(16, 10, 2).maxConcurrentJobs, 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('macOS wake lock spawns /usr/bin/caffeinate with -i, -m, -s, and -w <pid>, refcounts cleanly, and releases on idle', () => {
    const spawns = [];
    const lock = createWakeLock({
      platform: 'darwin',
      pid: 98765,
      spawnFn: (cmd, args, opts) => {
        const child = makeFakeChild();
        spawns.push({ cmd, args, opts, child });
        return child;
      },
    });

    assert.equal(lock.acquire(), 1);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].cmd, '/usr/bin/caffeinate');
    assert.ok(spawns[0].args.includes('-i'), 'Must include -i (prevent idle sleep)');
    assert.ok(spawns[0].args.includes('-m'), 'Must include -m (prevent disk idle sleep)');
    assert.ok(spawns[0].args.includes('-s'), 'Must include -s (prevent system sleep on AC power)');
    assert.deepEqual(spawns[0].args, ['-i', '-m', '-s', '-w', '98765']);
    assert.equal(spawns[0].child.unreffed, true);
    assert.equal(lock.isHeld, true);

    // Refcount increments without duplicate spawn
    assert.equal(lock.acquire(), 2);
    assert.equal(spawns.length, 1);
    assert.equal(lock.release(), 1);
    assert.equal(lock.isHeld, true);
    assert.equal(spawns[0].child.killedWith.length, 0);

    // Final release kills caffeinate cleanly
    assert.equal(lock.release(), 0);
    assert.deepEqual(spawns[0].child.killedWith, ['SIGTERM']);
    assert.equal(lock.isHeld, false);

    // Re-acquiring spawns fresh caffeinate -i -m -s -w <pid> and releaseAll() stops it
    assert.equal(lock.acquire(), 1);
    assert.equal(spawns.length, 2);
    assert.deepEqual(spawns[1].args, ['-i', '-m', '-s', '-w', '98765']);
    assert.equal(lock.releaseAll(), 0);
    assert.deepEqual(spawns[1].child.killedWith, ['SIGTERM']);
    assert.equal(lock.isHeld, false);
  });
});
