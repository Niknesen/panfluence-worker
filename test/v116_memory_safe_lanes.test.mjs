import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { WORKER_VERSION } from '../src/cli.mjs';
import { WorkerInterruptedError } from '../src/platform.mjs';
import {
  captureFrameWithRetry,
  computeRenderLanes,
  DEFAULT_FRAME_TIMEOUT_MS,
  isExistingProxyFilename,
  prepareFastSeekVideoProxies,
  shouldTranscodeForFastSeek,
} from '../src/render.mjs';
import {
  buildFetchMediaHelperScript,
  buildRenderBlenderHelperScript,
} from '../src/tools.mjs';
import {
  buildSourceContactSheetFrameArgs,
  extractSourceContactSheet,
  planContactSheetTimestamps,
  probeMedia,
} from '../src/transcribe.mjs';

const GIB = 1024 ** 3;

function makeTmpDir(prefix = 'pf-v116-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestVideo(outPath, { width = 320, height = 180, durationS = 2.0, fps = 30, gop = 120, bf = 2 } = {}) {
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=${fps}:d=${durationS}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-g', String(gop), '-bf', String(bf),
    '-an', outPath,
  ], { stdio: 'pipe' });
}

describe('F629 v1.1.6: Unified-Memory RAM-Safe Lanes + 60s Capture Retry + Skip Proxy Re-Transcode + Fast Input-Seek Contact Sheet', () => {
  it('bumps package.json and WORKER_VERSION to 1.1.6', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.14');
    assert.equal(WORKER_VERSION, '1.1.14');
  });

  it('computeRenderLanes prevents unified-memory swap thrash on <=18 GiB laptops and scales cleanly on >=24 GiB machines', () => {
    // 16 GiB / 18 GiB unified-memory Macs & Windows laptops MUST NEVER exceed 2 lanes,
    // even when macOS purgeable cache makes availableBytes look huge (e.g. 14 GiB)!
    assert.equal(
      computeRenderLanes({ totalFrames: 900, cpuCount: 10, totalMemBytes: 16 * GIB, freeMemBytes: 14 * GIB, hasVideoAssets: false }),
      2,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 900, cpuCount: 12, totalMemBytes: 18 * GIB, freeMemBytes: 14 * GIB, hasVideoAssets: false }),
      2,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 1800, cpuCount: 10, totalMemBytes: 16 * GIB, freeMemBytes: 12 * GIB, hasVideoAssets: false }),
      2,
    );
    // v1.1.7 sweet spot: 14-18.5 GiB laptops (e.g. 16GB M1 Pro, 18GB M3 Pro) with >=6 cores and >=2.5 GiB free
    // run 2 lanes (NEVER 3 which swap-thrashes, NEVER 1 which halves throughput) on long/video reels;
    // drops to 1 only on <=12 GiB, <2.5 GiB free, or <6 cores on long/video reels.
    assert.equal(
      computeRenderLanes({ totalFrames: 1801, cpuCount: 10, totalMemBytes: 16 * GIB, freeMemBytes: 12 * GIB, hasVideoAssets: false }),
      2,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 10, totalMemBytes: 18 * GIB, freeMemBytes: 12 * GIB, hasVideoAssets: false }),
      2,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 900, cpuCount: 10, totalMemBytes: 16 * GIB, freeMemBytes: 12 * GIB, hasVideoAssets: true }),
      2,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 901, cpuCount: 10, totalMemBytes: 16 * GIB, freeMemBytes: 12 * GIB, hasVideoAssets: true }),
      2,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 10, totalMemBytes: 16 * GIB, freeMemBytes: 10 * GIB, candidateVideoCount: 1 }),
      2,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 1200, cpuCount: 12, totalMemBytes: 18 * GIB, freeMemBytes: 12 * GIB, candidateVideoCount: 2 }),
      2,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 4, totalMemBytes: 16 * GIB, freeMemBytes: 10 * GIB, candidateVideoCount: 1 }),
      1,
    );

    // >=24 GiB RAM: allow 2 lanes for long video reels (>900 frames) and 3-4 lanes for short/3D reels!
    assert.equal(
      computeRenderLanes({ totalFrames: 900, cpuCount: 8, totalMemBytes: 24 * GIB, freeMemBytes: 6 * GIB, hasVideoAssets: false }),
      3,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 900, cpuCount: 10, totalMemBytes: 24 * GIB, freeMemBytes: 12 * GIB, hasVideoAssets: false }),
      4,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 10, totalMemBytes: 24 * GIB, freeMemBytes: 12 * GIB, hasVideoAssets: false }),
      4,
      '3D/non-video reel on 24+ GiB retains 4 lanes',
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 10, totalMemBytes: 24 * GIB, freeMemBytes: 12 * GIB, hasVideoAssets: true }),
      2,
      'long video reel on 24 GiB uses 2 safe lanes',
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 12, totalMemBytes: 32 * GIB, freeMemBytes: 16 * GIB, candidateVideoCount: 1 }),
      2,
      'long video reel on 32 GiB uses 2 safe lanes',
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 900, cpuCount: 12, totalMemBytes: 32 * GIB, freeMemBytes: 16 * GIB, hasVideoAssets: true }),
      4,
      'short video reel (<=900 frames) on 32 GiB uses 4 lanes',
    );

    // Low free RAM / low core / explicit override invariants still hold
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 10, totalMemBytes: 16 * GIB, freeMemBytes: 1 * GIB, hasVideoAssets: false }),
      1,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 10, totalMemBytes: 16 * GIB, freeMemBytes: 10 * GIB, hasVideoAssets: true, override: 3 }),
      3,
    );
  });

  it('raises DEFAULT_FRAME_TIMEOUT_MS to 60s and captureFrameWithRetry recovers from single-frame transient GPU/GC stalls', async () => {
    assert.equal(DEFAULT_FRAME_TIMEOUT_MS, 60_000);

    // 1. Transient watchdog timeout on attempt 1 succeeds on immediate in-place retry WITHOUT disabling optimizeForSpeed
    const cdpCalls1 = [];
    const logs1 = [];
    const flakyCdp = {
      send: async (method, params) => {
        cdpCalls1.push({ method, params });
        if (cdpCalls1.length === 1) {
          return new Promise(() => {}); // hangs until stepTimeoutMs expires
        }
        return { data: Buffer.from('jpeg-frame-ok').toString('base64') };
      },
    };
    const res1 = await captureFrameWithRetry({
      cdp: flakyCdp,
      stepTimeoutMs: 40,
      frameIndex: 338,
      totalFrames: 3349,
      cdpUseOptimizeForSpeed: true,
      log: (m) => logs1.push(m),
    });
    assert.equal(res1.retried, true);
    assert.equal(res1.cdpUseOptimizeForSpeed, true, 'pure timeout retry must keep optimizeForSpeed enabled');
    assert.equal(res1.frameBuf.toString('utf8'), 'jpeg-frame-ok');
    assert.equal(cdpCalls1.length, 2);
    assert.equal(cdpCalls1[0].params.optimizeForSpeed, true);
    assert.equal(cdpCalls1[1].params.optimizeForSpeed, true);
    assert.ok(logs1.some((m) => m.includes('frame 339/3349') && m.includes('retrying once')));

    // 2. Non-timeout CDP error (unsupported optimizeForSpeed param) disables optimizeForSpeed and retries once
    const cdpCalls2 = [];
    const oldChromiumCdp = {
      send: async (_method, params) => {
        cdpCalls2.push(params);
        if (params.optimizeForSpeed) {
          throw new Error('Protocol error (Page.captureScreenshot): Invalid parameters optimizeForSpeed');
        }
        return { data: Buffer.from('jpeg-fallback-ok').toString('base64') };
      },
    };
    const res2 = await captureFrameWithRetry({
      cdp: oldChromiumCdp,
      stepTimeoutMs: 500,
      frameIndex: 0,
      totalFrames: 300,
      cdpUseOptimizeForSpeed: true,
    });
    assert.equal(res2.retried, true);
    assert.equal(res2.cdpUseOptimizeForSpeed, false);
    assert.equal(res2.frameBuf.toString('utf8'), 'jpeg-fallback-ok');
    assert.equal(cdpCalls2.length, 2);
    assert.equal(cdpCalls2[1].optimizeForSpeed, undefined);

    // 3. Persistent failure (both attempts time out) throws cleanly after exactly 2 attempts
    let deadCalls = 0;
    const deadCdp = {
      send: async () => {
        deadCalls += 1;
        return new Promise(() => {});
      },
    };
    await assert.rejects(
      () => captureFrameWithRetry({ cdp: deadCdp, stepTimeoutMs: 30, frameIndex: 10, totalFrames: 100 }),
      /Stage 4 render watchdog timeout after 30ms \(frame 11\/100 captureScreenshot\)/,
    );
    assert.equal(deadCalls, 2);

    // 4. Fatal browser/target closed error, AbortSignal, and ffmpeg early error NEVER retry
    let closedCalls = 0;
    const closedCdp = {
      send: async () => {
        closedCalls += 1;
        throw new Error('Target page, context or browser has been closed');
      },
    };
    await assert.rejects(
      () => captureFrameWithRetry({ cdp: closedCdp, stepTimeoutMs: 200, frameIndex: 5, totalFrames: 100 }),
      /browser has been closed/,
    );
    assert.equal(closedCalls, 1, 'fatal browser close must NOT retry');

    const ac = new AbortController();
    let abortCalls = 0;
    const abortCdp = {
      send: async () => {
        abortCalls += 1;
        return new Promise(() => {});
      },
    };
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () => captureFrameWithRetry({ cdp: abortCdp, stepTimeoutMs: 5_000, frameIndex: 2, totalFrames: 100, laneSignal: ac.signal }),
      (err) => err instanceof WorkerInterruptedError,
    );
    assert.equal(abortCalls, 1, 'abort must NOT retry');

    let ffDiedCalls = 0;
    const ffErr = new Error('ffmpeg video encode exited 1');
    const ffCdp = {
      send: async () => {
        ffDiedCalls += 1;
        throw new Error('transient hiccup');
      },
    };
    await assert.rejects(
      () => captureFrameWithRetry({ cdp: ffCdp, stepTimeoutMs: 200, frameIndex: 2, totalFrames: 100, getEarlyError: () => ffErr }),
      /ffmpeg video encode exited 1/,
    );
    assert.equal(ffDiedCalls, 1, 'must NOT retry when ffmpeg already exited');

    // 5. Playwright page.screenshot fallback path (cdp: null) also retries once on transient timeout
    let pageCalls = 0;
    const flakyPage = {
      screenshot: async () => {
        pageCalls += 1;
        if (pageCalls === 1) return new Promise(() => {});
        return Buffer.from('page-jpeg-ok');
      },
    };
    const res5 = await captureFrameWithRetry({
      cdp: null,
      page: flakyPage,
      stepTimeoutMs: 35,
      frameIndex: 4,
      totalFrames: 50,
    });
    assert.equal(res5.retried, true);
    assert.equal(res5.frameBuf.toString('utf8'), 'page-jpeg-ok');
    assert.equal(pageCalls, 2);
  });

  it('skips re-transcoding already-created browser-ready *_proxy.mp4 files while keeping oversized/HEVC proxies & tools fast-seek compliant', async () => {
    assert.equal(isExistingProxyFilename('assets/IMG_3345_proxy.mp4'), true);
    assert.equal(isExistingProxyFilename('assets/clip-proxy.MP4'), true);
    assert.equal(isExistingProxyFilename('assets/clip.proxy.mp4'), true);
    assert.equal(isExistingProxyFilename('assets/IMG_3345.mov'), false);
    assert.equal(isExistingProxyFilename('assets/proxy_notes.mp4'), false);

    // v1.1.7: NEVER blindly skip *_proxy.mp4 by filename — legacy long-GOP/B-frame proxies MUST transcode,
    // while already fast-seek (gop<=15, hasBFrames===0) *_proxy.mp4 files naturally return already_fast_seek!
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 720, height: 1280, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 2, gopFrames: 250, fps: 30 },
        { ext: '.mp4', relPath: 'assets/IMG_3345_proxy.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: true, reason: 'b_frames' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 720, height: 1280, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 15, fps: 30 },
        { ext: '.mp4', relPath: 'assets/IMG_3345_proxy.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: false, reason: 'already_fast_seek' },
    );

    // Oversized 4K, HEVC, wrong container, 10-bit, or 60fps *_proxy files STILL transcode cleanly!
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 2160, height: 3840, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 15, fps: 30 },
        { ext: '.mp4', relPath: 'assets/IMG_3345_proxy.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: true, reason: 'oversized' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 1080, height: 1920, videoCodec: 'hevc', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 15, fps: 30 },
        { ext: '.mp4', relPath: 'assets/IMG_3345_proxy.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: true, reason: 'codec' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 1080, height: 1920, videoCodec: 'h264', pixFmt: 'yuv420p10le', hasBFrames: 0, gopFrames: 15, fps: 30 },
        { ext: '.mp4', relPath: 'assets/IMG_3345_proxy.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: true, reason: 'pix_fmt' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 1080, height: 1920, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 15, fps: 60 },
        { ext: '.mp4', relPath: 'assets/IMG_3345_proxy.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: true, reason: 'high_fps' },
    );
    // Non-proxy MP4 with long GOP / B-frames STILL transcodes
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 1080, height: 1920, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 2, gopFrames: 250, fps: 30 },
        { ext: '.mp4', relPath: 'assets/IMG_3345.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: true, reason: 'b_frames' },
    );

    // Real end-to-end prepareFastSeekVideoProxies check: an already fast-seek IMG_3345_proxy.mp4 (gop<=15, bf=0)
    // is skipped with 0 transcodes & reason=already_fast_seek, while candidateVideoCount=1
    const tmp = makeTmpDir('pf-v116-proxy-skip-');
    try {
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const outDir = path.join(tmp, 'out');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const proxyMp4 = path.join(assetsDir, 'IMG_3345_proxy.mp4');
      makeTestVideo(proxyMp4, { width: 720, height: 1280, durationS: 1.0, fps: 30, gop: 1, bf: 0 });
      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(htmlPath, '<!doctype html><html><body><video src="assets/IMG_3345_proxy.mp4"></video></body></html>', 'utf8');

      const logs = [];
      const prep = await prepareFastSeekVideoProxies({
        workDir,
        htmlPath,
        outDir,
        ffmpegPath: 'ffmpeg',
        videoEncoder: 'libx264',
        log: (m) => logs.push(m),
      });
      assert.equal(prep.transcodedCount, 0);
      assert.equal(prep.skippedCount, 1);
      assert.equal(prep.candidateVideoCount, 1);
      assert.equal(prep.proxyDir, null);
      assert.ok(logs.some((m) => m.includes('IMG_3345_proxy.mp4') && m.includes('already_fast_seek')));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // Helper video encoders in src/tools.mjs emit GOP=1 all-intra (-g 1 -keyint_min 1 -sc_threshold 0 -bf 0 -movflags +faststart)
    const fetchSrc = buildFetchMediaHelperScript({ bridgeBaseUrl: 'http://127.0.0.1:1', bridgeToken: 'tok' });
    assert.ok(fetchSrc.includes("'-g', '1', '-keyint_min', '1', '-sc_threshold', '0', '-bf', '0'"));
    assert.ok(fetchSrc.includes("'-movflags', '+faststart'"));

    const blenderSrc = buildRenderBlenderHelperScript({ blenderPath: 'blender', ffmpegPath: 'ffmpeg' });
    assert.ok(blenderSrc.includes("'-g', '1', '-keyint_min', '1', '-sc_threshold', '0', '-bf', '0', '-movflags', '+faststart'"));
  });

  it('extractSourceContactSheet uses fast input seeking (-ss before -i) and completes quickly on long videos with zero temp leaks', async () => {
    const ts300 = planContactSheetTimestamps(300, 6);
    assert.deepEqual(ts300, [25, 75, 125, 175, 225, 275]);

    const frameArgs = buildSourceContactSheetFrameArgs('/tmp/long.mov', '/tmp/f0.jpg', { timestampS: 125, tileWidth: 360, threads: 2 });
    const ssIdx = frameArgs.indexOf('-ss');
    const inputIdx = frameArgs.indexOf('-i');
    assert.ok(ssIdx >= 0 && inputIdx > ssIdx, `-ss must appear BEFORE -i for fast input seeking: ${frameArgs.join(' ')}`);
    assert.ok(frameArgs.includes('-noaccurate_seek'));
    assert.ok(frameArgs.includes('-frames:v'));
    assert.ok(frameArgs.includes('-an'));

    const tmp = makeTmpDir('pf-v116-contact-');
    try {
      // Generate a 20s video rapidly and verify fast input-seek contact sheet produces a crisp 3x2 JPEG grid
      const longVid = path.join(tmp, 'sample_20s.mp4');
      execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=10:d=20',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-g', '30', '-an', longVid,
      ], { stdio: 'pipe' });

      const outSheet = path.join(tmp, 'source_contact.jpg');
      const t0 = Date.now();
      const resultPath = await extractSourceContactSheet(longVid, outSheet, {
        ffmpegPath: 'ffmpeg',
        durationS: 20,
      });
      const elapsedMs = Date.now() - t0;

      assert.equal(resultPath, outSheet);
      assert.equal(existsSync(outSheet), true);
      assert.ok(statSync(outSheet).size > 2_000, 'contact sheet JPEG must be non-trivial');
      assert.ok(elapsedMs < 10_000, `fast input-seek contact sheet should finish quickly, took ${elapsedMs}ms`);

      const info = await probeMedia(outSheet, { ffmpegPath: 'ffmpeg' });
      assert.equal(info.width, 1080, '3 columns x 360px tile width must produce 1080px wide contact sheet');
      assert.ok(info.height >= 360, `2 rows must produce stacked height, got ${info.height}`);

      // Verify zero leftover .source_contact-* temp dirs
      const leftovers = readdirSync(tmp).filter((n) => n.startsWith('.source_contact-'));
      assert.deepEqual(leftovers, []);

      // Edge case: overestimated durationS (some timestamps past EOF) still succeeds cleanly using valid frames
      const shortVid = path.join(tmp, 'short_2s.mp4');
      makeTestVideo(shortVid, { width: 320, height: 180, durationS: 2.0, fps: 15, gop: 15, bf: 0 });
      const shortSheet = path.join(tmp, 'short_contact.jpg');
      const shortRes = await extractSourceContactSheet(shortVid, shortSheet, {
        ffmpegPath: 'ffmpeg',
        durationS: 10.0, // 5x longer than actual 2s file
      });
      assert.equal(shortRes, shortSheet);
      assert.equal(existsSync(shortSheet), true);
      assert.ok(statSync(shortSheet).size > 500);

      // Edge case: already-aborted signal throws WorkerInterruptedError immediately
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () => extractSourceContactSheet(shortVid, path.join(tmp, 'aborted.jpg'), { ffmpegPath: 'ffmpeg', signal: ac.signal }),
        (err) => err instanceof WorkerInterruptedError,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
