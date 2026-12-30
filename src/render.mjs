import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isPathInsideRoot, spawnTool, terminateProcessTree, WorkerInterruptedError } from './platform.mjs';
import { applyPolitePriority, computeFfmpegThreads } from './resources.mjs';
import { probeMedia } from './transcribe.mjs';
import {
  assertNoStyleRefLeak,
  isReservedVendorThreePath,
  isStyleRefBlockedRequest,
  resolveVendorThreeRequest,
  STYLE_REF_DIR_NAME,
} from './tools.mjs';

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
});

export class QualityGateError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'QualityGateError';
    this.isQualityGateError = true;
    this.details = details;
  }
}

export const ACCEPTED_OUTPUT_PIX_FMTS = Object.freeze(['yuv420p', 'yuvj420p']);

/**
 * Build FFmpeg args for Stage 4 MJPEG-to-H.264 video encoding.
 * Explicitly converts full-range MJPEG (yuvj420p / pc / BT.601) to standard
 * TV-range BT.709 yuv420p for accurate IG/TikTok/YT/iOS playback across
 * macOS Homebrew, Windows, and Linux FFmpeg 6/7/8 builds.
 */
export function buildMjpegEncodeArgs({
  input = 'pipe:0',
  targetWidth,
  targetHeight,
  targetFps,
  threads,
  videoOnlyPath,
}) {
  return [
    '-y',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-framerate', String(targetFps),
    '-i', input,
    '-threads', String(threads),
    '-vf', `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease:in_range=full:out_range=tv:out_color_matrix=bt709:flags=lanczos,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '19',
    '-g', String(targetFps * 2),
    '-color_range', 'tv',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-pix_fmt', 'yuv420p',
    '-an',
    videoOnlyPath,
  ];
}

function cleanLine(val) {
  return String(val || '').replace(/[\r\n\x00]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Start an ephemeral 127.0.0.1 HTTP server serving `workDir` with HTTP Byte-Range support
 * (required for frame-accurate <video> seeking and zero file:// CORS errors in Chromium).
 * Confines logical requests strictly to `workDir` and resolved symlinks strictly to `allowedRoot`.
 */
export async function startLocalAssetServer(workDir, {
  allowedRoot = null,
  allowedRoots = null,
  threeVendorDir = null,
  blockedPaths = null,
  platform = process.platform,
} = {}) {
  const workReal = realpathSync(workDir);
  const canonicalRoots = [workReal];
  const rawRoots = Array.isArray(allowedRoots)
    ? allowedRoots
    : (allowedRoot ? [allowedRoot] : [path.join(path.dirname(workReal), 'inputs')]);
  for (const r of rawRoots) {
    if (!r) continue;
    try {
      if (existsSync(r)) {
        const cr = realpathSync(r);
        if (!canonicalRoots.includes(cr)) canonicalRoots.push(cr);
      }
    } catch {}
  }
  const blockedReals = [];
  const styleRefDir = path.join(workReal, STYLE_REF_DIR_NAME);
  if (existsSync(styleRefDir)) {
    try { blockedReals.push(realpathSync(styleRefDir)); } catch {}
  }
  for (const bp of (Array.isArray(blockedPaths) ? blockedPaths : [])) {
    if (!bp) continue;
    try {
      if (existsSync(bp)) {
        const cr = realpathSync(bp);
        if (!blockedReals.includes(cr)) blockedReals.push(cr);
      }
    } catch {}
  }

  const server = http.createServer((req, res) => {
    try {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      // Reserved offline Three.js r170 namespace (/vendor/three/...) — never falls through to workspace decoys
      const vendorRes = resolveVendorThreeRequest(urlPath, threeVendorDir, platform);
      if (vendorRes.handled) {
        if (vendorRes.status !== 200) {
          res.writeHead(vendorRes.status);
          res.end(vendorRes.status === 403 ? 'Forbidden' : 'Not Found');
          return;
        }
        const vst = statSync(vendorRes.filePath);
        res.writeHead(200, {
          'Content-Type': vendorRes.contentType,
          'Content-Length': String(vst.size),
          'Cache-Control': 'no-store',
        });
        createReadStream(vendorRes.filePath).pipe(res);
        return;
      }

      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      if (isReservedVendorThreePath(rel)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      if (rel.includes('\0') || rel.split(/[\\/]/).some((s) => s === '..')) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (isStyleRefBlockedRequest(rel, null, blockedReals, platform)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const logical = path.resolve(workReal, rel);
      if (!isPathInsideRoot(logical, workReal, platform)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (!existsSync(logical)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const real = realpathSync(logical);
      if (!canonicalRoots.some((rootDir) => isPathInsideRoot(real, rootDir, platform))) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (isStyleRefBlockedRequest(rel, real, blockedReals, platform)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const st = statSync(real);
      if (!st.isFile()) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(real).toLowerCase();
      const ct = MIME_TYPES[ext] || 'application/octet-stream';
      const range = req.headers.range;
      if (range) {
        const m = String(range).match(/^bytes=(\d*)-(\d*)$/);
        if (!m || st.size <= 0 || (!m[1] && !m[2])) {
          res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
          res.end();
          return;
        }
        const start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
        const end = m[1] && m[2] ? Math.min(st.size - 1, Number(m[2])) : st.size - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= st.size) {
          res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          'Content-Type': ct,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${st.size}`,
          'Content-Length': String(end - start + 1),
          'Cache-Control': 'no-store',
        });
        createReadStream(real, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, {
        'Content-Type': ct,
        'Content-Length': String(st.size),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      });
      createReadStream(real).pipe(res);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err?.message || err));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function runFfmpegExec(ffmpegPath, args, { cwd, timeoutMs = 300_000, platform = process.platform, captureStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnTool(ffmpegPath, args, {
      cwd,
      platform,
      polite: true,
      stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'],
    });
    const outChunks = [];
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child, { platform });
      reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (captureStdout) {
      child.stdout?.on('data', (d) => outChunks.push(d));
    }
    child.stderr?.on('data', (d) => {
      if (stderr.length < 32_768) stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return;
      if (signal === 'SIGTERM' || signal === 'SIGINT' || signal === 'SIGKILL') {
        reject(new WorkerInterruptedError(`ffmpeg interrupted by ${signal}`));
        return;
      }
      if (code === 0) resolve({ stdout: Buffer.concat(outChunks), stderr });
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-400)}`));
    });
  });
}

async function loadChromium(playwrightRef) {
  if (!playwrightRef) {
    throw new Error('Playwright Chromium is required for local 30fps V2 rendering (run without --no-bootstrap)');
  }
  const mod = playwrightRef === 'playwright'
    ? await import('playwright')
    : await import(pathToFileURL(playwrightRef).href);
  const chromium = mod.chromium || mod.default?.chromium;
  if (!chromium) {
    throw new Error('Playwright module did not export chromium');
  }
  return chromium;
}

/**
 * Deterministic seek-walk step executed inside Chromium for every frame t = f / fps.
 * Supports:
 *  - window.__panfluenceSeek(t) (primary V2 local contract)
 *  - window.renderAt(t)         (engine_v2.py contract)
 *  - window.__hf.seek(t)        (HyperFrames contract)
 *  - GSAP globalTimeline, CSS/Web Animations, and frame-accurate <video> seeking.
 */
async function seekPageToTime(page, timeSec) {
  await page.evaluate(async (t) => {
    window.__panfluenceCurrentTime = t;
    const videos = Array.from(document.querySelectorAll('video'));
    const prevTimes = videos.map((v) => v.currentTime || 0);
    let handledVideo = false;
    if (typeof window.__panfluenceSeek === 'function') {
      const r = await window.__panfluenceSeek(t);
      if (r === 'video-handled') handledVideo = true;
    } else if (typeof window.renderAt === 'function') {
      const r = await window.renderAt(t);
      if (r === 'video-handled') handledVideo = true;
    } else if (window.__hf && typeof window.__hf.seek === 'function') {
      const r = await window.__hf.seek(t);
      if (r === 'video-handled') handledVideo = true;
    }

    if (window.gsap?.globalTimeline) {
      try {
        window.gsap.globalTimeline.pause(t, false);
      } catch {}
    }

    if (typeof document.getAnimations === 'function') {
      const ms = t * 1000;
      for (const anim of document.getAnimations()) {
        try {
          anim.pause();
          anim.currentTime = ms;
        } catch {}
      }
    }

    for (let vi = 0; vi < videos.length; vi += 1) {
      const v = videos[vi];
      try {
        v.pause();
        const customMutated = handledVideo || v.seeking || Math.abs((v.currentTime || 0) - prevTimes[vi]) > 1e-4;
        if (customMutated) {
          if (v.seeking) {
            await new Promise((resolve) => {
              let done = false;
              const finish = () => { if (!done) { done = true; resolve(); } };
              v.addEventListener('seeked', finish, { once: true });
              setTimeout(finish, 350);
            });
          }
          continue;
        }
        const start = Number(v.dataset.start || 0);
        const trim = Number(v.dataset.trimStart || 0);
        const rate = Number(v.dataset.rate || 1) || 1;
        const rawTarget = Math.max(0, trim + Math.max(0, t - start) * rate);
        const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : rawTarget;
        const target = Math.min(Math.max(0, dur - 0.01), rawTarget);
        if (Math.abs((v.currentTime || 0) - target) > 0.012 && v.readyState >= 1) {
          await new Promise((resolve) => {
            let done = false;
            const finish = () => {
              if (!done) {
                done = true;
                resolve();
              }
            };
            v.addEventListener('seeked', finish, { once: true });
            setTimeout(finish, 350);
            v.currentTime = target;
          });
        }
      } catch {}
    }

    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, timeSec);
}

/**
 * Pro Audio Mix:
 *  - Voice track (48kHz)
 *  - Ducked background music (looped/trimmed to durationS, smooth fade in/out, sidechaincompress keyed on voice)
 *  - Timestamped SFX hits (adelay + gain)
 *  - EBU R128 loudness normalized (-14 LUFS, -1.5 dBFS true peak, 48kHz stereo WAV)
 */
export async function mixMasterAudio({
  voicePath = null,
  mixManifest = null,
  durationS = 5.0,
  outPath,
  ffmpegPath,
  ffmpegThreads = computeFfmpegThreads(),
  platform = process.platform,
} = {}) {
  mkdirSync(path.dirname(outPath), { recursive: true });
  const safeDur = Math.max(1.0, Number(durationS) || 5.0);
  const threads = String(Math.max(1, Number(ffmpegThreads) || 2));
  const hasVoice = Boolean(voicePath && existsSync(voicePath));
  const musicSpec = mixManifest?.music?.resolvedPath && existsSync(mixManifest.music.resolvedPath)
    ? mixManifest.music
    : null;
  const sfxList = Array.isArray(mixManifest?.sfx)
    ? mixManifest.sfx.filter((s) => s?.resolvedPath && existsSync(s.resolvedPath))
    : [];

  // Fallback silent stereo bed if neither voice nor music nor SFX exists
  if (!hasVoice && !musicSpec && sfxList.length === 0) {
    await runFfmpegExec(
      ffmpegPath,
      [
        '-y',
        '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo:d=${safeDur.toFixed(3)}`,
        '-threads', threads,
        '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le',
        outPath,
      ],
      { cwd: path.dirname(outPath), platform },
    );
    return { audioPath: outPath, hasVoice: false, hasMusic: false, sfxCount: 0 };
  }

  const inputs = [];
  const filters = [];
  const mixInputs = [];
  let idx = 0;

  let voiceIdx = -1;
  if (hasVoice) {
    voiceIdx = idx;
    inputs.push('-i', voicePath);
    idx += 1;
    // Pad/trim voice to exact reel duration and convert to 48kHz stereo
    filters.push(
      `[${voiceIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo,apad=whole_dur=${safeDur.toFixed(3)},atrim=0:${safeDur.toFixed(3)},asetpts=PTS-STARTPTS[v_raw]`,
    );
  }

  let musicLabel = null;
  if (musicSpec) {
    const mIdx = idx;
    inputs.push('-stream_loop', '-1', '-i', musicSpec.resolvedPath);
    idx += 1;
    const parseOptNum = (v, fallback) => {
      if (v === null || v === undefined || v === '') return fallback;
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    };
    const startOff = Math.max(0, parseOptNum(musicSpec.start_offset_s, 0));
    const volDb = parseOptNum(musicSpec.volume_db, -16);
    const fadeIn = Math.max(0, Math.min(safeDur * 0.4, parseOptNum(musicSpec.fade_in_s, 0.35)));
    const fadeOut = Math.max(0, Math.min(safeDur * 0.45, parseOptNum(musicSpec.fade_out_s, 0.9)));
    const fadeOutStart = Math.max(0, safeDur - fadeOut);
    const mFilters = [
      `aformat=sample_rates=48000:channel_layouts=stereo`,
      `atrim=start=${startOff.toFixed(3)}:duration=${safeDur.toFixed(3)}`,
      `asetpts=PTS-STARTPTS`,
      `apad=whole_dur=${safeDur.toFixed(3)}`,
      `atrim=0:${safeDur.toFixed(3)}`,
      `asetpts=PTS-STARTPTS`,
      `volume=${volDb}dB`,
    ];
    if (fadeIn > 0.01) mFilters.push(`afade=t=in:st=0:d=${fadeIn.toFixed(3)}`);
    if (fadeOut > 0.01) mFilters.push(`afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOut.toFixed(3)}`);
    filters.push(`[${mIdx}:a]${mFilters.join(',')}[m_bed]`);

    if (hasVoice) {
      const duckDb = Math.abs(parseOptNum(musicSpec.duck_db, 9));
      if (duckDb > 0.01) {
        // Split voice into main bus + sidechain key so music ducks smoothly during speech and breathes in pauses
        filters.push(`[v_raw]asplit=2[v_main][v_key]`);
        const ratio = Math.max(2, Math.min(12, Math.round(duckDb * 0.65)));
        filters.push(
          `[m_bed][v_key]sidechaincompress=threshold=0.025:ratio=${ratio}:attack=25:release=320:makeup=1[m_ducked]`,
        );
        mixInputs.push('[v_main]', '[m_ducked]');
        musicLabel = '[m_ducked]';
      } else {
        mixInputs.push('[v_raw]', '[m_bed]');
        musicLabel = '[m_bed]';
      }
    } else {
      mixInputs.push('[m_bed]');
      musicLabel = '[m_bed]';
    }
  } else if (hasVoice) {
    mixInputs.push('[v_raw]');
  }

  for (let s = 0; s < sfxList.length; s += 1) {
    const item = sfxList[s];
    const sIdx = idx;
    inputs.push('-i', item.resolvedPath);
    idx += 1;
    const delayMs = Math.max(0, Math.round((Number(item.at_s) || 0) * 1000));
    const sVol = Number.isFinite(Number(item.volume_db)) ? Number(item.volume_db) : -10;
    const lbl = `[sfx_${s}]`;
    filters.push(
      `[${sIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=${sVol}dB,adelay=${delayMs}|${delayMs},apad=whole_dur=${safeDur.toFixed(3)},atrim=0:${safeDur.toFixed(3)},asetpts=PTS-STARTPTS${lbl}`,
    );
    mixInputs.push(lbl);
  }

  if (mixInputs.length === 1) {
    filters.push(
      `${mixInputs[0]}loudnorm=I=-14:TP=-1.5:LRA=11,alimiter=limit=0.95,apad=whole_dur=${safeDur.toFixed(3)},atrim=0:${safeDur.toFixed(3)},asetpts=PTS-STARTPTS[a_out]`,
    );
  } else {
    filters.push(
      `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11,alimiter=limit=0.95,apad=whole_dur=${safeDur.toFixed(3)},atrim=0:${safeDur.toFixed(3)},asetpts=PTS-STARTPTS[a_out]`,
    );
  }

  await runFfmpegExec(
    ffmpegPath,
    [
      '-y',
      ...inputs,
      '-filter_complex', filters.join(';'),
      '-map', '[a_out]',
      '-threads', threads,
      '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le',
      outPath,
    ],
    { cwd: path.dirname(outPath), platform },
  );

  return {
    audioPath: outPath,
    hasVoice,
    hasMusic: Boolean(musicLabel),
    musicFile: musicSpec?.file || null,
    sfxCount: sfxList.length,
  };
}

