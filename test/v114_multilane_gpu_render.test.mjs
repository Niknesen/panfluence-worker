import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKER_VERSION } from '../src/cli.mjs';
import { sanitizeMixManifest } from '../src/director.mjs';
import {
  buildRenderTelemetry,
  isAllowedRemoteAction,
  pruneWorkerCache,
  REMOTE_CONTROL_ACTIONS,
  scrubTelemetryText,
} from '../src/remote-control.mjs';
import {
  buildChromiumLaunchArgs,
  buildChromiumLaunchOptions,
  buildFastSeekProxyArgs,
  buildH264EncoderArgs,
  buildMjpegEncodeArgs,
  computeRenderLanes,
  concatLaneVideos,
  DEFAULT_VIDEO_SEEK_TIMEOUT_MS,
  extractReferencedVideos,
  getHardwareEncoderCandidates,
  launchRenderBrowser,
  planFrameChunks,
  prepareFastSeekVideoProxies,
  probeHardwareVideoEncoder,
  renderV2Timeline,
  resetHardwareEncoderCache,
  resolveCompositionDuration,
  seekPageToTime,
} from '../src/render.mjs';
import { WorkerInterruptedError } from '../src/platform.mjs';
import { WorkerRunner } from '../src/runner.mjs';
import { updateStatePath } from '../src/updater.mjs';

const GIB = 1024 ** 3;

