import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKER_VERSION } from '../src/cli.mjs';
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
    assert.equal(pkg.version, '1.0.4');
    assert.equal(WORKER_VERSION, '1.0.4');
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

      // Confirm ffprobe reports exact expected pixel formats before running gate
      assert.equal((await probeMedia(yuv420pMp4, { ffmpegPath: 'ffmpeg' })).pixFmt, 'yuv420p');
      assert.equal((await probeMedia(yuvj420pMp4, { ffmpegPath: 'ffmpeg' })).pixFmt, 'yuvj420p');
      assert.equal((await probeMedia(yuv444pMp4, { ffmpegPath: 'ffmpeg' })).pixFmt, 'yuv444p');
      assert.equal((await probeMedia(yuvj444pMp4, { ffmpegPath: 'ffmpeg' })).pixFmt, 'yuvj444p');
      assert.equal((await probeMedia(yuv10BitMp4, { ffmpegPath: 'ffmpeg' })).pixFmt, 'yuv420p10le');

      // Also verify ffmpeg -i fallback (when ffprobe is unavailable) detects yuvj420p, yuvj444p, and yuv420p10le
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

      // Accepted: 8-bit 4:2:0 (yuv420p and yuvj420p)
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

      // Rejected: yuv444p, yuvj444p, and 10-bit yuv420p10le (break mobile playback)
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

      // Generate a real animated 45-frame full-range MJPEG stream (yuvj420p, pc range) just like Chromium CDP JPEG frames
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
      assert.match(vfArg, /flags=lanczos/);
      assert.match(vfArg, /format=yuv420p$/);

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

  it('deterministic QualityGateError normalizes metric jitter, preserves zero-fail checkpoint, keeps heartbeats alive during backoff, and isolates per-job backoff from sibling jobs', async () => {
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

      assert.equal(renderAttempts, 2);
      assert.deepEqual(sleeps, [5_000]);
      assert.equal(failCalls.length, 0);
      assert.equal(existsSync(path.join(jobsDir, bundle.job_id, 'checkpoint.json')), true);
      assert.ok(logs.some((l) => /deterministic QualityGateError 2x/i.test(l)));

      // 2. WorkerRunner: escalates per-job deterministic backoff 60s -> 120s -> 240s -> 300s (5 min cap),
      //    keeps sending <=30s chunked heartbeats (never flaps offline!), resists early _wake(),
      //    and isolates from healthy sibling completion + normal resumable errors.
      const recordedBackoffs = [];
      const sleepChunks = [];
      let heartbeatCountDuringSleep = 0;
      let claimCount = 0;

      const runner = new WorkerRunner({
        client: {
          heartbeat: async () => {
            if (sleepChunks.length > 0) heartbeatCountDuringSleep += 1;
            return { ok: true };
          },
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
        maxBackoffMs: 60_000,
        deterministicMaxBackoffMs: 300_000,
        backoffHeartbeatChunkMs: 30_000,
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

      // Verify _sleepWithHeartbeats chunks at <=30s, keeps sending heartbeats, and resists early _wake()
      const origNow = Date.now;
      let fakeNow = 1_700_000_000_000;
      Date.now = () => fakeNow;
      try {
        runner._sleep = async (ms) => {
          sleepChunks.push(ms);
          // Simulate an early _wake() on the very first chunk of a 120s backoff: advance only 10s
          if (ms === 30_000 && sleepChunks.length === 3) {
            fakeNow += 10_000;
          } else {
            fakeNow += ms;
          }
          await new Promise((r) => setTimeout(r, 1));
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
      // Every backoff sleep chunk MUST be <= 30_000ms (well below ONLINE_WINDOW_S = 90s)
      assert.ok(sleepChunks.length >= 20, `Expected chunked <=30s sleeps across 60+120+240+300s, got ${sleepChunks.length}`);
      assert.ok(sleepChunks.every((c) => c <= 30_000), `No sleep chunk may exceed 30s; saw max ${Math.max(...sleepChunks)}`);
      assert.ok(heartbeatCountDuringSleep >= 10, `Expected periodic idle heartbeats during backoff, got ${heartbeatCountDuringSleep}`);

      // 3. Per-job isolation: healthy sibling completion & normal resumable error MUST NOT clear or clamp job_A's 240s backoff,
      //    and _pickPreferredJobId() MUST skip backed-off job_A in favor of ready job_B.
      const isoRunner = new WorkerRunner({
        client: { heartbeat: async () => ({ ok: true }), claim: async () => ({ job: null }) },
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
        maxConcurrentRenders: 2,
        readMemoryPressureFn: async () => ({ usedRatio: 0.3 }),
        executeJobFn: async ({ claim }) => {
          if (claim.job_id === 'job_ok') return { status: 'needs_review' };
          const err = new Error('transient lease hiccup');
          err.isRecoverable = true;
          throw err;
        },
        log: () => {},
      });
      const futureUntil = Date.now() + 240_000;
      isoRunner._pendingResumeJobIds.add('job_det_a');
      isoRunner._pendingResumeJobIds.add('job_ready_b');
      isoRunner._deterministicBackoffByJob.set('job_det_a', { backoffMs: 240_000, delayUntil: futureUntil });

      // _pickPreferredJobId MUST skip backed-off job_det_a and pick ready job_ready_b
      assert.equal(isoRunner._pickPreferredJobId(), 'job_ready_b');

      // Completing a healthy sibling job_ok MUST NOT clear job_det_a's 240s backoff
      await isoRunner._launchClaim({ job_id: 'job_ok', lease_token: 'lt_ok' });
      assert.deepEqual(isoRunner._deterministicBackoffByJob.get('job_det_a'), { backoffMs: 240_000, delayUntil: futureUntil });

      // A normal resumable error on job_other MUST NOT clamp job_det_a's 240s backoff down to 60s
      await isoRunner._launchClaim({ job_id: 'job_other', lease_token: 'lt_other' });
      assert.deepEqual(isoRunner._deterministicBackoffByJob.get('job_det_a'), { backoffMs: 240_000, delayUntil: futureUntil });
      assert.ok(isoRunner._resumableBackoffMs <= isoRunner.maxBackoffMs);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
