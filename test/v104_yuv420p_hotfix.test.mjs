import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKER_VERSION } from '../src/cli.mjs';
import { WorkerApiError } from '../src/client.mjs';
import { pidFilePath } from '../src/platform.mjs';
import {
  DEFAULT_QUALITY_GATE_BACKOFF_MS,
  executeJob,
  MAX_DETERMINISTIC_QUALITY_GATE_RETRIES,
} from '../src/pipeline.mjs';
import {
  ACCEPTED_OUTPUT_PIX_FMTS,
  buildMjpegEncodeArgs,
  QualityGateError,
  verifyRenderedReel,
} from '../src/render.mjs';
import {
  DEFAULT_BACKOFF_HEARTBEAT_CHUNK_MS,
  DEFAULT_DETERMINISTIC_MAX_BACKOFF_MS,
  WorkerRunner,
} from '../src/runner.mjs';
import { probeMedia } from '../src/transcribe.mjs';

function makeTmpDir(prefix = 'pf-v104-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeAnimatedMp4(outPath, { width = 180, height = 320, fps = 30, durationS = 1.5, pixFmt = 'yuv420p' }) {
  execFileSync(
    'ffmpeg',
    [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=${fps}:d=${durationS}`,
      '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo:d=${durationS}`,
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-pix_fmt', pixFmt,
      '-c:a', 'aac',
      '-shortest',
      outPath,
    ],
    { stdio: 'pipe' },
  );
}