function makeTmpDir(prefix = 'pf-v114-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestVideo(filePath, { durationS = 2, color = 'testsrc2', size = '360x640', gop = 120, bf = 2 } = {}) {
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `${color}=s=${size}:r=30:d=${durationS}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', String(gop), '-bf', String(bf), '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    filePath,
  ], { stdio: 'pipe' });
}

function makeFakePlaywrightModule(filePath, { failLaneIndex = null, delayMsPerFrame = 0, framesRecordedPath = null } = {}) {
  // Generates a valid minimal 16x16 JPEG with frame-dependent color using a tiny prebuilt JPEG or ffmpeg at runtime
  const code = `
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const jpegCache = new Map();
function makeJpegForTime(t) {
  const bucket = Math.floor(t * 30) % 12;
  if (jpegCache.has(bucket)) return jpegCache.get(bucket);
  const colors = ['#ff2244', '#22ff44', '#2244ff', '#ffaa22', '#aa22ff', '#22ddff', '#ff66aa', '#aaff22', '#6688ff', '#ff8844', '#44ffaa', '#dd44ff'];
  const buf = execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', \`color=c=\${colors[bucket]}:s=160x284:d=0.04\`,
    '-frames:v', '1', '-f', 'mjpeg', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  jpegCache.set(bucket, buf);
  return buf;
}

let contextSeq = 0;
export const chromium = {
  async launch() {
    contextSeq = 0;
    return {
      process() { return null; },
      async newContext() {
        const ctxId = contextSeq++;
        let lastT = 0;
        const page = {
          async route() {},
          on() {},
          async goto() {},
          async evaluate(fn, arg) {
            if (arg && typeof arg === 'object' && 't' in arg) {
              lastT = arg.t;
              if (${Number(delayMsPerFrame)} > 0) {
                await new Promise((r) => setTimeout(r, ${Number(delayMsPerFrame)}));
              }
              if (${failLaneIndex === null ? 'false' : `ctxId === ${failLaneIndex}`} && lastT > 0.2) {
                throw new Error('Simulated lane crash');
              }
              ${framesRecordedPath ? `appendFileSync(${JSON.stringify(framesRecordedPath)}, ctxId + ':' + Math.round(lastT * 30) + '\\n');` : ''}
              return undefined;
            }
            const src = String(fn);
            if (src.includes('canPlayType')) return true;
            if (src.includes('hasDeterministicSeek')) {
              return { webglRenderer: 'Mock Apple M1 Pro Metal', hasDeterministicSeek: true, pageDurationS: null };
            }
            return undefined;
          },
          async screenshot() {
            return makeJpegForTime(lastT);
          },
        };
        return {
          async newPage() { return page; },
          async newCDPSession() {
            return {
              async send(method) {
                if (method === 'Page.captureScreenshot') {
                  return { data: makeJpegForTime(lastT).toString('base64') };
                }
                return {};
              },
            };
          },
          async close() {},
        };
      },
      async close() {},
    };
  },
};
`;
  writeFileSync(filePath, code, 'utf8');
}

describe('F625 v1.1.4: Universal GPU + HW Encoders + Multi-Lane Capture + Proxy/Seek Fixes + Autopilot Hooks', () => {
  it('bumps package.json and WORKER_VERSION to 1.1.4', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.17');
    assert.equal(WORKER_VERSION, '1.1.17');
  });

  it('buildChromiumLaunchArgs, buildChromiumLaunchOptions, and launchRenderBrowser enable native Metal/D3D11 GPU with automatic software fallback', async () => {
    const macArgs = buildChromiumLaunchArgs({ platform: 'darwin', gpu: true });
    assert.ok(macArgs.includes('--use-gl=angle'));
    assert.ok(macArgs.includes('--use-angle=metal'));
    assert.ok(macArgs.includes('--enable-gpu-rasterization'));

    const winArgs = buildChromiumLaunchArgs({ platform: 'win32', gpu: true });
    assert.ok(winArgs.includes('--use-gl=angle'));
    assert.ok(winArgs.includes('--use-angle=d3d11'));
    assert.ok(winArgs.includes('--enable-gpu-rasterization'));
    assert.ok(winArgs.includes('--enable-zero-copy'));

    const linuxArgs = buildChromiumLaunchArgs({ platform: 'linux', gpu: true });
    assert.ok(linuxArgs.includes('--disable-dev-shm-usage'));
    assert.equal(linuxArgs.includes('--use-angle=metal'), false);

    // Full Chromium channel selected on macOS/Windows unless executablePath is explicitly set
    const macOpts = buildChromiumLaunchOptions({ platform: 'darwin', gpu: true });
    assert.equal(macOpts.channel, 'chromium');
    const macCustomExe = buildChromiumLaunchOptions({ platform: 'darwin', executablePath: '/opt/chrome', gpu: true });
    assert.equal(macCustomExe.channel, undefined);
    assert.equal(macCustomExe.executablePath, '/opt/chrome');

    // Automatic instant fallback when GPU launch fails
    const calls = [];
    const fakeChromium = {
      async launch(opts) {
        calls.push(opts);
        if (calls.length === 1) throw new Error('Metal device unavailable');
        return { ok: true };
      },
    };
    const res = await launchRenderBrowser(fakeChromium, { platform: 'darwin', gpu: true });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].channel, 'chromium');
    assert.ok(calls[0].args.includes('--use-angle=metal'));
    assert.equal(calls[1].channel, undefined);
    assert.equal(calls[1].args.includes('--use-angle=metal'), false);
    assert.equal(res.gpuMode, 'software');
    assert.equal(res.fallbackUsed, true);
  });

  it('universal hardware encoder probe follows platform priority, caches result, enforces safe VideoToolbox GOP >= 15, and preserves BT.709 yuv420p', async () => {
    assert.deepEqual(getHardwareEncoderCandidates('darwin'), ['h264_videotoolbox']);
    assert.deepEqual(getHardwareEncoderCandidates('win32'), ['h264_nvenc', 'h264_amf', 'h264_qsv']);
    assert.deepEqual(getHardwareEncoderCandidates('linux'), ['h264_nvenc']);

    // VideoToolbox MUST NEVER receive -g 1 even if caller passes gop=1
    const vtProxy = buildH264EncoderArgs({ encoder: 'h264_videotoolbox', mode: 'proxy', gop: 1 });
    assert.equal(Number(vtProxy[vtProxy.indexOf('-g') + 1]), 15);
    assert.equal(vtProxy[vtProxy.indexOf('-bf') + 1], '0');
    assert.equal(vtProxy[vtProxy.indexOf('-pix_fmt') + 1], 'yuv420p');
    assert.equal(vtProxy[vtProxy.indexOf('-color_range') + 1], 'tv');
    assert.equal(vtProxy[vtProxy.indexOf('-colorspace') + 1], 'bt709');

    for (const enc of ['h264_videotoolbox', 'h264_nvenc', 'h264_amf', 'h264_qsv', 'libx264']) {
      const mjpeg = buildMjpegEncodeArgs({
        targetWidth: 1080,
        targetHeight: 1920,
        targetFps: 30,
        threads: 4,
        videoOnlyPath: '/tmp/out.mp4',
        videoEncoder: enc,
      });
      assert.equal(mjpeg[mjpeg.indexOf('-c:v') + 1], enc);
      assert.equal(mjpeg[mjpeg.indexOf('-pix_fmt') + 1], 'yuv420p');
      assert.equal(mjpeg[mjpeg.indexOf('-color_range') + 1], 'tv');
      assert.equal(mjpeg[mjpeg.indexOf('-colorspace') + 1], 'bt709');
      assert.equal(mjpeg[mjpeg.indexOf('-video_track_timescale') + 1], '90000');
    }

    // Mock probe on Windows: nvenc fails -> amf succeeds -> cached on second call
    resetHardwareEncoderCache();
    let execCount = 0;
    const mockExec = async (_bin, args) => {
      execCount += 1;
      if (args.includes('-encoders')) {
        return { stdout: Buffer.from(' V..... h264_nvenc\n V..... h264_amf\n V..... h264_qsv\n'), stderr: '' };
      }
      if (args.includes('h264_nvenc')) {
        throw new Error('No NVENC capable devices found');
      }
      if (args.includes('h264_amf')) {
        assert.equal(args[args.indexOf('-frames:v') + 1], '2');
        return { stdout: Buffer.alloc(0), stderr: '' };
      }
      throw new Error('unexpected encoder');
    };
    const p1 = await probeHardwareVideoEncoder('/mock/ffmpeg', { platform: 'win32', execFn: mockExec });
    assert.deepEqual(p1, { encoder: 'h264_amf', hardware: true, cached: false });
    const countAfterFirst = execCount;
    const p2 = await probeHardwareVideoEncoder('/mock/ffmpeg', { platform: 'win32', execFn: mockExec });
    assert.deepEqual(p2, { encoder: 'h264_amf', hardware: true, cached: true });
    assert.equal(execCount, countAfterFirst, 'second probe must hit cache without spawning ffmpeg');

    // Real ffmpeg probe on this machine completes fast (< 5s) and returns a valid encoder
    resetHardwareEncoderCache();
    const t0 = Date.now();
    const realProbe = await probeHardwareVideoEncoder('ffmpeg', { platform: process.platform });
    assert.ok(Date.now() - t0 < 5000, 'real hardware encoder probe must complete fast');
    assert.ok(['libx264', 'h264_nvenc', 'h264_videotoolbox', 'h264_amf', 'h264_qsv'].includes(realProbe.encoder));
  });

  it('extractReferencedVideos & prepareFastSeekVideoProxies skip unused videos, skip pure-3D reels, and fallback fast on HW failure', async () => {
    const tmp = makeTmpDir('pf-v114-proxy-');
    try {
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const outDir = path.join(tmp, 'out');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const usedPath = path.join(assetsDir, 'used_clip.mov');
      const unusedPath = path.join(assetsDir, 'unused_broll.mov');
      makeTestVideo(usedPath, { durationS: 1.5 });
      makeTestVideo(unusedPath, { durationS: 1.5 });

      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(htmlPath, '<!doctype html><html><body><video src="assets/used_clip.mov"></video></body></html>', 'utf8');

      const refInfo = extractReferencedVideos(workDir, { htmlPath });
      assert.equal(refInfo.mode, 'referenced');
      assert.ok(refInfo.refs.has('assets/used_clip.mov'));
      assert.equal(refInfo.refs.has('assets/unused_broll.mov'), false);

      const progressEvents = [];
      const prep = await prepareFastSeekVideoProxies({
        workDir,
        htmlPath,
        outDir,
        ffmpegPath: 'ffmpeg',
        videoEncoder: 'h264_amf', // forces instant HW -> libx264 fallback!
        concurrency: 2,
        onProxyProgress: (ev) => progressEvents.push(ev),
      });
      assert.equal(prep.transcodedCount, 1, 'ONLY referenced video should be transcoded (unused clip skipped)');
      assert.equal(prep.videoEncoder, 'libx264', 'must latch fallback to libx264 after HW encoder failure');
      assert.ok(progressEvents.length >= 2, 'must emit live proxy progress events');
      if (prep.proxyDir) rmSync(prep.proxyDir, { recursive: true, force: true });

      // Pure 3D/image reel with ZERO <video> references skips ALL proxies in ~0ms
      const pure3dHtml = path.join(workDir, 'index.html');
      writeFileSync(pure3dHtml, '<!doctype html><html><body><canvas id="three"></canvas></body></html>', 'utf8');
      const prep3d = await prepareFastSeekVideoProxies({
        workDir,
        htmlPath: pure3dHtml,
        outDir,
        ffmpegPath: 'ffmpeg',
      });
      assert.equal(prep3d.transcodedCount, 0);
      assert.equal(prep3d.proxyMap.size, 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('seekPageToTime caps waitVideoReady at 250ms, skips already-at-target & hidden-unbuffered videos, and quarantines broken videos after 3 timeouts', async () => {
    assert.equal(DEFAULT_VIDEO_SEEK_TIMEOUT_MS, 1500);
    const seekCounts = { broken: 0, alreadyThere: 0, hiddenUnbuffered: 0, noSource: 0 };
    const sharedWindow = {
      getComputedStyle: (v) => (v._hidden ? { display: 'none', visibility: 'hidden', opacity: '0' } : { display: 'block', visibility: 'visible', opacity: '1' }),
    };

    const makeMockVideo = (id, { hidden = false, readyState = 4, networkState = 1, currentTime = 0, neverResolves = false } = {}) => {
      let ct = currentTime;
      const listeners = new Map();
      return {
        id,
        src: `assets/${id}.mp4`,
        currentSrc: `assets/${id}.mp4`,
        readyState,
        networkState,
        duration: 20,
        error: null,
        seeking: false,
        dataset: {},
        _hidden: hidden,
        pause() {},
        getBoundingClientRect() { return hidden ? { width: 0, height: 0 } : { width: 1080, height: 1920 }; },
        addEventListener(ev, cb) {
          if (!listeners.has(ev)) listeners.set(ev, new Set());
          listeners.get(ev).add(cb);
        },
        removeEventListener(ev, cb) { listeners.get(ev)?.delete(cb); },
        get currentTime() { return ct; },
        set currentTime(val) {
          ct = val;
          seekCounts[id] = (seekCounts[id] || 0) + 1;
          if (!neverResolves) {
            setTimeout(() => {
              for (const cb of [...(listeners.get('seeked') || [])]) cb();
            }, 2);
          }
        },
      };
    };

    const vids = [
      makeMockVideo('broken', { readyState: 1, neverResolves: true }),
      makeMockVideo('alreadyThere', { readyState: 4, currentTime: 1.0 }),
      makeMockVideo('hiddenUnbuffered', { hidden: true, readyState: 1 }),
      makeMockVideo('noSource', { readyState: 1, networkState: 3 }),
    ];

    const fakePage = {
      evaluate: async (fn, arg) => {
        const prevWindow = globalThis.window;
        const prevDoc = globalThis.document;
        const prevRaf = globalThis.requestAnimationFrame;
        globalThis.window = sharedWindow;
        globalThis.document = {
          querySelectorAll: (sel) => (sel === 'video' ? vids : []),
          querySelector: (sel) => (sel === 'canvas' ? {} : null),
          getAnimations: () => [],
        };
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
        try {
          await fn(arg);
        } finally {
          globalThis.window = prevWindow;
          globalThis.document = prevDoc;
          globalThis.requestAnimationFrame = prevRaf;
        }
      },
    };

    // Frame 1 at t=1.0: alreadyThere is within 0.015s -> skipped! hiddenUnbuffered & noSource -> skipped! broken -> times out at 40ms
    await seekPageToTime(fakePage, 1.0, { videoSeekTimeoutMs: 40, maxConsecutiveTimeouts: 3 });
    assert.equal(seekCounts.alreadyThere, 0, 'video already within 0.015s must NOT trigger seek');
    assert.equal(seekCounts.hiddenUnbuffered, 0, 'hidden video with readyState < 2 must be skipped even with canvas');
    assert.equal(seekCounts.noSource, 0, 'NETWORK_NO_SOURCE video must be skipped');
    assert.equal(seekCounts.broken, 1);

    // Frames 2 and 3: broken times out 2 more times -> quarantined into WeakSet after strike 3!
    await seekPageToTime(fakePage, 1.5, { videoSeekTimeoutMs: 40, maxConsecutiveTimeouts: 3 });
    await seekPageToTime(fakePage, 2.0, { videoSeekTimeoutMs: 40, maxConsecutiveTimeouts: 3 });
    assert.equal(seekCounts.broken, 3);

    // Frames 4..8: broken video is quarantined -> instant <20ms total for 5 frames, zero additional seeks!
    const tFast = Date.now();
    for (let i = 0; i < 5; i += 1) {
      await seekPageToTime(fakePage, 2.5 + i * 0.5, { videoSeekTimeoutMs: 40, maxConsecutiveTimeouts: 3 });
    }
    const fastElapsed = Date.now() - tFast;
    assert.equal(seekCounts.broken, 3, 'quarantined broken video must never be sought again');
    assert.ok(fastElapsed < 120, `expected quarantined frames to run fast, took ${fastElapsed}ms`);
  });

  it('resolveCompositionDuration respects authored reel duration over 5-minute raw voice/source duration', () => {
    assert.equal(
      resolveCompositionDuration({
        pageDurationS: 42.5,
        wordsDurationS: 302.76,
        audioDurationS: 302.76,
      }),
      42.5,
    );
    assert.equal(
      resolveCompositionDuration({
        explicitDurationS: 18,
        pageDurationS: 42.5,
        wordsDurationS: 302.76,
      }),
      18,
    );
    assert.equal(
      resolveCompositionDuration({
        mixDurationS: 36.2,
        wordsDurationS: 302.76,
      }),
      36.2,
    );
    // Generate-mode TTS voiceover (38.4s) MUST NOT be truncated by bundle.brief.duration_s target hint (30s)
    assert.equal(
      resolveCompositionDuration({
        bundleDurationS: 30,
        wordsDurationS: 38.4,
        audioDurationS: 38.4,
      }),
      38.4,
    );
    // Silent/music-only motion graphics without words/audio falls back to bundleDurationS
    assert.equal(
      resolveCompositionDuration({
        bundleDurationS: 28,
      }),
      28,
    );
    assert.equal(
      resolveCompositionDuration({
        wordsDurationS: 51.4,
      }),
      51.4,
    );
    assert.equal(resolveCompositionDuration({}), 5.0);
  });

  it('computeRenderLanes and planFrameChunks respect RAM/CPU/free-RAM caps and partition frames cleanly', () => {
    assert.equal(computeRenderLanes({ totalFrames: 90, cpuCount: 12, totalMemBytes: 32 * GIB, freeMemBytes: 16 * GIB }), 1);
    assert.equal(computeRenderLanes({ totalFrames: 900, cpuCount: 8, totalMemBytes: 8 * GIB, freeMemBytes: 4 * GIB }), 1);
    assert.equal(computeRenderLanes({ totalFrames: 900, cpuCount: 2, totalMemBytes: 16 * GIB, freeMemBytes: 8 * GIB }), 1);
    assert.equal(computeRenderLanes({ totalFrames: 900, cpuCount: 8, totalMemBytes: 16 * GIB, freeMemBytes: 1.5 * GIB }), 1);
    assert.equal(computeRenderLanes({ totalFrames: 900, cpuCount: 8, totalMemBytes: 16 * GIB, freeMemBytes: 3 * GIB }), 2);
    assert.equal(computeRenderLanes({ totalFrames: 900, cpuCount: 8, totalMemBytes: 16 * GIB, freeMemBytes: 6 * GIB }), 2);
    assert.equal(computeRenderLanes({ totalFrames: 900, cpuCount: 8, totalMemBytes: 24 * GIB, freeMemBytes: 6 * GIB }), 3);
    assert.equal(computeRenderLanes({ totalFrames: 900, cpuCount: 12, totalMemBytes: 32 * GIB, freeMemBytes: 16 * GIB }), 4);
    assert.equal(computeRenderLanes({ totalFrames: 60, override: 3 }), 3);
    assert.equal(computeRenderLanes({ totalFrames: 60, override: 99 }), 4);

    const chunks = planFrameChunks(301, 3);
    assert.deepEqual(chunks, [
      { laneIndex: 0, startFrame: 0, endFrame: 101 },
      { laneIndex: 1, startFrame: 101, endFrame: 201 },
      { laneIndex: 2, startFrame: 201, endFrame: 301 },
    ]);
  });

  it('concatLaneVideos losslessly concatenates 3 real MP4 lanes with exact frame count and zero glitches', async () => {
    const tmp = makeTmpDir('pf-v114-concat-');
    try {
      const lanesDir = path.join(tmp, 'lanes');
      mkdirSync(lanesDir, { recursive: true });
      const lanePaths = [];
      for (let i = 0; i < 3; i += 1) {
        const lp = path.join(lanesDir, `lane_${i}.mp4`);
        execFileSync('ffmpeg', [
          '-y', '-v', 'error',
          '-f', 'lavfi', '-i', `testsrc2=s=160x284:r=30:d=1`,
          '-frames:v', '30',
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19',
          '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709',
          '-video_track_timescale', '90000', '-an', lp,
        ], { stdio: 'pipe' });
        lanePaths.push(lp);
      }
      const outPath = path.join(tmp, 'merged.mp4');
      await concatLaneVideos({ lanePaths, outputPath: outPath, ffmpegPath: 'ffmpeg', cwd: lanesDir });
      const nbFrames = Number(execFileSync('ffprobe', [
        '-v', 'error', '-select_streams', 'v:0', '-count_frames',
        '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', outPath,
      ]).toString().trim());
      assert.equal(nbFrames, 90, '3 x 30-frame lossless concat must equal exact 90 frames');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('multi-lane renderV2Timeline produces exact frame count, handles mid-render AbortSignal, and cleans up temp lane dirs on failure', async () => {
    const tmp = makeTmpDir('pf-v114-multilane-');
    try {
      const workDir = path.join(tmp, 'work');
      const outOk = path.join(tmp, 'out-ok');
      const outAbort = path.join(tmp, 'out-abort');
      const outFail = path.join(tmp, 'out-fail');
      mkdirSync(workDir, { recursive: true });
      mkdirSync(outOk, { recursive: true });
      mkdirSync(outAbort, { recursive: true });
      mkdirSync(outFail, { recursive: true });

      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(htmlPath, '<!doctype html><html><body><div id="app">hi</div></body></html>', 'utf8');

      // Build a real 1s (30-frame) 160x284 MP4 clip and a tiny ffmpeg wrapper script so pipe:0 lane encodes
      // run cleanly everywhere (even where a host wrapper blocks pipe:0), while concat, audio mix, mux, and quality gate use REAL ffmpeg!
      const sampleLaneMp4 = path.join(tmp, 'sample_lane.mp4');
      execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=s=160x284:r=30:d=1',
        '-frames:v', '30',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19',
        '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709',
        '-video_track_timescale', '90000', '-an', sampleLaneMp4,
      ], { stdio: 'pipe' });

      const ffmpegWrap = path.join(tmp, 'ffmpeg-wrap.mjs');
      writeFileSync(ffmpegWrap, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { copyFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('pipe:0')) {
  const outFile = args[args.length - 1];
  process.stdin.resume();
  process.stdin.on('end', () => {
    copyFileSync(${JSON.stringify(sampleLaneMp4)}, outFile);
    process.exit(0);
  });
} else {
  const child = spawn('ffmpeg', args, { stdio: 'inherit' });
  child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
}
`, { mode: 0o755 });

      const pwOk = path.join(tmp, 'pw_ok.mjs');
      const framesLog = path.join(tmp, 'frames.log');
      makeFakePlaywrightModule(pwOk, { framesRecordedPath: framesLog });

      // 1. Happy path: 3 lanes x 30 frames = 90 exact frames, real FFmpeg concat + audio mix + mux + quality gate!
      const progressCalls = [];
      const res = await renderV2Timeline({
        htmlPath,
        workDir,
        outDir: outOk,
        runtime: { ffmpegPath: ffmpegWrap, playwrightRef: pwOk },
        durationSeconds: 3.0,
        width: 160,
        height: 284,
        fps: 30,
        lanes: 3,
        enableFastSeekProxies: false,
        videoEncoder: 'libx264',
        onProgress: (done, total, meta) => progressCalls.push({ done, total, meta }),
      });
      assert.equal(res.lanes, 3);
      assert.equal(res.totalFrames, 90);
      assert.equal(res.qualityGate.passed, true);
      assert.equal(res.webglRenderer, 'Mock Apple M1 Pro Metal');
      const nbFrames = Number(execFileSync('ffprobe', [
        '-v', 'error', '-select_streams', 'v:0', '-count_frames',
        '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', res.reelPath,
      ]).toString().trim());
      assert.equal(nbFrames, 90, 'multi-lane concat must yield exact 90 frames');
      assert.equal(readdirSync(outOk).some((n) => n.startsWith('.render_lanes-')), false, 'must clean up .render_lanes-* dir');
      const recorded = readFileSync(framesLog, 'utf8').trim().split('\n');
      assert.equal(recorded.length, 90);
      assert.ok(progressCalls.length >= 2 && progressCalls[progressCalls.length - 1].done === 90);

      // 2. AbortSignal mid-render cancels all lanes cleanly with WorkerInterruptedError & cleans temp dir
      const pwSlow = path.join(tmp, 'pw_slow.mjs');
      makeFakePlaywrightModule(pwSlow, { delayMsPerFrame: 25 });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 90);
      await assert.rejects(
        () => renderV2Timeline({
          htmlPath,
          workDir,
          outDir: outAbort,
          runtime: { ffmpegPath: ffmpegWrap, playwrightRef: pwSlow },
          durationSeconds: 4.0,
          width: 160,
          height: 284,
          fps: 30,
          lanes: 3,
          enableFastSeekProxies: false,
          videoEncoder: 'libx264',
          signal: ac.signal,
        }),
        (err) => err instanceof WorkerInterruptedError,
      );
      assert.equal(readdirSync(outAbort).some((n) => n.startsWith('.render_lanes-')), false, 'must clean up .render_lanes-* after abort');

      // 3. Lane 1 failure aborts sibling lanes cleanly and cleans up temp dir
      const pwFail = path.join(tmp, 'pw_fail.mjs');
      makeFakePlaywrightModule(pwFail, { failLaneIndex: 1, delayMsPerFrame: 5 });
      await assert.rejects(
        () => renderV2Timeline({
          htmlPath,
          workDir,
          outDir: outFail,
          runtime: { ffmpegPath: ffmpegWrap, playwrightRef: pwFail },
          durationSeconds: 3.0,
          width: 160,
          height: 284,
          fps: 30,
          lanes: 3,
          enableFastSeekProxies: false,
          videoEncoder: 'libx264',
        }),
        /Simulated lane crash/,
      );
      assert.equal(readdirSync(outFail).some((n) => n.startsWith('.render_lanes-')), false, 'must clean up .render_lanes-* after lane error');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('autopilot render_telemetry exposes ONLY 8 safe keys, scrubs secrets & paths, bounds <=200 chars, and reads last_failed_version', () => {
    const tmp = makeTmpDir('pf-v114-telemetry-');
    try {
      writeFileSync(updateStatePath(tmp), JSON.stringify({
        from: '1.1.3',
        to: '1.1.9',
        rolledBack: true,
        failedVersion: '1.1.9',
      }), 'utf8');

      const dirtyErr = 'render: failed at /Users/nick/secret/file.mov with token pflw_live_secret1234567890 and sk-proj-SUPERSECRETKEY1234567890 and C:\\Users\\nick\\Desktop\\key.txt ' + 'x'.repeat(260);
      const tel = buildRenderTelemetry({
        home: tmp,
        frame: 120,
        totalFrames: 900,
        msPerFrame: 42.34,
        gpuRenderer: 'Apple / ANGLE Metal Renderer: Apple M1 Pro',
        hwEncoder: 'h264_videotoolbox',
        lastErrorSummary: dirtyErr,
      });

      assert.deepEqual(
        Object.keys(tel).sort(),
        ['disk_free_mb', 'frame', 'gpu_renderer', 'hw_encoder', 'last_error_summary', 'last_failed_version', 'ms_per_frame', 'total_frames'],
      );
      assert.equal(tel.frame, 120);
      assert.equal(tel.total_frames, 900);
      assert.equal(tel.ms_per_frame, 42.3);
      assert.equal(tel.hw_encoder, 'h264_videotoolbox');
      assert.equal(tel.last_failed_version, '1.1.9');
      assert.ok(typeof tel.disk_free_mb === 'number' && tel.disk_free_mb >= 0);
      assert.ok(tel.last_error_summary.length <= 200);
      assert.doesNotMatch(tel.last_error_summary, /pflw_live|sk-proj-|\/Users\/nick|C:\\Users\\nick/);
      assert.equal(scrubTelemetryText('Bearer abcdef123456 /home/ubuntu/secrets.env').includes('[REDACTED]'), true);
      assert.equal(scrubTelemetryText('Bearer abcdef123456 /home/ubuntu/secrets.env').includes('/home/ubuntu'), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prune_cache remote command safely removes ONLY old orphaned/completed jobs and stray proxy dirs, never touches active/resumable/symlinks', async () => {
    assert.equal(REMOTE_CONTROL_ACTIONS.has('prune_cache'), true);
    assert.equal(isAllowedRemoteAction('prune_cache'), true);

    const tmp = makeTmpDir('pf-v114-prune-');
    try {
      const home = path.join(tmp, 'home');
      const jobsDir = path.join(home, 'jobs');
      const outside = path.join(tmp, 'outside');
      mkdirSync(jobsDir, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const oldTime = new Date(Date.now() - 10 * 3_600_000);
      const freshTime = new Date(Date.now() - 1 * 3_600_000);

      // 1. Old orphaned job dir (no checkpoint.json) -> SHOULD BE REMOVED
      const orphanDir = path.join(jobsDir, 'aaaa1111aaaa1111');
      mkdirSync(orphanDir, { recursive: true });
      writeFileSync(path.join(orphanDir, 'junk.bin'), Buffer.alloc(256 * 1024));
      utimesSync(orphanDir, oldTime, oldTime);

      // 2. Old active job dir (no checkpoint yet, but in activeJobIds) -> MUST BE KEPT
      const activeDir = path.join(jobsDir, 'bbbb2222bbbb2222');
      mkdirSync(activeDir, { recursive: true });
      writeFileSync(path.join(activeDir, 'work.bin'), Buffer.alloc(64 * 1024));
      utimesSync(activeDir, oldTime, oldTime);

      // 3. Old resumable queued/paused job dir (valid checkpoint.json) -> JOB MUST BE KEPT, stray old .render_proxies-* inside out/ REMOVED
      const resumableDir = path.join(jobsDir, 'cccc3333cccc3333');
      const resumableOutProxy = path.join(resumableDir, 'out', '.render_proxies-old');
      mkdirSync(resumableOutProxy, { recursive: true });
      writeFileSync(path.join(resumableDir, 'checkpoint.json'), JSON.stringify({ job_id: 'cccc3333cccc3333', stages: { author: {} } }));
      writeFileSync(path.join(resumableOutProxy, 'p.mp4'), Buffer.alloc(128 * 1024));
      utimesSync(resumableOutProxy, oldTime, oldTime);
      utimesSync(resumableDir, oldTime, oldTime);

      // 4. Fresh orphaned job dir (< 6h old) -> MUST BE KEPT
      const freshOrphan = path.join(jobsDir, 'dddd4444dddd4444');
      mkdirSync(freshOrphan, { recursive: true });
      writeFileSync(path.join(freshOrphan, 'recent.bin'), Buffer.alloc(64 * 1024));
      utimesSync(freshOrphan, freshTime, freshTime);

      // 5. Symlink pointing outside panfluenceHome -> MUST NEVER BE FOLLOWED OR DELETED
      const outsideTarget = path.join(outside, 'precious');
      mkdirSync(outsideTarget, { recursive: true });
      writeFileSync(path.join(outsideTarget, 'keep.txt'), 'precious');
      symlinkSync(outsideTarget, path.join(jobsDir, 'eeee5555eeee5555'));

      // 6. Stray old .render_proxies-* at top-level of home -> SHOULD BE REMOVED
      const strayHomeProxy = path.join(home, '.render_proxies-stray');
      mkdirSync(strayHomeProxy, { recursive: true });
      writeFileSync(path.join(strayHomeProxy, 'x.mp4'), Buffer.alloc(64 * 1024));
      utimesSync(strayHomeProxy, oldTime, oldTime);

      const res = pruneWorkerCache({
        home,
        jobsDir,
        activeJobIds: new Set(['bbbb2222bbbb2222']),
        maxAgeHours: 6,
      });
      assert.equal(res.removed_count, 3);
      assert.ok(res.freed_mb > 0);
      assert.equal(existsSync(orphanDir), false);
      assert.equal(existsSync(strayHomeProxy), false);
      assert.equal(existsSync(resumableOutProxy), false);
      assert.equal(existsSync(activeDir), true);
      assert.equal(existsSync(resumableDir), true);
      assert.equal(existsSync(path.join(resumableDir, 'checkpoint.json')), true);
      assert.equal(existsSync(freshOrphan), true);
      assert.equal(existsSync(path.join(outsideTarget, 'keep.txt')), true);

      // Verify WorkerRunner executes prune_cache command, includes render_telemetry in heartbeat, and rejects invalid max_age_hours
      const acks = [];
      const heartbeats = [];
      const client = {
        async heartbeat(payload) {
          heartbeats.push(payload);
          return { ok: true };
        },
        async ackCommand(ack) { acks.push(ack); return { ok: true }; },
      };
      const runner = new WorkerRunner({
        client,
        home,
        runtime: { jobsDir },
        hostInfo: { machine_id: 'm_test', hostname: 'test', worker_version: WORKER_VERSION },
      });
      await runner._sendHeartbeat(null, { retry: false });
      assert.ok(heartbeats[0].render_telemetry && typeof heartbeats[0].render_telemetry === 'object');
      assert.equal(typeof heartbeats[0].render_telemetry.disk_free_mb, 'number');

      await runner._executeRemoteCommand({ id: 'cmd_prune_bad', action: 'prune_cache', params: { max_age_hours: 999 } });
      assert.equal(acks[0].status, 'failed');
      assert.equal(acks[0].result.error, 'invalid_max_age_hours');

      await runner._executeRemoteCommand({ id: 'cmd_prune_ok', action: 'prune_cache', params: { max_age_hours: 6 } });
      assert.equal(acks[1].status, 'acked');
      assert.equal(acks[1].result.ok, true);
      assert.equal(acks[1].result.action, 'prune_cache');
      assert.equal(typeof acks[1].result.freed_mb, 'number');
      assert.equal(typeof acks[1].result.removed_count, 'number');

      // Reject array/boolean/empty-string max_age_hours coercions
      await runner._executeRemoteCommand({ id: 'cmd_prune_arr', action: 'prune_cache', params: { max_age_hours: [6] } });
      assert.equal(acks[2].status, 'failed');
      assert.equal(acks[2].result.error, 'invalid_max_age_hours');
      await runner._executeRemoteCommand({ id: 'cmd_prune_empty', action: 'prune_cache', params: { max_age_hours: '   ' } });
      assert.equal(acks[3].status, 'failed');
      assert.equal(acks[3].result.error, 'invalid_max_age_hours');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2 regressions: extractReferencedVideos ignores brief.json/helpers, preserves spaces/Unicode filenames, and bounds oversized entryHtml', () => {
    const tmp = makeTmpDir('pf-v114-r2-refs-');
    try {
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      mkdirSync(assetsDir, { recursive: true });

      // Real Stage 3 workspace has brief.json, template_spec.json, and helper scripts listing ALL staged videos
      writeFileSync(path.join(workDir, 'brief.json'), JSON.stringify({
        assets: {
          source: 'assets/unused_source_5min.mov',
          user_assets: ['assets/unused_broll_1.mp4', 'assets/Screen Recording (1).mov', 'assets/Мой клип 2026.mp4'],
        },
      }), 'utf8');
      writeFileSync(path.join(workDir, 'template_spec.json'), JSON.stringify({ sample: 'assets/unused_tpl.mp4' }), 'utf8');
      writeFileSync(path.join(workDir, 'preview.mjs'), 'const sample = "assets/unused_helper.mp4";', 'utf8');

      // 1. Pure 3D/image reel MUST return mode=none despite brief.json listing 4 videos!
      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(htmlPath, '<!doctype html><html><body><canvas id="scene"></canvas></body></html>', 'utf8');
      const pure3d = extractReferencedVideos(workDir, { htmlPath });
      assert.equal(pure3d.mode, 'none');
      assert.equal(pure3d.refs.size, 0);

      // 2. Quoted paths with spaces, parentheses, apostrophes, and Cyrillic match intact (no trailing "1.mov" garbage)
      writeFileSync(
        htmlPath,
        `<!doctype html><html><body>
          <video poster="poster.jpg" src="assets/Screen Recording (1).mov?v=2"></video>
          <video src="assets/Nick's Clip.mp4"></video>
          <script>const u = 'assets/Мой клип 2026.mp4'; const ext = "https://cdn.example.com/remote.mp4";</script>
        </body></html>`,
        'utf8',
      );
      const spaced = extractReferencedVideos(workDir, { htmlPath });
      assert.equal(spaced.mode, 'referenced');
      assert.ok(spaced.refs.has('assets/Screen Recording (1).mov'));
      assert.ok(spaced.refs.has("assets/Nick's Clip.mp4"));
      assert.ok(spaced.refs.has('assets/Мой клип 2026.mp4'));
      assert.equal(spaced.refs.has('1.mov'), false, 'must not produce split trailing garbage');
      assert.equal(spaced.refs.has('assets/unused_source_5min.mov'), false, 'must ignore brief.json videos');
      assert.equal(spaced.refs.has('assets/unused_helper.mp4'), false, 'must ignore preview.mjs videos');

      // 3. Oversized entryHtml (> 32 MiB) is NOT read unboundedly (v1.1.14 raised cap 2 MiB -> 32 MiB)
      const bigHtml = path.join(workDir, 'huge.html');
      writeFileSync(bigHtml, '<!doctype html><html><body>' + 'a'.repeat(32 * 1024 * 1024 + 512) + '<video src="assets/big.mp4"></video></body></html>', 'utf8');
      const over = extractReferencedVideos(workDir, { htmlPath: bigHtml });
      assert.equal(over.refs.has('assets/big.mp4'), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2 regressions: sanitizeMixManifest preserves validated duration_s and clamps SFX against authored duration', () => {
    const tmp = makeTmpDir('pf-v114-r2-mix-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(path.join(workDir, 'sfx'), { recursive: true });
      writeFileSync(path.join(workDir, 'sfx', 'hit.wav'), Buffer.alloc(64));

      const sanitized = sanitizeMixManifest(
        {
          duration_s: 36.25,
          music: null,
          sfx: [{ file: 'sfx/hit.wav', at_s: 32.0, volume_db: -10 }],
        },
        workDir,
        {},
        15.0,
      );
      assert.equal(sanitized.duration_s, 36.25);
      assert.equal(sanitized.sfx[0].at_s, 32.0, 'SFX within authored duration_s must not be clamped to fallback durationS');

      const invalid = sanitizeMixManifest({ duration_s: -5, music: null, sfx: [] }, workDir, {}, 15.0);
      assert.equal(invalid.duration_s, undefined);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2 regressions: scrubTelemetryText scrubs Windows forward/escaped/UNC/file/POSIX paths while preserving https URLs, and buildRenderTelemetry rejects booleans', () => {
    const scrubbed = scrubTelemetryText(
      String.raw`Failed C:/Users/nick/.panfluence/jobs/abc C:\\Users\\nick\\Desktop\\v.mp4 D:\Clients\Acme\clip.mov file:///C:/Users/nick/a.mp4 \\fileserver\share\vid.mp4 /root/.ssh/id /Volumes/SSD/clip.mov /var/tmp/f.mp4 https://api.panfluence.com/v1`,
      500,
    );
    assert.ok(!scrubbed.includes('nick'), `must scrub usernames: ${scrubbed}`);
    assert.ok(!scrubbed.includes('Acme'), `must scrub non-system drives: ${scrubbed}`);
    assert.ok(!scrubbed.includes('fileserver'), `must scrub UNC paths: ${scrubbed}`);
    assert.ok(!scrubbed.includes('/root/') && !scrubbed.includes('/Volumes/') && !scrubbed.includes('/var/tmp/'));
    assert.ok(scrubbed.includes('https://api.panfluence.com/v1'), `must preserve https URLs: ${scrubbed}`);

    const tel = buildRenderTelemetry({
      frame: true,
      totalFrames: false,
      msPerFrame: true,
      lastFailedVersion: '1.1.4-' + 'a'.repeat(40),
    });
    assert.equal(tel.frame, null);
    assert.equal(tel.total_frames, null);
    assert.equal(tel.ms_per_frame, null);
    assert.equal(tel.last_failed_version, null);
  });

  it('R2 regressions: pruneWorkerCache refuses jobsDir === home and preserves non-job directories', () => {
    const tmp = makeTmpDir('pf-v114-r2-prune-');
    try {
      const home = path.join(tmp, 'home');
      const runtimeDir = path.join(home, 'runtime');
      const modelsDir = path.join(home, 'models');
      const jobsDir = path.join(home, 'jobs');
      const customNonJob = path.join(jobsDir, 'custom-not-a-job-id');
      mkdirSync(runtimeDir, { recursive: true });
      mkdirSync(modelsDir, { recursive: true });
      mkdirSync(customNonJob, { recursive: true });
      writeFileSync(path.join(runtimeDir, 'node'), 'bin');
      writeFileSync(path.join(modelsDir, 'w.bin'), 'bin');
      writeFileSync(path.join(customNonJob, 'keep.txt'), 'keep');

      const oldTime = new Date(Date.now() - 24 * 3_600_000);
      utimesSync(runtimeDir, oldTime, oldTime);
      utimesSync(modelsDir, oldTime, oldTime);
      utimesSync(customNonJob, oldTime, oldTime);

      // Misconfigured jobsDir === home MUST NEVER wipe runtime/ or models/!
      const resSame = pruneWorkerCache({ home, jobsDir: home, maxAgeHours: 6 });
      assert.equal(resSame.removed_count, 0);
      assert.equal(existsSync(runtimeDir), true);
      assert.equal(existsSync(modelsDir), true);

      // Valid jobsDir MUST NOT delete non-job-ID directories
      const resJobs = pruneWorkerCache({ home, jobsDir, maxAgeHours: 6 });
      assert.equal(resJobs.removed_count, 0);
      assert.equal(existsSync(customNonJob), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2 regressions: WorkerRunner clears frame telemetry on failed/aborted render and isolates concurrent jobs', async () => {
    const tmp = makeTmpDir('pf-v114-r2-runner-');
    try {
      const heartbeats = [];
      const client = {
        async heartbeat(payload) { heartbeats.push(payload); return { ok: true }; },
        async releaseJob() { return { ok: true }; },
      };
      const runner = new WorkerRunner({
        client,
        home: tmp,
        runtime: { jobsDir: path.join(tmp, 'jobs') },
        hostInfo: { machine_id: 'm_r2', hostname: 'test', worker_version: WORKER_VERSION },
        maxConcurrentJobs: 2,
        executeJobFn: async ({ claim, onStateChange }) => {
          onStateChange({ stage: 'rendering', frame: 120, total_frames: 300, ms_per_frame: 14.5, gpu_renderer: 'Apple M3', hw_encoder: 'h264_videotoolbox' });
          // Verify sibling job in Stage 2 (authoring) does NOT inherit rendering job frame counters
          const siblingClaim = { job_id: 'bbbb2222bbbb2222', lease_token: 'lt2' };
          runner._activeJobs.set(siblingClaim.job_id, { claim: siblingClaim, stage: 'authoring' });
          const sibPayload = runner._heartbeatPayload(siblingClaim);
          assert.equal(sibPayload.render_telemetry.frame, null, 'non-rendering sibling must not inherit other job frame');
          assert.equal(sibPayload.render_telemetry.total_frames, null);
          const renderPayload = runner._heartbeatPayload(claim);
          assert.equal(renderPayload.render_telemetry.frame, 120);
          assert.equal(renderPayload.render_telemetry.total_frames, 300);
          runner._activeJobs.delete(siblingClaim.job_id);
          throw new Error('simulated Stage 4 failure');
        },
      });
      await runner._launchClaim({ job_id: 'aaaa1111aaaa1111', lease_token: 'lt1' });
      assert.ok(heartbeats.length >= 1);
      const idleHb = heartbeats[heartbeats.length - 1];
      assert.equal(idleHb.render_telemetry.frame, null, 'idle heartbeat after failed render must clear frame');
      assert.equal(idleHb.render_telemetry.total_frames, null);
      assert.equal(idleHb.render_telemetry.ms_per_frame, null);
      assert.equal(idleHb.render_telemetry.gpu_renderer, 'Apple M3', 'hardware capability info persists');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2 regressions: concatLaneVideos rejects outside-cwd paths and symlinks, and HW proxy failure downgrades encoder cache', async () => {
    const tmp = makeTmpDir('pf-v114-r2-concat-');
    try {
      const lanesDir = path.join(tmp, 'lanes');
      const outside = path.join(tmp, 'outside');
      mkdirSync(lanesDir, { recursive: true });
      mkdirSync(outside, { recursive: true });
      const outsideFile = path.join(outside, 'lane_0.mp4');
      writeFileSync(outsideFile, 'fake');
      const symLane = path.join(lanesDir, 'lane_0.mp4');
      symlinkSync(outsideFile, symLane);

      await assert.rejects(
        () => concatLaneVideos({ lanePaths: [outsideFile], outputPath: path.join(tmp, 'out.mp4'), ffmpegPath: 'ffmpeg', cwd: lanesDir }),
        /Unsafe lane filename/,
      );
      await assert.rejects(
        () => concatLaneVideos({ lanePaths: [symLane], outputPath: path.join(tmp, 'out.mp4'), ffmpegPath: 'ffmpeg', cwd: lanesDir }),
        /Unsafe lane file type/,
      );

      // Verify HW proxy runtime failure downgrades _hwEncoderCache so subsequent probe returns cached libx264
      resetHardwareEncoderCache();
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const outDir = path.join(tmp, 'out');
      mkdirSync(assetsDir, { recursive: true });
      const vid = path.join(assetsDir, 'clip.mov');
      makeTestVideo(vid, { durationS: 1.0 });
      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(htmlPath, '<!doctype html><html><body><video src="assets/clip.mov"></video></body></html>', 'utf8');

      const prep = await prepareFastSeekVideoProxies({
        workDir,
        htmlPath,
        outDir,
        ffmpegPath: 'ffmpeg',
        videoEncoder: 'h264_amf',
        platform: 'win32',
      });
      assert.equal(prep.hwEncoderFailed, true);
      assert.equal(prep.videoEncoder, 'libx264');
      const cachedAfterFail = await probeHardwareVideoEncoder('ffmpeg', { platform: 'win32' });
      assert.deepEqual(cachedAfterFail, { encoder: 'libx264', hardware: false, cached: true });
      resetHardwareEncoderCache();
      if (prep.proxyDir) rmSync(prep.proxyDir, { recursive: true, force: true });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2 regressions: renderV2Timeline uses readMemoryPressureFn availableBytes (macOS multi-lane) and normalizes relative outDir', async () => {
    const tmp = makeTmpDir('pf-v114-r2-mem-');
    const origCwd = process.cwd();
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(htmlPath, '<!doctype html><html><body><div id="app">hi</div></body></html>', 'utf8');

      const sampleLaneMp4 = path.join(tmp, 'sample_lane.mp4');
      execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=s=160x284:r=30:d=1',
        '-frames:v', '30',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19',
        '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709',
        '-video_track_timescale', '90000', '-an', sampleLaneMp4,
      ], { stdio: 'pipe' });

      const ffmpegWrap = path.join(tmp, 'ffmpeg-wrap.mjs');
      writeFileSync(ffmpegWrap, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { copyFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('pipe:0')) {
  const outFile = args[args.length - 1];
  process.stdin.resume();
  process.stdin.on('end', () => {
    copyFileSync(${JSON.stringify(sampleLaneMp4)}, outFile);
    process.exit(0);
  });
} else {
  const child = spawn('ffmpeg', args, { stdio: 'inherit' });
  child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
}
`, { mode: 0o755 });

      const pwOk = path.join(tmp, 'pw_ok.mjs');
      makeFakePlaywrightModule(pwOk, {});

      let memCalledWith = null;
      const stages = [];
      process.chdir(tmp);
      const result = await renderV2Timeline({
        htmlPath,
        workDir,
        outDir: 'rel-out', // relative outDir must still work cleanly with concatLaneVideos!
        runtime: {
          ffmpegPath: ffmpegWrap,
          playwrightRef: pwOk,
        },
        durationSeconds: 4.2,
        width: 160,
        height: 284,
        fps: 30,
        platform: 'darwin',
        cpuCount: 10,
        totalMemBytes: 24 * GIB,
        // freeMemBytes intentionally omitted so renderV2Timeline awaits readMemoryPressureFn!
        readMemoryPressureFn: async ({ platform }) => {
          memCalledWith = platform;
          return { totalBytes: 24 * GIB, availableBytes: 12 * GIB, usedBytes: 12 * GIB, usedRatio: 0.5, freeRatio: 0.5, source: 'memory_pressure' };
        },
        enableFastSeekProxies: false,
        enableGpu: false,
        videoEncoder: 'libx264',
        onStage: (name, info) => stages.push({ name, info }),
      });
      assert.equal(memCalledWith, 'darwin');
      const gpuStage = stages.find((s) => s.name === 'gpu_info');
      assert.ok(gpuStage && gpuStage.info.lanes >= 3, `expected >= 3 lanes from readMemoryPressureFn, got ${gpuStage?.info?.lanes}`);
      assert.equal(existsSync(result.reelPath), true);
      assert.equal(path.isAbsolute(result.reelPath), true);
    } finally {
      process.chdir(origCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
