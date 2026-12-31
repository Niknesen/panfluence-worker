import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { WORKER_VERSION } from '../src/cli.mjs';
import {
  buildFastSeekProxyArgs,
  computeFastSeekProxyGop,
  computeRenderLanes,
  MAX_ALL_INTRA_PROXY_DURATION_S,
  prepareFastSeekVideoProxies,
  shouldTranscodeForFastSeek,
} from '../src/render.mjs';
import { probeMedia } from '../src/transcribe.mjs';

const GIB = 1024 ** 3;

function makeTmpDir(prefix = 'pf-v117-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestVideo(outPath, { width = 720, height = 1280, durationS = 2.0, fps = 30, gop = 250, bf = 2, extraArgs = [] } = {}) {
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=${fps}:d=${durationS}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-g', String(gop), '-bf', String(bf),
    ...extraArgs,
    '-an', outPath,
  ], { stdio: 'pipe' });
}

function measureMaxGop(filePath) {
  const out = execFileSync('ffprobe', [
    '-v', 'error', '-read_intervals', '%+4', '-select_streams', 'v:0',
    '-show_entries', 'packet=flags', '-of', 'csv=p=0', filePath,
  ], { encoding: 'utf8' });
  const lines = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let maxGap = 0;
  let sinceKey = 0;
  let sawKey = false;
  for (const flags of lines) {
    if (flags.includes('K')) {
      if (sawKey && sinceKey > maxGap) maxGap = sinceKey;
      sawKey = true;
      sinceKey = 1;
    } else {
      sinceKey += 1;
    }
  }
  if (sinceKey > maxGap) maxGap = sinceKey;
  return maxGap;
}