/**
 * Compute mean brightness [0..255] of an RGB24 buffer and Mean Absolute Difference between two equal RGB24 buffers.
 */
function rgbMeanBrightness(buf) {
  if (!buf || buf.length < 3) return 0;
  let sum = 0;
  const pxCount = Math.floor(buf.length / 3);
  for (let i = 0; i < pxCount * 3; i += 3) {
    sum += 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2];
  }
  return sum / Math.max(1, pxCount);
}

function rgbMeanAbsDiff(a, b) {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / len;
}

/**
 * HARD ANIMATED-VIDEO QUALITY GATE (fails loudly if violated — NEVER ships static 1-frame or black reels!).
 * Verifies:
 *  1. Exact dimensions, ~30fps, 8-bit 4:2:0 (yuv420p/yuvj420p), audio stream present, duration matches expected voice/timeline duration.
 *  2. Poster exists, valid JPEG, non-black.
 *  3. 5-frame pixel-diff motion check proves real animation across time (rejects static 1-frame slideshows!).
 */
export async function verifyRenderedReel({
  reelPath,
  posterPath,
  expectedWidth = 1080,
  expectedHeight = 1920,
  expectedFps = 30,
  expectedDurationS = null,
  ffmpegPath,
  platform = process.platform,
} = {}) {
  if (!reelPath || !existsSync(reelPath)) {
    throw new QualityGateError('Quality gate failed: reel.mp4 was not produced');
  }
  const probe = await probeMedia(reelPath, { ffmpegPath, platform });
  if (!probe.hasVideo) {
    throw new QualityGateError('Quality gate failed: reel.mp4 contains no video stream', { probe });
  }
  if (!probe.hasAudio) {
    throw new QualityGateError('Quality gate failed: reel.mp4 contains no audio stream', { probe });
  }
  if (probe.width !== expectedWidth || probe.height !== expectedHeight) {
    throw new QualityGateError(
      `Quality gate failed: unexpected dimensions ${probe.width}x${probe.height} (expected ${expectedWidth}x${expectedHeight})`,
      { probe },
    );
  }
  if (!probe.fps || Math.abs(probe.fps - expectedFps) > 1.0) {
    throw new QualityGateError(
      `Quality gate failed: unexpected frame rate ${probe.fps}fps (expected ${expectedFps}fps)`,
      { probe },
    );
  }
  if (probe.pixFmt && !ACCEPTED_OUTPUT_PIX_FMTS.includes(probe.pixFmt)) {
    throw new QualityGateError(
      `Quality gate failed: pixel format is ${probe.pixFmt} (expected yuv420p or yuvj420p)`,
      { probe },
    );
  }
  if (expectedDurationS && expectedDurationS > 0) {
    const tol = Math.max(0.85, expectedDurationS * 0.12);
    if (Math.abs(probe.durationS - expectedDurationS) > tol) {
      throw new QualityGateError(
        `Quality gate failed: duration ${probe.durationS}s does not match expected ${expectedDurationS}s (tolerance ±${tol.toFixed(2)}s)`,
        { probe },
      );
    }
  }

  // Verify poster.jpg is a real, non-black JPEG
  if (!posterPath || !existsSync(posterPath)) {
    throw new QualityGateError('Quality gate failed: poster.jpg was not produced');
  }
  const posterHead = readFileSync(posterPath).subarray(0, 4);
  if (posterHead.length < 3 || posterHead[0] !== 0xff || posterHead[1] !== 0xd8 || posterHead[2] !== 0xff) {
    throw new QualityGateError('Quality gate failed: poster.jpg is not a valid JPEG');
  }
  const thumbW = expectedWidth >= expectedHeight ? 160 : 90;
  const thumbH = expectedWidth >= expectedHeight ? 90 : 160;
  const posterRgbRes = await runFfmpegExec(
    ffmpegPath,
    ['-v', 'error', '-i', posterPath, '-vf', `scale=${thumbW}:${thumbH}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
    { captureStdout: true, platform, timeoutMs: 30_000 },
  );
  const posterLuma = rgbMeanBrightness(posterRgbRes.stdout);
  if (posterLuma < 5.0) {
    throw new QualityGateError(
      `Quality gate failed: poster.jpg is solid black (mean luma ${posterLuma.toFixed(2)})`,
      { posterLuma },
    );
  }

  // 5-frame motion pixel-diff check across 10%, 30%, 50%, 70%, 90% of the rendered MP4
  const dur = Math.max(1.0, probe.durationS || expectedDurationS || 2.0);
  const sampleFractions = [0.1, 0.3, 0.5, 0.7, 0.9];
  const frameBufs = [];
  const lumas = [];
  const expectedBytes = thumbW * thumbH * 3;
  for (const frac of sampleFractions) {
    const ts = Math.max(0, Math.min(dur - 0.05, dur * frac));
    const res = await runFfmpegExec(
      ffmpegPath,
      [
        '-v', 'error',
        '-ss', ts.toFixed(3),
        '-i', reelPath,
        '-frames:v', '1',
        '-vf', `scale=${thumbW}:${thumbH}`,
        '-f', 'rawvideo',
        '-pix_fmt', 'rgb24',
        'pipe:1',
      ],
      { captureStdout: true, platform, timeoutMs: 30_000 },
    );
    if (res.stdout.length >= expectedBytes) {
      const fbuf = res.stdout.subarray(0, expectedBytes);
      frameBufs.push(fbuf);
      lumas.push(rgbMeanBrightness(fbuf));
    }
  }

  if (frameBufs.length < 3) {
    throw new QualityGateError('Quality gate failed: could not decode 5 verification frames from reel.mp4', {
      decodedFrames: frameBufs.length,
    });
  }

  const maxLuma = Math.max(...lumas);
  if (maxLuma < 5.0) {
    throw new QualityGateError(
      `Quality gate failed: rendered video is solid black (max luma ${maxLuma.toFixed(2)})`,
      { lumas },
    );
  }

  const pairDiffs = [];
  for (let i = 1; i < frameBufs.length; i += 1) {
    pairDiffs.push(rgbMeanAbsDiff(frameBufs[i - 1], frameBufs[i]));
  }
  pairDiffs.push(rgbMeanAbsDiff(frameBufs[0], frameBufs[frameBufs.length - 1]));
  const maxMad = Math.max(...pairDiffs);
  const avgMad = pairDiffs.reduce((a, b) => a + b, 0) / pairDiffs.length;

  if (maxMad < 1.0) {
    throw new QualityGateError(
      `Quality gate failed: video appears static/frozen (max 5-frame pixel MAD=${maxMad.toFixed(3)} < 1.0 — refusing static 1-frame output!)`,
      { maxMad, avgMad, lumas },
    );
  }

  return {
    passed: true,
    probe,
    posterLuma: Math.round(posterLuma * 100) / 100,
    maxLuma: Math.round(maxLuma * 100) / 100,
    maxMotionMad: Math.round(maxMad * 1000) / 1000,
    avgMotionMad: Math.round(avgMad * 1000) / 1000,
  };
}

/**
 * Stage 3 & 4 — True 30fps Deterministic Frame-Accurate Chromium Compositor + Pro Audio Mix + Quality Gate.
 * Streams every rendered frame directly to ffmpeg via image2pipe (flat RAM, zero giant temp frame folders, ZERO -loop 1!).
 */
function waitForDrainOrExit(stream, ffDone) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('close', onClose);
      stream.off('error', onError);
    };
    const onDrain = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      ffDone.then(resolve, reject);
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      ffDone.then(resolve, reject);
    };
    stream.once('drain', onDrain);
    stream.once('close', onClose);
    stream.once('error', onError);
    ffDone.then(
      () => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve();
        }
      },
      (err) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      },
    );
  });
}

export async function renderV2Timeline({
  bundle = null,
  htmlPath,
  workDir = null,
  inputsDir = null,
  downloadedAssets = null,
  threeVendorDir = null,
  blockedPaths = null,
  outDir,
  runtime,
  audioPath = null,
  wordsManifest = null,
  mixManifest = null,
  durationSeconds = null,
  width = null,
  height = null,
  fps = null,
  ffmpegThreads = computeFfmpegThreads(),
  platform = process.platform,
  buildPromoExcerptFn = null,
  onProgress = null,
  log = () => {},
}) {
  if (!runtime?.ffmpegPath) {
    throw new Error('ffmpeg is not available locally (install ffmpeg or run without --no-bootstrap)');
  }
  if (!htmlPath || !existsSync(htmlPath)) {
    throw new Error(`Cannot render missing composition HTML: ${htmlPath}`);
  }
  // P0 Mechanical Gate: reject any index.html that references template style-reference files before Chromium launches
  try {
    assertNoStyleRefLeak(readFileSync(htmlPath, 'utf8'));
  } catch (err) {
    throw new QualityGateError(err.message, { code: 'STYLE_REF_LEAK' });
  }
  mkdirSync(outDir, { recursive: true });

  const profile = bundle?.render_profile || {};
  const targetWidth = Math.round(Number(width || profile.width) || 1080);
  const targetHeight = Math.round(Number(height || profile.height) || 1920);
  const targetFps = Math.round(Number(fps || profile.fps) || 30);

  let durationS = Number(durationSeconds || wordsManifest?.duration_s) || 0;
  if (durationS <= 0 && audioPath && existsSync(audioPath)) {
    try {
      const p = await probeMedia(audioPath, { ffmpegPath: runtime.ffmpegPath, platform });
      if (p.durationS > 0.2) durationS = p.durationS;
    } catch {}
  }
  if (durationS <= 0) durationS = 5.0;
  durationS = Math.max(1.0, Math.round(durationS * 1000) / 1000);
  const totalFrames = Math.max(targetFps, Math.ceil(durationS * targetFps));
  const threads = Math.max(1, Number(ffmpegThreads || computeFfmpegThreads()));

  const chromium = await loadChromium(runtime.playwrightRef);

  const serveRoot = workDir || path.dirname(htmlPath);
  const relHtml = path.relative(serveRoot, htmlPath).split(path.sep).join('/');
  const allowedDirs = [serveRoot];
  const candidateInputs = inputsDir || path.join(path.dirname(path.resolve(serveRoot)), 'inputs');
  if (candidateInputs && existsSync(candidateInputs)) allowedDirs.push(candidateInputs);
  const effectiveThreeVendor = threeVendorDir
    || runtime?.threeVendorDir
    || (runtime?.runtimeDir ? path.join(runtime.runtimeDir, 'node_modules', 'three') : null);
  const styleBlocked = [...(Array.isArray(blockedPaths) ? blockedPaths : [])];
  for (const a of (Array.isArray(downloadedAssets) ? downloadedAssets : [])) {
    if (a?.localPath && ['template_contact', 'template_poster', 'template_preview'].includes(a.kind)) {
      styleBlocked.push(a.localPath);
    }
  }
  const server = await startLocalAssetServer(serveRoot, {
    allowedRoots: allowedDirs,
    threeVendorDir: effectiveThreeVendor,
    blockedPaths: styleBlocked,
    platform,
  });

  const videoOnlyPath = path.join(outDir, '.video_only.mp4');
  const masterAudioPath = path.join(outDir, '.master_audio.wav');
  const posterPath = path.join(outDir, 'poster.jpg');
  const reelPath = path.join(outDir, 'reel.mp4');
  let browser = null;
  let ffmpegChild = null;

  try {
    const executablePath = runtime?.chromiumExecutablePath || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: [
        '--autoplay-policy=no-user-gesture-required',
        '--ignore-gpu-blocklist',
        '--enable-webgl',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
      ],
    });
    try { applyPolitePriority(browser.process?.()?.pid, { platform }); } catch {}

    const context = await browser.newContext({
      viewport: { width: targetWidth, height: targetHeight },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    // Block all non-loopback network egress so Chromium cannot leak local assets or depend on external CDNs
    await page.route('**/*', (route) => {
      const u = route.request().url();
      if (u.startsWith(`${server.baseUrl}/`) || u === server.baseUrl || u.startsWith('data:') || u.startsWith('blob:') || u.startsWith('about:')) {
        return route.continue();
      }
      return route.abort('blockedbyclient');
    });

    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err?.message || String(err)));

    await page.goto(`${server.baseUrl}/${relHtml}`, { waitUntil: 'load', timeout: 45_000 });
    await page.evaluate(async () => {
      try { await document.fonts?.ready; } catch {}
      const vids = Array.from(document.querySelectorAll('video'));
      await Promise.all(vids.map((v) => new Promise((resolve) => {
        v.pause();
        if (v.readyState >= 2) return resolve();
        const done = () => resolve();
        v.addEventListener('loadeddata', done, { once: true });
        v.addEventListener('error', done, { once: true });
        setTimeout(done, 4000);
      })));
    });

    let cdp = null;
    try {
      cdp = await context.newCDPSession(page);
    } catch {
      cdp = null;
    }

    // Stream MJPEG frames directly into ffmpeg libx264 as TV-range BT.709 yuv420p (flat RAM, zero disk frame pileup!)
    ffmpegChild = spawnTool(
      runtime.ffmpegPath,
      buildMjpegEncodeArgs({
        targetWidth,
        targetHeight,
        targetFps,
        threads,
        videoOnlyPath,
      }),
      { cwd: outDir, platform, polite: true, stdio: ['pipe', 'ignore', 'pipe'] },
    );

    let ffStderr = '';
    let ffEarlyError = null;
    ffmpegChild.stdin?.on('error', (err) => {
      if (!ffEarlyError && err?.code !== 'EPIPE') ffEarlyError = err;
    });
    ffmpegChild.stderr?.on('data', (d) => {
      if (ffStderr.length < 32_768) ffStderr += d.toString();
    });
    const ffDone = new Promise((resolve, reject) => {
      ffmpegChild.once('error', (err) => {
        ffEarlyError = err;
        reject(err);
      });
      ffmpegChild.once('close', (code, signal) => {
        if (code === 0) {
          resolve();
        } else if (signal === 'SIGTERM' || signal === 'SIGINT' || signal === 'SIGKILL') {
          const err = new WorkerInterruptedError(`ffmpeg video encode interrupted by ${signal}`);
          ffEarlyError = err;
          reject(err);
        } else {
          const err = new Error(`ffmpeg video encode exited ${code}: ${ffStderr.slice(-400)}`);
          ffEarlyError = err;
          reject(err);
        }
      });
    });
    // Prevent unhandledRejection if ffmpeg exits while the Playwright frame loop is still awaiting Chromium
    ffDone.catch(() => {});

    // Pick candidate poster frames around 1.5s-2.5s and midpoints (NEVER black frame 0)
    const posterCandidates = new Set([
      Math.min(totalFrames - 1, Math.max(1, Math.round(Math.min(2.0, durationS * 0.25) * targetFps))),
      Math.min(totalFrames - 1, Math.max(1, Math.round(durationS * 0.42 * targetFps))),
      Math.min(totalFrames - 1, Math.max(1, Math.round(durationS * 0.65 * targetFps))),
    ]);
    let bestPosterBuf = null;
    let bestPosterScore = -1;

    log(`Rendering ${totalFrames} deterministic frames (${targetWidth}x${targetHeight} @ ${targetFps}fps, ${durationS}s)...`);

    for (let f = 0; f < totalFrames; f += 1) {
      if (ffEarlyError) throw ffEarlyError;
      const t = f / targetFps;
      await seekPageToTime(page, t);
      if (ffEarlyError) throw ffEarlyError;
      let frameBuf;
      if (cdp) {
        const res = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 92 });
        frameBuf = Buffer.from(res.data, 'base64');
      } else {
        frameBuf = await page.screenshot({ type: 'jpeg', quality: 92 });
      }

      // Track highest-detail poster candidate (JPEG entropy correlates directly with rich visual content vs blank frames)
      if (posterCandidates.has(f) && frameBuf.length > bestPosterScore) {
        bestPosterScore = frameBuf.length;
        bestPosterBuf = frameBuf;
      }

      if (ffEarlyError) throw ffEarlyError;
      if (!ffmpegChild.stdin.write(frameBuf)) {
        await waitForDrainOrExit(ffmpegChild.stdin, ffDone);
      }

      if (typeof onProgress === 'function' && (f % targetFps === 0 || f === totalFrames - 1)) {
        try { onProgress(f + 1, totalFrames); } catch {}
      }
    }

    ffmpegChild.stdin.end();
    await ffDone;
    ffmpegChild = null;

    if (bestPosterBuf) {
      writeFileSync(posterPath, bestPosterBuf);
    }

    if (pageErrors.length > 0) {
      log(`Render pageerror warnings (${pageErrors.length}): ${pageErrors[0].slice(0, 180)}`);
    }
  } finally {
    if (ffmpegChild) {
      const childToStop = ffmpegChild;
      ffmpegChild = null;
      try { childToStop.stdin?.destroy(); } catch {}
      terminateProcessTree(childToStop, { platform, graceMs: 1500 });
      await new Promise((resolve) => {
        if (childToStop.exitCode !== null || childToStop.signalCode !== null) return resolve();
        const done = () => resolve();
        childToStop.once('close', done);
        const t = setTimeout(done, 3000);
        if (typeof t.unref === 'function') t.unref();
      });
      try { rmSync(videoOnlyPath, { force: true }); } catch {}
    }
    if (browser) {
      try { await browser.close(); } catch {}
    }
    await server.close();
  }

  // Stage 4: Pro Audio Mix (voice + ducked music + SFX -> EBU R128 -14 LUFS)
  const audioMixResult = await mixMasterAudio({
    voicePath: audioPath,
    mixManifest,
    durationS,
    outPath: masterAudioPath,
    ffmpegPath: runtime.ffmpegPath,
    ffmpegThreads: threads,
    platform,
  });

  // Final mux with promo-preserving MP4 metadata & +faststart
  const brief = bundle?.brief || {};
  const metaTitle = cleanLine(brief.title || 'Panfluence Reel').slice(0, 160);
  const metaCommentParts = [];
  if (bundle?.job_id) metaCommentParts.push(`panfluence_job_id=${bundle.job_id}`);
  const briefExcerpt = typeof buildPromoExcerptFn === 'function'
    ? buildPromoExcerptFn(brief, { maxChars: 1200, includeTitle: false })
    : '';
  if (briefExcerpt) metaCommentParts.push(briefExcerpt);
  const metaComment = metaCommentParts.join(' | ');
  const metaArgs = [
    '-metadata', `title=${metaTitle}`,
    ...(metaComment ? ['-metadata', `comment=${metaComment}`] : []),
  ];

  await runFfmpegExec(
    runtime.ffmpegPath,
    [
      '-y',
      '-i', videoOnlyPath,
      '-i', audioMixResult.audioPath,
      '-threads', String(threads),
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ar', '48000',
      '-ac', '2',
      ...metaArgs,
      '-movflags', '+faststart',
      '-shortest',
      reelPath,
    ],
    { cwd: outDir, platform },
  );

  // Clean intermediate files before quality gate
  try { rmSync(videoOnlyPath, { force: true }); } catch {}
  try { rmSync(masterAudioPath, { force: true }); } catch {}

  // HARD ANIMATED-VIDEO QUALITY GATE (rejects static 1-frame, black, wrong-dim, wrong-fps, or missing-audio outputs!)
  const qualityGate = await verifyRenderedReel({
    reelPath,
    posterPath,
    expectedWidth: targetWidth,
    expectedHeight: targetHeight,
    expectedFps: targetFps,
    expectedDurationS: durationS,
    ffmpegPath: runtime.ffmpegPath,
    platform,
  });

  return {
    reelPath,
    posterPath,
    width: targetWidth,
    height: targetHeight,
    fps: targetFps,
    durationS,
    totalFrames,
    audioMix: audioMixResult,
    qualityGate,
  };
}
