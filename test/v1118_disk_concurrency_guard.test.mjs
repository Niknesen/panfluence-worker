// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WORKER_VERSION } from '../src/cli.mjs';
import { cleanupJobHeavyTemps, executeJob } from '../src/pipeline.mjs';
import {
  MIN_INTERNAL_PRUNE_MAX_AGE_HOURS,
  pruneWorkerCache,
  readDiskFreeMb,
} from '../src/remote-control.mjs';
import {
  canClaimJobSlot,
  DEFAULT_CONCURRENT_CLAIM_MIN_DISK_FREE_MB,
  DEFAULT_IDLE_AUTO_PRUNE_DISK_FREE_MB,
  DEFAULT_IDLE_HARD_MIN_DISK_FREE_MB,
  DEFAULT_LOW_DISK_AUTO_PRUNE_MB,
  DEFAULT_LOW_DISK_PRUNE_MAX_AGE_HOURS,
} from '../src/resources.mjs';
import { WorkerRunner } from '../src/runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const GIB = 1024 ** 3;

function makeTmpDir(prefix = 'pf-v1118-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeHealthyMem() {
  return {
    totalBytes: 16 * GIB,
    availableBytes: 8 * GIB,
    usedBytes: 8 * GIB,
    usedRatio: 0.50,
    freeRatio: 0.50,
    source: 'memory_pressure',
  };
}