describe('F630 v1.1.7: Real GOP/B-Frame Check on Existing Proxies + Zero-Scale Fast-Seek Proxy + 16GB 2-Lane Sweet Spot', () => {
  it('bumps package.json and WORKER_VERSION to 1.1.7', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.11');
    assert.equal(WORKER_VERSION, '1.1.11');
  });

  it('NEVER blindly skips *_proxy.mp4 by filename — always verifies gopFrames <= 15 && hasBFrames === 0', async () => {
    // 1. Legacy *_proxy.mp4 with 250-frame GOP and B-frames MUST transcode
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 720, height: 1280, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 2, gopFrames: 250, fps: 30 },
        { ext: '.mp4', relPath: 'assets/IMG_3344_proxy.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: true, reason: 'b_frames' },
    );
    // 2. Legacy *_proxy.mp4 with zero B-frames but 250-frame GOP MUST transcode
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 720, height: 1280, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 250, fps: 30 },
        { ext: '.mp4', relPath: 'assets/IMG_3344_proxy.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: true, reason: 'long_gop' },
    );
    // 3. Unknown GOP or unknown B-frame count MUST transcode (never blindly skip)
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 720, height: 1280, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: null, fps: 30 },
        { ext: '.mp4', relPath: 'assets/IMG_3344_proxy.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: true, reason: 'long_gop' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 720, height: 1280, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: null, gopFrames: 15, fps: 30 },
        { ext: '.mp4', relPath: 'assets/IMG_3344_proxy.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: true, reason: 'b_frames' },
    );
    // 4. Truly fast-seek *_proxy.mp4 (gop <= 15, hasBFrames === 0, yuv420p, <=1080p, <=30fps) naturally returns already_fast_seek
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 720, height: 1280, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 15, fps: 30 },
        { ext: '.mp4', relPath: 'assets/IMG_3344_proxy.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: false, reason: 'already_fast_seek' },
    );
    // Case-insensitive videoCodec / pixFmt metadata matching
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 720, height: 1280, videoCodec: 'H264', pixFmt: 'YUV420P', hasBFrames: 0, gopFrames: 15, fps: 30 },
        { ext: '.mp4', relPath: 'assets/IMG_3344_proxy.mp4', targetCodec: 'h264', targetFps: 30 },
      ),
      { needed: false, reason: 'already_fast_seek' },
    );

    // 5. Real FFmpeg end-to-end test: legacy long-GOP/B-frame IMG_3344_proxy.mp4 IS transcoded to fast-seek,
    //    while an already-fast-seek IMG_3344_fast_proxy.mp4 IS skipped cleanly!
    const tmp = makeTmpDir('pf-v117-proxy-e2e-');
    try {
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const outDir = path.join(tmp, 'out');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const legacyProxy = path.join(assetsDir, 'IMG_3344_proxy.mp4');
      const fastProxy = path.join(assetsDir, 'IMG_3345_proxy.mp4');
      makeTestVideo(legacyProxy, { width: 360, height: 640, durationS: 2.0, fps: 30, gop: 250, bf: 2 });
      makeTestVideo(fastProxy, { width: 360, height: 640, durationS: 2.0, fps: 30, gop: 15, bf: 0 });

      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(
        htmlPath,
        '<!doctype html><html><body><video src="assets/IMG_3344_proxy.mp4"></video><video src="assets/IMG_3345_proxy.mp4"></video></body></html>',
        'utf8',
      );

      const logs = [];
      const prep = await prepareFastSeekVideoProxies({
        workDir,
        htmlPath,
        outDir,
        ffmpegPath: 'ffmpeg',
        videoEncoder: 'libx264',
        log: (m) => logs.push(m),
      });

      assert.equal(prep.candidateVideoCount, 2);
      assert.equal(prep.transcodedCount, 1, 'only legacy long-GOP IMG_3344_proxy.mp4 must transcode');
      assert.equal(prep.skippedCount, 1, 'already fast-seek IMG_3345_proxy.mp4 must be skipped');
      assert.equal(prep.proxyMap.has(legacyProxy), true);
      assert.equal(prep.proxyMap.has(fastProxy), false);
      assert.ok(logs.some((m) => m.includes('IMG_3345_proxy.mp4') && m.includes('already_fast_seek')));

      const outProxyPath = prep.proxyMap.get(legacyProxy).proxyPath;
      assert.equal(existsSync(outProxyPath), true);
      const outProbe = await probeMedia(outProxyPath, { ffmpegPath: 'ffmpeg' });
      assert.equal(outProbe.width, 360);
      assert.equal(outProbe.height, 640);
      assert.equal(outProbe.pixFmt, 'yuv420p');
      assert.equal(outProbe.hasBFrames, 0);
      const outGop = measureMaxGop(outProxyPath);
      assert.ok(outGop >= 1 && outGop <= 15, `transcoded proxy GOP must be <= 15, got ${outGop}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('omits redundant CPU swscale filter on already-sized even yuv420p h264 clips and selects GOP=1 (<=45s) vs GOP=15 (>45s)', async () => {
    assert.equal(MAX_ALL_INTRA_PROXY_DURATION_S, 45);
    assert.equal(computeFastSeekProxyGop(10), 1);
    assert.equal(computeFastSeekProxyGop(45), 1);
    assert.equal(computeFastSeekProxyGop(45.1), 15);
    assert.equal(computeFastSeekProxyGop(111.6), 15);
    assert.equal(computeFastSeekProxyGop(302.7), 15);
    assert.equal(computeFastSeekProxyGop(null), 15);
    assert.equal(computeFastSeekProxyGop(0), 15);

    const readyLongProbe = {
      hasVideo: true,
      width: 720,
      height: 1280,
      fps: 30,
      pixFmt: 'yuv420p',
      colorSpace: 'bt709',
      colorRange: 'tv',
      durationS: 111.6,
    };

    // 1. Long 111.6s 720x1280 yuv420p clip -> ZERO -vf filter + GOP=15 on both VideoToolbox and libx264!
    const vtLong = buildFastSeekProxyArgs({
      inputPath: '/in/IMG_3344_proxy.mp4',
      outputPath: '/out/proxy.mp4',
      targetCodec: 'h264',
      videoEncoder: 'h264_videotoolbox',
      probe: readyLongProbe,
      targetFps: 30,
      threads: 2,
    });
    assert.equal(vtLong.includes('-vf'), false, `already-ready 720p yuv420p must omit -vf: ${vtLong.join(' ')}`);
    assert.equal(vtLong[vtLong.indexOf('-g') + 1], '15');
    assert.equal(vtLong[vtLong.indexOf('-bf') + 1], '0');

    const x264Long = buildFastSeekProxyArgs({
      inputPath: '/in/IMG_3344_proxy.mp4',
      outputPath: '/out/proxy.mp4',
      targetCodec: 'h264',
      videoEncoder: 'libx264',
      probe: readyLongProbe,
      targetFps: 30,
      threads: 2,
    });
    assert.equal(x264Long.includes('-vf'), false, `libx264 zero-scale fast path must omit -vf: ${x264Long.join(' ')}`);
    assert.equal(x264Long[x264Long.indexOf('-preset') + 1], 'ultrafast');
    assert.equal(x264Long[x264Long.indexOf('-tune') + 1], 'fastdecode');
    assert.equal(x264Long[x264Long.indexOf('-g') + 1], '15');
    assert.equal(x264Long[x264Long.indexOf('-bf') + 1], '0');

    // 2. Short 20s 1080x1920 yuv420p verified BT.709 TV clip -> ZERO -vf + GOP=1 for libx264, GOP=15 clamped for VideoToolbox!
    const readyShortProbe = {
      hasVideo: true,
      width: 1080,
      height: 1920,
      fps: 29.97,
      pixFmt: 'yuv420p',
      colorSpace: 'bt709',
      colorRange: 'tv',
      durationS: 20,
    };
    const x264Short = buildFastSeekProxyArgs({
      inputPath: '/in/short.mp4',
      outputPath: '/out/proxy.mp4',
      targetCodec: 'h264',
      videoEncoder: 'libx264',
      probe: readyShortProbe,
      targetFps: 30,
    });
    assert.equal(x264Short.includes('-vf'), false);
    assert.equal(x264Short[x264Short.indexOf('-g') + 1], '1');

    const vtShort = buildFastSeekProxyArgs({
      inputPath: '/in/short.mp4',
      outputPath: '/out/proxy.mp4',
      targetCodec: 'h264',
      videoEncoder: 'h264_videotoolbox',
      probe: readyShortProbe,
      targetFps: 30,
    });
    assert.equal(vtShort.includes('-vf'), false);
    assert.equal(vtShort[vtShort.indexOf('-g') + 1], '15', 'VideoToolbox must still clamp GOP >= 15');

    // 3. Oversized 4K, odd dimensions, 10-bit pixFmt, BT.601 / full-range, high FPS, or VP8 MUST keep -vf as needed!
    const oversized4k = buildFastSeekProxyArgs({
      inputPath: '/in/4k.mov',
      outputPath: '/out/proxy.mp4',
      targetCodec: 'h264',
      videoEncoder: 'libx264',
      probe: { ...readyLongProbe, width: 2160, height: 3840 },
    });
    assert.equal(oversized4k.includes('-vf'), true);
    assert.match(oversized4k[oversized4k.indexOf('-vf') + 1], /force_original_aspect_ratio=decrease/);

    const oddDims = buildFastSeekProxyArgs({
      inputPath: '/in/odd.mp4',
      outputPath: '/out/proxy.mp4',
      targetCodec: 'h264',
      videoEncoder: 'libx264',
      probe: { ...readyLongProbe, width: 721, height: 1280 },
    });
    assert.equal(oddDims.includes('-vf'), true);
    assert.match(oddDims[oddDims.indexOf('-vf') + 1], /trunc\(iw\/2\)\*2/);

    const tenBit = buildFastSeekProxyArgs({
      inputPath: '/in/10bit.mov',
      outputPath: '/out/proxy.mp4',
      targetCodec: 'h264',
      videoEncoder: 'libx264',
      probe: { ...readyLongProbe, pixFmt: 'yuv420p10le' },
    });
    assert.equal(tenBit.includes('-vf'), true);
    assert.match(tenBit[tenBit.indexOf('-vf') + 1], /format=yuv420p/);

    const bt601 = buildFastSeekProxyArgs({
      inputPath: '/in/bt601.mp4',
      outputPath: '/out/proxy.mp4',
      targetCodec: 'h264',
      videoEncoder: 'libx264',
      probe: { ...readyLongProbe, colorSpace: 'smpte170m' },
    });
    assert.equal(bt601.includes('-vf'), true);
    assert.match(bt601[bt601.indexOf('-vf') + 1], /out_range=tv:out_color_matrix=bt709/);

    const fullRange = buildFastSeekProxyArgs({
      inputPath: '/in/pc.mp4',
      outputPath: '/out/proxy.mp4',
      targetCodec: 'h264',
      videoEncoder: 'libx264',
      probe: { ...readyLongProbe, colorRange: 'pc' },
    });
    assert.equal(fullRange.includes('-vf'), true);
    assert.match(fullRange[fullRange.indexOf('-vf') + 1], /out_range=tv:out_color_matrix=bt709/);

    // Untagged / unknown color metadata MUST NOT skip color conversion (prevents BT.601->BT.709 color drift),
    // while still skipping the redundant first resize filter because dimensionsReady is true.
    for (const [label, override] of [
      ['untagged', { colorSpace: null, colorRange: null }],
      ['unknown_space', { colorSpace: 'unknown', colorRange: 'tv' }],
      ['unknown_range', { colorSpace: 'bt709', colorRange: 'unknown' }],
    ]) {
      const args = buildFastSeekProxyArgs({
        inputPath: `/in/${label}.mp4`,
        outputPath: '/out/proxy.mp4',
        targetCodec: 'h264',
        videoEncoder: 'libx264',
        probe: { ...readyLongProbe, ...override },
      });
      assert.equal(args.includes('-vf'), true, `${label} must keep color conversion -vf`);
      const vfVal = args[args.indexOf('-vf') + 1];
      assert.match(vfVal, /out_range=tv:out_color_matrix=bt709/, `${label} must convert to TV BT.709`);
      assert.doesNotMatch(vfVal, /force_original_aspect_ratio=decrease/, `${label} already-sized clip omits first resize filter`);
    }

    const highFps = buildFastSeekProxyArgs({
      inputPath: '/in/60fps.mp4',
      outputPath: '/out/proxy.mp4',
      targetCodec: 'h264',
      videoEncoder: 'libx264',
      probe: { ...readyLongProbe, fps: 60 },
      targetFps: 30,
    });
    assert.equal(highFps.includes('-vf'), true);
    assert.equal(highFps[highFps.indexOf('-vf') + 1], 'fps=30', 'already-sized 60fps yuv420p needs only fps=30 without CPU swscale');

    const vp8Ready = buildFastSeekProxyArgs({
      inputPath: '/in/720p.mp4',
      outputPath: '/out/proxy.webm',
      targetCodec: 'vp8',
      probe: readyLongProbe,
    });
    assert.equal(vp8Ready.includes('-vf'), true);

    // 4. Real FFmpeg execution check: zero-scale args produce a crisp, valid, B-frame-free GOP-15 MP4!
    const tmp = makeTmpDir('pf-v117-zeroscale-');
    try {
      const srcMp4 = path.join(tmp, 'input_720p.mp4');
      const outMp4 = path.join(tmp, 'fast_proxy.mp4');
      makeTestVideo(srcMp4, {
        width: 720,
        height: 1280,
        durationS: 2.0,
        fps: 30,
        gop: 250,
        bf: 2,
        extraArgs: ['-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'],
      });
      const probed = await probeMedia(srcMp4, { ffmpegPath: 'ffmpeg' });
      assert.equal(probed.colorSpace, 'bt709');
      assert.equal(probed.colorRange, 'tv');
      const args = buildFastSeekProxyArgs({
        inputPath: srcMp4,
        outputPath: outMp4,
        targetCodec: 'h264',
        videoEncoder: 'libx264',
        probe: { ...probed, durationS: 111.6 },
        targetFps: 30,
        threads: 2,
      });
      assert.equal(args.includes('-vf'), false);
      assert.equal(args[args.indexOf('-g') + 1], '15');
      execFileSync('ffmpeg', args, { stdio: 'pipe' });

      const outProbe = await probeMedia(outMp4, { ffmpegPath: 'ffmpeg' });
      assert.equal(outProbe.width, 720);
      assert.equal(outProbe.height, 1280);
      assert.equal(outProbe.pixFmt, 'yuv420p');
      assert.equal(outProbe.hasBFrames, 0);
      const maxGop = measureMaxGop(outMp4);
      assert.ok(maxGop >= 1 && maxGop <= 15, `expected GOP <= 15, got ${maxGop}`);

      // 5. E2E untagged BT.601 color accuracy check when probe IS passed into buildFastSeekProxyArgs
      const untaggedSrc = path.join(tmp, 'untagged_bt601_green.mp4');
      const untaggedOut = path.join(tmp, 'untagged_bt601_proxy.mp4');
      execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'color=c=#00e000:s=720x1280:r=30:d=0.5',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18',
        '-pix_fmt', 'yuv420p',
        untaggedSrc,
      ], { stdio: 'pipe' });
      const untaggedProbe = await probeMedia(untaggedSrc, { ffmpegPath: 'ffmpeg' });
      assert.equal(untaggedProbe.colorSpace, null);
      assert.equal(untaggedProbe.colorRange, null);
      const untaggedArgs = buildFastSeekProxyArgs({
        inputPath: untaggedSrc,
        outputPath: untaggedOut,
        targetCodec: 'h264',
        videoEncoder: 'libx264',
        probe: untaggedProbe,
        targetFps: 30,
        threads: 2,
      });
      assert.equal(untaggedArgs.includes('-vf'), true, 'untagged BT.601 clip must retain color conversion -vf');
      execFileSync('ffmpeg', untaggedArgs, { stdio: 'pipe' });
      const sampleRgb = (p) => {
        const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', p, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 });
        const mid = Math.floor(raw.length / 6) * 3;
        return [raw[mid], raw[mid + 1], raw[mid + 2]];
      };
      const origRgb = sampleRgb(untaggedSrc);
      const proxyRgb = sampleRgb(untaggedOut);
      assert.ok(Math.abs(origRgb[1] - proxyRgb[1]) <= 6, `Untagged BT.601 green channel drifted: orig=${origRgb} proxy=${proxyRgb}`);

      // 6. Real ffmpeg -i fallback parser (no ffprobe) isolates matrix component before "/" and never misclassifies unknown/ycgco as bt709
      const fallbackCases = [
        { name: 'fb_bt709', extra: ['-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'], wantSpace: 'bt709', wantRange: 'tv' },
        { name: 'fb_unk_bt709', extra: ['-color_range', 'tv', '-colorspace', 'unknown', '-color_primaries', 'bt709', '-color_trc', 'bt709'], wantSpace: null, wantRange: 'tv' },
        { name: 'fb_ycgco_bt709', extra: ['-color_range', 'tv', '-colorspace', 'ycgco', '-color_primaries', 'bt709', '-color_trc', 'bt709'], wantSpace: 'ycgco', wantRange: 'tv' },
        { name: 'fb_smpte_bt709', extra: ['-color_range', 'tv', '-colorspace', 'smpte170m', '-color_primaries', 'bt709', '-color_trc', 'bt709'], wantSpace: 'smpte170m', wantRange: 'tv' },
        { name: 'fb_untagged', extra: [], wantSpace: null, wantRange: null },
      ];
      for (const tc of fallbackCases) {
        const clip = path.join(tmp, `${tc.name}.mp4`);
        execFileSync('ffmpeg', [
          '-y', '-v', 'error',
          '-f', 'lavfi', '-i', 'color=c=#00e000:s=160x160:r=30:d=0.2',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
          ...tc.extra,
          clip,
        ], { stdio: 'pipe' });
        const fbProbe = await probeMedia(clip, { ffmpegPath: 'ffmpeg', ffprobePath: '/nonexistent/ffprobe' });
        assert.equal(fbProbe.colorSpace, tc.wantSpace, `${tc.name} fallback colorSpace mismatch`);
        assert.equal(fbProbe.colorRange, tc.wantRange, `${tc.name} fallback colorRange mismatch`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('computeRenderLanes hits the 16GB M1 Pro 2-lane sweet spot and drops to 1 only on <=12 GiB, <2.5 GiB free, or <6 cores on long/video reels', () => {
    // Nick's 16GB M1 Pro (10 cores, 16 GiB RAM, 3349-frame video reel): sweet spot is 2 lanes!
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 10, totalMemBytes: 16 * GIB, freeMemBytes: 6 * GIB, hasVideoAssets: true }),
      2,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 10, totalMemBytes: 16 * GIB, freeMemBytes: 2.5 * GIB, candidateVideoCount: 1 }),
      2,
    );
    // 14 GiB and 18.5 GiB laptops with >=6 cores & >=2.5 GiB free also get 2 lanes (NEVER 3!)
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 6, totalMemBytes: 14 * GIB, freeMemBytes: 3 * GIB, hasVideoAssets: true }),
      2,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 12, totalMemBytes: 18.5 * GIB, freeMemBytes: 14 * GIB, hasVideoAssets: true }),
      2,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 900, cpuCount: 12, totalMemBytes: 16 * GIB, freeMemBytes: 14 * GIB, hasVideoAssets: false }),
      2,
      '16GB laptop must NEVER exceed 2 lanes even with huge purgeable RAM',
    );

    // Drops to 1 lane on <=12 GiB laptops (even with 10 cores & plenty of free RAM)
    assert.equal(
      computeRenderLanes({ totalFrames: 900, cpuCount: 10, totalMemBytes: 12 * GIB, freeMemBytes: 8 * GIB, hasVideoAssets: false }),
      1,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 10, totalMemBytes: 12 * GIB, freeMemBytes: 8 * GIB, hasVideoAssets: true }),
      1,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 900, cpuCount: 8, totalMemBytes: 8 * GIB, freeMemBytes: 5 * GIB, hasVideoAssets: false }),
      1,
    );

    // Drops to 1 lane when availableBytes < 2.5 GiB
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 10, totalMemBytes: 16 * GIB, freeMemBytes: 2.4 * GIB, hasVideoAssets: true }),
      1,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 900, cpuCount: 10, totalMemBytes: 16 * GIB, freeMemBytes: 2.0 * GIB, hasVideoAssets: false }),
      1,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 900, cpuCount: 12, totalMemBytes: 32 * GIB, freeMemBytes: 2.4 * GIB, hasVideoAssets: false }),
      1,
    );

    // Drops to 1 lane on 16GB with <6 cores for long/video reels
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 4, totalMemBytes: 16 * GIB, freeMemBytes: 8 * GIB, hasVideoAssets: true }),
      1,
    );

    // >=24 GiB machines keep 3-4 lanes for short/non-video reels and 2 lanes for long video reels
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 10, totalMemBytes: 24 * GIB, freeMemBytes: 12 * GIB, hasVideoAssets: false }),
      4,
    );
    assert.equal(
      computeRenderLanes({ totalFrames: 3349, cpuCount: 10, totalMemBytes: 24 * GIB, freeMemBytes: 12 * GIB, hasVideoAssets: true }),
      2,
    );
  });
});