function makeValidPoster(posterPath, { width = 180, height = 320 } = {}) {
  execFileSync(
    'ffmpeg',
    [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:d=0.1`,
      '-frames:v', '1',
      '-q:v', '4',
      posterPath,
    ],
    { stdio: 'pipe' },
  );
}

function mkBundle(jobId = 'job_f599_qg') {
  return {
    bundle_version: 2,
    job_id: jobId,
    render_profile: { width: 1080, height: 1920, fps: 30 },
    brief: { title: 'F599 Hotfix', script_text: 'Testing Panfluence render quality gate.' },
    assets: [],
    template_assets: [],
    audio_assets: [],
  };
}

function mkMockClient(bundle, { onFail, onProgress } = {}) {
  return {
    getBundle: async () => bundle,
    downloadFile: async () => 0,
    reportProgress: async (jobId, payload) => {
      onProgress?.(jobId, payload);
      return { ok: true };
    },
    getUploadUrls: async () => ({
      uploads: {
        'reel.mp4': { url: 'https://upload.example/reel.mp4', content_type: 'video/mp4', headers: {} },
        'poster.jpg': { url: 'https://upload.example/poster.jpg', content_type: 'image/jpeg', headers: {} },
      },
    }),
    uploadFile: async () => {},
    completeJob: async () => ({ status: 'needs_review' }),
    failJob: async (jobId, payload) => {
      onFail?.(jobId, payload);
      return { ok: true, status: 'failed', requeued: false };
    },
  };
}

describe('F599 v1.0.4: yuvj420p Mac/Windows hotfix, TV-range BT.709 encode, and deterministic QualityGate backoff', () => {
  it('bumps package.json and WORKER_VERSION to 1.0.4 and exports expected constants', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.22');
    assert.equal(WORKER_VERSION, '1.1.22');
    assert.equal(Object.isFrozen(ACCEPTED_OUTPUT_PIX_FMTS), true);
    assert.deepEqual([...ACCEPTED_OUTPUT_PIX_FMTS], ['yuv420p', 'yuvj420p']);
    assert.equal(DEFAULT_QUALITY_GATE_BACKOFF_MS, 60_000);
    assert.equal(MAX_DETERMINISTIC_QUALITY_GATE_RETRIES, 2);
    assert.equal(DEFAULT_DETERMINISTIC_MAX_BACKOFF_MS, 300_000);
    assert.equal(DEFAULT_BACKOFF_HEARTBEAT_CHUNK_MS, 30_000);
  });

  it('verifyRenderedReel accepts both yuv420p and yuvj420p while rejecting yuv444p, yuvj444p, and yuv420p10le', async () => {
    const tmp = makeTmpDir('pf-v104-pixfmt-');
    try {
      const posterPath = path.join(tmp, 'poster.jpg');
      makeValidPoster(posterPath);

      const yuv420pMp4 = path.join(tmp, 'ok_yuv420p.mp4');
      const yuvj420pMp4 = path.join(tmp, 'ok_yuvj420p.mp4');
      const yuv444pMp4 = path.join(tmp, 'bad_yuv444p.mp4');
      const yuvj444pMp4 = path.join(tmp, 'bad_yuvj444p.mp4');
      const yuv10BitMp4 = path.join(tmp, 'bad_yuv420p10le.mp4');

      makeAnimatedMp4(yuv420pMp4, { pixFmt: 'yuv420p' });
      makeAnimatedMp4(yuvj420pMp4, { pixFmt: 'yuvj420p' });
      makeAnimatedMp4(yuv444pMp4, { pixFmt: 'yuv444p' });
      makeAnimatedMp4(yuvj444pMp4, { pixFmt: 'yuvj444p' });
      makeAnimatedMp4(yuv10BitMp4, { pixFmt: 'yuv420p10le' });

      assert.equal((await probeMedia(yuv420pMp4, { ffmpegPath: 'ffmpeg' })).pixFmt, 'yuv420p');
      assert.equal((await probeMedia(yuvj420pMp4, { ffmpegPath: 'ffmpeg' })).pixFmt, 'yuvj420p');
      assert.equal((await probeMedia(yuv444pMp4, { ffmpegPath: 'ffmpeg' })).pixFmt, 'yuv444p');
      assert.equal((await probeMedia(yuvj444pMp4, { ffmpegPath: 'ffmpeg' })).pixFmt, 'yuvj444p');
      assert.equal((await probeMedia(yuv10BitMp4, { ffmpegPath: 'ffmpeg' })).pixFmt, 'yuv420p10le');

      assert.equal(
        (await probeMedia(yuvj420pMp4, { ffmpegPath: 'ffmpeg', ffprobePath: '/nonexistent-ffprobe' })).pixFmt,
        'yuvj420p',
      );
      assert.equal(
        (await probeMedia(yuvj444pMp4, { ffmpegPath: 'ffmpeg', ffprobePath: '/nonexistent-ffprobe' })).pixFmt,
        'yuvj444p',
      );
      assert.equal(
        (await probeMedia(yuv10BitMp4, { ffmpegPath: 'ffmpeg', ffprobePath: '/nonexistent-ffprobe' })).pixFmt,
        'yuv420p10le',
      );

      const ok1 = await verifyRenderedReel({
        reelPath: yuv420pMp4,
        posterPath,
        expectedWidth: 180,
        expectedHeight: 320,
        expectedFps: 30,
        expectedDurationS: 1.5,
        ffmpegPath: 'ffmpeg',
      });
      assert.equal(ok1.passed, true);

      const ok2 = await verifyRenderedReel({
        reelPath: yuvj420pMp4,
        posterPath,
        expectedWidth: 180,
        expectedHeight: 320,
        expectedFps: 30,
        expectedDurationS: 1.5,
        ffmpegPath: 'ffmpeg',
      });
      assert.equal(ok2.passed, true);

      await assert.rejects(
        () => verifyRenderedReel({
          reelPath: yuv444pMp4,
          posterPath,
          expectedWidth: 180,
          expectedHeight: 320,
          expectedFps: 30,
          expectedDurationS: 1.5,
          ffmpegPath: 'ffmpeg',
        }),
        (err) => err instanceof QualityGateError && /pixel format is yuv444p/i.test(err.message),
      );

      await assert.rejects(
        () => verifyRenderedReel({
          reelPath: yuvj444pMp4,
          posterPath,
          expectedWidth: 180,
          expectedHeight: 320,
          expectedFps: 30,
          expectedDurationS: 1.5,
          ffmpegPath: 'ffmpeg',
        }),
        (err) => err instanceof QualityGateError && /pixel format is yuvj444p/i.test(err.message),
      );

      await assert.rejects(
        () => verifyRenderedReel({
          reelPath: yuv10BitMp4,
          posterPath,
          expectedWidth: 180,
          expectedHeight: 320,
          expectedFps: 30,
          expectedDurationS: 1.5,
          ffmpegPath: 'ffmpeg',
        }),
        (err) => err instanceof QualityGateError && /pixel format is yuv420p10le/i.test(err.message),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('real MJPEG image2pipe encode via buildMjpegEncodeArgs produces TV-range BT.709 yuv420p MP4 that passes verifyRenderedReel E2E', async () => {
    const tmp = makeTmpDir('pf-v104-mjpeg-');
    try {
      const mjpegStreamPath = path.join(tmp, 'frames.mjpeg');
      const videoOnlyPath = path.join(tmp, 'video_only.mp4');
      const reelPath = path.join(tmp, 'reel.mp4');
      const posterPath = path.join(tmp, 'poster.jpg');

      execFileSync(
        'ffmpeg',
        [
          '-y', '-v', 'error',
          '-f', 'lavfi', '-i', 'testsrc2=s=180x320:r=30:d=1.5',
          '-f', 'image2pipe',
          '-vcodec', 'mjpeg',
          '-q:v', '4',
          mjpegStreamPath,
        ],
        { stdio: 'pipe' },
      );

      makeValidPoster(posterPath);

      const encodeArgs = buildMjpegEncodeArgs({
        input: mjpegStreamPath,
        targetWidth: 180,
        targetHeight: 320,
        targetFps: 30,
        threads: 2,
        videoOnlyPath,
      });
      assert.ok(encodeArgs.includes('-color_range') && encodeArgs.includes('tv'));
      assert.ok(encodeArgs.includes('-colorspace') && encodeArgs.includes('bt709'));
      assert.ok(encodeArgs.includes('-color_primaries') && encodeArgs.includes('bt709'));
      assert.ok(encodeArgs.includes('-color_trc') && encodeArgs.includes('bt709'));
      assert.ok(encodeArgs.includes('-pix_fmt') && encodeArgs.includes('yuv420p'));
      const vfArg = encodeArgs[encodeArgs.indexOf('-vf') + 1];
      assert.match(vfArg, /in_range=full:out_range=tv/);
      assert.match(vfArg, /out_color_matrix=bt709/);
      assert.match(vfArg, /flags=(bilinear|lanczos)/);
      assert.match(vfArg, /format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv$/);

      execFileSync('ffmpeg', encodeArgs, { stdio: 'pipe' });

      execFileSync(
        'ffmpeg',
        [
          '-y', '-v', 'error',
          '-i', videoOnlyPath,
          '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1.5',
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-b:a', '192k',
          '-ar', '48000',
          '-ac', '2',
          '-movflags', '+faststart',
          '-shortest',
          reelPath,
        ],
        { stdio: 'pipe' },
      );

      const probeJson = JSON.parse(
        execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', reelPath], { encoding: 'utf8' }),
      );
      const vStream = probeJson.streams.find((s) => s.codec_type === 'video');
      assert.equal(vStream.codec_name, 'h264');
      assert.equal(vStream.pix_fmt, 'yuv420p');
      assert.equal(vStream.color_range, 'tv');
      assert.equal(vStream.color_space, 'bt709');
      assert.equal(vStream.color_primaries, 'bt709');
      assert.equal(vStream.color_transfer, 'bt709');

      const probed = await probeMedia(reelPath, { ffmpegPath: 'ffmpeg' });
      assert.equal(probed.pixFmt, 'yuv420p');

      const gate = await verifyRenderedReel({
        reelPath,
        posterPath,
        expectedWidth: 180,
        expectedHeight: 320,
        expectedFps: 30,
        expectedDurationS: 1.5,
        ffmpegPath: 'ffmpeg',
      });
      assert.equal(gate.passed, true);
      assert.ok(gate.maxMotionMad >= 1.0, `Expected real animation motion MAD >= 1.0, got ${gate.maxMotionMad}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('deterministic QualityGateError normalizes metric jitter, preserves zero-fail checkpoint, runs cooldown inside _launchClaim without starving sibling slots, and keeps heartbeats jitter-safe', async () => {
    const tmp = makeTmpDir('pf-v104-loop-');
    try {
      const jobsDir = path.join(tmp, 'jobs');
      const failCalls = [];
      const logs = [];
      const sleeps = [];
      let renderAttempts = 0;

      const bundle = mkBundle('job_f599_det_qg');
      const client = mkMockClient(bundle, { onFail: (id, p) => failCalls.push({ id, p }) });

      // 1. Numeric metric jitter (mean luma 1.23 vs 1.25) MUST still match as deterministic QualityGateError
      await assert.rejects(
        () => executeJob({
          client,
          claim: { job_id: bundle.job_id, lease_token: 'lease_1' },
          runtime: { jobsDir, ffmpegPath: 'ffmpeg', home: tmp },
          hostInfo: { machine_id: 'm1', hostname: 'h1', os_platform: 'darwin', arch: 'arm64', worker_version: WORKER_VERSION },
          voiceFn: async ({ workDir }) => {
            const audioPath = path.join(workDir, 'voice.wav');
            writeFileSync(audioPath, Buffer.from('RIFF0000WAVE'));
            return { audioPath, engine: 'kokoro', voiceId: 'af_heart', durationS: 2.0, language: 'en' };
          },
          transcribeFn: async ({ workDir }) => {
            const wordsPath = path.join(workDir, 'words.json');
            const manifest = { duration_s: 2.0, method: 'mock', words: [{ word: 'Hi', start: 0, end: 0.5 }] };
            writeFileSync(wordsPath, JSON.stringify(manifest));
            return { wordsPath, manifest };
          },
          authorFn: async ({ workDir }) => {
            const htmlPath = path.join(workDir, 'index.html');
            const pkgPath = path.join(workDir, 'packaging.json');
            writeFileSync(htmlPath, '<!doctype html><html><body><script>window.__panfluenceSeek=function(){};</script></body></html>');
            writeFileSync(pkgPath, JSON.stringify({ version: 1, title: 'F599', text: 'Panfluence test', hashtags: [] }));
            return { htmlPath, pkgPath, mixPath: null, authoredBy: 'claude', mixManifest: null, sessionId: null };
          },
          renderFn: async () => {
            renderAttempts += 1;
            const luma = renderAttempts === 1 ? '1.23' : '1.25';
            throw new QualityGateError(`Quality gate failed: poster.jpg is solid black (mean luma ${luma})`);
          },
          sleepFn: async (ms) => { sleeps.push(ms); },
          transientDelaysMs: [5_000, 15_000, 30_000],
          maxTransientRetries: 5,
          log: (msg) => logs.push(msg),
        }),
        (err) => {
          assert.ok(err instanceof QualityGateError);
          assert.equal(err.isRecoverable, true);
          assert.equal(err.isDeterministicQualityGate, true);
          assert.equal(err.retryBackoffMs, 60_000);
          return true;
        },
      );

      assert.equal(renderAttempts, 4);
      assert.deepEqual(sleeps, [5_000]);
      assert.equal(failCalls.length, 0);
      assert.equal(existsSync(path.join(jobsDir, bundle.job_id, 'checkpoint.json')), true);
      assert.ok(logs.some((l) => /deterministic QualityGateError 2x/i.test(l)));

      // 2. WorkerRunner escalates per-job deterministic backoff 60s -> 120s -> 240s -> 300s (5 min cap),
      //    executes cooldown INSIDE _launchClaim (active_jobs & lease heartbeat active), and never blocks new jobs.
      const recordedBackoffs = [];
      const observedCooldownWaits = [];
      const activeDuringCooldown = [];
      let claimCount = 0;

      const runner = new WorkerRunner({
        client: {
          heartbeat: async () => ({ ok: true }),
          claim: async () => {
            claimCount += 1;
            if (claimCount > 4) {
              runner.stop('test_done');
              return { job: null };
            }
            return { job: { job_id: 'job_det_backoff', lease_token: `lease_${claimCount}` } };
          },
        },
        runtime: { jobsDir, home: tmp },
        hostInfo: {
          machine_id: 'm1',
          hostname: 'h1',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 8,
          ram_gb: 16,
          worker_version: WORKER_VERSION,
        },
        pollMs: 2_000,
        maxConcurrentJobs: 1,
        maxBackoffMs: 60_000,
        deterministicMaxBackoffMs: 300_000,
        readMemoryPressureFn: async () => ({ usedRatio: 0.4 }),
        executeJobFn: async () => {
          const err = new QualityGateError('Quality gate failed: solid black output');
          err.isRecoverable = true;
          err.isDeterministicQualityGate = true;
          err.retryBackoffMs = 60_000;
          throw err;
        },
        log: () => {},
      });

      const origNow = Date.now;
      let fakeNow = 1_700_000_000_000;
      Date.now = () => fakeNow;
      try {
        runner._sleep = async () => {
          await new Promise((r) => setTimeout(r, 1));
        };
        runner._abortableWaitUntil = async (untilMs) => {
          observedCooldownWaits.push(untilMs - Date.now());
          activeDuringCooldown.push({
            hasJob: runner._activeJobs.has('job_det_backoff'),
            hasTimer: runner._heartbeatTimer !== null,
          });
          fakeNow = untilMs;
        };
        const origLaunch = runner._launchClaim.bind(runner);
        runner._launchClaim = (claim) => {
          const p = origLaunch(claim);
          p.finally(() => {
            const entry = runner._deterministicBackoffByJob.get(claim.job_id);
            if (entry) recordedBackoffs.push(entry.backoffMs);
          });
          return p;
        };

        await runner.run();
      } finally {
        Date.now = origNow;
      }

      assert.deepEqual(recordedBackoffs, [60_000, 120_000, 240_000, 300_000]);
      // Claims 2, 3, 4 waited 60s, 120s, 240s inside _launchClaim with active_jobs + lease heartbeat timer alive
      assert.deepEqual(observedCooldownWaits, [60_000, 120_000, 240_000]);
      assert.ok(activeDuringCooldown.every((s) => s.hasJob && s.hasTimer));

      // 3. _sleepWithHeartbeats handles 1ms timer jitter (29_999ms) AND early _wake() at 29s without drifting to 59s
      const hbTimes = [];
      const sleepArgs = [];
      const hbRunner = new WorkerRunner({
        client: {
          heartbeat: async () => {
            hbTimes.push(fakeNow);
            return { ok: true };
          },
          claim: async () => ({ job: null }),
        },
        runtime: { jobsDir, home: tmp },
        hostInfo: {
          machine_id: 'm1',
          hostname: 'h1',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 8,
          ram_gb: 16,
          worker_version: WORKER_VERSION,
        },
        backoffHeartbeatChunkMs: 30_000,
        leaseTtlS: 180,
        readMemoryPressureFn: async () => ({ usedRatio: 0.4 }),
        log: () => {},
      });

      let start = 0;
      Date.now = () => fakeNow;
      try {
        fakeNow = 1_700_000_000_000;
        start = fakeNow;
        let step = 0;
        hbRunner._sleep = async (ms) => {
          sleepArgs.push(ms);
          step += 1;
          if (step === 1) {
            // Simulate 1ms early Node timer jitter (29_999ms instead of 30_000ms)
            fakeNow += ms - 1;
          } else if (step === 2) {
            // Simulate sibling early _wake() at 29_000ms
            fakeNow += 29_000;
          } else {
            fakeNow += ms;
          }
        };
        await hbRunner._sleepWithHeartbeats(start + 90_000);
      } finally {
        Date.now = origNow;
      }
      // Step 1 fires HB #1 at +29_999ms (jitter-safe!), Step 2 wakes early at +58_999ms, Step 3 sleeps ONLY 1_000ms (not 30_000ms!) -> HB #2 at +59_999ms -> HB #3 at +89_999ms!
      assert.deepEqual(hbTimes.map((t) => t - start), [29_999, 59_999, 89_999]);
      assert.equal(sleepArgs[2], 1_000, `Early wake at 29s must sleep only 1s until next heartbeat, got ${sleepArgs[2]}`);

      // 4. 2-slot concurrency & per-job isolation + terminal failure cleanup:
      //    - Job A cooling down in Slot 2 does NOT block Job B & Job C from running in Slot 1
      //    - Completing Job B does NOT clobber active_job_id to null while Job A is in Slot 2
      //    - Healthy sibling & normal resumable error do NOT clear or clamp Job A's backoff
      //    - Terminal non-recoverable failure cleans up _deterministicBackoffByJob & _pendingResumeJobIds
      const heartbeatsSent = [];
      let releaseDetA;
      const detAHeld = new Promise((r) => { releaseDetA = r; });
      let detAStartedResolve;
      const detAStarted = new Promise((r) => { detAStartedResolve = r; });
      const completedJobs = [];
      const claimQueue = [
        { job_id: 'job_det_a', lease_token: 'lt_a' },
        { job_id: 'job_healthy_b', lease_token: 'lt_b' },
        { job_id: 'job_healthy_c', lease_token: 'lt_c' },
      ];

      const concRunner = new WorkerRunner({
        client: {
          heartbeat: async (payload) => {
            heartbeatsSent.push(payload);
            return { ok: true };
          },
          claim: async () => {
            const next = claimQueue.shift() || null;
            if (!next && completedJobs.includes('job_healthy_c')) {
              concRunner.stop('done_2slot');
            }
            return { job: next };
          },
        },
        runtime: { jobsDir, home: tmp },
        hostInfo: {
          machine_id: 'm1',
          hostname: 'h1',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 8,
          ram_gb: 32,
          worker_version: WORKER_VERSION,
        },
        pollMs: 20,
        maxConcurrentRenders: 2,
        readMemoryPressureFn: async () => ({ usedRatio: 0.3 }),
        executeJobFn: async ({ claim }) => {
          if (claim.job_id === 'job_healthy_b' || claim.job_id === 'job_healthy_c') {
            await new Promise((r) => setTimeout(r, 15));
            completedJobs.push(claim.job_id);
            return { status: 'needs_review' };
          }
          if (claim.job_id === 'job_terminal') {
            throw new Error('HTTP 422 policy_rejected');
          }
          const err = new Error('transient lease hiccup');
          err.isRecoverable = true;
          throw err;
        },
        log: () => {},
      });

      const futureUntil = Date.now() + 240_000;
      concRunner._pendingResumeJobIds.add('job_det_a');
      concRunner._pendingResumeJobIds.add('job_ready_z');
      concRunner._deterministicBackoffByJob.set('job_det_a', { backoffMs: 240_000, delayUntil: futureUntil });

      // _pickPreferredJobId MUST skip backed-off job_det_a in favor of ready job_ready_z
      assert.equal(concRunner._pickPreferredJobId(), 'job_ready_z');
      concRunner._pendingResumeJobIds.delete('job_ready_z');

      // Hold job_det_a in cooldown inside _launchClaim while Slot 1 runs job_healthy_b AND job_healthy_c
      concRunner._abortableWaitUntil = async () => {
        detAStartedResolve();
        await detAHeld;
        if (concRunner.stopping) throw new Error('aborted');
      };

      const runTask = concRunner.run();
      await detAStarted;
      // Wait for BOTH healthy jobs to complete in Slot 1 while job_det_a is still cooling down in Slot 2!
      const deadline = Date.now() + 3_000;
      while (!completedJobs.includes('job_healthy_c') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.deepEqual(completedJobs, ['job_healthy_b', 'job_healthy_c']);
      // job_det_a's 240s backoff MUST still be intact after sibling completions!
      assert.deepEqual(concRunner._deterministicBackoffByJob.get('job_det_a'), { backoffMs: 240_000, delayUntil: futureUntil });
      // Heartbeat sent when job_healthy_b finished MUST keep active_job_id = 'job_det_a' (never clobbered to null)
      assert.ok(heartbeatsSent.some((h) => h.active_job_id === 'job_det_a' && h.active_jobs >= 1));

      concRunner.stop('test_finish');
      releaseDetA();
      await runTask;

      // Terminal failure MUST clean up _deterministicBackoffByJob and _pendingResumeJobIds (on an active runner)
      const termRunner = new WorkerRunner({
        client: { heartbeat: async () => ({ ok: true }), claim: async () => ({ job: null }) },
        runtime: { jobsDir, home: tmp },
        hostInfo: {
          machine_id: 'm1',
          hostname: 'h1',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 8,
          ram_gb: 16,
          worker_version: WORKER_VERSION,
        },
        readMemoryPressureFn: async () => ({ usedRatio: 0.3 }),
        executeJobFn: async () => {
          throw new Error('HTTP 422 policy_rejected');
        },
        log: () => {},
      });
      termRunner._pendingResumeJobIds.add('job_terminal');
      termRunner._deterministicBackoffByJob.set('job_terminal', { backoffMs: 120_000, delayUntil: Date.now() - 1 });
      await termRunner._launchClaim({ job_id: 'job_terminal', lease_token: 'lt_term' });
      assert.equal(termRunner._deterministicBackoffByJob.has('job_terminal'), false);
      assert.equal(termRunner._pendingResumeJobIds.has('job_terminal'), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('real (unmocked) _abortableWaitUntil aborts immediately on stop() AND on sibling fatal 401 auth error without leaking worker.pid', async () => {
    const tmp = makeTmpDir('pf-v104-realabort-');
    try {
      const jobsDir = path.join(tmp, 'jobs');

      // (a) stop() aborts an active 240s real _abortableWaitUntil cooldown immediately and removes worker.pid
      let stopClaims = 0;
      let stopExecStarted = false;
      const stopHome = path.join(tmp, 'home_stop');
      const stopRunner = new WorkerRunner({
        client: {
          heartbeat: async () => ({ ok: true }),
          claim: async () => {
            stopClaims += 1;
            if (stopClaims === 1) {
              return { job: { job_id: 'job_cool_stop', lease_token: 'lt_cs' } };
            }
            return { job: null };
          },
        },
        runtime: { jobsDir, home: stopHome },
        home: stopHome,
        hostInfo: {
          machine_id: 'm1',
          hostname: 'h1',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 8,
          ram_gb: 16,
          worker_version: WORKER_VERSION,
        },
        pollMs: 20,
        readMemoryPressureFn: async () => ({ usedRatio: 0.3 }),
        executeJobFn: async () => {
          stopExecStarted = true;
          return { status: 'needs_review' };
        },
        log: () => {},
      });
      stopRunner._deterministicBackoffByJob.set('job_cool_stop', {
        backoffMs: 240_000,
        delayUntil: Date.now() + 240_000,
      });

      const t0 = Date.now();
      const stopRunPromise = stopRunner.run();
      // Wait briefly for job_cool_stop to enter real _abortableWaitUntil, then stop()
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(stopRunner._activeJobs.has('job_cool_stop'), true);
      stopRunner.stop('SIGTERM');
      await stopRunPromise;
      assert.ok(Date.now() - t0 < 2_000, 'stop() must abort 240s real cooldown immediately');
      assert.equal(stopExecStarted, false, 'executeJobFn must NOT start after stop() aborts cooldown');
      assert.equal(existsSync(pidFilePath(stopHome)), false, 'worker.pid must be cleaned up after stop()');

      // (b) Sibling fatal 401 auth error aborts active 240s real _abortableWaitUntil immediately,
      //     rejects run() with the fatal WorkerApiError, does NOT start cooled-down job, and removes worker.pid
      let fatalClaims = 0;
      let detExecStarted = false;
      const fatalHome = path.join(tmp, 'home_fatal');
      const fatalRunner = new WorkerRunner({
        client: {
          heartbeat: async () => ({ ok: true }),
          claim: async () => {
            fatalClaims += 1;
            if (fatalClaims === 1) return { job: { job_id: 'job_det_cool', lease_token: 'lt_dc' } };
            if (fatalClaims === 2) return { job: { job_id: 'job_auth_fail', lease_token: 'lt_af' } };
            return { job: null };
          },
        },
        runtime: { jobsDir, home: fatalHome },
        home: fatalHome,
        hostInfo: {
          machine_id: 'm1',
          hostname: 'h1',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 8,
          ram_gb: 32,
          worker_version: WORKER_VERSION,
        },
        pollMs: 20,
        maxConcurrentRenders: 2,
        readMemoryPressureFn: async () => ({ usedRatio: 0.3 }),
        executeJobFn: async ({ claim }) => {
          if (claim.job_id === 'job_det_cool') {
            detExecStarted = true;
            return { status: 'needs_review' };
          }
          await new Promise((r) => setTimeout(r, 40));
          throw new WorkerApiError('Worker token expired', { status: 401, fatal: true });
        },
        log: () => {},
      });
      fatalRunner._deterministicBackoffByJob.set('job_det_cool', {
        backoffMs: 240_000,
        delayUntil: Date.now() + 240_000,
      });

      const t1 = Date.now();
      await assert.rejects(
        () => fatalRunner.run(),
        (err) => err instanceof WorkerApiError && err.fatal === true && err.status === 401,
      );
      assert.ok(Date.now() - t1 < 2_000, 'Sibling fatal 401 must abort 240s real cooldown immediately');
      assert.equal(detExecStarted, false, 'Cooled-down job must NOT start executeJobFn after fatal auth error');
      assert.equal(existsSync(pidFilePath(fatalHome)), false, 'worker.pid must be cleaned up after fatal auth error');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