describe('v1.1.18 F657: First-Principles Disk-Aware Concurrency Guard & Safe Cleanup', () => {
  it('bumps package.json, WORKER_VERSION, and dist/cli.mjs --version to 1.1.18', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '1.1.18');
    assert.equal(WORKER_VERSION, '1.1.18');
    const distCli = path.join(ROOT, 'dist', 'cli.mjs');
    if (existsSync(distCli)) {
      const out = execFileSync(process.execPath, [distCli, '--version'], { encoding: 'utf8' }).trim();
      assert.equal(out, '1.1.18');
    }
  });

  it('canClaimJobSlot enforces 12 GB concurrent disk headroom and 1 GB idle hard floor', () => {
    assert.equal(DEFAULT_CONCURRENT_CLAIM_MIN_DISK_FREE_MB, 12_288);
    assert.equal(DEFAULT_IDLE_AUTO_PRUNE_DISK_FREE_MB, 2_048);
    assert.equal(DEFAULT_IDLE_HARD_MIN_DISK_FREE_MB, 1_024);
    assert.equal(DEFAULT_LOW_DISK_AUTO_PRUNE_MB, 6_144);
    assert.equal(DEFAULT_LOW_DISK_PRUNE_MAX_AGE_HOURS, 0.25);

    const mem = makeHealthyMem();

    // 1. disk_free_mb = 7000 MB with active = 1 -> REFUSES 2nd concurrent claim (serializes to 1)
    const tightConcurrent = canClaimJobSlot({
      activeCount: 1,
      maxConcurrentJobs: 2,
      memoryPressure: mem,
      diskFreeMb: 7_000,
    });
    assert.equal(tightConcurrent.allowed, false);
    assert.equal(tightConcurrent.reason, 'low_disk_concurrent');
    assert.equal(tightConcurrent.diskFreeMb, 7_000);
    assert.equal(tightConcurrent.requiredDiskFreeMb, 12_288);

    // 2. disk_free_mb = 7000 MB with active = 0 -> ALLOWS 1st claim
    const tightIdle = canClaimJobSlot({
      activeCount: 0,
      maxConcurrentJobs: 2,
      memoryPressure: mem,
      diskFreeMb: 7_000,
    });
    assert.equal(tightIdle.allowed, true);
    assert.equal(tightIdle.reason, null);
    assert.equal(tightIdle.diskFreeMb, 7_000);

    // 3. disk_free_mb = 16000 MB with active = 1 -> ALLOWS 2nd concurrent claim
    const roomyConcurrent = canClaimJobSlot({
      activeCount: 1,
      maxConcurrentJobs: 2,
      memoryPressure: mem,
      diskFreeMb: 16_000,
    });
    assert.equal(roomyConcurrent.allowed, true);
    assert.equal(roomyConcurrent.reason, null);

    // 4. Exact 12288 MB boundary with active = 1 -> ALLOWS
    const boundaryConcurrent = canClaimJobSlot({
      activeCount: 1,
      maxConcurrentJobs: 2,
      memoryPressure: mem,
      diskFreeMb: 12_288,
    });
    assert.equal(boundaryConcurrent.allowed, true);

    // 5. disk_free_mb < 1024 MB with active = 0 -> BLOCKS with disk_full
    const criticallyFull = canClaimJobSlot({
      activeCount: 0,
      maxConcurrentJobs: 2,
      memoryPressure: mem,
      diskFreeMb: 900,
    });
    assert.equal(criticallyFull.allowed, false);
    assert.equal(criticallyFull.reason, 'disk_full');
    assert.equal(criticallyFull.requiredDiskFreeMb, 1_024);

    // 6. Exact 1024 MB idle floor -> ALLOWS 1st claim
    const boundaryIdle = canClaimJobSlot({
      activeCount: 0,
      maxConcurrentJobs: 2,
      memoryPressure: mem,
      diskFreeMb: 1_024,
    });
    assert.equal(boundaryIdle.allowed, true);

    // 7. Unknown disk probe (null) fails open
    const unknownDisk = canClaimJobSlot({
      activeCount: 1,
      maxConcurrentJobs: 2,
      memoryPressure: mem,
      diskFreeMb: null,
    });
    assert.equal(unknownDisk.allowed, true);
  });

  it('readDiskFreeMb probes existing dirs, walks up missing child dirs, and handles errors safely', () => {
    const tmp = makeTmpDir('pf-v1118-disk-');
    try {
      const missingJobsDir = path.join(tmp, 'nested', 'jobs');
      let probedPath = null;
      const mb = readDiskFreeMb(missingJobsDir, (p) => {
        probedPath = p;
        return { bsize: 4096, bavail: 1_792_000 }; // 7000 MB
      });
      assert.equal(probedPath, path.resolve(tmp));
      assert.equal(mb, 7_000);

      assert.equal(readDiskFreeMb(tmp, () => { throw new Error('statfs unavailable'); }), null);
      assert.equal(readDiskFreeMb(tmp, () => ({ bsize: 0, bavail: 100 })), null);
      assert.equal(readDiskFreeMb(null), null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('WorkerRunner with disk_free_mb=7000 serializes 2 queued jobs 1-by-1 and logs throttled hold note', async () => {
    const tmp = makeTmpDir('pf-v1118-runner-7g-');
    try {
      const home = path.join(tmp, 'home');
      const jobsDir = path.join(home, 'jobs');
      mkdirSync(jobsDir, { recursive: true });

      const queue = [
        { job_id: 'aaaa1111aaaa1111', lease_token: 'lt1' },
        { job_id: 'bbbb2222bbbb2222', lease_token: 'lt2' },
      ];
      const claimedIds = [];
      let inFlight = 0;
      let maxSimultaneous = 0;
      let releaseFirst = null;
      const firstStarted = new Promise((r) => { releaseFirst = { resolveStart: r }; });
      let finishFirst;
      const firstDoneGate = new Promise((r) => { finishFirst = r; });
      let secondFinished;
      const secondDone = new Promise((r) => { secondFinished = r; });
      const logs = [];

      const client = {
        async heartbeat() { return { ok: true }; },
        async claim() {
          const next = queue.shift() || null;
          if (next) claimedIds.push(next.job_id);
          return { job: next };
        },
        async releaseJob() { return { ok: true }; },
      };

      const runner = new WorkerRunner({
        client,
        home,
        runtime: { jobsDir },
        hostInfo: { machine_id: 'm_7g', hostname: 'mac16', ram_gb: 16, cpu_count: 8, worker_version: WORKER_VERSION },
        pollMs: 25,
        maxBackoffMs: 50,
        maxConcurrentJobs: 2,
        autoUpdate: false,
        dryRun: true,
        readMemoryPressureFn: async () => makeHealthyMem(),
        readDiskFreeMbFn: () => 7_000,
        executeJobFn: async ({ claim }) => {
          inFlight += 1;
          maxSimultaneous = Math.max(maxSimultaneous, inFlight);
          try {
            if (claim.job_id === 'aaaa1111aaaa1111') {
              releaseFirst.resolveStart();
              await firstDoneGate;
            } else {
              secondFinished();
            }
          } finally {
            inFlight -= 1;
          }
        },
        log: (m) => logs.push(m),
      });

      const runPromise = runner.run();
      await firstStarted;
      // Wait several poll ticks while job #1 is running — job #2 MUST NOT be claimed concurrently!
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(claimedIds, ['aaaa1111aaaa1111']);
      assert.equal(maxSimultaneous, 1);
      assert.ok(
        logs.some((l) => l.includes('Holding at 1 concurrent job: disk free 7000 MB < 12288 MB')),
        `Expected throttled hold log, got: ${JSON.stringify(logs)}`,
      );

      // Now finish job #1 -> runner immediately claims job #2 when active=0 (7000 MB allows 1st job!)
      finishFirst();
      await secondDone;
      runner.stop('TEST');
      await runPromise;

      assert.deepEqual(claimedIds, ['aaaa1111aaaa1111', 'bbbb2222bbbb2222']);
      assert.equal(maxSimultaneous, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('WorkerRunner with disk_free_mb=16000 allows 2 concurrent jobs', async () => {
    const tmp = makeTmpDir('pf-v1118-runner-16g-');
    try {
      const home = path.join(tmp, 'home');
      const jobsDir = path.join(home, 'jobs');
      mkdirSync(jobsDir, { recursive: true });

      const queue = [
        { job_id: 'cccc3333cccc3333', lease_token: 'lt1' },
        { job_id: 'dddd4444dddd4444', lease_token: 'lt2' },
      ];
      let inFlight = 0;
      let maxSimultaneous = 0;
      let bothRunningResolve;
      const bothRunning = new Promise((r) => { bothRunningResolve = r; });
      let releaseAll;
      const gate = new Promise((r) => { releaseAll = r; });

      const client = {
        async heartbeat() { return { ok: true }; },
        async claim() { return { job: queue.shift() || null }; },
        async releaseJob() { return { ok: true }; },
      };

      const runner = new WorkerRunner({
        client,
        home,
        runtime: { jobsDir },
        hostInfo: { machine_id: 'm_16g', hostname: 'mac16', ram_gb: 16, cpu_count: 8, worker_version: WORKER_VERSION },
        pollMs: 20,
        maxBackoffMs: 40,
        maxConcurrentJobs: 2,
        autoUpdate: false,
        dryRun: true,
        readMemoryPressureFn: async () => makeHealthyMem(),
        readDiskFreeMbFn: () => 16_000,
        executeJobFn: async () => {
          inFlight += 1;
          maxSimultaneous = Math.max(maxSimultaneous, inFlight);
          if (inFlight >= 2) bothRunningResolve();
          try {
            await gate;
          } finally {
            inFlight -= 1;
          }
        },
      });

      const runPromise = runner.run();
      await bothRunning;
      assert.equal(maxSimultaneous, 2);
      releaseAll();
      runner.stop('TEST');
      await runPromise;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('WorkerRunner with disk_free_mb=1500 while idle runs low-disk auto-prune and blocks claim if post-prune disk < 1024 MB', async () => {
    const tmp = makeTmpDir('pf-v1118-runner-low-');
    try {
      const home = path.join(tmp, 'home');
      const jobsDir = path.join(home, 'jobs');
      mkdirSync(jobsDir, { recursive: true });

      // Seed a 20-minute-old orphaned job dir and a valid resumable checkpoint dir
      const orphanDir = path.join(jobsDir, '1111aaaa1111aaaa');
      const resumableDir = path.join(jobsDir, '2222bbbb2222bbbb');
      mkdirSync(orphanDir, { recursive: true });
      mkdirSync(resumableDir, { recursive: true });
      writeFileSync(path.join(orphanDir, 'junk.bin'), Buffer.alloc(128 * 1024));
      writeFileSync(path.join(resumableDir, 'checkpoint.json'), JSON.stringify({ job_id: '2222bbbb2222bbbb', stages: { bundle: {} } }));
      const twentyMinAgo = new Date(Date.now() - 20 * 60_000);
      utimesSync(orphanDir, twentyMinAgo, twentyMinAgo);
      utimesSync(resumableDir, twentyMinAgo, twentyMinAgo);

      // Subcase A: initial disk=1500 (< 2048) -> auto-prune runs -> re-probe reports 900 MB (< 1024) -> BLOCKS claim!
      let diskReads = 0;
      let claimCalls = 0;
      let pruneCalls = [];
      const logsA = [];
      const runnerA = new WorkerRunner({
        client: {
          async heartbeat() { return { ok: true }; },
          async claim() { claimCalls += 1; return { job: { job_id: 'eeee5555eeee5555', lease_token: 'lt' } }; },
        },
        home,
        runtime: { jobsDir },
        hostInfo: { machine_id: 'm_low', hostname: 'mac16', ram_gb: 16, cpu_count: 8, worker_version: WORKER_VERSION },
        once: true,
        pollMs: 20,
        autoUpdate: false,
        dryRun: true,
        readMemoryPressureFn: async () => makeHealthyMem(),
        readDiskFreeMbFn: () => {
          diskReads += 1;
          return diskReads === 1 ? 1_500 : 900;
        },
        pruneWorkerCacheFn: (opts) => {
          pruneCalls.push(opts);
          return pruneWorkerCache(opts);
        },
        log: (m) => logsA.push(m),
      });

      await runnerA.run();
      assert.equal(pruneCalls.length, 1);
      assert.equal(pruneCalls[0].allowSubHour, true);
      assert.equal(pruneCalls[0].maxAgeHours, 0.25);
      assert.equal(claimCalls, 0, 'Must block claim when post-prune disk_free_mb < 1024 MB');
      assert.equal(existsSync(orphanDir), false, '20-minute-old orphan should be pruned by low-disk self-defense');
      assert.equal(existsSync(resumableDir), true, 'Valid resumable checkpoint MUST NEVER be pruned');
      assert.ok(logsA.some((l) => l.includes('Disk-full safety floor') && l.includes('900 MB < 1024 MB')));

      // Subcase B: initial disk=1500 (< 2048) -> auto-prune runs -> post-prune disk is 2500 MB (>= 1024) -> ALLOWS 1st claim!
      let diskReadsB = 0;
      let claimedB = 0;
      let executedB = 0;
      let pruneCallsB = 0;
      const runnerB = new WorkerRunner({
        client: {
          async heartbeat() { return { ok: true }; },
          async claim() { claimedB += 1; return { job: { job_id: 'ffff6666ffff6666', lease_token: 'lt' } }; },
        },
        home,
        runtime: { jobsDir },
        hostInfo: { machine_id: 'm_low', hostname: 'mac16', ram_gb: 16, cpu_count: 8, worker_version: WORKER_VERSION },
        once: true,
        pollMs: 20,
        autoUpdate: false,
        dryRun: true,
        readMemoryPressureFn: async () => makeHealthyMem(),
        readDiskFreeMbFn: () => {
          diskReadsB += 1;
          return diskReadsB === 1 ? 1_500 : 2_500;
        },
        pruneWorkerCacheFn: (opts) => {
          pruneCallsB += 1;
          return pruneWorkerCache(opts);
        },
        executeJobFn: async () => { executedB += 1; },
      });

      await runnerB.run();
      assert.equal(pruneCallsB, 1);
      assert.equal(claimedB, 1);
      assert.equal(executedB, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('pruneWorkerCache supports fractional maxAgeHours only when allowSubHour=true while remote API enforces 1..168 integer hours', async () => {
    const tmp = makeTmpDir('pf-v1118-prune-subhour-');
    try {
      const home = path.join(tmp, 'home');
      const jobsDir = path.join(home, 'jobs');
      const outside = path.join(tmp, 'outside');
      mkdirSync(jobsDir, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const nowMs = Date.now();
      const age20m = new Date(nowMs - 20 * 60_000);
      const age5m = new Date(nowMs - 5 * 60_000);

      // 20m-old orphaned job dir
      const orphan20m = path.join(jobsDir, 'aa11bb22cc33dd44');
      mkdirSync(orphan20m, { recursive: true });
      writeFileSync(path.join(orphan20m, 'temp.bin'), Buffer.alloc(64 * 1024));
      utimesSync(orphan20m, age20m, age20m);

      // 20m-old completed job dir (checkpoint with status=completed)
      const completed20m = path.join(jobsDir, 'bb22cc33dd44ee55');
      mkdirSync(completed20m, { recursive: true });
      writeFileSync(path.join(completed20m, 'checkpoint.json'), JSON.stringify({ job_id: 'bb22cc33dd44ee55', status: 'completed' }));
      utimesSync(completed20m, age20m, age20m);

      // 5m-old orphan (younger than 15m -> MUST be kept)
      const orphan5m = path.join(jobsDir, 'cc33dd44ee55ff66');
      mkdirSync(orphan5m, { recursive: true });
      utimesSync(orphan5m, age5m, age5m);

      // 20m-old active job dir (MUST be kept)
      const active20m = path.join(jobsDir, 'dd44ee55ff660011');
      mkdirSync(active20m, { recursive: true });
      utimesSync(active20m, age20m, age20m);

      // 20m-old resumable job dir with stray .render_lanes-* and .source_contact-* in out/
      const resumable20m = path.join(jobsDir, 'ee55ff6600112233');
      const strayLanes = path.join(resumable20m, 'out', '.render_lanes-xyz');
      const strayContact = path.join(resumable20m, 'out', '.source_contact-abc');
      mkdirSync(strayLanes, { recursive: true });
      mkdirSync(strayContact, { recursive: true });
      writeFileSync(path.join(resumable20m, 'checkpoint.json'), JSON.stringify({ job_id: 'ee55ff6600112233', stages: { voice: {} } }));
      writeFileSync(path.join(strayLanes, 'lane_0.mp4'), Buffer.alloc(32 * 1024));
      writeFileSync(path.join(strayContact, 'c.jpg'), Buffer.alloc(16 * 1024));
      utimesSync(strayLanes, age20m, age20m);
      utimesSync(strayContact, age20m, age20m);
      utimesSync(resumable20m, age20m, age20m);

      // Symlink escaping home -> MUST NEVER be followed or deleted
      const outsidePrecious = path.join(outside, 'precious');
      mkdirSync(outsidePrecious, { recursive: true });
      writeFileSync(path.join(outsidePrecious, 'keep.txt'), 'do-not-delete');
      symlinkSync(outsidePrecious, path.join(jobsDir, 'ff66001122334455'));

      // 1. Default allowSubHour=false clamps 0.25 -> 1h (nothing 20m old is pruned)
      const defaultRes = pruneWorkerCache({
        home,
        jobsDir,
        activeJobIds: new Set(['dd44ee55ff660011']),
        maxAgeHours: 0.25,
        nowMs,
      });
      assert.equal(defaultRes.removed_count, 0);
      assert.equal(existsSync(orphan20m), true);

      // 2. Internal allowSubHour=true with 0.25h (15m) prunes 20m-old orphans/completed/stray temps ONLY
      assert.ok(MIN_INTERNAL_PRUNE_MAX_AGE_HOURS > 0 && MIN_INTERNAL_PRUNE_MAX_AGE_HOURS < 0.25);
      const lowDiskRes = pruneWorkerCache({
        home,
        jobsDir,
        activeJobIds: new Set(['dd44ee55ff660011']),
        maxAgeHours: 0.25,
        allowSubHour: true,
        nowMs,
      });
      assert.equal(lowDiskRes.removed_count, 4); // orphan20m, completed20m, strayLanes, strayContact
      assert.equal(existsSync(orphan20m), false);
      assert.equal(existsSync(completed20m), false);
      assert.equal(existsSync(strayLanes), false);
      assert.equal(existsSync(strayContact), false);
      assert.equal(existsSync(orphan5m), true);
      assert.equal(existsSync(active20m), true);
      assert.equal(existsSync(resumable20m), true);
      assert.equal(existsSync(path.join(resumable20m, 'checkpoint.json')), true);
      assert.equal(existsSync(path.join(outsidePrecious, 'keep.txt')), true);

      // 3. Remote-control API still rejects fractional max_age_hours (0.25) as invalid_max_age_hours
      const acks = [];
      const runner = new WorkerRunner({
        client: {
          async heartbeat() { return { ok: true }; },
          async ackCommand(a) { acks.push(a); return { ok: true }; },
        },
        home,
        runtime: { jobsDir },
        hostInfo: { machine_id: 'm_rc', hostname: 'mac', worker_version: WORKER_VERSION },
      });
      await runner._executeRemoteCommand({ id: 'cmd_frac', action: 'prune_cache', params: { max_age_hours: 0.25 } });
      assert.equal(acks[0].status, 'failed');
      assert.equal(acks[0].result.error, 'invalid_max_age_hours');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('cleanupJobHeavyTemps cleans Stage 4 frames/proxies/lanes/previews safely with strict symlink confinement', () => {
    const tmp = makeTmpDir('pf-v1118-cleanup-');
    try {
      const outside = path.join(tmp, 'outside');
      mkdirSync(outside, { recursive: true });
      const outsideSecret = path.join(outside, 'keep.txt');
      writeFileSync(outsideSecret, 'untouched');

      const jobRoot = path.join(tmp, 'job_abc123');
      const inputsDir = path.join(jobRoot, 'inputs');
      const workDir = path.join(jobRoot, 'work');
      const outDir = path.join(jobRoot, 'out');
      mkdirSync(path.join(outDir, '.render_proxies-1'), { recursive: true });
      mkdirSync(path.join(outDir, '.render_lanes-1'), { recursive: true });
      mkdirSync(path.join(outDir, '.source_contact-1'), { recursive: true });
      mkdirSync(path.join(outDir, 'frames'), { recursive: true });
      mkdirSync(path.join(workDir, 'preview'), { recursive: true });
      mkdirSync(inputsDir, { recursive: true });

      writeFileSync(path.join(jobRoot, 'checkpoint.json'), JSON.stringify({ job_id: 'job_abc123', stages: { render: {} } }));
      writeFileSync(path.join(jobRoot, 'bundle.json'), JSON.stringify({ job_id: 'job_abc123' }));
      writeFileSync(path.join(inputsDir, 'source.mp4'), Buffer.alloc(64 * 1024));
      writeFileSync(path.join(workDir, 'index.html'), '<html></html>');
      writeFileSync(path.join(workDir, 'packaging.json'), '{}');
      writeFileSync(path.join(workDir, 'preview_sheet.jpg'), Buffer.alloc(16 * 1024));
      writeFileSync(path.join(workDir, 'preview_sheet_1.jpg'), Buffer.alloc(16 * 1024));
      writeFileSync(path.join(workDir, 'preview', 'frame_0001.jpg'), Buffer.alloc(8 * 1024));
      writeFileSync(path.join(outDir, 'reel.mp4'), Buffer.alloc(32 * 1024));
      writeFileSync(path.join(outDir, 'poster.jpg'), Buffer.alloc(8 * 1024));
      writeFileSync(path.join(outDir, 'video_only.mp4'), Buffer.alloc(32 * 1024));
      writeFileSync(path.join(outDir, 'master_audio.wav'), Buffer.alloc(16 * 1024));
      writeFileSync(path.join(outDir, 'frame_0001.png'), Buffer.alloc(32 * 1024));
      writeFileSync(path.join(outDir, 'frames', '0001.png'), Buffer.alloc(32 * 1024));
      writeFileSync(path.join(outDir, '.render_proxies-1', 'p.mp4'), Buffer.alloc(32 * 1024));
      writeFileSync(path.join(outDir, '.render_lanes-1', 'l.mp4'), Buffer.alloc(32 * 1024));
      writeFileSync(path.join(outDir, '.source_contact-1', 'c.jpg'), Buffer.alloc(8 * 1024));

      // Place symlink inside out/ pointing outside jobRoot -> MUST NEVER touch outside target!
      symlinkSync(outside, path.join(outDir, '.render_proxies-escape'));
      symlinkSync(outsideSecret, path.join(outDir, 'escape.png'));

      // 1. Post-Stage-4 mode (includeAllCompleted=false): removes heavy temps, keeps checkpoint + upload files
      const stage4Clean = cleanupJobHeavyTemps(jobRoot, {
        includeAllCompleted: false,
        keepPaths: [path.join(outDir, 'reel.mp4'), path.join(outDir, 'poster.jpg')],
      });
      assert.ok(stage4Clean.removedCount >= 9);
      assert.ok(stage4Clean.freedBytes > 100 * 1024);
      assert.equal(existsSync(path.join(outDir, '.render_proxies-1')), false);
      assert.equal(existsSync(path.join(outDir, '.render_lanes-1')), false);
      assert.equal(existsSync(path.join(outDir, '.source_contact-1')), false);
      assert.equal(existsSync(path.join(outDir, 'frames')), false);
      assert.equal(existsSync(path.join(outDir, 'frame_0001.png')), false);
      assert.equal(existsSync(path.join(outDir, 'video_only.mp4')), false);
      assert.equal(existsSync(path.join(outDir, 'master_audio.wav')), false);
      assert.equal(existsSync(path.join(workDir, 'preview')), false);
      assert.equal(existsSync(path.join(workDir, 'preview_sheet.jpg')), false);
      assert.equal(existsSync(path.join(workDir, 'preview_sheet_1.jpg')), false);
      // Preserved for Stage 5 upload / resumable checkpoint:
      assert.equal(existsSync(path.join(outDir, 'reel.mp4')), true);
      assert.equal(existsSync(path.join(outDir, 'poster.jpg')), true);
      assert.equal(existsSync(path.join(workDir, 'index.html')), true);
      assert.equal(existsSync(path.join(workDir, 'packaging.json')), true);
      assert.equal(existsSync(path.join(inputsDir, 'source.mp4')), true);
      assert.equal(existsSync(path.join(jobRoot, 'checkpoint.json')), true);
      assert.equal(readFileSync(outsideSecret, 'utf8'), 'untouched');

      // 2. Completed mode (includeAllCompleted=true): removes checkpoint, bundle, inputs/, work/, out/ safely
      const completedClean = cleanupJobHeavyTemps(jobRoot, { includeAllCompleted: true });
      assert.ok(completedClean.removedCount > 0);
      assert.equal(existsSync(path.join(jobRoot, 'checkpoint.json')), false);
      assert.equal(existsSync(path.join(jobRoot, 'bundle.json')), false);
      assert.equal(existsSync(path.join(inputsDir, 'source.mp4')), false);
      assert.equal(existsSync(path.join(workDir, 'index.html')), false);
      assert.equal(existsSync(path.join(outDir, 'reel.mp4')), false);
      assert.equal(readFileSync(outsideSecret, 'utf8'), 'untouched');

      // 3. Symlinked jobRoot itself MUST be refused completely
      const symJobRoot = path.join(tmp, 'job_symlink');
      symlinkSync(outside, symJobRoot);
      const symRes = cleanupJobHeavyTemps(symJobRoot, { includeAllCompleted: true });
      assert.equal(symRes.removedCount, 0);
      assert.equal(readFileSync(outsideSecret, 'utf8'), 'untouched');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('executeJob deletes the completed job directory completely after Stage 5 upload + completeJob', async () => {
    const tmp = makeTmpDir('pf-v1118-exec-clean-');
    try {
      const jobsDir = path.join(tmp, 'jobs');
      mkdirSync(jobsDir, { recursive: true });
      const jobId = 'a1b2c3d4e5f60718';
      const jobRoot = path.join(jobsDir, jobId);

      const uploadedFiles = [];
      const client = {
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 5 },
        async getBundle() {
          return { job_id: jobId, prompt: 'test', assets: [], voice_mode: 'none' };
        },
        async reportProgress() { return { ok: true }; },
        async getUploadUrls(_id, { files }) {
          const uploads = {};
          for (const f of files) uploads[f] = { url: `https://upload.example/${f}`, content_type: 'application/octet-stream' };
          return { uploads };
        },
        async uploadFile(url, filePath) {
          assert.equal(existsSync(filePath), true);
          uploadedFiles.push(path.basename(filePath));
        },
        async completeJob() { return { status: 'completed' }; },
      };

      const done = await executeJob({
        client,
        claim: { job_id: jobId, lease_token: 'lease_1' },
        runtime: { jobsDir },
        hostInfo: { worker_version: WORKER_VERSION },
        dryRun: true,
        voiceFn: async () => ({ audioPath: null, engine: 'none', voiceId: '', wordsManifest: { duration_s: 3, words: [] } }),
        directorFn: async ({ workDir }) => {
          const htmlPath = path.join(workDir, 'index.html');
          const pkgPath = path.join(workDir, 'packaging.json');
          writeFileSync(htmlPath, '<html><body>ok</body></html>');
          writeFileSync(pkgPath, JSON.stringify({ title: 'ok' }));
          // Simulate preview sheets & preview frames left by Director Stage 3
          mkdirSync(path.join(workDir, 'preview'), { recursive: true });
          writeFileSync(path.join(workDir, 'preview_sheet.jpg'), Buffer.alloc(16 * 1024));
          writeFileSync(path.join(workDir, 'preview', 'frame_0001.jpg'), Buffer.alloc(8 * 1024));
          return { htmlPath, pkgPath, mixManifest: null, authoredBy: 'test' };
        },
        renderFn: async ({ outDir }) => {
          const reelPath = path.join(outDir, 'reel.mp4');
          const posterPath = path.join(outDir, 'poster.jpg');
          writeFileSync(reelPath, Buffer.alloc(64 * 1024));
          writeFileSync(posterPath, Buffer.alloc(8 * 1024));
          // Simulate stray Stage 4 temps
          mkdirSync(path.join(outDir, '.render_proxies-stray'), { recursive: true });
          writeFileSync(path.join(outDir, '.render_proxies-stray', 'p.mp4'), Buffer.alloc(16 * 1024));
          writeFileSync(path.join(outDir, 'frame_0001.png'), Buffer.alloc(16 * 1024));
          return { reelPath, posterPath, fps: 30, width: 1080, height: 1920, durationS: 3, totalFrames: 90 };
        },
      });

      assert.equal(done.status, 'completed');
      assert.deepEqual(uploadedFiles.sort(), ['packaging.json', 'poster.jpg', 'reel.mp4']);
      assert.equal(existsSync(jobRoot), false, 'Completed job directory MUST be completely deleted after upload + completeJob');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
