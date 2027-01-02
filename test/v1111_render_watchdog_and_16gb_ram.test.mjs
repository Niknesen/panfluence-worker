import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { WORKER_VERSION } from '../src/cli.mjs';
import { buildV2DirectorPrompt, ensureTemplateReferenceContactSheet, sanitizeTemplateGraphicBasename, stageDirectorWorkspace } from '../src/director.mjs';
import {
  DEFAULT_HW_PROXY_MS_PER_SECOND,
  DEFAULT_HW_PROXY_TIMEOUT_MS,
  DEFAULT_PAGE_GOTO_TIMEOUT_MS,
  DEFAULT_PROXY_MS_PER_SECOND,
  DEFAULT_PROXY_TIMEOUT_MS,
  DEFAULT_PROXY_TOTAL_BUDGET_MS,
  MAX_HW_PROXY_TIMEOUT_MS,
  MAX_PROXY_TIMEOUT_MS,
  MAX_PROXY_TOTAL_BUDGET_MS,
  computeProxyTimeoutMs,
  computeProxyTotalBudgetMs,
  computeRenderLanes,
  prepareFastSeekVideoProxies,
  setupAndPreloadRenderPage,
  startLocalAssetServer,
} from '../src/render.mjs';
import {
  DEFAULT_ADDITIONAL_CLAIM_MIN_FREE_BYTES,
  DEFAULT_RENDER_ACTIVE_CLAIM_MIN_FREE_BYTES,
  canClaimJobSlot,
  computeMaxConcurrentJobs,
} from '../src/resources.mjs';
import { WorkerRunner } from '../src/runner.mjs';
import { findStyleRefLeak } from '../src/tools.mjs';
import { buildWordsManifest } from '../src/transcribe.mjs';
import { prepareVoiceTrack, writeSilentWav } from '../src/voice.mjs';

const GIB = 1024 ** 3;

function makeTmpDir(prefix = 'pf-v1111-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function findFfmpeg() {
  for (const bin of ['ffmpeg', '/usr/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    try {
      execFileSync(bin, ['-version'], { stdio: 'ignore' });
      return bin;
    } catch {}
  }
  return null;
}

