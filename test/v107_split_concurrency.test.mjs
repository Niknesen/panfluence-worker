import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  getAutoStartStatus,
  installAutoStart,
  readWorkerConfig,
  runWorkerShPath,
  saveWorkerConfig,
} from '../src/autostart.mjs';
import { parseArgs, usageText, WORKER_VERSION } from '../src/cli.mjs';
import { WorkerApiError } from '../src/client.mjs';
import { executeJob, WorkerInterruptedError } from '../src/pipeline.mjs';
import {
  clearProviderDegraded,
  getAiAuthHealthSnapshot,
  markProviderDegraded,
  resetProviderHealth,
} from '../src/director.mjs';
import {
  defaultInteractivePrompt,
  ensureInteractiveAiAuth,
  pidFilePath,
  probeClaudeAuthStatus,
  probeCodexAuthStatus,
} from '../src/platform.mjs';
import {
  canClaimJobSlot,
  computeMaxConcurrentJobs,
  computeMaxConcurrentRenders,
  DEFAULT_CLAIM_RAM_USAGE_RATIO,
  formatConcurrencySummary,
  RenderSemaphore,
} from '../src/resources.mjs';
import { WorkerRunner } from '../src/runner.mjs';

const GB = 1024 ** 3;

function makeTmpDir(prefix = 'pf-v107-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('v1.0.7 Split Concurrency (3x parallel authoring + RAM-safe Stage 4 render semaphore)', () => {
  it('computes first-principles physical-RAM maxConcurrentJobs (<=20GB or <=4 cores -> 1, 21-36GB & >=5 cores -> 2, >36GB & >=6 cores -> 3) and raises for --max-renders', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.20');
    assert.equal(WORKER_VERSION, '1.1.20');

    // Pro / Workstation (> 36 GiB RAM and >= 6 CPU cores) -> 3
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 48 * GB, cpuCount: 6 }), 3);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 48 * GB, cpuCount: 12 }), 3);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 64 * GB, cpuCount: 16 }), 3);

    // Mid-range / 21-36 GiB machines with >= 5 cores (or > 36 GiB with 5 cores) -> 2
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 24 * GB, cpuCount: 6 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 24 * GB, cpuCount: 10 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 32 * GB, cpuCount: 12 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 36 * GB, cpuCount: 12 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 48 * GB, cpuCount: 5 }), 2);

    // <= 20 GiB RAM (8 / 12 / 16 / 18 / 20 GiB laptops) or <= 4 CPU cores -> 1
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 20 * GB, cpuCount: 8 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 18 * GB, cpuCount: 11 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GB, cpuCount: 8 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 12 * GB, cpuCount: 8 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 8 * GB, cpuCount: 8 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 6 * GB, cpuCount: 8 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 4 * GB, cpuCount: 4 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GB, cpuCount: 4 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GB, cpuCount: 2 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 32 * GB, cpuCount: 1 }), 1);

    // Explicit --max-jobs override (1..6)
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GB, cpuCount: 8, override: 5 }), 5);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GB, cpuCount: 8, override: 1 }), 1);

    // If --max-renders=N > maxConcurrentJobs, raise maxConcurrentJobs to at least N
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 8 * GB, cpuCount: 4, minJobs: 3 }), 3);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 4 * GB, cpuCount: 2, minJobs: 2 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GB, cpuCount: 8, override: 1, minJobs: 3 }), 3);

    // Stage 4 render cap remains strictly RAM-safe (1 on <=18 GB, 2 on >=24 GB)
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 16 * GB, cpuCount: 10 }), 1);
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 18 * GB, cpuCount: 11 }), 1);
    assert.equal(computeMaxConcurrentRenders({ totalMemBytes: 24 * GB, cpuCount: 10 }), 2);

    // Summary string formatting
    assert.equal(
      formatConcurrencySummary({ maxConcurrentJobs: 3, maxConcurrentRenders: 1 }),
      '3 authoring / 1 render at a time (RAM guard active)',
    );
    assert.equal(
      formatConcurrencySummary({ maxConcurrentJobs: 3, maxConcurrentRenders: 2, maxRamPct: 85 }),
      '3 authoring / 2 renders at a time (85% RAM guard active)',
    );
  });

  it('parses --max-jobs / PANFLUENCE_MAX_JOBS / --max-renders, persists in config, and stays backwards-compatible with v1.0.6 config.json', async () => {
    const cliFlag = parseArgs(['--foreground', '--token=pflw_tok', '--max-jobs=4', '--max-renders=2'], {});
    assert.equal(cliFlag.maxJobs, 4);
    assert.equal(cliFlag.maxRenders, 2);

    const splitFlag = parseArgs(['--foreground', '--token=pflw_tok', '--max-jobs', '6'], {});
    assert.equal(splitFlag.maxJobs, 6);

    const fromEnv = parseArgs(['--foreground', '--token=pflw_tok'], { PANFLUENCE_MAX_JOBS: '5', PANFLUENCE_MAX_RENDERS: '2' });
    assert.equal(fromEnv.maxJobs, 5);
    assert.equal(fromEnv.maxRenders, 2);

    assert.throws(() => parseArgs(['--token=pflw_tok', '--max-jobs=0'], {}), /--max-jobs/);
    assert.throws(() => parseArgs(['--token=pflw_tok', '--max-jobs=7'], {}), /--max-jobs/);
    assert.throws(() => parseArgs(['--token=pflw_tok', '--max-jobs=2.5'], {}), /--max-jobs/);
    assert.throws(() => parseArgs(['--token=pflw_tok', '--max-jobs='], {}), /--max-jobs/);
    assert.throws(() => parseArgs(['--token=pflw_tok'], { PANFLUENCE_MAX_JOBS: 'bad' }), /--max-jobs/);
    assert.ok(usageText().includes('--max-jobs=<N>'));

    const home = makeTmpDir('pf-v107-cfg-');
    try {
      // Backwards compatibility: v1.0.6 config.json without maxJobs loads cleanly with maxJobs: null
      const legacyPath = path.join(home, 'config.json');
      writeFileSync(legacyPath, JSON.stringify({
        version: 1,
        apiUrl: 'https://panfluence.com',
        token: 'pflw_legacy_v106',
        machineName: 'old-mac',
        pollMs: 5000,
        leaseTtlS: 180,
        maxRenders: 2,
        bootstrap: true,
      }), 'utf8');
      const legacyCfg = readWorkerConfig({ home });
      assert.equal(legacyCfg?.token, 'pflw_legacy_v106');
      assert.equal(legacyCfg?.maxJobs, null);
      assert.equal(legacyCfg?.maxRenders, 2);

      const parsedLegacy = parseArgs(['--foreground'], {}, { config: legacyCfg });
      assert.equal(parsedLegacy.maxJobs, null);
      assert.equal(parsedLegacy.maxRenders, 2);

      // Save + read + installAutoStart + getAutoStartStatus with maxJobs + maxRenders
      saveWorkerConfig(
        { token: 'pflw_v107_tok', apiUrl: 'https://panfluence.com', maxJobs: 4, maxRenders: 2 },
        { home, platform: 'linux' },
      );
      const savedCfg = readWorkerConfig({ home });
      assert.equal(savedCfg?.maxJobs, 4);
      assert.equal(savedCfg?.maxRenders, 2);

      await installAutoStart({
        token: 'pflw_v107_tok',
        apiUrl: 'https://panfluence.com',
        maxJobs: 4,
        maxRenders: 2,
        home,
        homedir: home,
        platform: 'darwin',
        entryPath: '/Users/alice/.panfluence/worker-app/bin/panfluence-worker.mjs',
        stageApp: false,
        createDesktopLauncher: false,
        execFileFn: async () => ({ stdout: '', stderr: '' }),
      });
      const sh = readFileSync(runWorkerShPath(home), 'utf8');
      assert.ok(sh.includes('--max-jobs=4'), 'Wrapper must forward --max-jobs=4');
      assert.ok(sh.includes('--max-renders=2'), 'Wrapper must forward --max-renders=2');

      const st = await getAutoStartStatus({
        home,
        homedir: home,
        platform: 'darwin',
        execFileFn: async () => ({ stdout: '', stderr: '' }),
      });
      assert.equal(st.maxConcurrentJobs, 4);
      assert.equal(st.maxConcurrentRenders, 2);
      assert.equal(st.parallelJobs, '4 authoring / 2 renders at a time (RAM guard active)');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('3 jobs run Stages 1-3 concurrently (overlapping timestamps) while Stage 4 strictly serializes to maxConcurrentRenders=1 on 16 GB laptop', async () => {
    const tmp = makeTmpDir('pf-v107-3x-');
    try {
      const jobsDir = path.join(tmp, 'jobs');
      const queue = [
        { job_id: 'job_p1', lease_token: 'lt_p1' },
        { job_id: 'job_p2', lease_token: 'lt_p2' },
        { job_id: 'job_p3', lease_token: 'lt_p3' },
      ];
      const completed = new Set();
      const authorIntervals = new Map();
      const renderIntervals = new Map();
      let activeAuthors = 0;
      let peakAuthors = 0;
      let activeRenders = 0;
      let peakRenders = 0;

      // Barrier ensuring all 3 jobs truly overlap inside Stage 3 authoring simultaneously
      let allThreeAuthoringResolve;
      const allThreeAuthoring = new Promise((r) => { allThreeAuthoringResolve = r; });

      const client = {
        heartbeat: async () => ({ ok: true, lease_renewed: true }),
        claim: async () => ({ job: queue.shift() || null }),
        getBundle: async (jobId) => ({
          job_id: jobId,
          template_id: 'tpl_test',
          topic: `Topic ${jobId}`,
          assets: [],
        }),
        reportProgress: async () => ({ ok: true }),
        getUploadUrls: async (jobId, { files }) => ({
          uploads: Object.fromEntries(files.map((f) => [f, { url: `https://storage.local/${jobId}/${f}`, headers: {} }])),
        }),
        uploadFile: async () => 128,
        completeJob: async (jobId) => {
          completed.add(jobId);
          if (completed.size === 3) {
            runner.stop('all_3_done');
          }
          return { ok: true, status: 'needs_review' };
        },
        failJob: async () => ({ ok: true }),
      };

      let runner;
      runner = new WorkerRunner({
        client,
        runtime: { home: tmp, jobsDir, ffmpegPath: '/usr/bin/ffmpeg' },
        hostInfo: {
          machine_id: 'm_16gb',
          hostname: 'macbook-16gb',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 10,
          ram_gb: 16,
          worker_version: WORKER_VERSION,
        },
        maxConcurrentJobs: 3,
        pollMs: 15,
        renderRamPollMs: 15,
        home: tmp,
        // 84% RAM: > 80% 2nd-render guard, < 92% 1st-render guard & < 95% claim guard -> MUST still claim all 3!
        readMemoryPressureFn: async () => ({ usedRatio: 0.84 }),
        executeJobFn: (args) => executeJob({
          ...args,
          voiceFn: async ({ workDir }) => {
            const audioPath = path.join(workDir, 'voice.wav');
            writeFileSync(audioPath, Buffer.alloc(64, 1));
            return { audioPath, provider: 'mock', voice: 'mock', durationS: 2.0 };
          },
          transcribeFn: async () => ({ words: [{ word: 'hello', start: 0, end: 0.5 }], source: 'mock' }),
          authorFn: async ({ bundle, workDir }) => {
            const start = Date.now();
            activeAuthors += 1;
            peakAuthors = Math.max(peakAuthors, activeAuthors);
            if (activeAuthors === 3) {
              allThreeAuthoringResolve();
            }
            // Wait until all 3 jobs are authoring simultaneously (proves 3x parallel Stage 3!)
            await Promise.race([
              allThreeAuthoring,
              new Promise((r) => setTimeout(r, 2_000)),
            ]);
            await new Promise((r) => setTimeout(r, 25));
            const end = Date.now();
            activeAuthors -= 1;
            authorIntervals.set(bundle.job_id, { start, end });

            const htmlPath = path.join(workDir, 'index.html');
            const pkgPath = path.join(workDir, 'packaging.json');
            writeFileSync(htmlPath, '<html><body>ok</body></html>', 'utf8');
            writeFileSync(pkgPath, JSON.stringify({ title: 'Test', lines: ['Test'] }), 'utf8');
            return { htmlPath, pkgPath, provider: 'mock', mixManifest: null };
          },
          renderFn: async ({ bundle, outDir }) => {
            const start = Date.now();
            activeRenders += 1;
            peakRenders = Math.max(peakRenders, activeRenders);
            await new Promise((r) => setTimeout(r, 55));
            const end = Date.now();
            activeRenders -= 1;
            renderIntervals.set(bundle.job_id, { start, end });

            const reelPath = path.join(outDir, 'reel.mp4');
            writeFileSync(reelPath, Buffer.alloc(2048, 2));
            return { reelPath, posterPath: null, fps: 30, width: 1080, height: 1920, durationS: 2, totalFrames: 60 };
          },
        }),
        log: () => {},
      });

      assert.equal(runner.maxConcurrentJobs, 3);
      assert.equal(runner.maxConcurrentRenders, 1);

      await runner.run();

      assert.equal(completed.size, 3, 'All 3 jobs must complete end-to-end');
      assert.equal(peakAuthors, 3, 'All 3 jobs MUST run Stage 3 authoring concurrently');
      assert.equal(peakRenders, 1, 'Stage 4 render MUST strictly serialize to 1 on a 16 GB machine');
      assert.equal(runner.renderSemaphore.activeCount, 0, 'Render semaphore must be fully released after completion');

      // Verify overlapping Stage 3 timestamps: max(starts) < min(ends)
      const aList = [...authorIntervals.values()];
      assert.equal(aList.length, 3);
      const maxAuthorStart = Math.max(...aList.map((x) => x.start));
      const minAuthorEnd = Math.min(...aList.map((x) => x.end));
      assert.ok(maxAuthorStart < minAuthorEnd, `Expected all 3 Stage 3 intervals to overlap (maxStart=${maxAuthorStart}, minEnd=${minAuthorEnd})`);

      // Verify strictly non-overlapping Stage 4 intervals: sorted[i].end <= sorted[i+1].start
      const rList = [...renderIntervals.values()].sort((a, b) => a.start - b.start);
      assert.equal(rList.length, 3);
      assert.ok(rList[0].end <= rList[1].start, `Stage 4 render 0 (${rList[0].start}-${rList[0].end}) overlapped render 1 (${rList[1].start}-${rList[1].end})`);
      assert.ok(rList[1].end <= rList[2].start, `Stage 4 render 1 (${rList[1].start}-${rList[1].end}) overlapped render 2 (${rList[2].start}-${rList[2].end})`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('maintains active lease heartbeats for waiting Stage 4 jobs and aborts immediately on runner.stop() without leaking worker.pid', async () => {
    const tmp = makeTmpDir('pf-v107-hb-stop-');
    try {
      const jobsDir = path.join(tmp, 'jobs');
      const queue = [
        { job_id: 'job_hold_r', lease_token: 'lt_hold' },
        { job_id: 'job_wait_r', lease_token: 'lt_wait' },
      ];
      const heartbeatsByJob = new Map();
      let job2WaitingResolve;
      const job2Waiting = new Promise((r) => { job2WaitingResolve = r; });
      let releaseJob1Render;
      const job1RenderGate = new Promise((r) => { releaseJob1Render = r; });
      let job2RenderStarted = false;
      let job2AbortedErr = null;

      const client = {
        heartbeat: async (payload) => {
          if (payload.active_job_id) {
            heartbeatsByJob.set(payload.active_job_id, (heartbeatsByJob.get(payload.active_job_id) || 0) + 1);
          }
          return { ok: true, lease_renewed: true };
        },
        claim: async () => ({ job: queue.shift() || null }),
      };

      const runner = new WorkerRunner({
        client,
        runtime: { home: tmp, jobsDir },
        hostInfo: {
          machine_id: 'm_wait_hb',
          hostname: 'macbook-16gb',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 8,
          ram_gb: 16,
          worker_version: WORKER_VERSION,
        },
        maxConcurrentJobs: 2,
        pollMs: 15,
        leaseTtlS: 30,
        backoffHeartbeatChunkMs: 60, // fast heartbeat loop for test verification
        renderRamPollMs: 20,
        home: tmp,
        readMemoryPressureFn: async () => ({ usedRatio: 0.45 }),
        executeJobFn: async ({ claim, renderSemaphore, signal }) => {
          let release;
          try {
            release = await renderSemaphore.acquire({
              jobId: claim.job_id,
              signal,
              createAbortError: (msg) => new WorkerInterruptedError(msg),
              onWait: () => {
                if (claim.job_id === 'job_wait_r') job2WaitingResolve();
              },
            });
          } catch (err) {
            if (claim.job_id === 'job_wait_r') job2AbortedErr = err;
            throw err;
          }
          try {
            if (claim.job_id === 'job_hold_r') {
              await job1RenderGate;
            } else {
              job2RenderStarted = true;
            }
          } finally {
            release();
          }
        },
        log: () => {},
      });

      const runPromise = runner.run();
      await job2Waiting;
      assert.equal(runner.renderSemaphore.activeCount, 1);
      assert.equal(runner.renderSemaphore.queueLength, 1);

      // Let lease heartbeats tick while job_wait_r is waiting on the render semaphore
      const deadline = Date.now() + 2_000;
      while (((heartbeatsByJob.get('job_hold_r') || 0) < 2 || (heartbeatsByJob.get('job_wait_r') || 0) < 2) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok((heartbeatsByJob.get('job_hold_r') || 0) >= 2, 'Active rendering job must keep receiving lease heartbeats');
      assert.ok((heartbeatsByJob.get('job_wait_r') || 0) >= 2, 'Waiting Stage 4 job MUST keep receiving lease heartbeats');

      // Stop runner: job_wait_r MUST abort immediately, then release job_hold_r and verify clean exit + pid cleanup
      const tStop = Date.now();
      runner.stop('SIGTERM');
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(job2AbortedErr instanceof WorkerInterruptedError, 'Waiting job must immediately reject with WorkerInterruptedError on stop()');
      assert.equal(runner.renderSemaphore.queueLength, 0, 'Semaphore queue must empty immediately on stop()');
      assert.equal(job2RenderStarted, false, 'Aborted waiting job must never enter renderFn');

      releaseJob1Render();
      await runPromise;
      assert.ok(Date.now() - tStop < 2_000);
      assert.equal(runner.renderSemaphore.activeCount, 0);
      assert.equal(existsSync(pidFilePath(tmp)), false, 'worker.pid must not leak on stop()');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('aborts waiting Stage 4 job immediately on fatal 401 and releases semaphore slot in finally{} on render error', async () => {
    // (a) Render error releases semaphore slot so next queued job enters Stage 4 without deadlock
    const sem = new RenderSemaphore({
      maxConcurrentRenders: 1,
      readMemoryPressureFn: async () => ({ usedRatio: 0.4 }),
      ramPollMs: 15,
    });
    const r1 = await sem.acquire({ jobId: 'err_1' });
    let job2GotSlot = false;
    const p2 = sem.acquire({ jobId: 'ok_2' }).then((r2) => {
      job2GotSlot = true;
      return r2;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(job2GotSlot, false);
    try {
      throw new Error('simulated ffmpeg crash');
    } catch {
      // finally releases slot even on error (and idempotent double-release never goes negative)
    } finally {
      r1();
      r1();
    }
    const r2 = await p2;
    assert.equal(job2GotSlot, true);
    assert.equal(sem.activeCount, 1);
    r2();
    assert.equal(sem.activeCount, 0);

    // R2 regression: destroyed semaphore immediately rejects late acquire() without arming timers
    sem.destroy();
    await assert.rejects(() => sem.acquire({ jobId: 'late_after_destroy' }), /aborted/i);

    // (b) Fatal 401 from lease heartbeat aborts waiting Stage 4 job immediately and cleans up worker.pid
    const tmp = makeTmpDir('pf-v107-401-');
    try {
      const jobsDir = path.join(tmp, 'jobs');
      const queue = [
        { job_id: 'job_401_a', lease_token: 'lt_a' },
        { job_id: 'job_401_b', lease_token: 'lt_b' },
      ];
      let trigger401 = false;
      let waitingBResolve;
      const waitingB = new Promise((r) => { waitingBResolve = r; });

      const runner = new WorkerRunner({
        client: {
          heartbeat: async () => {
            if (trigger401) {
              throw new WorkerApiError('Token revoked', { status: 401, fatal: true });
            }
            return { ok: true };
          },
          claim: async () => ({ job: queue.shift() || null }),
        },
        runtime: { home: tmp, jobsDir },
        hostInfo: {
          machine_id: 'm_401',
          hostname: 'macbook-16gb',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 8,
          ram_gb: 16,
          worker_version: WORKER_VERSION,
        },
        maxConcurrentJobs: 2,
        pollMs: 15,
        backoffHeartbeatChunkMs: 40,
        renderRamPollMs: 15,
        home: tmp,
        readMemoryPressureFn: async () => ({ usedRatio: 0.93 }), // >= 92% -> blocks 1st render on RAM ceiling
        executeJobFn: async ({ claim, renderSemaphore, signal }) => {
          const release = await renderSemaphore.acquire({
            jobId: claim.job_id,
            signal,
            onWait: () => {
              if (claim.job_id === 'job_401_b') waitingBResolve();
            },
          });
          release();
        },
        log: () => {},
      });

      const runTask = runner.run();
      await waitingB;
      assert.equal(runner.renderSemaphore.queueLength, 2);
      // Revoke token -> lease heartbeat returns 401 -> must abort both waiters immediately!
      trigger401 = true;
      await assert.rejects(
        () => runTask,
        (err) => err instanceof WorkerApiError && err.fatal && err.status === 401,
      );
      assert.equal(runner.renderSemaphore.queueLength, 0);
      assert.equal(runner.renderSemaphore.activeCount, 0);
      assert.equal(existsSync(pidFilePath(tmp)), false, 'worker.pid must be cleaned up after fatal 401');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces 95% OOM claim guard separately from 92%/80% Stage 4 render semaphore', () => {
    assert.equal(DEFAULT_CLAIM_RAM_USAGE_RATIO, 0.95);
    assert.equal(canClaimJobSlot({ activeCount: 0, maxConcurrentJobs: 3, memoryPressure: { usedRatio: 0.94 } }).allowed, true);
    assert.equal(canClaimJobSlot({ activeCount: 2, maxConcurrentJobs: 3, memoryPressure: { usedRatio: 0.88 } }).allowed, true);
    const oom = canClaimJobSlot({ activeCount: 0, maxConcurrentJobs: 3, memoryPressure: { usedRatio: 0.95 } });
    assert.equal(oom.allowed, false);
    assert.equal(oom.reason, 'ram_ceiling');
    const capped = canClaimJobSlot({ activeCount: 3, maxConcurrentJobs: 3, memoryPressure: { usedRatio: 0.40 } });
    assert.equal(capped.allowed, false);
    assert.equal(capped.reason, 'concurrency_cap');
  });

  it('probes Claude/Codex auth status and runs interactive --install login only on TTY (never hangs non-interactively)', async () => {
    // JSON loggedIn=false -> ai_login
    const expired = await probeClaudeAuthStatus('/usr/local/bin/claude', {
      execFileFn: async () => ({ stdout: JSON.stringify({ loggedIn: false }), stderr: '' }),
    });
    assert.equal(expired.status, 'ai_login');
    assert.equal(expired.loggedIn, false);

    // JSON loggedIn=true -> ok
    const loggedIn = await probeClaudeAuthStatus('/usr/local/bin/claude', {
      execFileFn: async () => ({ stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), stderr: '' }),
    });
    assert.equal(loggedIn.status, 'ok');
    assert.equal(loggedIn.loggedIn, true);

    // Older CLI without `auth status` fails open (unknown, never false alarm)
    const olderCli = await probeClaudeAuthStatus('/usr/local/bin/claude', {
      execFileFn: async () => {
        const e = new Error('unknown command auth');
        e.stderr = "error: unknown command 'auth'";
        throw e;
      },
    });
    assert.equal(olderCli.status, 'unknown');

    // Codex login status detection
    const codexOut = await probeCodexAuthStatus('/usr/local/bin/codex', {
      execFileFn: async () => { const e = new Error('Not logged in'); e.stderr = 'Not logged in'; throw e; },
    });
    assert.equal(codexOut.status, 'ai_login');

    // Non-interactive mode NEVER prompts or spawns claude auth login
    let promptCalled = false;
    let runCalled = false;
    const nonIntHost = { has_claude: true, claude_path: '/usr/local/bin/claude', claude_auth_issue: true, has_codex: false };
    const nonIntRes = await ensureInteractiveAiAuth({
      hostInfo: nonIntHost,
      isInteractive: false,
      promptFn: async () => { promptCalled = true; return 'y'; },
      runInteractiveFn: async () => { runCalled = true; return 0; },
    });
    assert.equal(promptCalled, false);
    assert.equal(runCalled, false);
    assert.equal(nonIntRes.prompted, false);
    assert.equal(nonIntHost.claude_auth_issue, true);

    // Interactive TTY mode offers and runs `claude auth login`, then clears claude_auth_issue on success
    const ranCmds = [];
    const ttyHost = { has_claude: true, claude_path: '/usr/local/bin/claude', claude_auth_issue: true, claude_auth_status: 'ai_login', has_codex: false };
    const ttyRes = await ensureInteractiveAiAuth({
      hostInfo: ttyHost,
      isInteractive: true,
      promptFn: async () => 'Y',
      runInteractiveFn: async (cmd, args) => { ranCmds.push([cmd, ...args]); return 0; },
      execFileFn: async () => ({ stdout: JSON.stringify({ loggedIn: true }), stderr: '' }),
    });
    assert.deepEqual(ranCmds, [['/usr/local/bin/claude', 'auth', 'login']]);
    assert.equal(ttyRes.prompted, true);
    assert.equal(ttyRes.attempted, true);
    assert.equal(ttyRes.loggedIn, true);
    assert.equal(ttyHost.claude_auth_issue, false);
    assert.equal(ttyHost.claude_auth_status, 'ok');

    // R2 regression: EOF / Ctrl+D on interactive prompt settles cleanly to 'n' (never hangs or defaults to 'Y')
    const eofIn = new PassThrough();
    const eofOut = new PassThrough();
    const promptPromise = defaultInteractivePrompt('Sign in? [Y/n] ', { input: eofIn, output: eofOut });
    eofIn.end();
    const eofAnswer = await promptPromise;
    assert.equal(eofAnswer, 'n');
  });

  it('reports claude_auth_issue and degraded_ai_reason in heartbeat telemetry when Claude hits ai_login and clears on recovery', async () => {
    const tmp = makeTmpDir('pf-v107-auth-hb-');
    resetProviderHealth();
    try {
      // 1. Clean baseline
      const clean = getAiAuthHealthSnapshot({ hostInfo: { has_claude: true, claude_auth_issue: false } });
      assert.equal(clean.claude_auth_issue, false);
      assert.equal(clean.degraded_ai_reason, null);
      assert.equal(clean.ai_auth_message, null);

      // 2. Runtime ai_login on Claude (even if job falls back to Codex!) surfaces immediately in WorkerRunner heartbeat
      markProviderDegraded('claude', 'ai_login');
      const heartbeats = [];
      const runner = new WorkerRunner({
        client: {
          heartbeat: async (payload) => {
            heartbeats.push(payload);
            return { ok: true };
          },
          claim: async () => ({ job: null }),
        },
        runtime: { home: tmp, jobsDir: path.join(tmp, 'jobs') },
        hostInfo: {
          machine_id: 'm_auth_hb',
          hostname: 'partner-mac',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 8,
          ram_gb: 16,
          has_claude: true,
          has_codex: true,
          worker_version: WORKER_VERSION,
        },
        pollMs: 20,
        once: true,
        home: tmp,
        readMemoryPressureFn: async () => ({ usedRatio: 0.4 }),
      });
      await runner.run();
      assert.ok(heartbeats.length >= 1);
      assert.equal(heartbeats[0].claude_auth_issue, true);
      assert.equal(heartbeats[0].codex_auth_issue, false);
      assert.equal(heartbeats[0].degraded_ai_provider, 'claude');
      assert.equal(heartbeats[0].degraded_ai_reason, 'ai_login');
      assert.match(heartbeats[0].ai_auth_message, /claude auth login/i);

      // 3. Recovery clears both runtime degradation AND startup claude_auth_issue
      clearProviderDegraded('claude');
      const recovered = getAiAuthHealthSnapshot({ hostInfo: { has_claude: true, claude_auth_issue: true } });
      assert.equal(recovered.claude_auth_issue, false);
      assert.equal(recovered.degraded_ai_reason, null);
      assert.equal(recovered.ai_auth_message, null);

      // 4. R2 regression: subsequent ai_limit MUST NOT resurrect a cleared startup claude_auth_issue
      markProviderDegraded('claude', 'ai_limit');
      const limited = getAiAuthHealthSnapshot({ hostInfo: { has_claude: true, claude_auth_issue: true } });
      assert.equal(limited.claude_auth_issue, false);
      assert.equal(limited.degraded_ai_provider, 'claude');
      assert.equal(limited.degraded_ai_reason, 'ai_limit');
      assert.match(limited.ai_auth_message, /usage limit/i);

      // 5. R2 regression: healthy Claude-only machine with unused logged-out Codex does not emit alarming top-level banner
      resetProviderHealth();
      const unusedCodex = getAiAuthHealthSnapshot({ hostInfo: { has_claude: true, claude_auth_issue: false, has_codex: true, codex_auth_issue: true } });
      assert.equal(unusedCodex.claude_auth_issue, false);
      assert.equal(unusedCodex.codex_auth_issue, true);
      assert.equal(unusedCodex.degraded_ai_reason, null);
      assert.equal(unusedCodex.ai_auth_message, null);
    } finally {
      resetProviderHealth();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
