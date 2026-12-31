import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKER_VERSION } from '../src/cli.mjs';
import { createRenderProgressReporter, executeJob, runLocalRender } from '../src/pipeline.mjs';
import { WorkerInterruptedError } from '../src/platform.mjs';
import {
  buildChromiumLaunchArgs,
  buildFastSeekProxyArgs,
  buildMjpegEncodeArgs,
  DEFAULT_FRAME_TIMEOUT_MS,
  hasAlphaPixelFormat,
  prepareFastSeekVideoProxies,
  seekPageToTime,
  shouldTranscodeForFastSeek,
  startLocalAssetServer,
  withFrameTimeout,
} from '../src/render.mjs';
import { STYLE_REF_DIR_NAME } from '../src/tools.mjs';
import { probeMedia } from '../src/transcribe.mjs';

function makeTmpDir(prefix = 'pf-v112-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

describe('F623 v1.1.2: Stage 4 local render speedup, fast-seek proxies, watchdog, security, and smooth progress', () => {
  it('bumps package.json and WORKER_VERSION to 1.1.2 and removes hardcoded 1.1.1 in ai-usage.mjs', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.13');
    assert.equal(WORKER_VERSION, '1.1.13');
    const aiUsageSrc = readFileSync(new URL('../src/ai-usage.mjs', import.meta.url), 'utf8');
    assert.match(aiUsageSrc, /version:\s*WORKER_VERSION/);
    assert.doesNotMatch(aiUsageSrc, /version:\s*['"]1\.1\.1['"]/);
  });

  it('hasAlphaPixelFormat detects all alpha pixel formats (including ayuv) & alpha_mode while ignoring opaque formats', () => {
    assert.equal(hasAlphaPixelFormat('yuva420p'), true);
    assert.equal(hasAlphaPixelFormat('yuva444p10le'), true);
    assert.equal(hasAlphaPixelFormat('yuva444p12le'), true);
    assert.equal(hasAlphaPixelFormat('rgba'), true);
    assert.equal(hasAlphaPixelFormat('bgra'), true);
    assert.equal(hasAlphaPixelFormat('gbrap'), true);
    assert.equal(hasAlphaPixelFormat('ayuv64le'), true);
    assert.equal(hasAlphaPixelFormat('yuv420p', { alphaMode: '1' }), true);
    assert.equal(hasAlphaPixelFormat('yuv420p', { alphaMode: true }), true);
    assert.equal(hasAlphaPixelFormat('yuv420p'), false);
    assert.equal(hasAlphaPixelFormat('yuv420p10le'), false);
    assert.equal(hasAlphaPixelFormat('nv12'), false);
    assert.equal(hasAlphaPixelFormat(null), false);
  });

  it('shouldTranscodeForFastSeek preserves alpha & unknown-alpha containers, skips fast-seek MP4s, and flags heavy inputs', () => {
    assert.deepEqual(
      shouldTranscodeForFastSeek({ hasVideo: true, width: 1080, height: 1920, videoCodec: 'vp9', pixFmt: 'yuva420p', hasBFrames: 0, gopFrames: 120 }, { ext: '.webm' }),
      { needed: false, reason: 'alpha_preserved' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek({ hasVideo: true, width: 1080, height: 1920, videoCodec: 'vp9', pixFmt: 'yuv420p', alphaMode: '1', hasBFrames: 0, gopFrames: 120 }, { ext: '.webm' }),
      { needed: false, reason: 'alpha_preserved' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek({ hasVideo: true, width: 1080, height: 1920, videoCodec: 'vp9', pixFmt: null, hasBFrames: 0, gopFrames: 120 }, { ext: '.webm' }),
      { needed: false, reason: 'webm_unknown_alpha' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek({ hasVideo: true, width: 1080, height: 1920, videoCodec: 'prores', pixFmt: null, hasBFrames: 0, gopFrames: 1 }, { ext: '.mov' }),
      { needed: false, reason: 'unknown_alpha_preserved' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek({ hasVideo: true, width: 2160, height: 3840, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 1, fps: 30 }, { ext: '.mp4' }),
      { needed: true, reason: 'oversized' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek({ hasVideo: true, width: 1080, height: 1920, videoCodec: 'hevc', pixFmt: 'yuv420p10le', hasBFrames: 2, gopFrames: 60, fps: 60 }, { ext: '.mov' }),
      { needed: true, reason: 'codec' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek({ hasVideo: true, width: 1080, height: 1920, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 2, gopFrames: 12, fps: 30 }, { ext: '.mp4' }),
      { needed: true, reason: 'b_frames' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek({ hasVideo: true, width: 1080, height: 1920, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 120, fps: 30 }, { ext: '.mp4' }),
      { needed: true, reason: 'long_gop' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek({ hasVideo: true, width: 1080, height: 1920, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 1, fps: 60 }, { ext: '.mp4', targetFps: 30 }),
      { needed: true, reason: 'high_fps' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek({ hasVideo: true, width: 1080, height: 1920, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 12, fps: 30 }, { ext: '.mp4', targetFps: 30 }),
      { needed: false, reason: 'already_fast_seek' },
    );
  });

  it('buildFastSeekProxyArgs enforces -protocol_whitelist file, BT.709 matrix conversion, zero B-frames, and >30fps cap', () => {
    const x264 = buildFastSeekProxyArgs({
      inputPath: '/in/src.mov',
      outputPath: '/out/proxy.mp4',
      targetCodec: 'h264',
      useVideoToolbox: false,
      gop: 1,
      sourceFps: 60,
      targetFps: 30,
      threads: 4,
    });
    assert.equal(x264[x264.indexOf('-protocol_whitelist') + 1], 'file');
    assert.ok(x264.includes('libx264'));
    assert.ok(x264.includes('fastdecode'));
    assert.equal(x264[x264.indexOf('-bf') + 1], '0');
    assert.equal(x264[x264.indexOf('-g') + 1], '1');
    assert.ok(x264.includes('+faststart'));
    assert.ok(x264.includes('-an'));
    const x264Vf = x264[x264.indexOf('-vf') + 1];
    assert.match(x264Vf, /^fps=30,/);
    assert.match(x264Vf, /out_range=tv:out_color_matrix=bt709/);

    const vt = buildFastSeekProxyArgs({
      inputPath: '/in/src.mov',
      outputPath: '/out/proxy.mp4',
      targetCodec: 'h264',
      useVideoToolbox: true,
      gop: 1,
      sourceFps: 30,
      targetFps: 30,
    });
    assert.equal(vt[vt.indexOf('-protocol_whitelist') + 1], 'file');
    assert.ok(vt.includes('h264_videotoolbox'));
    assert.equal(vt[vt.indexOf('-bf') + 1], '0');
    assert.doesNotMatch(vt[vt.indexOf('-vf') + 1], /^fps=/);
    assert.match(vt[vt.indexOf('-vf') + 1], /out_range=tv:out_color_matrix=bt709/);

    const vp8 = buildFastSeekProxyArgs({
      inputPath: '/in/src.mov',
      outputPath: '/out/proxy.webm',
      targetCodec: 'vp8',
      gop: 1,
      threads: 4,
    });
    assert.equal(vp8[vp8.indexOf('-protocol_whitelist') + 1], 'file');
    assert.ok(vp8.includes('libvpx'));
    assert.equal(vp8[vp8.indexOf('-lag-in-frames') + 1], '0');
    assert.equal(vp8[vp8.indexOf('-auto-alt-ref') + 1], '0');
  });

  it('BT.601 green input transcoded via buildFastSeekProxyArgs preserves green channel accuracy (zero BT.601->BT.709 color shift)', () => {
    const tmp = makeTmpDir('pf-v112-color-');
    try {
      const origPath = path.join(tmp, 'bt601.mp4');
      const proxyPath = path.join(tmp, 'proxy.mp4');
      execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'color=c=#00e000:s=160x160:r=30:d=0.5',
        '-vf', 'scale=160:160:out_range=tv:out_color_matrix=bt601,format=yuv420p',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18',
        '-color_range', 'tv', '-colorspace', 'smpte170m', '-color_primaries', 'smpte170m', '-color_trc', 'smpte170m',
        origPath,
      ], { stdio: 'pipe' });

      const args = buildFastSeekProxyArgs({ inputPath: origPath, outputPath: proxyPath, targetCodec: 'h264', gop: 1, threads: 2 });
      execFileSync('ffmpeg', args, { stdio: 'pipe' });

      const sampleRgb = (p) => {
        const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', p, '-frames:v', '1', '-vf', 'scale=16:16', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
        const mid = Math.floor(raw.length / 6) * 3;
        return [raw[mid], raw[mid + 1], raw[mid + 2]];
      };
      const origRgb = sampleRgb(origPath);
      const proxyRgb = sampleRgb(proxyPath);
      assert.ok(Math.abs(origRgb[1] - proxyRgb[1]) <= 6, `Green channel drifted too far: orig=${origRgb} proxy=${proxyRgb}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('buildChromiumLaunchArgs & buildMjpegEncodeArgs enable fast deterministic capture without breaking BT.709 yuv420p', () => {
    const macArgs = buildChromiumLaunchArgs({ platform: 'darwin' });
    assert.ok(macArgs.includes('--mute-audio'));
    assert.ok(macArgs.includes('--disable-ipc-flooding-protection'));
    assert.ok(macArgs.includes('--enable-webgl'));
    assert.equal(macArgs.includes('--disable-dev-shm-usage'), false);

    const linuxArgs = buildChromiumLaunchArgs({ platform: 'linux' });
    assert.ok(linuxArgs.includes('--disable-dev-shm-usage'));

    const enc = buildMjpegEncodeArgs({
      targetWidth: 1080,
      targetHeight: 1920,
      targetFps: 30,
      threads: 4,
      videoOnlyPath: '/tmp/out.mp4',
    });
    assert.equal(enc[enc.indexOf('-preset') + 1], 'veryfast');
    assert.equal(enc[enc.indexOf('-pix_fmt') + 1], 'yuv420p');
    assert.equal(enc[enc.indexOf('-color_range') + 1], 'tv');
    assert.equal(enc[enc.indexOf('-colorspace') + 1], 'bt709');
  });

  it('withFrameTimeout resolves normally, rejects on hung frame, and aborts immediately on AbortSignal', async () => {
    assert.equal(DEFAULT_FRAME_TIMEOUT_MS, 60_000);
    const fast = await withFrameTimeout(Promise.resolve('ok'), 500, 'fast frame');
    assert.equal(fast, 'ok');

    await assert.rejects(
      () => withFrameTimeout(new Promise(() => {}), 40, 'hung frame 12/300'),
      /Stage 4 render watchdog timeout after 40ms \(hung frame 12\/300\)/,
    );

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(
      () => withFrameTimeout(new Promise(() => {}), 5_000, 'aborted frame', { signal: ac.signal }),
      (err) => err instanceof WorkerInterruptedError,
    );
  });

  it('probeMedia ffmpeg -i fallback (no ffprobe / ffmpeg-static) preserves transparent VP9 WebM and ProRes 4444 .mov alpha', async () => {
    const tmp = makeTmpDir('pf-v112-noffprobe-');
    try {
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const outDir = path.join(tmp, 'out');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const alphaWebmPath = path.join(assetsDir, 'blender_alpha.webm');
      const proresAlphaPath = path.join(assetsDir, 'prores_alpha.mov');

      execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'color=c=red@0.5:s=160x160:r=15:d=0.5,format=yuva420p',
        '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuva420p',
        '-auto-alt-ref', '0',
        alphaWebmPath,
      ], { stdio: 'pipe' });

      execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'color=c=blue@0.5:s=160x160:r=15:d=0.5,format=yuva444p10le',
        '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le',
        proresAlphaPath,
      ], { stdio: 'pipe' });

      // Force ffmpeg -i fallback by passing a nonexistent ffprobe binary
      const webmProbe = await probeMedia(alphaWebmPath, { ffmpegPath: 'ffmpeg', ffprobePath: '/nonexistent-ffprobe-bin' });
      assert.equal(webmProbe.alphaMode, '1', 'ffmpeg -i fallback must detect alpha_mode: 1 on transparent VP9 WebM');

      const proresProbe = await probeMedia(proresAlphaPath, { ffmpegPath: 'ffmpeg', ffprobePath: '/nonexistent-ffprobe-bin' });
      assert.equal(hasAlphaPixelFormat(proresProbe.pixFmt, { alphaMode: proresProbe.alphaMode }), true, `expected alpha pixFmt for ProRes 4444, got ${proresProbe.pixFmt}`);

      const prep = await prepareFastSeekVideoProxies({
        workDir,
        outDir,
        ffmpegPath: 'ffmpeg',
        ffprobePath: '/nonexistent-ffprobe-bin',
        targetCodec: 'h264',
      });
      assert.equal(prep.transcodedCount, 0, 'neither transparent WebM nor ProRes 4444 alpha may be transcoded without ffprobe');
      assert.equal(prep.skippedCount, 2);
      assert.equal(prep.proxyMap.size, 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prepareFastSeekVideoProxies + startLocalAssetServer enforce proxyRoot confinement, block style_ref/symlinks, and handle HEAD + 206 + 416', async () => {
    const tmp = makeTmpDir('pf-v112-proxy-sec-');
    try {
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const styleRefDir = path.join(workDir, STYLE_REF_DIR_NAME);
      const outsideDir = path.join(tmp, 'outside');
      const outDir = path.join(tmp, 'out');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(styleRefDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const movPath = path.join(assetsDir, 'source.mov');
      const styleVideoPath = path.join(styleRefDir, 'ref.mp4');
      const outsideSecretPath = path.join(outsideDir, 'secret.mp4');
      const escapedLinkPath = path.join(assetsDir, 'escaped.mp4');
      const styleLinkPath = path.join(assetsDir, 'style_link.mp4');

      execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=s=360x640:r=30:d=1.5',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '120', '-bf', '2', '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        movPath,
      ], { stdio: 'pipe' });
      writeFileSync(styleVideoPath, readFileSync(movPath));
      writeFileSync(outsideSecretPath, Buffer.from('OUTSIDE_SECRET_PAYLOAD'));
      symlinkSync(outsideSecretPath, escapedLinkPath);
      symlinkSync(styleVideoPath, styleLinkPath);

      // Plant a hostile symlink at outDir/.render_proxies (Stage 3 tampering simulation)
      symlinkSync(outsideDir, path.join(outDir, '.render_proxies'));

      const origMovHash = sha256File(movPath);
      const prep = await prepareFastSeekVideoProxies({
        workDir,
        outDir,
        ffmpegPath: 'ffmpeg',
        targetFps: 30,
        targetCodec: 'h264',
        threads: 2,
      });

      // Only assets/source.mov is transcoded; style_ref & escaped symlinks are skipped; unique mkdtemp dir created
      assert.equal(prep.transcodedCount, 1);
      assert.ok(prep.proxyDir && path.basename(prep.proxyDir).startsWith('.render_proxies-'));
      assert.ok(prep.proxyRoot && existsSync(prep.proxyRoot));
      assert.equal(sha256File(movPath), origMovHash);

      const movReal = realpathSync(movPath);
      const proxyEntry = prep.proxyMap.get(movReal);
      const proxyProbe = await probeMedia(proxyEntry.proxyPath, { ffmpegPath: 'ffmpeg' });
      assert.equal(proxyProbe.hasBFrames, 0);
      assert.equal(proxyProbe.pixFmt, 'yuv420p');

      // Also inject malicious proxyMap entries to verify startLocalAssetServer confinement fails closed!
      const badSymlinkProxy = path.join(prep.proxyDir, 'evil_link.mp4');
      symlinkSync(outsideSecretPath, badSymlinkProxy);
      const poisonMap = new Map(prep.proxyMap);
      poisonMap.set(realpathSync(styleVideoPath), { proxyPath: proxyEntry.proxyPath, contentType: 'video/mp4' });

      const server = await startLocalAssetServer(workDir, {
        videoProxyMap: poisonMap,
        proxyRoot: prep.proxyRoot,
      });
      try {
        // 1. Legitimate proxied Range (206) & HEAD (200/206)
        const rangeRes = await fetch(`${server.baseUrl}/assets/source.mov`, { headers: { Range: 'bytes=0-63' } });
        assert.equal(rangeRes.status, 206);
        assert.equal(rangeRes.headers.get('content-type'), 'video/mp4');
        const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
        assert.deepEqual(rangeBuf, readFileSync(proxyEntry.proxyPath).subarray(0, 64));

        const head200 = await fetch(`${server.baseUrl}/assets/source.mov`, { method: 'HEAD' });
        assert.equal(head200.status, 200);
        assert.equal(head200.headers.get('content-type'), 'video/mp4');
        assert.equal((await head200.arrayBuffer()).byteLength, 0);

        const head206 = await fetch(`${server.baseUrl}/assets/source.mov`, { method: 'HEAD', headers: { Range: 'bytes=0-15' } });
        assert.equal(head206.status, 206);
        assert.equal(head206.headers.get('content-length'), '16');
        assert.equal((await head206.arrayBuffer()).byteLength, 0);

        // 2. Out-of-bounds / malformed Range returns 416
        const badRange = await fetch(`${server.baseUrl}/assets/source.mov`, { headers: { Range: 'bytes=999999999-999999999' } });
        assert.equal(badRange.status, 416);

        // 3. style_ref and symlink-escaped requests stay 403 even with videoProxyMap populated
        const styleReq = await fetch(`${server.baseUrl}/${STYLE_REF_DIR_NAME}/ref.mp4`);
        assert.equal(styleReq.status, 403);
        const escapedReq = await fetch(`${server.baseUrl}/assets/escaped.mp4`);
        assert.equal(escapedReq.status, 403);
        const styleLinkReq = await fetch(`${server.baseUrl}/assets/style_link.mp4`);
        assert.equal(styleLinkReq.status, 403);

        // 4. Symlinked proxyPath or outside proxyPath in videoProxyMap is NEVER served (falls back to validated original)
        poisonMap.set(movReal, { proxyPath: badSymlinkProxy, contentType: 'video/mp4' });
        const symAttempt = await fetch(`${server.baseUrl}/assets/source.mov`);
        assert.equal(symAttempt.status, 200);
        const symBody = Buffer.from(await symAttempt.arrayBuffer());
        assert.equal(createHash('sha256').update(symBody).digest('hex'), origMovHash, 'symlinked proxyPath must be rejected');

        poisonMap.set(movReal, { proxyPath: outsideSecretPath, contentType: 'video/mp4' });
        const outAttempt = await fetch(`${server.baseUrl}/assets/source.mov`);
        assert.equal(outAttempt.status, 200);
        const outBody = Buffer.from(await outAttempt.arrayBuffer());
        assert.equal(createHash('sha256').update(outBody).digest('hex'), origMovHash, 'proxyPath outside proxyRoot must be rejected');
      } finally {
        await server.close();
      }

      // 5. Fail-closed when proxyRoot is omitted: videoProxyMap is ignored
      const noRootServer = await startLocalAssetServer(workDir, { videoProxyMap: prep.proxyMap });
      try {
        const res = await fetch(`${noRootServer.baseUrl}/assets/source.mov`);
        assert.equal(res.status, 200);
        const body = Buffer.from(await res.arrayBuffer());
        assert.equal(createHash('sha256').update(body).digest('hex'), origMovHash);
      } finally {
        await noRootServer.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('createRenderProgressReporter emits smooth +2% ticks, 20s heartbeats, and stays strictly monotonic on bad/decreasing frames', () => {
    let fakeNow = 1_000;
    const reports = [];
    const onProgress = createRenderProgressReporter({
      startPct: 65,
      endPct: 84,
      minPctStep: 2,
      maxIntervalMs: 20_000,
      nowFn: () => fakeNow,
      onReport: (pct, info) => reports.push({ pct, ...info, at: fakeNow }),
    });

    for (let f = 30; f <= 1800; f += 30) {
      fakeNow += 1_000;
      onProgress(f, 1800);
    }
    const pcts = reports.map((r) => r.pct);
    assert.ok(pcts.length >= 9, `expected >= 9 smooth +2% updates across 65..84, got ${pcts.length}`);
    assert.equal(pcts[0], 67);
    assert.equal(pcts[pcts.length - 1], 84);

    // Decreasing / NaN frames must NEVER regress pct or emit bogus updates
    fakeNow += 30_000;
    const countBefore = reports.length;
    onProgress(10, 1800);
    onProgress(Number.NaN, 1800);
    onProgress(-5, 0);
    assert.equal(reports.length, countBefore);

    // Slow render heartbeat check
    fakeNow = 10_000;
    const slowReports = [];
    const onSlowProgress = createRenderProgressReporter({
      startPct: 65,
      endPct: 84,
      minPctStep: 2,
      maxIntervalMs: 20_000,
      nowFn: () => fakeNow,
      onReport: (pct, info) => slowReports.push({ pct, ...info }),
    });
    fakeNow = 25_000;
    onSlowProgress(10, 1800);
    assert.equal(slowReports.length, 0);
    fakeNow = 31_000;
    onSlowProgress(20, 1800);
    assert.equal(slowReports.length, 1);
    assert.equal(slowReports[0].pct, 65);
    fakeNow = 56_000;
    onSlowProgress(20, 1800);
    assert.equal(slowReports.length, 1);
  });

  it('runLocalRender forwards AbortSignal to renderV2Timeline and aborts cleanly with WorkerInterruptedError', async () => {
    const tmp = makeTmpDir('pf-v112-signal-');
    try {
      const workDir = path.join(tmp, 'work');
      const outDir = path.join(tmp, 'out');
      mkdirSync(workDir, { recursive: true });
      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(htmlPath, '<!doctype html><html><body>hi</body></html>', 'utf8');

      // Fake playwright module so loadChromium succeeds without launching real browser
      const fakePwPath = path.join(tmp, 'fake_pw.mjs');
      writeFileSync(fakePwPath, 'export const chromium = { launch: async () => { throw new Error("should not launch when aborted"); } };\n', 'utf8');

      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () => runLocalRender({
          htmlPath,
          workDir,
          outDir,
          runtime: { ffmpegPath: 'ffmpeg', playwrightRef: fakePwPath },
          signal: ac.signal,
        }),
        (err) => err instanceof WorkerInterruptedError,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('executeJob Stage 4 emits smooth +2% studio-copy progress events and passes AbortSignal to renderFn', async () => {
    const tmp = makeTmpDir('pf-v112-exec-');
    try {
      const progressEvents = [];
      let receivedSignal = null;
      const bundle = {
        job_id: 'job_v112_progress',
        render_profile: { width: 1080, height: 1920, fps: 30 },
        brief: { title: 'Smooth Progress Test', script_text: 'Testing smooth progress updates.', captions: true },
        template: { id: 'tpl_test' },
        assets: [],
      };
      const client = {
        getBundle: async () => bundle,
        downloadFile: async () => 0,
        reportProgress: async (_id, payload) => {
          progressEvents.push(payload);
          return { ok: true };
        },
        getUploadUrls: async () => ({
          uploads: {
            'reel.mp4': { url: 'https://upload.example/reel.mp4', content_type: 'video/mp4', headers: {} },
            'poster.jpg': { url: 'https://upload.example/poster.jpg', content_type: 'image/jpeg', headers: {} },
            'packaging.json': { url: 'https://upload.example/packaging.json', content_type: 'application/json', headers: {} },
          },
        }),
        uploadFile: async () => {},
        completeJob: async () => ({ status: 'completed' }),
      };

      const ac = new AbortController();
      const done = await executeJob({
        claim: { job_id: bundle.job_id, lease_token: 'lease_v112' },
        client,
        hostInfo: { claude_path: null, codex_path: '/bin/codex' },
        runtime: { jobsDir: tmp },
        dryRun: true,
        signal: ac.signal,
        voiceFn: async ({ workDir }) => {
          const audioPath = path.join(workDir, 'voice.wav');
          writeFileSync(audioPath, Buffer.from('RIFF0000WAVE'));
          return { audioPath, engine: 'dry-run', voiceId: 'af_heart', durationS: 10, language: 'en' };
        },
        renderFn: async ({ outDir, onProgress, signal }) => {
          receivedSignal = signal;
          for (let f = 30; f <= 300; f += 30) {
            onProgress?.(f, 300);
          }
          const reelPath = path.join(outDir, 'reel.mp4');
          const posterPath = path.join(outDir, 'poster.jpg');
          writeFileSync(reelPath, Buffer.from('mp4bytes'));
          writeFileSync(posterPath, Buffer.from('jpgbytes'));
          return { reelPath, posterPath, fps: 30, width: 1080, height: 1920, durationS: 10, totalFrames: 300 };
        },
      });
      assert.equal(done.status, 'completed');
      assert.equal(receivedSignal, ac.signal);
      const renderFrameEvents = progressEvents.filter((e) => e.stage === 'rendering' && e.message === 'Rendering final frames');
      assert.ok(renderFrameEvents.length >= 8, `expected >= 8 smooth rendering ticks, got ${renderFrameEvents.length}`);
      const BANNED = /\b(locally|v2|bundle|30fps|worker|your pc|your computer|your mac|frame \d+\/\d+)\b/i;
      for (const ev of progressEvents) {
        assert.doesNotMatch(ev.message, BANNED);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('seekPageToTime skips hidden videos without canvas, preserves them with canvas, resolves on canplay, and cleans up all event listeners', async () => {
    const mockSeekedEvents = [];
    const activeListenersByVid = [];
    const makeFakePage = ({ hasCanvas, lowReadyState = false }) => ({
      evaluate: async (fn, timeSec) => {
        const makeVid = (id, { hidden = false, readyState = 4, duration = 10, currentTime = 0 } = {}) => {
          let ct = currentTime;
          const listeners = new Map();
          const v = {
            id,
            src: `assets/${id}.mp4`,
            currentSrc: `assets/${id}.mp4`,
            readyState,
            duration,
            error: null,
            seeking: false,
            dataset: {},
            pause() {},
            getBoundingClientRect() { return hidden ? { width: 0, height: 0 } : { width: 1080, height: 1920 }; },
            addEventListener(ev, cb) {
              if (!listeners.has(ev)) listeners.set(ev, new Set());
              listeners.get(ev).add(cb);
            },
            removeEventListener(ev, cb) {
              listeners.get(ev)?.delete(cb);
            },
            get currentTime() { return ct; },
            set currentTime(val) {
              ct = val;
              mockSeekedEvents.push({ id, hasCanvas, val });
              setTimeout(() => {
                for (const cb of [...(listeners.get('seeked') || [])]) cb();
                if (lowReadyState) {
                  setTimeout(() => {
                    v.readyState = 3;
                    for (const cb of [...(listeners.get('canplay') || [])]) cb();
                  }, 5);
                }
              }, 2);
            },
          };
          v._hidden = hidden;
          v._listeners = listeners;
          return v;
        };
        const vids = [
          makeVid('visible1', { hidden: false, readyState: lowReadyState ? 1 : 4 }),
          makeVid('hidden1', { hidden: true }),
          makeVid('visible2', { hidden: false }),
        ];
        const prevWindow = globalThis.window;
        const prevDoc = globalThis.document;
        const prevRaf = globalThis.requestAnimationFrame;
        globalThis.window = {
          getComputedStyle: (v) => (v._hidden ? { display: 'none', visibility: 'hidden', opacity: '0' } : { display: 'block', visibility: 'visible', opacity: '1' }),
        };
        globalThis.document = {
          querySelectorAll: (sel) => (sel === 'video' ? vids : []),
          querySelector: (sel) => (sel === 'canvas' ? (hasCanvas ? {} : null) : null),
          getAnimations: () => [],
        };
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
        try {
          await fn(timeSec);
          for (const v of vids) {
            let remaining = 0;
            for (const set of v._listeners.values()) remaining += set.size;
            activeListenersByVid.push({ id: v.id, remaining });
          }
        } finally {
          globalThis.window = prevWindow;
          globalThis.document = prevDoc;
          globalThis.requestAnimationFrame = prevRaf;
        }
      },
    });

    await seekPageToTime(makeFakePage({ hasCanvas: false, lowReadyState: true }), 2.5);
    const noCanvasIds = mockSeekedEvents.filter((e) => !e.hasCanvas).map((e) => e.id);
    assert.deepEqual(noCanvasIds.sort(), ['visible1', 'visible2']);

    await seekPageToTime(makeFakePage({ hasCanvas: true }), 2.5);
    const withCanvasIds = mockSeekedEvents.filter((e) => e.hasCanvas).map((e) => e.id);
    assert.deepEqual(withCanvasIds.sort(), ['hidden1', 'visible1', 'visible2']);

    // Zero leaked event listeners on any <video> element after seek completes
    for (const entry of activeListenersByVid) {
      assert.equal(entry.remaining, 0, `Leaked ${entry.remaining} listeners on ${entry.id}`);
    }
  });
});