describe('F638 v1.1.11: Proxy timeout realism, 120s page.goto watchdog, unproxied lane safety, universal 3-tier & live RAM-adaptive concurrency', () => {
  it('bumps package.json and WORKER_VERSION to 1.1.11', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.23');
    assert.equal(WORKER_VERSION, '1.1.23');
  });

  it('Fix 1: computeProxyTimeoutMs and computeProxyTotalBudgetMs give realistic HW/SW/total budgets for 30s, 111.6s, and 300s clips', () => {
    // Exported constants match F638 spec
    assert.equal(DEFAULT_HW_PROXY_TIMEOUT_MS, 90_000);
    assert.equal(MAX_HW_PROXY_TIMEOUT_MS, 300_000);
    assert.equal(DEFAULT_HW_PROXY_MS_PER_SECOND, 900);
    assert.equal(DEFAULT_PROXY_TIMEOUT_MS, 120_000);
    assert.equal(MAX_PROXY_TIMEOUT_MS, 420_000);
    assert.equal(DEFAULT_PROXY_MS_PER_SECOND, 1_500);
    assert.equal(DEFAULT_PROXY_TOTAL_BUDGET_MS, 240_000);
    assert.equal(MAX_PROXY_TOTAL_BUDGET_MS, 480_000);

    // HW budget: Math.min(300_000, Math.max(90_000, Math.round(durationS * 900)))
    assert.equal(computeProxyTimeoutMs(0, { hardware: true }), 90_000);
    assert.equal(computeProxyTimeoutMs(null, { hardware: true }), 90_000);
    assert.equal(computeProxyTimeoutMs(30, { hardware: true }), 90_000);
    assert.equal(computeProxyTimeoutMs(100, { hardware: true }), 90_000);
    assert.equal(computeProxyTimeoutMs(111.6, { hardware: true }), 100_440);
    assert.equal(computeProxyTimeoutMs(300, { hardware: true }), 270_000);
    assert.equal(computeProxyTimeoutMs(400, { hardware: true }), 300_000);

    // SW budget: Math.min(420_000, Math.max(120_000, Math.round(durationS * 1500)))
    assert.equal(computeProxyTimeoutMs(0), 120_000);
    assert.equal(computeProxyTimeoutMs(null), 120_000);
    assert.equal(computeProxyTimeoutMs(30), 120_000);
    assert.equal(computeProxyTimeoutMs(80), 120_000);
    assert.equal(computeProxyTimeoutMs(111.6), 167_400);
    assert.equal(computeProxyTimeoutMs(200), 300_000);
    assert.equal(computeProxyTimeoutMs(280), 420_000);
    assert.equal(computeProxyTimeoutMs(300), 420_000);
    assert.equal(computeProxyTimeoutMs(600), 420_000);

    // Total budget scales up to 480_000ms and gives HW + SW fallback full headroom for 111.6s clips
    assert.equal(computeProxyTotalBudgetMs([30], { usesHwPath: true }), 240_000);
    assert.equal(computeProxyTotalBudgetMs([111.6], { usesHwPath: true }), 297_840);
    assert.equal(computeProxyTotalBudgetMs([300], { usesHwPath: true }), 480_000);
    assert.equal(computeProxyTotalBudgetMs([111.6], { usesHwPath: false }), 240_000);
    assert.equal(computeProxyTotalBudgetMs([300], { usesHwPath: false }), 450_000);
    assert.equal(computeProxyTotalBudgetMs([600], { usesHwPath: false }), 450_000);
    assert.equal(computeProxyTotalBudgetMs([111.6], { maxTotalProxyMs: 35_000 }), 35_000);
  });

  it('Fix 2: Stage 4 page.goto / lane boot watchdog is raised to 120_000ms and matches Playwright page.goto timeout', async () => {
    assert.equal(DEFAULT_PAGE_GOTO_TIMEOUT_MS, 120_000);

    // 1. Default invocation passes timeout: 120_000 to page.goto and loads cleanly
    const seenGotoOpts = [];
    const mockPage = {
      route: async () => {},
      on: () => {},
      goto: async (url, opts) => {
        seenGotoOpts.push({ url, opts });
      },
      evaluate: async () => {},
    };
    await setupAndPreloadRenderPage(mockPage, {
      serverBaseUrl: 'http://127.0.0.1:43210',
      relHtml: 'index.html',
    });
    assert.equal(seenGotoOpts.length, 1);
    assert.equal(seenGotoOpts[0].url, 'http://127.0.0.1:43210/index.html');
    assert.equal(seenGotoOpts[0].opts.waitUntil, 'load');
    assert.equal(seenGotoOpts[0].opts.timeout, 120_000);

    // 2. Watchdog still fires cleanly with exact message if a stalled page exceeds pageGotoTimeoutMs
    const hangingPage = {
      route: async () => {},
      on: () => {},
      goto: () => new Promise(() => {}),
      evaluate: async () => {},
    };
    await assert.rejects(
      () => setupAndPreloadRenderPage(hangingPage, {
        serverBaseUrl: 'http://127.0.0.1:43210',
        relHtml: 'slow.html',
        pageGotoTimeoutMs: 1_000,
      }),
      /Stage 4 render watchdog timeout after 1000ms \(page\.goto\)/,
    );
  });

  it('Fix 3a: computeRenderLanes forces lanes=1 on <=18.5 GiB RAM when candidate video needed proxy transcode and fell back to proxies=0', () => {
    // 16 GB M1 Pro, plenty of free RAM & 10 cores, but proxy failed (proxiesPrepared=0, proxyNeededCount=1) -> MUST force 1 lane!
    assert.equal(
      computeRenderLanes({
        totalFrames: 1423,
        cpuCount: 10,
        totalMemBytes: 16 * GIB,
        freeMemBytes: 6 * GIB,
        hasVideoAssets: true,
        candidateVideoCount: 1,
        proxiesPrepared: 0,
        proxyNeededCount: 1,
      }),
      1,
    );

    // 18.5 GB laptop with unproxied fallback -> MUST force 1 lane
    assert.equal(
      computeRenderLanes({
        totalFrames: 1423,
        cpuCount: 12,
        totalMemBytes: 18.5 * GIB,
        freeMemBytes: 10 * GIB,
        hasVideoAssets: true,
        candidateVideoCount: 1,
        proxiesPrepared: 0,
        proxyNeededCount: 1,
      }),
      1,
    );

    // Same 16 GB M1 Pro when proxy SUCCEEDED (proxiesPrepared=1) -> keeps 2-lane sweet spot!
    assert.equal(
      computeRenderLanes({
        totalFrames: 1423,
        cpuCount: 10,
        totalMemBytes: 16 * GIB,
        freeMemBytes: 6 * GIB,
        hasVideoAssets: true,
        candidateVideoCount: 1,
        proxiesPrepared: 1,
        proxyNeededCount: 1,
      }),
      2,
    );

    // Same 16 GB M1 Pro when clip was ALREADY browser-ready fast-seek (proxiesPrepared=0, proxyNeededCount=0) -> keeps 2-lane sweet spot!
    assert.equal(
      computeRenderLanes({
        totalFrames: 1423,
        cpuCount: 10,
        totalMemBytes: 16 * GIB,
        freeMemBytes: 6 * GIB,
        hasVideoAssets: true,
        candidateVideoCount: 1,
        proxiesPrepared: 0,
        proxyNeededCount: 0,
      }),
      2,
    );

    // >= 24 GB machine with unproxied fallback -> still allowed 2 lanes for long video reel
    assert.equal(
      computeRenderLanes({
        totalFrames: 1423,
        cpuCount: 10,
        totalMemBytes: 24 * GIB,
        freeMemBytes: 12 * GIB,
        hasVideoAssets: true,
        candidateVideoCount: 1,
        proxiesPrepared: 0,
        proxyNeededCount: 1,
      }),
      2,
    );

    // Explicit --lanes override still honored
    assert.equal(
      computeRenderLanes({
        totalFrames: 1423,
        cpuCount: 10,
        totalMemBytes: 16 * GIB,
        freeMemBytes: 6 * GIB,
        hasVideoAssets: true,
        candidateVideoCount: 1,
        proxiesPrepared: 0,
        proxyNeededCount: 1,
        override: 2,
      }),
      2,
    );
  });

  it('Fix 3a (real FFmpeg): prepareFastSeekVideoProxies reports neededTranscodeCount accurately for already-fast-seek vs failed-transcode clips', async (t) => {
    const ffmpegPath = findFfmpeg();
    if (!ffmpegPath) {
      t.skip('ffmpeg not available');
      return;
    }
    const tmp = makeTmpDir('pf-v1111-proxy-need-');
    try {
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const outDir = path.join(tmp, 'out');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      // 1. Already fast-seek clip (GOP=1, no B-frames, 720p yuv420p) -> neededTranscodeCount === 0
      const fastClip = path.join(assetsDir, 'fast.mp4');
      execFileSync(ffmpegPath, [
        '-y', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=640x360:rate=30',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '1', '-bf', '0', '-an', fastClip,
      ], { stdio: 'ignore' });
      const htmlFast = path.join(workDir, 'fast.html');
      writeFileSync(htmlFast, '<video src="assets/fast.mp4"></video>', 'utf8');

      const resFast = await prepareFastSeekVideoProxies({
        workDir,
        htmlPath: htmlFast,
        outDir,
        ffmpegPath,
        videoEncoder: 'libx264',
      });
      assert.equal(resFast.candidateVideoCount, 1);
      assert.equal(resFast.neededTranscodeCount, 0);
      assert.equal(resFast.transcodedCount, 0);

      // 2. Long-GOP + B-frames clip that NEEDS transcode, forced to miss total budget -> neededTranscodeCount === 1, transcodedCount === 0
      const slowClip = path.join(assetsDir, 'slow.mp4');
      execFileSync(ffmpegPath, [
        '-y', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=640x360:rate=30',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '90', '-bf', '3', '-an', slowClip,
      ], { stdio: 'ignore' });
      const htmlSlow = path.join(workDir, 'slow.html');
      writeFileSync(htmlSlow, '<video src="assets/slow.mp4"></video>', 'utf8');

      const resFail = await prepareFastSeekVideoProxies({
        workDir,
        htmlPath: htmlSlow,
        outDir,
        ffmpegPath,
        videoEncoder: 'libx264',
        // Trigger immediate budget exhaustion inside worker loop (<= 1_000ms budget -> skipped without encoding)
        maxTotalProxyMs: 1_000,
      });
      assert.equal(resFail.candidateVideoCount, 1);
      assert.equal(resFail.neededTranscodeCount, 1);
      assert.equal(resFail.transcodedCount, 0);

      // Feeding prepareFastSeekVideoProxies result directly into computeRenderLanes forces 1 lane on 16GB!
      assert.equal(
        computeRenderLanes({
          totalFrames: 1423,
          cpuCount: 10,
          totalMemBytes: 16 * GIB,
          freeMemBytes: 6 * GIB,
          hasVideoAssets: true,
          candidateVideoCount: resFail.candidateVideoCount,
          proxiesPrepared: resFail.transcodedCount,
          proxyNeededCount: resFail.neededTranscodeCount,
        }),
        1,
      );
      if (resFail.proxyDir) rmSync(resFail.proxyDir, { recursive: true, force: true });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Fix 3b: computeMaxConcurrentJobs applies first-principles physical-RAM tiers (<=20GB->1, 21-36GB->2, >36GB->3) with override preserved', () => {
    // <= 20 GiB RAM OR <= 4 CPU cores -> 1 job at a time (never 2 on 8/16/18/20 GB laptops!)
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 8 * GIB, cpuCount: 4 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 8 * GIB, cpuCount: 8 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 12 * GIB, cpuCount: 8 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 12.5 * GIB, cpuCount: 10 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 14 * GIB, cpuCount: 6 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GIB, cpuCount: 4 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GIB, cpuCount: 5 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GIB, cpuCount: 10 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 18 * GIB, cpuCount: 11 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 18.5 * GIB, cpuCount: 12 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 20 * GIB, cpuCount: 8 }), 1);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 32 * GIB, cpuCount: 4 }), 1);

    // 21-36 GiB RAM with >= 5 cores (or > 36 GiB with 5 cores) -> 2 jobs
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 21 * GIB, cpuCount: 6 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 24 * GIB, cpuCount: 5 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 24 * GIB, cpuCount: 6 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 24 * GIB, cpuCount: 10 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 32 * GIB, cpuCount: 12 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 36 * GIB, cpuCount: 12 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 48 * GIB, cpuCount: 5 }), 2);

    // Pro / Workstation: > 36 GiB RAM and >= 6 CPU cores -> 3 jobs
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 48 * GIB, cpuCount: 6 }), 3);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 48 * GIB, cpuCount: 12 }), 3);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 64 * GIB, cpuCount: 16 }), 3);

    // Explicit --max-jobs=N override and minJobs floor still work
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 8 * GIB, cpuCount: 4, override: 2 }), 2);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GIB, cpuCount: 10, override: 4 }), 4);
    assert.equal(computeMaxConcurrentJobs({ totalMemBytes: 16 * GIB, cpuCount: 10, minJobs: 3 }), 3);
  });

  it('Fix 3c: canClaimJobSlot adapts dynamically to live availableBytes + active Stage 4 render while NEVER blocking 1st idle job', () => {
    assert.equal(DEFAULT_ADDITIONAL_CLAIM_MIN_FREE_BYTES, Math.round(2.5 * GIB));
    assert.equal(DEFAULT_RENDER_ACTIVE_CLAIM_MIN_FREE_BYTES, Math.round(4.0 * GIB));

    // 1. Idle worker (activeCount === 0): ALWAYS allowed even with 1.0 GiB free (as long as below hard OOM ceiling)
    const idleLow = canClaimJobSlot({
      activeCount: 0,
      maxConcurrentJobs: 2,
      activeRenderCount: 0,
      memoryPressure: { totalBytes: 16 * GIB, availableBytes: 1.0 * GIB, usedRatio: 0.90, source: 'memory_pressure' },
    });
    assert.equal(idleLow.allowed, true);

    // 2. Hard OOM ceiling (>= 95% default) still blocks even when idle
    const idleOom = canClaimJobSlot({
      activeCount: 0,
      maxConcurrentJobs: 2,
      activeRenderCount: 0,
      memoryPressure: { totalBytes: 16 * GIB, availableBytes: 0.5 * GIB, usedRatio: 0.97, source: 'memory_pressure' },
    });
    assert.equal(idleOom.allowed, false);
    assert.equal(idleOom.reason, 'ram_ceiling');

    // 3. Stage 4 render active + availableBytes < 4.0 GiB -> DEFER 2nd job!
    const renderTight = canClaimJobSlot({
      activeCount: 1,
      maxConcurrentJobs: 2,
      activeRenderCount: 1,
      memoryPressure: { totalBytes: 16 * GIB, availableBytes: 3.5 * GIB, usedRatio: 0.78, source: 'memory_pressure' },
    });
    assert.equal(renderTight.allowed, false);
    assert.equal(renderTight.reason, 'render_ram_pressure');
    assert.equal(renderTight.requiredAvailableBytes, DEFAULT_RENDER_ACTIVE_CLAIM_MIN_FREE_BYTES);

    // 4. Stage 4 render active + availableBytes >= 4.0 GiB -> ALLOW 2nd job!
    const renderOk = canClaimJobSlot({
      activeCount: 1,
      maxConcurrentJobs: 2,
      activeRenderCount: 1,
      memoryPressure: { totalBytes: 16 * GIB, availableBytes: 4.1 * GIB, usedRatio: 0.74, source: 'memory_pressure' },
    });
    assert.equal(renderOk.allowed, true);

    // 5. No active render + availableBytes < 2.5 GiB -> DEFER 2nd job!
    const noRenderTight = canClaimJobSlot({
      activeCount: 1,
      maxConcurrentJobs: 2,
      activeRenderCount: 0,
      memoryPressure: { totalBytes: 16 * GIB, availableBytes: 2.0 * GIB, usedRatio: 0.87, source: 'memory_pressure' },
    });
    assert.equal(noRenderTight.allowed, false);
    assert.equal(noRenderTight.reason, 'low_available_ram');
    assert.equal(noRenderTight.requiredAvailableBytes, DEFAULT_ADDITIONAL_CLAIM_MIN_FREE_BYTES);

    // 6. No active render + availableBytes >= 2.5 GiB -> ALLOW 2nd job!
    const noRenderOk = canClaimJobSlot({
      activeCount: 1,
      maxConcurrentJobs: 2,
      activeRenderCount: 0,
      memoryPressure: { totalBytes: 16 * GIB, availableBytes: 2.8 * GIB, usedRatio: 0.82, source: 'memory_pressure' },
    });
    assert.equal(noRenderOk.allowed, true);

    // 7. Unknown memory source (totalBytes=0, availableBytes=0) does NOT falsely block additional claims
    const unknownMem = canClaimJobSlot({
      activeCount: 1,
      maxConcurrentJobs: 2,
      activeRenderCount: 1,
      memoryPressure: { totalBytes: 0, availableBytes: 0, usedRatio: 0, source: 'unknown' },
    });
    assert.equal(unknownMem.allowed, true);
  });

  it('Fix 3c (WorkerRunner E2E): 24GB runner caps default maxConcurrentJobs=2 (16GB=1, 48GB=3), allows 1st idle job, defers 2nd job during Stage 4 when <4 GiB free, then claims once RAM recovers', async () => {
    const tmp = makeTmpDir('pf-v1111-runner-');
    try {
      const jobsDir = path.join(tmp, 'jobs');
      const queue = [
        { job_id: 'job_live_1', lease_token: 'lt_1' },
        { job_id: 'job_live_2', lease_token: 'lt_2' },
      ];
      const claimed = [];
      const logs = [];
      let availableBytes = 1.8 * GIB; // Low RAM initially -> 1st idle job MUST still claim!
      let usedRatio = 0.88;

      let job1InRenderResolve;
      const job1InRender = new Promise((r) => { job1InRenderResolve = r; });
      let releaseJob1Resolve;
      const releaseJob1 = new Promise((r) => { releaseJob1Resolve = r; });
      let job2StartedResolve;
      const job2Started = new Promise((r) => { job2StartedResolve = r; });

      const client = {
        heartbeat: async () => ({ ok: true, lease_renewed: true }),
        claim: async () => {
          const next = queue.shift() || null;
          if (next) claimed.push(next.job_id);
          return { job: next };
        },
        failJob: async () => ({ ok: true }),
      };

      const runner = new WorkerRunner({
        client,
        runtime: { home: tmp, jobsDir },
        hostInfo: {
          machine_id: 'm_24gb_adaptive',
          hostname: 'mbp-24gb',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 10,
          ram_gb: 24,
          worker_version: WORKER_VERSION,
        },
        pollMs: 15,
        renderRamPollMs: 15,
        home: tmp,
        readMemoryPressureFn: async () => ({
          totalBytes: 24 * GIB,
          availableBytes,
          usedBytes: Math.max(0, 24 * GIB - availableBytes),
          usedRatio,
          freeRatio: 1 - usedRatio,
          source: 'memory_pressure',
        }),
        executeJobFn: async ({ claim, renderSemaphore, signal }) => {
          if (claim.job_id === 'job_live_1') {
            const release = await renderSemaphore.acquire({ jobId: claim.job_id, signal });
            try {
              // Now Stage 4 render is active, raise free RAM to 3.2 GiB (still < 4.0 GiB required during active render!)
              availableBytes = 3.2 * GIB;
              usedRatio = 0.80;
              job1InRenderResolve();
              await releaseJob1;
            } finally {
              release();
            }
          } else if (claim.job_id === 'job_live_2') {
            job2StartedResolve();
          }
        },
        log: (m) => logs.push(m),
      });

      // Verify first-principles physical-RAM tiers in WorkerRunner (<=20GB -> 1, 21-36GB -> 2, >36GB -> 3)
      assert.equal(runner.maxConcurrentJobs, 2);
      assert.equal(runner.maxConcurrentRenders, 2);

      const laptop16Runner = new WorkerRunner({
        client,
        runtime: { home: tmp, jobsDir },
        hostInfo: { machine_id: 'm_16gb', hostname: 'mbp-16gb', os_platform: 'darwin', arch: 'arm64', cpu_count: 10, ram_gb: 16, worker_version: WORKER_VERSION },
        home: tmp,
        log: () => {},
      });
      assert.equal(laptop16Runner.maxConcurrentJobs, 1);
      assert.equal(laptop16Runner.maxConcurrentRenders, 1);

      const weakRunner = new WorkerRunner({
        client,
        runtime: { home: tmp, jobsDir },
        hostInfo: { machine_id: 'm_weak', hostname: 'weak-pc', os_platform: 'win32', arch: 'x64', cpu_count: 8, ram_gb: 8, worker_version: WORKER_VERSION },
        home: tmp,
        log: () => {},
      });
      assert.equal(weakRunner.maxConcurrentJobs, 1);

      const proRunner = new WorkerRunner({
        client,
        runtime: { home: tmp, jobsDir },
        hostInfo: { machine_id: 'm_pro', hostname: 'studio-48', os_platform: 'darwin', arch: 'arm64', cpu_count: 12, ram_gb: 48, worker_version: WORKER_VERSION },
        home: tmp,
        log: () => {},
      });
      assert.equal(proRunner.maxConcurrentJobs, 3);

      const runPromise = runner.run();

      // 1. Job 1 claims while idle even at 1.8 GiB free and enters Stage 4 render
      await job1InRender;
      assert.deepEqual(claimed, ['job_live_1']);

      // 2. While Stage 4 render is active and availableBytes = 3.2 GiB (< 4.0 GiB), Job 2 MUST be deferred
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(claimed, ['job_live_1'], 'Job 2 must be deferred while Stage 4 render is active with <4.0 GiB free');
      const ramGuardLogs = logs.filter((m) => /Live RAM guard:.*Stage 4 render active.*deferring additional job claim/i.test(m));
      assert.equal(ramGuardLogs.length, 1, `Expected exactly 1 throttled live RAM deferral log, got ${ramGuardLogs.length}`);

      // 3. Once free RAM recovers to 4.5 GiB (>= 4.0 GiB), Job 2 claims immediately even while Job 1 is still rendering!
      availableBytes = 4.5 * GIB;
      usedRatio = 0.72;
      await Promise.race([
        job2Started,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for Job 2 claim after RAM recovery')), 3_000)),
      ]);
      assert.deepEqual(claimed, ['job_live_1', 'job_live_2']);

      releaseJob1Resolve();
      await new Promise((r) => setTimeout(r, 40));
      runner.stop('test_done');
      await runPromise;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Fix 4: Edit Mode fail-closed audio/duration guard retries once, probes sourceVideoPath fallback, and refuses silent 6.0s fallback', async () => {
    const tmp = makeTmpDir('pf-v1111-edit-guard-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      const srcVideo = path.join(tmp, 'IMG_3335.mov');
      writeFileSync(srcVideo, Buffer.alloc(1024, 1));

      // 1. Missing or <=44-byte extracted WAV retries once then throws clear recoverable error
      let emptyAttempts = 0;
      await assert.rejects(
        () => prepareVoiceTrack({
          brief: { language: 'en' },
          sourceAudioPath: srcVideo,
          workDir,
          runtime: { ffmpegPath: '/usr/bin/ffmpeg' },
          extractAudioFn: async ({ outPath }) => {
            emptyAttempts += 1;
            writeFileSync(outPath, Buffer.alloc(44, 0)); // header-only WAV (<= 44 bytes)
            return { engine: 'edit_mode', voiceId: 'recorded_audio', language: 'source', audioPath: outPath };
          },
          probeMediaFn: async () => ({ hasAudio: true, durationS: 0 }),
        }),
        /Edit Mode audio\/duration check failed.*<= 44/,
      );
      assert.equal(emptyAttempts, 2, 'Must retry once on invalid/empty Edit Mode audio');

      // 2. Probed duration <= 0.2s on both audio & source retries once then throws
      let badDurAttempts = 0;
      await assert.rejects(
        () => prepareVoiceTrack({
          brief: { language: 'en' },
          sourceAudioPath: srcVideo,
          workDir,
          runtime: { ffmpegPath: '/usr/bin/ffmpeg' },
          extractAudioFn: async ({ outPath }) => {
            badDurAttempts += 1;
            writeSilentWav(outPath, 0.1, 24000);
            return { engine: 'edit_mode', voiceId: 'recorded_audio', language: 'source', audioPath: outPath, durationS: 0.1 };
          },
          probeMediaFn: async () => ({ hasAudio: true, durationS: 0.1 }),
        }),
        /Edit Mode audio\/duration check failed.*duration is invalid/,
      );
      assert.equal(badDurAttempts, 2, 'Must retry once on <= 0.2s probed duration');

      // 3. Recovers cleanly on retry 2 (or via direct sourceVideoPath probe when audio probe fails)
      let recoverAttempts = 0;
      const recovered = await prepareVoiceTrack({
        brief: { language: 'en' },
        sourceAudioPath: srcVideo,
        workDir,
        runtime: { ffmpegPath: '/usr/bin/ffmpeg' },
        extractAudioFn: async ({ outPath }) => {
          recoverAttempts += 1;
          if (recoverAttempts === 1) throw new Error('transient ffmpeg hiccup');
          writeSilentWav(outPath, 1.0, 24000);
          return { engine: 'edit_mode', voiceId: 'recorded_audio', language: 'source', audioPath: outPath };
        },
        probeMediaFn: async (target) => (
          target === srcVideo ? { hasAudio: true, durationS: 142.5 } : { hasAudio: true, durationS: 0 }
        ),
      });
      assert.equal(recoverAttempts, 2);
      assert.equal(recovered.engine, 'edit_mode');
      assert.equal(recovered.durationS, 142.5);

      // 4. buildWordsManifest falls back to probing sourceVideoPath when audioPath probe fails -> NEVER falsely 6.0s!
      const badAudio = path.join(workDir, 'bad_voice.wav');
      writeFileSync(badAudio, Buffer.alloc(128, 7));
      const probedTargets = [];
      const wm = await buildWordsManifest({
        audioPath: badAudio,
        sourceVideoPath: srcVideo,
        scriptText: '',
        fallbackDurationS: 6.0,
        workDir,
        runtime: { ffmpegPath: '/usr/bin/ffmpeg' },
        tryWhisperFn: null,
        tryOnnxWhisperFn: null,
        probeMediaFn: async (target) => {
          probedTargets.push(target);
          if (target === badAudio) throw new Error('corrupt wav header');
          return { hasVideo: true, hasAudio: true, durationS: 168.4 };
        },
      });
      assert.deepEqual(probedTargets, [badAudio, srcVideo]);
      assert.equal(wm.manifest.duration_s, 168.4);
      assert.equal(wm.manifest.duration_probed, true);

      // 5. stageDirectorWorkspace refuses silent 6.0s fallback in Edit Mode when wordsManifest probe failed,
      //    while preserving dryRun: true with unprobed stub sources
      assert.throws(
        () => stageDirectorWorkspace({
          bundle: { brief: { title: 'Edit Take' }, render_profile: { width: 1080, height: 1920, fps: 30 } },
          downloadedAssets: [{ kind: 'source', name: 'source.mov', localPath: srcVideo }],
          wordsManifest: { duration_s: 6.0, duration_probed: false, words: [] },
          workDir: path.join(tmp, 'stage_fail'),
        }),
        /Edit Mode requires a valid probed duration/,
      );
      const dryStaged = stageDirectorWorkspace({
        bundle: { brief: { title: 'Edit Take Dry' }, render_profile: { width: 1080, height: 1920, fps: 30 } },
        downloadedAssets: [{ kind: 'source', name: 'source.mov', localPath: srcVideo }],
        wordsManifest: { duration_s: 4.0, duration_probed: false, words: [] },
        workDir: path.join(tmp, 'stage_dry'),
        dryRun: true,
      });
      assert.equal(dryStaged.durationS, 4.0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Fix 5: template_html_graphic assets stage strictly in _style_ref/html_graphics/<safeBasename>, never in assets/, blocked over HTTP, and surfaced in brief/template_spec/prompt', async () => {
    const tmp = makeTmpDir('pf-v1111-html-gfx-');
    try {
      const inputsDir = path.join(tmp, 'inputs');
      const workDir = path.join(tmp, 'work');
      mkdirSync(path.join(inputsDir, 'template'), { recursive: true });

      const gfx1 = path.join(inputsDir, 'template', 'lower_third.html');
      const gfx2 = path.join(inputsDir, 'template', 'lower_third_dup.html');
      writeFileSync(gfx1, '<!doctype html><html><body>Lower Third</body></html>', 'utf8');
      writeFileSync(gfx2, '<!doctype html><html><body>Lower Third V2</body></html>', 'utf8');

      assert.equal(sanitizeTemplateGraphicBasename('../../evil/Lower Third!.html'), 'Lower_Third_.html');
      assert.equal(sanitizeTemplateGraphicBasename('...'), 'graphic_1.html');

      const staged = stageDirectorWorkspace({
        bundle: {
          brief: { title: 'Lean Template Test' },
          template: { id: 'tpl_lean', name: 'Lean Editorial' },
          render_profile: { width: 1080, height: 1920, fps: 30 },
        },
        downloadedAssets: [
          {
            kind: 'template_html_graphic',
            name: '../../nested/lower_third.html',
            title: 'Lower Third',
            description: 'Editorial strap',
            localPath: gfx1,
          },
          {
            kind: 'template_html_graphic',
            name: 'template/html_graphics/lower_third.html',
            title: 'Lower Third Alt',
            localPath: gfx2,
          },
        ],
        wordsManifest: { duration_s: 12.0, duration_probed: true, words: [] },
        workDir,
        inputsDir,
      });

      // Strictly staged in _style_ref/html_graphics/<safeBasename>, ZERO copies in assets/ or user_assets/source
      assert.equal(staged.stagedAssets.template_html_graphics.length, 2);
      assert.equal(staged.stagedAssets.template_html_graphics[0].file, '_style_ref/html_graphics/lower_third.html');
      assert.equal(staged.stagedAssets.template_html_graphics[1].file, '_style_ref/html_graphics/lower_third_2.html');
      assert.equal(existsSync(path.join(workDir, '_style_ref', 'html_graphics', 'lower_third.html')), true);
      assert.equal(existsSync(path.join(workDir, '_style_ref', 'html_graphics', 'lower_third_2.html')), true);
      assert.equal(existsSync(path.join(workDir, 'assets', 'lower_third.html')), false);
      assert.equal(staged.stagedAssets.user_assets.length, 0);
      assert.equal(staged.stagedAssets.source, null);

      // Surfaced in brief.json, template_spec.json, and Director prompt
      const briefJson = JSON.parse(readFileSync(path.join(workDir, 'brief.json'), 'utf8'));
      const specJson = JSON.parse(readFileSync(path.join(workDir, 'template_spec.json'), 'utf8'));
      assert.equal(briefJson.assets.template_html_graphics.length, 2);
      assert.equal(specJson.staged_html_graphics.length, 2);
      assert.equal(specJson.staged_html_graphics[0].file, '_style_ref/html_graphics/lower_third.html');

      const prompt = buildV2DirectorPrompt({
        bundle: { brief: { title: 'Lean Template Test' } },
        staged,
        wordsManifest: { duration_s: 12.0, words: [] },
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t,
      });
      assert.match(prompt, /_style_ref\/html_graphics\/lower_third\.html/);
      assert.match(prompt, /_style_ref\/html_graphics\/lower_third_2\.html/);

      // Static leak gate + HTTP server BOTH block _style_ref/html_graphics/
      assert.ok(findStyleRefLeak('<iframe src="_style_ref/html_graphics/lower_third.html"></iframe>'));
      const srv = await startLocalAssetServer(workDir, {
        allowedRoots: [workDir, inputsDir],
        blockedPaths: staged.blockedStyleRefPaths,
      });
      try {
        const res = await fetch(`${srv.baseUrl}/_style_ref/html_graphics/lower_third.html`);
        assert.equal(res.status, 403);
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Fix 6: skips 3x3 _style_ref/reference_contact.jpg when template_preview.mp4 is present (Cloud V2 parity) and surfaces template.instructions + html_graphics + bundled fonts in Director prompt', async (t) => {
    const ffmpegPath = findFfmpeg();
    if (!ffmpegPath) {
      t.skip('ffmpeg not available');
      return;
    }
    const tmp = makeTmpDir('pf-v1111-tpl-contact-');
    try {
      const inputsDir = path.join(tmp, 'inputs');
      const workDir = path.join(tmp, 'work');
      mkdirSync(path.join(inputsDir, 'template'), { recursive: true });
      mkdirSync(path.join(inputsDir, 'fonts'), { recursive: true });

      const previewMp4 = path.join(inputsDir, 'template', 'template_preview.mp4');
      execFileSync(ffmpegPath, [
        '-y', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=360x640:rate=30',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '15', '-an', previewMp4,
      ], { stdio: 'ignore' });
      const gfxFile = path.join(inputsDir, 'template', 'film_diary_card.html');
      writeFileSync(gfxFile, '<!doctype html><html><body>Card</body></html>', 'utf8');
      const fontFile = path.join(inputsDir, 'fonts', 'CormorantGaramond.woff2');
      writeFileSync(fontFile, Buffer.from('wOF2mockfont'));

      const bundle = {
        brief: { title: 'Rubertum Film Diary' },
        template: {
          id: 'tpl_lean_film_diary_rubertum',
          name: 'Rubertum Film Diary',
          instructions: 'Match the warm 35mm film diary framing and editorial serif captions.',
        },
        render_profile: { width: 1080, height: 1920, fps: 30 },
      };

      const staged = stageDirectorWorkspace({
        bundle,
        downloadedAssets: [
          { kind: 'template_preview', name: 'template/template_preview.mp4', localPath: previewMp4 },
          { kind: 'template_html_graphic', name: 'film_diary_card.html', title: 'Film Diary Card', localPath: gfxFile },
          { kind: 'template_font', name: 'fonts/CormorantGaramond.woff2', localPath: fontFile },
        ],
        wordsManifest: { duration_s: 15.0, duration_probed: true, words: [] },
        workDir,
        inputsDir,
      });

      assert.equal(staged.stagedAssets.reference_contact, null);

      const relRef = await ensureTemplateReferenceContactSheet({
        staged,
        workDir,
        ffmpegPath,
      });

      // v1.1.13 Cloud V2 parity: when reference.mp4 exists on disk, do NOT generate 9-frame reference_contact.jpg
      assert.equal(relRef, null);
      assert.equal(staged.stagedAssets.reference_contact, null);
      assert.equal(existsSync(path.join(workDir, '_style_ref', 'reference.mp4')), true);
      assert.equal(existsSync(path.join(workDir, '_style_ref', 'reference_contact.jpg')), false);
      assert.equal(existsSync(path.join(workDir, 'assets', 'reference_contact.jpg')), false);

      const briefDoc = JSON.parse(readFileSync(path.join(workDir, 'brief.json'), 'utf8'));
      assert.equal(Object.prototype.hasOwnProperty.call(briefDoc.assets, 'reference_contact'), false);

      const prompt = buildV2DirectorPrompt({
        bundle: { ...bundle, brief: { ...bundle.brief, notes: 'Keep frame 1 stark and warm' } },
        staged,
        wordsManifest: { duration_s: 15.0, words: [] },
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (s) => s,
      });
      // F640: reference.mp4 takes priority over sparse 9-frame contact sheet; template assets & instructions surfaced
      assert.match(prompt, /_style_ref\/reference\.mp4/);
      assert.match(prompt, /_style_ref\/html_graphics\/film_diary_card\.html/);
      assert.match(prompt, /CormorantGaramond.*assets\/fonts\/CormorantGaramond\.woff2/);
      assert.match(prompt, /Template Instructions:\nMatch the warm 35mm film diary framing and editorial serif captions\./);
      assert.match(prompt, /FOR THIS REEL:\nKeep frame 1 stark and warm/);
      assert.match(prompt, /node preview\.mjs/);

      const srv = await startLocalAssetServer(workDir, {
        allowedRoots: [workDir, inputsDir],
        blockedPaths: staged.blockedStyleRefPaths,
      });
      try {
        const res = await fetch(`${srv.baseUrl}/_style_ref/reference_contact.jpg`);
        assert.equal(res.status, 403);
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
