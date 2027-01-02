// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isPathInsideRoot, linkAbortSignals, safeJobPath, spawnTool, terminateProcessTree, WorkerInterruptedError } from './platform.mjs';
import { applyPolitePriority, computeFfmpegThreads, readMemoryPressure } from './resources.mjs';
import { findFfprobePath, probeMedia } from './transcribe.mjs';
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
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.wasm': 'application/wasm',
  '.hdr': 'application/octet-stream',
  '.exr': 'application/octet-stream',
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
export const DEFAULT_FRAME_TIMEOUT_MS = 60_000;
export const DEFAULT_WARMUP_FRAME_TIMEOUT_MS = 60_000;
export const DEFAULT_PAGE_GOTO_TIMEOUT_MS = 120_000;
export const DEFAULT_VIDEO_SEEK_TIMEOUT_MS = 1500;
export const DEFAULT_CAPTURE_FORMAT = 'jpeg';
export const DEFAULT_CAPTURE_JPEG_QUALITY = 95;

export const WEBGL_PRESERVE_DRAWING_BUFFER_INIT_SCRIPT = `(() => {
  if (typeof HTMLCanvasElement === 'undefined') return;
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  if (typeof origGetContext !== 'function' || origGetContext.__pfPreserveWrapped) return;
  const wrapped = function getContext(type, attrs) {
    if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
      const merged = (attrs && typeof attrs === 'object')
        ? Object.assign({}, attrs, { preserveDrawingBuffer: true })
        : { preserveDrawingBuffer: true };
      return origGetContext.call(this, type, merged);
    }
    return origGetContext.call(this, type, attrs);
  };
  wrapped.__pfPreserveWrapped = true;
  HTMLCanvasElement.prototype.getContext = wrapped;
})();`;
export const MAX_CONSECUTIVE_VIDEO_SEEK_TIMEOUTS = 3;
export const DEFAULT_PROXY_TIMEOUT_MS = 120_000;
export const MAX_PROXY_TIMEOUT_MS = 420_000;
export const DEFAULT_PROXY_MS_PER_SECOND = 1_500;
export const DEFAULT_HW_PROXY_TIMEOUT_MS = 90_000;
export const MAX_HW_PROXY_TIMEOUT_MS = 300_000;
export const DEFAULT_HW_PROXY_MS_PER_SECOND = 900;
export const DEFAULT_PROXY_TOTAL_BUDGET_MS = 240_000;
export const MAX_PROXY_TOTAL_BUDGET_MS = 480_000;
export const MAX_SINGLE_CLIP_PROXY_MS = 240_000;
export const MIN_PROXY_RESERVE_PER_CLIP_MS = 30_000;
export const DEFAULT_PROXY_CONCURRENCY = 2;
export const DEFAULT_HW_PROBE_TIMEOUT_MS = 10_000;
export const MIN_FRAMES_FOR_MULTI_LANE = 120;
export const MAX_RENDER_LANES = 4;
export const VIDEO_PROXY_EXTENSIONS = Object.freeze(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi']);

/**
 * Scale FFmpeg proxy transcode timeout dynamically with source video duration so
 * 111s-300s phone clips finish fast-seek proxy creation cleanly even under multi-job load:
 *  - HW budget: Math.min(300_000, Math.max(90_000, Math.round(durationS * 900)))
 *  - SW budget: Math.min(420_000, Math.max(120_000, Math.round(durationS * 1500)))
 */
export function computeProxyTimeoutMs(durationS, {
  hardware = false,
  minTimeoutMs = hardware ? DEFAULT_HW_PROXY_TIMEOUT_MS : DEFAULT_PROXY_TIMEOUT_MS,
  maxTimeoutMs = hardware ? MAX_HW_PROXY_TIMEOUT_MS : MAX_PROXY_TIMEOUT_MS,
  msPerSecond = hardware ? DEFAULT_HW_PROXY_MS_PER_SECOND : DEFAULT_PROXY_MS_PER_SECOND,
} = {}) {
  const defaultMin = hardware ? DEFAULT_HW_PROXY_TIMEOUT_MS : DEFAULT_PROXY_TIMEOUT_MS;
  const defaultMax = hardware ? MAX_HW_PROXY_TIMEOUT_MS : MAX_PROXY_TIMEOUT_MS;
  const defaultRate = hardware ? DEFAULT_HW_PROXY_MS_PER_SECOND : DEFAULT_PROXY_MS_PER_SECOND;
  const floorMs = Math.max(1_000, Number(minTimeoutMs) || defaultMin);
  const ceilMs = Math.max(floorMs, Number(maxTimeoutMs) || defaultMax);
  const rate = Number(msPerSecond);
  const effectiveRate = Number.isFinite(rate) && rate > 0 ? rate : defaultRate;
  const dur = Number(durationS);
  if (!Number.isFinite(dur) || dur <= 0) return floorMs;
  return Math.max(floorMs, Math.min(ceilMs, Math.round(dur * effectiveRate)));
}

/**
 * Compute total wall-clock budget for fast-seek proxy preparation across a batch of clips,
 * giving both HW and SW fallback enough headroom (up to MAX_PROXY_TOTAL_BUDGET_MS = 480_000ms).
 */
export function computeProxyTotalBudgetMs(durationsS = [], {
  usesHwPath = true,
  proxyTimeoutMs = null,
  hwProxyTimeoutMs = null,
  maxTotalProxyMs = null,
} = {}) {
  if (maxTotalProxyMs != null) {
    return Math.max(1_000, Number(maxTotalProxyMs) || DEFAULT_PROXY_TOTAL_BUDGET_MS);
  }
  const explicitSwMs = proxyTimeoutMs != null ? Math.max(1_000, Number(proxyTimeoutMs) || DEFAULT_PROXY_TIMEOUT_MS) : null;
  const explicitHwMs = hwProxyTimeoutMs != null ? Math.max(1_000, Number(hwProxyTimeoutMs) || DEFAULT_HW_PROXY_TIMEOUT_MS) : null;
  const list = Array.isArray(durationsS) && durationsS.length > 0 ? durationsS : [0];
  let maxClipCombinedMs = explicitSwMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  for (const dur of list) {
    const swMs = explicitSwMs ?? computeProxyTimeoutMs(dur);
    const hwMs = usesHwPath ? (explicitHwMs ?? computeProxyTimeoutMs(dur, { hardware: true })) : 0;
    maxClipCombinedMs = Math.max(maxClipCombinedMs, swMs + hwMs);
  }
  return Math.min(MAX_PROXY_TOTAL_BUDGET_MS, Math.max(DEFAULT_PROXY_TOTAL_BUDGET_MS, maxClipCombinedMs + 30_000));
}

/**
 * Order proxy candidates shortest duration first so short B-roll clips (<=45s)
 * always proxy first in ~1-4s each before any 3-5 min raw take runs.
 * Unknown/non-positive durations sort after known durations, with a deterministic
 * path tie-breaker.
 */
export function sortProxyCandidatesShortestFirst(items = []) {
  if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? [...items] : [];
  const normDur = (item) => {
    const d = Number(item?.probe?.durationS ?? item?.durationS);
    return Number.isFinite(d) && d > 0 ? d : Number.POSITIVE_INFINITY;
  };
  const normRel = (item) => String(item?.cand?.rel || item?.cand?.real || item?.rel || '');
  return [...items].sort((a, b) => {
    const da = normDur(a);
    const db = normDur(b);
    if (da !== db) return da - db;
    return normRel(a).localeCompare(normRel(b));
  });
}

/**
 * Cap a single clip's combined HW + SW proxy wall-clock time so one 3-5 min raw take
 * can never burn the entire 480s proxy budget and starve remaining queued clips.
 */
export function computePerClipProxyCapMs({
  remainingBudgetMs,
  remainingClipsCount = 1,
  clipHwTimeoutMs = DEFAULT_HW_PROXY_TIMEOUT_MS,
  clipSwTimeoutMs = DEFAULT_PROXY_TIMEOUT_MS,
  usesHwPath = true,
  maxSingleClipMs = MAX_SINGLE_CLIP_PROXY_MS,
  reservePerClipMs = MIN_PROXY_RESERVE_PER_CLIP_MS,
} = {}) {
  const budget = Math.max(0, Math.floor(Number(remainingBudgetMs) || 0));
  const count = Math.max(1, Math.floor(Number(remainingClipsCount) || 1));
  const hwReq = Math.max(1_000, Math.floor(Number(clipHwTimeoutMs) || DEFAULT_HW_PROXY_TIMEOUT_MS));
  const swReq = Math.max(1_000, Math.floor(Number(clipSwTimeoutMs) || DEFAULT_PROXY_TIMEOUT_MS));
  const hardCap = Math.max(1_000, Math.floor(Number(maxSingleClipMs) || MAX_SINGLE_CLIP_PROXY_MS));
  const perReserve = Math.max(0, Math.floor(Number(reservePerClipMs) || MIN_PROXY_RESERVE_PER_CLIP_MS));

  if (budget <= 1_000) {
    return { combinedCapMs: budget, hwCapMs: budget, swCapMs: budget, reservedForOthersMs: 0 };
  }

  const otherClips = count - 1;
  let reservedForOthersMs = 0;
  let combinedCapMs = budget;
  if (otherClips > 0) {
    const fairPerClip = Math.floor(budget / count);
    const effReservePerClip = Math.min(perReserve, fairPerClip);
    reservedForOthersMs = Math.min(Math.floor(budget * 0.5), otherClips * effReservePerClip);
    const afterReserve = Math.max(1_000, budget - reservedForOthersMs);
    combinedCapMs = Math.max(1_000, Math.min(hardCap, afterReserve));
  }

  const hwCapMs = usesHwPath
    ? (hwReq + swReq > combinedCapMs
        ? Math.min(hwReq, Math.max(1_000, Math.floor(combinedCapMs * 0.45)))
        : Math.min(hwReq, combinedCapMs))
    : 0;
  const swCapMs = Math.min(swReq, combinedCapMs);
  return { combinedCapMs, hwCapMs, swCapMs, reservedForOthersMs };
}

const _hwEncoderCache = new Map();
const _hwEncoderConfigCache = new Map();

export function resetHardwareEncoderCache() {
  _hwEncoderCache.clear();
  _hwEncoderConfigCache.clear();
}

export function getCachedHardwareEncoderConfig(ffmpegPath, platform = process.platform) {
  if (!ffmpegPath) return {};
  return { ...(_hwEncoderConfigCache.get(`${platform}|${ffmpegPath}`) || {}) };
}

function downgradeHardwareEncoderCache(ffmpegPath, platform = process.platform) {
  if (!ffmpegPath) return;
  const key = `${platform}|${ffmpegPath}`;
  _hwEncoderCache.set(key, { encoder: 'libx264', hardware: false });
  _hwEncoderConfigCache.delete(key);
}

/**
 * Platform-ordered hardware H.264 encoder candidates (universal across macOS, Windows, Linux).
 * Always fails open to libx264 if no hardware encoder passes the fast 2-frame smoke probe.
 */
export function getHardwareEncoderCandidates(platform = process.platform) {
  if (platform === 'darwin') return ['h264_videotoolbox'];
  if (platform === 'win32') return ['h264_nvenc', 'h264_amf', 'h264_qsv'];
  if (platform === 'linux') return ['h264_nvenc'];
  return [];
}

/**
 * Build encoder-specific H.264 FFmpeg arguments preserving TV-range BT.709 yuv420p
 * across macOS VideoToolbox, Windows/Linux NVENC, Windows AMF/QSV, and universal libx264.
 * NEVER passes -g 1 to h264_videotoolbox (which can stall Apple Silicon encoders for minutes).
 */
export function buildH264EncoderArgs({
  encoder = 'libx264',
  mode = 'final',
  gop = null,
  targetFps = 30,
  threads = 2,
  vtRateControl = 'qscale',
} = {}) {
  const safeFps = Math.max(1, Math.round(Number(targetFps) || 30));
  const rawGop = Number.isFinite(Number(gop)) && Number(gop) > 0
    ? Math.round(Number(gop))
    : (mode === 'proxy' ? 15 : safeFps * 2);
  const colorMeta = [
    '-pix_fmt', 'yuv420p',
    '-color_range', 'tv',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
  ];

  if (encoder === 'h264_videotoolbox') {
    // Enforce safe GOP >= 15 for VideoToolbox (never -g 1, which stalls Apple Silicon hardware encoders).
    // Supports both Apple Silicon VBR qscale (-q:v) and universal bitrate (-b:v) for static/older SDK FFmpeg builds.
    const vtGop = String(Math.max(15, rawGop));
    const rateArgs = vtRateControl === 'bitrate'
      ? ['-b:v', mode === 'proxy' ? '8M' : '10M']
      : ['-q:v', mode === 'proxy' ? '68' : '72'];
    return [
      '-c:v', 'h264_videotoolbox',
      ...rateArgs,
      '-g', vtGop,
      '-bf', '0',
      ...colorMeta,
    ];
  }
  if (encoder === 'h264_nvenc') {
    const g = String(Math.max(1, rawGop));
    return [
      '-c:v', 'h264_nvenc',
      '-preset', mode === 'proxy' ? 'p1' : 'p4',
      '-rc', 'vbr',
      '-cq', mode === 'proxy' ? '21' : '19',
      '-b:v', '0',
      '-g', g,
      ...(mode === 'proxy' ? ['-bf', '0'] : []),
      ...colorMeta,
    ];
  }
  if (encoder === 'h264_amf') {
    const g = String(Math.max(1, rawGop));
    const qp = mode === 'proxy' ? '20' : '19';
    return [
      '-c:v', 'h264_amf',
      '-quality', mode === 'proxy' ? 'speed' : 'balanced',
      '-rc', 'cqp',
      '-qp_i', qp,
      '-qp_p', qp,
      '-g', g,
      ...(mode === 'proxy' ? ['-bf', '0'] : []),
      ...colorMeta,
    ];
  }
  if (encoder === 'h264_qsv') {
    const g = String(Math.max(1, rawGop));
    return [
      '-c:v', 'h264_qsv',
      '-preset', 'veryfast',
      '-global_quality', mode === 'proxy' ? '21' : '19',
      '-g', g,
      ...(mode === 'proxy' ? ['-bf', '0'] : []),
      ...colorMeta,
    ];
  }

  // Universal libx264 fallback
  const g = String(Math.max(1, rawGop));
  if (mode === 'proxy') {
    return [
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-tune', 'fastdecode',
      '-crf', '20',
      '-g', g,
      '-keyint_min', g,
      '-sc_threshold', '0',
      '-bf', '0',
      ...colorMeta,
    ];
  }
  return [
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '19',
    '-g', g,
    ...colorMeta,
  ];
}

/**
 * Returns true if the probed pixel format or container alpha_mode indicates an alpha channel
 * (e.g. Blender transparent WebM/VP9 yuva420p, ProRes 4444, RGBA overlays).
 * Alpha-bearing videos MUST NEVER be transcoded to opaque H.264 proxies.
 */
export function hasAlphaPixelFormat(pixFmt, { alphaMode = null } = {}) {
  if (alphaMode === true || String(alphaMode ?? '').trim() === '1') return true;
  if (typeof pixFmt !== 'string' || !pixFmt.trim()) return false;
  return /^(yuva|rgba|bgra|argb|abgr|gbrap|ya\d|pal8|ayuv)/i.test(pixFmt.trim());
}

/**
 * Returns true when a file path or basename already uses a proxy stem
 * (e.g. assets/IMG_3345_proxy.mp4, clip-proxy.mp4, clip.proxy.mp4).
 */
export function isExistingProxyFilename(filePath) {
  if (!filePath) return false;
  const posixRel = String(filePath).replace(/\\/g, '/');
  const base = path.posix.basename(posixRel);
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, base.length - ext.length) : base;
  return /^.+?(?:[._-]proxy)$/i.test(stem);
}

/**
 * Decide whether a local video asset needs a fast-seeking Stage 4 render proxy
 * (1080p max, zero B-frames, short GOP <= 15, standard yuv420p, compatible codec).
 * NEVER blindly skips by filename (*_proxy.mp4): every video must verify
 * gopFrames <= maxGopFrames AND hasBFrames === 0 (plus <=1080p, yuv420p, matching codec/container,
 * <= targetFps) before skipping with reason="already_fast_seek". Legacy long-GOP or B-frame
 * proxies are always fast-seek transcoded so Chromium never stalls seeking 250+ frames per frame.
 */
export function shouldTranscodeForFastSeek(probe, {
  ext = '',
  maxShortSide = 1080,
  maxLongSide = 1920,
  maxGopFrames = 15,
  targetCodec = 'h264',
  targetFps = 30,
} = {}) {
  const normExt = String(ext || '').toLowerCase();
  if (!probe || !probe.hasVideo) return { needed: false, reason: 'no_video' };
  if (hasAlphaPixelFormat(probe.pixFmt, { alphaMode: probe.alphaMode })) {
    return { needed: false, reason: 'alpha_preserved' };
  }
  // Conservatively preserve any alpha-capable container/codec when pixel format could not be probed
  const normCodec = String(probe.videoCodec || '').toLowerCase();
  if (!probe.pixFmt && (['.webm', '.mov', '.mkv'].includes(normExt) || ['prores', 'vp8', 'vp9', 'qtrle', 'png'].includes(normCodec))) {
    return { needed: false, reason: normExt === '.webm' ? 'webm_unknown_alpha' : 'unknown_alpha_preserved' };
  }
  const expectedExt = targetCodec === 'h264' ? '.mp4' : '.webm';
  const w = Number(probe.width) || 0;
  const h = Number(probe.height) || 0;
  const shortSide = Math.min(w, h);
  const longSide = Math.max(w, h);
  if (shortSide > maxShortSide || longSide > maxLongSide) {
    return { needed: true, reason: 'oversized' };
  }
  const normTargetCodec = String(targetCodec || '').trim().toLowerCase();
  const normPixFmt = String(probe.pixFmt || '').trim().toLowerCase();
  if (!normCodec || normCodec !== normTargetCodec) {
    return { needed: true, reason: 'codec' };
  }
  if (normExt !== expectedExt) {
    return { needed: true, reason: 'container' };
  }
  if (!normPixFmt || normPixFmt !== 'yuv420p') {
    return { needed: true, reason: 'pix_fmt' };
  }
  const isHighFps = Boolean(probe.fps && targetFps && Number(probe.fps) > Number(targetFps) + 1.5);
  const hasBFramesNum = (probe.hasBFrames === null || probe.hasBFrames === undefined || probe.hasBFrames === '')
    ? null
    : Number(probe.hasBFrames);
  if (hasBFramesNum !== null && (!Number.isFinite(hasBFramesNum) || hasBFramesNum > 0)) {
    return { needed: true, reason: 'b_frames' };
  }
  if (isHighFps) {
    return { needed: true, reason: 'high_fps' };
  }
  const gopNum = (probe.gopFrames === null || probe.gopFrames === undefined || probe.gopFrames === '')
    ? null
    : Number(probe.gopFrames);
  const durNum = (probe.durationS === null || probe.durationS === undefined || probe.durationS === '')
    ? null
    : Number(probe.durationS);
  const effectiveMaxGop = (durNum !== null && Number.isFinite(durNum) && durNum > 0 && durNum <= MAX_ALL_INTRA_PROXY_DURATION_S)
    ? 1
    : maxGopFrames;
  if (gopNum === null || !Number.isFinite(gopNum) || gopNum <= 0 || gopNum > effectiveMaxGop) {
    return { needed: true, reason: 'long_gop' };
  }
  if (hasBFramesNum !== 0) {
    return { needed: true, reason: 'b_frames' };
  }
  return { needed: false, reason: 'already_fast_seek' };
}

export const MAX_ALL_INTRA_PROXY_DURATION_S = 45;

/**
 * Choose fast-seek proxy GOP length from clip duration:
 *  - Short clips (known duration <= 45s): GOP = 1 (all-intra for instant single-frame seek;
 *    note h264_videotoolbox still clamps to >= 15 in buildH264EncoderArgs to avoid Apple Silicon stalls)
 *  - Long clips (> 45s) or unknown duration: GOP = 15 (zero B-frames, <8ms Chromium seek,
 *    10x faster encode at 1/5 the disk I/O vs all-intra on 111s-302s clips)
 */
export function computeFastSeekProxyGop(durationS, {
  maxAllIntraDurationS = MAX_ALL_INTRA_PROXY_DURATION_S,
  shortGop = 1,
  longGop = 15,
} = {}) {
  const dur = Number(durationS);
  if (Number.isFinite(dur) && dur > 0 && dur <= maxAllIntraDurationS) {
    return shortGop;
  }
  return longGop;
}

/**
 * Build FFmpeg args for a fast-seeking ephemeral Stage 4 video render proxy.
 * Preserves aspect ratio & portrait/landscape orientation (never upscales), strips audio
 * (Stage 4 audio mix always uses original voice/source audio untouched), eliminates B-frames,
 * and enforces short GOPs for <10ms frame-accurate random-access seeking inside Chromium.
 * When probe shows input is already <= maxShortSide x maxLongSide, even-dimensioned, yuv420p,
 * explicit BT.709 TV-range, and targetCodec === "h264", omits redundant CPU swscale filters
 * completely so transcoding runs 5x-10x faster (pure decode -> encoder).
 */
export function buildFastSeekProxyArgs({
  inputPath,
  outputPath,
  targetCodec = 'h264',
  videoEncoder = null,
  vtRateControl = 'qscale',
  useVideoToolbox = false,
  maxShortSide = 1080,
  maxLongSide = 1920,
  gop = null,
  targetFps = 30,
  sourceFps = null,
  sourceWidth = null,
  sourceHeight = null,
  sourcePixFmt = null,
  sourceColorSpace = null,
  sourceColorRange = null,
  sourceDurationS = null,
  probe = null,
  threads = 2,
}) {
  const safeThreads = String(Math.max(1, Number(threads) || 2));
  const effWidth = Number(sourceWidth ?? probe?.width) || 0;
  const effHeight = Number(sourceHeight ?? probe?.height) || 0;
  const effPixFmt = String(sourcePixFmt ?? probe?.pixFmt ?? '').trim().toLowerCase();
  const effFps = sourceFps ?? probe?.fps ?? null;
  const effColorSpace = String(sourceColorSpace ?? probe?.colorSpace ?? '').trim().toLowerCase();
  const effColorRange = String(sourceColorRange ?? probe?.colorRange ?? '').trim().toLowerCase();
  const effDurationS = sourceDurationS ?? probe?.durationS ?? null;

  const resolvedGop = Number.isFinite(Number(gop)) && Number(gop) > 0
    ? Math.max(1, Math.round(Number(gop)))
    : computeFastSeekProxyGop(effDurationS);
  const safeGop = String(resolvedGop);

  const needsFpsCap = Boolean(effFps && targetFps && Number(effFps) > Number(targetFps) + 1.5);
  const shortSide = Math.min(effWidth, effHeight);
  const longSide = Math.max(effWidth, effHeight);
  const dimensionsReady = effWidth > 0 && effHeight > 0
    && (effWidth % 2 === 0) && (effHeight % 2 === 0)
    && shortSide <= maxShortSide && longSide <= maxLongSide;
  // Require explicit BT.709 TV-range before omitting swscale, because buildH264EncoderArgs
  // always tags output as TV-range BT.709 (skipping on untagged BT.601 or PC-range inputs would shift colors).
  const colorReady = effColorSpace === 'bt709' && effColorRange === 'tv';
  const skipScaleFilter = targetCodec === 'h264'
    && dimensionsReady
    && effPixFmt === 'yuv420p'
    && colorReady;

  const vfParts = [];
  if (needsFpsCap) {
    vfParts.push(`fps=${Math.round(Number(targetFps))}`);
  }
  if (!skipScaleFilter) {
    if (!dimensionsReady) {
      vfParts.push(
        `scale=if(gte(iw\\,ih)\\,min(iw\\,${maxLongSide})\\,min(iw\\,${maxShortSide})):if(gte(iw\\,ih)\\,min(ih\\,${maxShortSide})\\,min(ih\\,${maxLongSide})):force_original_aspect_ratio=decrease`,
      );
    }
    vfParts.push(
      targetCodec === 'vp8'
        ? 'scale=trunc(iw/2)*2:trunc(ih/2)*2'
        : 'scale=trunc(iw/2)*2:trunc(ih/2)*2:out_range=tv:out_color_matrix=bt709',
      'format=yuv420p',
    );
  }
  const vf = vfParts.join(',');

  if (targetCodec === 'vp8') {
    return [
      '-nostdin', '-y',
      '-protocol_whitelist', 'file',
      '-i', inputPath,
      '-threads', safeThreads,
      ...(vf ? ['-vf', vf] : []),
      '-c:v', 'libvpx',
      '-deadline', 'realtime',
      '-cpu-used', '8',
      '-crf', '18',
      '-b:v', '8M',
      '-g', safeGop,
      '-keyint_min', safeGop,
      '-lag-in-frames', '0',
      '-auto-alt-ref', '0',
      '-slices', String(Math.max(1, Math.min(4, Number(threads) || 2))),
      '-pix_fmt', 'yuv420p',
      '-an',
      '-f', 'webm',
      outputPath,
    ];
  }

  const effectiveEncoder = videoEncoder || (useVideoToolbox ? 'h264_videotoolbox' : 'libx264');
  const encArgs = buildH264EncoderArgs({
    encoder: effectiveEncoder,
    mode: 'proxy',
    gop: resolvedGop,
    targetFps,
    threads,
    vtRateControl,
  });

  return [
    '-nostdin', '-y',
    '-protocol_whitelist', 'file',
    '-i', inputPath,
    '-threads', safeThreads,
    ...(vf ? ['-vf', vf] : []),
    ...encArgs,
    '-movflags', '+faststart',
    '-an',
    '-f', 'mp4',
    outputPath,
  ];
}

/**
 * Build Chromium headless launch arguments tuned for universal native GPU acceleration
 * (Metal on macOS Apple Silicon & Intel, D3D11 on Windows NVIDIA/AMD/Intel, safe auto/SwiftShader on Linux).
 */
export function buildChromiumLaunchArgs({ platform = process.platform, gpu = true } = {}) {
  const args = [
    '--autoplay-policy=no-user-gesture-required',
    '--ignore-gpu-blocklist',
    '--enable-webgl',
    '--mute-audio',
    '--disable-ipc-flooding-protection',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-extensions',
    '--disable-component-update',
    '--no-first-run',
  ];
  if (gpu) {
    if (platform === 'darwin') {
      args.push(
        '--use-gl=angle',
        '--use-angle=metal',
        '--enable-gpu-rasterization',
      );
    } else if (platform === 'win32') {
      args.push(
        '--use-gl=angle',
        '--use-angle=d3d11',
        '--enable-gpu-rasterization',
        '--enable-zero-copy',
      );
    }
  }
  if (platform === 'linux') {
    args.push('--disable-dev-shm-usage');
  }
  return args;
}

/**
 * Build Playwright chromium.launch() options.
 * On macOS and Windows with gpu=true, selects full Chromium (channel: 'chromium', --headless=new)
 * so ANGLE Metal / D3D11 hardware GPU acceleration is active instead of software chromium_headless_shell.
 * Omits channel when executablePath is explicitly provided (Playwright disallows combining both).
 */
export function buildChromiumLaunchOptions({
  platform = process.platform,
  executablePath = undefined,
  gpu = true,
} = {}) {
  const useFullGpuChannel = Boolean(gpu && (platform === 'darwin' || platform === 'win32'));
  return {
    headless: true,
    ...(executablePath
      ? { executablePath }
      : (useFullGpuChannel ? { channel: 'chromium' } : {})),
    args: buildChromiumLaunchArgs({ platform, gpu: useFullGpuChannel }),
  };
}

/**
 * Launch Chromium with universal hardware GPU acceleration on macOS (Metal) & Windows (D3D11),
 * automatically falling back to standard headless Chromium if GPU launch fails.
 */
export async function launchRenderBrowser(chromium, {
  platform = process.platform,
  executablePath = undefined,
  gpu = true,
  log = () => {},
} = {}) {
  const tryGpu = Boolean(gpu && (platform === 'darwin' || platform === 'win32'));
  if (tryGpu) {
    const gpuOpts = buildChromiumLaunchOptions({ platform, executablePath, gpu: true });
    try {
      const browser = await chromium.launch(gpuOpts);
      return {
        browser,
        gpuMode: platform === 'darwin' ? 'metal' : 'd3d11',
        fallbackUsed: false,
      };
    } catch (err) {
      log(`Stage 4 GPU Chromium launch failed (${platform}); falling back to standard headless: ${err?.message?.slice(0, 160) || err}`);
      const swOpts = buildChromiumLaunchOptions({ platform, executablePath, gpu: false });
      const browser = await chromium.launch(swOpts);
      return {
        browser,
        gpuMode: 'software',
        fallbackUsed: true,
      };
    }
  }
  const opts = buildChromiumLaunchOptions({ platform, executablePath, gpu: false });
  const browser = await chromium.launch(opts);
  return {
    browser,
    gpuMode: platform === 'linux' ? 'auto' : 'software',
    fallbackUsed: false,
  };
}

/**
 * Per-frame watchdog guard so a hung Chromium renderer tab or stalled CDP call
 * can never freeze a Stage 4 render slot indefinitely.
 */
export function withFrameTimeout(promise, timeoutMs = DEFAULT_FRAME_TIMEOUT_MS, label = 'Stage 4 frame operation', { signal = null } = {}) {
  if (signal?.aborted) {
    if (promise && typeof promise.catch === 'function') {
      promise.catch(() => {});
    }
    return Promise.reject(new WorkerInterruptedError(`Stage 4 render aborted (${label})`));
  }
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (!hasTimeout && !signal) return promise;
  let timer = null;
  let onAbort = null;
  const guardPromise = new Promise((_, reject) => {
    if (hasTimeout) {
      timer = setTimeout(() => {
        reject(new Error(`Stage 4 render watchdog timeout after ${timeoutMs}ms (${label})`));
      }, timeoutMs);
    }
    if (signal) {
      onAbort = () => {
        reject(new WorkerInterruptedError(`Stage 4 render aborted (${label})`));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  return Promise.race([promise, guardPromise]).finally(() => {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  });
}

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
  videoEncoder = 'libx264',
  vtRateControl = 'qscale',
}) {
  const encArgs = buildH264EncoderArgs({
    encoder: videoEncoder || 'libx264',
    mode: 'final',
    gop: targetFps * 2,
    targetFps,
    threads,
    vtRateControl,
  });
  return [
    '-y',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-framerate', String(targetFps),
    '-i', input,
    '-threads', String(threads),
    '-vf', `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease:in_range=full:out_range=tv:out_color_matrix=bt709:flags=bilinear,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`,
    ...encArgs,
    '-video_track_timescale', '90000',
    '-an',
    videoOnlyPath,
  ];
}

/**
 * Build FFmpeg args for Stage 4 lossless PNG-to-H.264 video encoding (1:1 Cloud V2 parity).
 * Converts sRGB PNG frames cleanly to standard TV-range BT.709 yuv420p for accurate
 * IG/TikTok/YT/iOS playback across macOS, Windows, and Linux FFmpeg builds.
 */
export function buildPngEncodeArgs({
  input = 'pipe:0',
  targetWidth,
  targetHeight,
  targetFps,
  threads,
  videoOnlyPath,
  videoEncoder = 'libx264',
  vtRateControl = 'qscale',
}) {
  const encArgs = buildH264EncoderArgs({
    encoder: videoEncoder || 'libx264',
    mode: 'final',
    gop: targetFps * 2,
    targetFps,
    threads,
    vtRateControl,
  });
  return [
    '-y',
    '-f', 'image2pipe',
    '-vcodec', 'png',
    '-framerate', String(targetFps),
    '-i', input,
    '-threads', String(threads),
    '-vf', `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease:out_range=tv:out_color_matrix=bt709:flags=lanczos,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`,
    ...encArgs,
    '-video_track_timescale', '90000',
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
  videoProxyMap = null,
  proxyRoot = null,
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

  let activeProxyRootReal = null;
  const setProxyRoot = (dir) => {
    if (!dir) {
      activeProxyRootReal = null;
      return;
    }
    try {
      if (existsSync(dir)) {
        activeProxyRootReal = realpathSync(dir);
      }
    } catch {
      activeProxyRootReal = null;
    }
  };
  if (proxyRoot) setProxyRoot(proxyRoot);

  const server = http.createServer((req, res) => {
    const isHead = req.method === 'HEAD';
    const pipeSafe = (stream) => {
      stream.on('error', () => {
        try {
          if (!res.headersSent) {
            res.writeHead(500);
            res.end();
          } else {
            res.destroy();
          }
        } catch {}
      });
      res.on('close', () => { if (!res.writableEnded) { try { stream.destroy(); } catch {} } });
      stream.pipe(res);
    };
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
        if (isHead) { res.end(); return; }
        pipeSafe(createReadStream(vendorRes.filePath));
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
      const origSt = statSync(real);
      if (!origSt.isFile()) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      let servePath = real;
      let st = origSt;
      const ext = path.extname(real).toLowerCase();
      let ct = MIME_TYPES[ext] || 'application/octet-stream';
      const proxyEntry = videoProxyMap instanceof Map ? videoProxyMap.get(real) : null;
      if (proxyEntry?.proxyPath && activeProxyRootReal && existsSync(proxyEntry.proxyPath)) {
        try {
          const lst = lstatSync(proxyEntry.proxyPath);
          if (!lst.isSymbolicLink() && lst.isFile() && lst.size > 0) {
            const proxyReal = realpathSync(proxyEntry.proxyPath);
            if (
              isPathInsideRoot(proxyReal, activeProxyRootReal, platform)
              && !isStyleRefBlockedRequest('', proxyReal, blockedReals, platform)
            ) {
              servePath = proxyReal;
              st = lst;
              ct = proxyEntry.contentType || MIME_TYPES[path.extname(servePath).toLowerCase()] || ct;
            }
          }
        } catch {}
      }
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
        if (isHead) { res.end(); return; }
        pipeSafe(createReadStream(servePath, { start, end }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': ct,
        'Content-Length': String(st.size),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      });
      if (isHead) { res.end(); return; }
      pipeSafe(createReadStream(servePath));
    } catch (err) {
      try {
        if (!res.headersSent) {
          res.writeHead(500);
          res.end(String(err?.message || err));
        } else {
          res.destroy();
        }
      } catch {}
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
    setProxyRoot,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        try { server.closeAllConnections(); } catch {}
      }
    }),
  };
}

function runFfmpegExec(ffmpegPath, args, { cwd, timeoutMs = 300_000, platform = process.platform, captureStdout = false, signal = null } = {}) {
  if (signal?.aborted) {
    return Promise.reject(new WorkerInterruptedError('ffmpeg aborted by worker shutdown'));
  }
  return new Promise((resolve, reject) => {
    const child = spawnTool(ffmpegPath, args, {
      cwd,
      platform,
      polite: true,
      stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'],
    });
    const outChunks = [];
    let stderr = '';
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = signal ? () => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateProcessTree(child, { platform });
      reject(new WorkerInterruptedError('ffmpeg aborted by worker shutdown'));
    } : null;
    if (signal && onAbort) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateProcessTree(child, { platform });
      const timeoutErr = new Error(`ffmpeg timed out after ${timeoutMs}ms`);
      timeoutErr.isFfmpegTimeout = true;
      reject(timeoutErr);
    }, timeoutMs);
    if (captureStdout) {
      child.stdout?.on('data', (d) => outChunks.push(d));
    }
    child.stderr?.on('data', (d) => {
      if (stderr.length < 32_768) stderr += d.toString();
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on('close', (code, closeSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (closeSignal === 'SIGTERM' || closeSignal === 'SIGINT' || closeSignal === 'SIGKILL') {
        reject(new WorkerInterruptedError(`ffmpeg interrupted by ${closeSignal}`));
        return;
      }
      if (code === 0) resolve({ stdout: Buffer.concat(outChunks), stderr });
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-400)}`));
    });
  });
}

async function probeVideoMaxGop(filePath, { ffmpegPath = null, ffprobePath = null, platform = process.platform, signal = null } = {}) {
  const probeBin = ffprobePath || await findFfprobePath({ ffmpegPath, platform });
  if (!probeBin) return null;
  try {
    const res = await runFfmpegExec(
      probeBin,
      ['-v', 'error', '-read_intervals', '%+4', '-select_streams', 'v:0', '-show_entries', 'packet=flags', '-of', 'csv=p=0', filePath],
      { timeoutMs: 15_000, platform, captureStdout: true, signal },
    );
    const lines = res.stdout.toString('utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (lines.length === 0) return null;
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
  } catch (err) {
    if (err instanceof WorkerInterruptedError || signal?.aborted) throw err;
    return null;
  }
}

/**
 * Probe the fastest working hardware H.264 encoder once per worker boot via a fast
 * 2-frame synthetic 256x256 smoke test (<1s, strict 5s timeout — never a 300s hang!).
 * Priority:
 *  - macOS:   h264_videotoolbox (safe GOP >= 15) -> libx264
 *  - Windows: h264_nvenc -> h264_amf -> h264_qsv -> libx264
 *  - Linux:   h264_nvenc -> libx264
 */
export async function probeHardwareVideoEncoder(ffmpegPath, {
  platform = process.platform,
  signal = null,
  forceRefresh = false,
  timeoutMs = DEFAULT_HW_PROBE_TIMEOUT_MS,
  execFn = runFfmpegExec,
  log = () => {},
} = {}) {
  if (!ffmpegPath) {
    return { encoder: 'libx264', hardware: false, cached: false };
  }
  const cacheKey = `${platform}|${ffmpegPath}`;
  if (!forceRefresh && _hwEncoderCache.has(cacheKey)) {
    return { ..._hwEncoderCache.get(cacheKey), cached: true };
  }
  const candidates = getHardwareEncoderCandidates(platform);
  if (candidates.length === 0) {
    const res = { encoder: 'libx264', hardware: false };
    _hwEncoderCache.set(cacheKey, res);
    return { ...res, cached: false };
  }

  let availableEncoders = '';
  try {
    const listRes = await execFn(
      ffmpegPath,
      ['-hide_banner', '-encoders'],
      { timeoutMs: Math.min(timeoutMs, DEFAULT_HW_PROBE_TIMEOUT_MS), platform, captureStdout: true, signal },
    );
    availableEncoders = listRes.stdout.toString('utf8');
  } catch (err) {
    if (err instanceof WorkerInterruptedError || signal?.aborted) throw err;
    log(`Hardware H.264 encoder list probe failed (${path.basename(ffmpegPath)}): ${err?.message?.slice(0, 200) || err}`);
    const res = { encoder: 'libx264', hardware: false };
    _hwEncoderCache.set(cacheKey, res);
    _hwEncoderConfigCache.delete(cacheKey);
    return { ...res, cached: false };
  }

  const missingFromBuild = [];
  for (const cand of candidates) {
    if (signal?.aborted) {
      throw new WorkerInterruptedError('Hardware encoder probe aborted by worker shutdown');
    }
    if (!new RegExp(`\\b${cand}\\b`).test(availableEncoders)) {
      missingFromBuild.push(cand);
      continue;
    }
    // On macOS, some FFmpeg builds (Intel Macs or static builds compiled against older macOS SDKs)
    // reject -q:v on h264_videotoolbox ("qscale not available... Use -b:v bitrate instead").
    // Probe qscale first, then automatically fall back to universal bitrate mode before abandoning HW encode.
    const probeVariants = cand === 'h264_videotoolbox'
      ? [{ vtRateControl: 'qscale' }, { vtRateControl: 'bitrate' }]
      : [{}];
    for (const variant of probeVariants) {
      if (signal?.aborted) {
        throw new WorkerInterruptedError('Hardware encoder probe aborted by worker shutdown');
      }
      try {
        const smokeArgs = [
          '-nostdin', '-hide_banner', '-v', 'error',
          '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.1',
          '-frames:v', '2',
          ...buildH264EncoderArgs({
            encoder: cand,
            mode: 'proxy',
            gop: 15,
            targetFps: 30,
            threads: 2,
            ...(variant.vtRateControl ? { vtRateControl: variant.vtRateControl } : {}),
          }),
          '-f', 'null', '-',
        ];
        await execFn(ffmpegPath, smokeArgs, { timeoutMs, platform, signal });
        const res = { encoder: cand, hardware: true };
        _hwEncoderCache.set(cacheKey, res);
        if (variant.vtRateControl) {
          _hwEncoderConfigCache.set(cacheKey, { vtRateControl: variant.vtRateControl });
        } else {
          _hwEncoderConfigCache.delete(cacheKey);
        }
        const detail = variant.vtRateControl ? `, rateControl=${variant.vtRateControl}` : '';
        log(`Hardware H.264 encoder verified: ${cand} (${platform}${detail})`);
        return { ...res, cached: false };
      } catch (err) {
        if (err instanceof WorkerInterruptedError || signal?.aborted) throw err;
        const label = variant.vtRateControl ? `${cand} (${variant.vtRateControl})` : cand;
        log(`Hardware H.264 encoder probe skipped ${label}: ${err?.message?.slice(0, 240) || err}`);
      }
    }
  }

  if (missingFromBuild.length > 0) {
    log(`Hardware H.264 encoder(s) not compiled into ${path.basename(ffmpegPath)}: ${missingFromBuild.join(', ')}; using libx264`);
  }
  const fallback = { encoder: 'libx264', hardware: false };
  _hwEncoderCache.set(cacheKey, fallback);
  _hwEncoderConfigCache.delete(cacheKey);
  return { ...fallback, cached: false };
}

/**
 * Scan index.html and local workDir scripts/manifests to find video files actually referenced
 * by the composition, so unused fetched B-roll or untouched raw takes are NEVER wastefully transcoded.
 */
export function extractReferencedVideos(workDir, { htmlPath = null, platform = process.platform, maxDepth = 2 } = {}) {
  const workReal = realpathSync(workDir);
  const entryHtml = (htmlPath && existsSync(htmlPath))
    ? htmlPath
    : (existsSync(path.join(workReal, 'index.html')) ? path.join(workReal, 'index.html') : null);
  if (!entryHtml) {
    return { mode: 'all', refs: new Set(), basenames: new Set() };
  }

  const TEXT_EXTS = new Set(['.html', '.htm', '.js', '.mjs', '.json', '.css']);
  const SKIP_DIRS = new Set(['.git', 'node_modules', STYLE_REF_DIR_NAME, '.render_proxies', 'out']);
  // Worker-staged workspace metadata & helper scripts list all staged assets (including unused B-roll/takes)
  // and MUST NOT be treated as composition references.
  const IGNORED_WORK_FILES = new Set([
    'brief.json',
    'template_spec.json',
    'packaging.json',
    'mix_manifest.json',
    'words.json',
    'preview.mjs',
    'fetch_media.mjs',
    'cutout.mjs',
    'generate_image.mjs',
    'render_blender.mjs',
  ]);
  const MAX_SCAN_BYTES = 32 * 1024 * 1024;
  const refs = new Set();
  const basenames = new Set();
  let hasVideoElement = false;
  const caseFold = platform === 'darwin' || platform === 'win32';
  const normKey = (s) => (caseFold ? s.toLowerCase() : s);
  const VIDEO_EXT_GROUP = '(?:mp4|mov|m4v|mkv|webm|avi)';
  const SUBFILE_EXT_GROUP = '(?:js|mjs|css|json|html|htm)';
  const quotedLiteralRe = /"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|`((?:\\.|[^`\\\r\n])*)`/g;
  const videoPathMatchRe = new RegExp(`^([^\\r\\n]+?\\.${VIDEO_EXT_GROUP})(?:[?#][^\\r\\n]*)?$`, 'i');
  const subfilePathMatchRe = new RegExp(`^([^\\r\\n]+?\\.${SUBFILE_EXT_GROUP})(?:[?#][^\\r\\n]*)?$`, 'i');
  const urlVideoRefRe = new RegExp(`\\burl\\(\\s*([^'"\`)\\r\\n]+?\\.${VIDEO_EXT_GROUP})(?:[?#][^\\)\\r\\n]*)?\\s*\\)`, 'gi');
  const unquotedVideoRefRe = new RegExp(`(?:^|[\\s=(,])([./\\p{L}\\p{N}_%:@+\\-\\\\/]+?\\.${VIDEO_EXT_GROUP})(?:[?#][^\\s'"\`)>]*|(?=$|[\\s)'"\`,;>]))`, 'giu');
  const dynamicVideoRe = /<video\b|createElement\s*\(\s*['"]video['"]\s*\)|\bnew\s+Video\b/i;

  const stripCodeComments = (code) => String(code || '').replace(
    /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\r\n]*/g,
    (tok) => ((tok.startsWith('/*') || tok.startsWith('//')) ? ' ' : tok),
  );

  const stripCommentsForFile = (rawText, filePath) => {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.html' || ext === '.htm') {
      return String(rawText || '')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (_m, o, body, c) => `${o}${stripCodeComments(body)}${c}`)
        .replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, o, body, c) => `${o}${stripCodeComments(body)}${c}`);
    }
    if (ext === '.js' || ext === '.mjs' || ext === '.css') {
      return stripCodeComments(rawText);
    }
    return String(rawText || '');
  };

  const recordVideoRef = (raw) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed || /^https?:\/\//i.test(trimmed) || trimmed.includes('${')) return;
    let decoded = trimmed;
    try { decoded = decodeURIComponent(trimmed); } catch {}
    const cleaned = decoded.replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '');
    if (!cleaned) return;
    refs.add(normKey(cleaned));
    basenames.add(normKey(path.posix.basename(cleaned)));
  };

  const resolveSafeLocalTextFile = (rawRel, baseDir) => {
    if (!rawRel) return null;
    const trimmed = rawRel.trim();
    if (!trimmed || /^https?:\/\//i.test(trimmed) || trimmed.includes('${')) return null;
    let decoded = trimmed;
    try { decoded = decodeURIComponent(trimmed); } catch {}
    const cleaned = decoded.replace(/\\/g, '/');
    const candidate = cleaned.startsWith('/')
      ? path.join(workReal, cleaned.replace(/^\/+/, ''))
      : path.resolve(baseDir, cleaned);
    try {
      const lst = lstatSync(candidate);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_SCAN_BYTES) return null;
      const real = realpathSync(candidate);
      if (!isPathInsideRoot(real, workReal, platform)) return null;
      const rel = path.relative(workReal, real).split(path.sep);
      if (rel.some((seg) => seg.startsWith('.') || SKIP_DIRS.has(seg))) return null;
      if (rel.length === 1 && IGNORED_WORK_FILES.has(rel[0].toLowerCase())) return null;
      return real;
    } catch {
      return null;
    }
  };

  const scannedFiles = new Set();
  const scanFile = (filePath, depth) => {
    if (scannedFiles.has(filePath)) return;
    scannedFiles.add(filePath);
    let rawText;
    try { rawText = readFileSync(filePath, 'utf8'); } catch { return; }
    const text = stripCommentsForFile(rawText, filePath);
    if (dynamicVideoRe.test(text)) hasVideoElement = true;
    const linkedFiles = [];
    // 1. Parse quoted string literals sequentially so spaces, apostrophes, parentheses, and Unicode filenames are preserved
    const withoutQuoted = text.replace(quotedLiteralRe, (full, dq, sq, bt) => {
      const inner = (dq ?? sq ?? bt ?? '').trim();
      if (!inner) return full;
      const vm = videoPathMatchRe.exec(inner);
      if (vm) {
        recordVideoRef(vm[1]);
        return ' ';
      }
      if (depth < maxDepth) {
        const sm = subfilePathMatchRe.exec(inner);
        if (sm) linkedFiles.push(sm[1]);
      }
      return full;
    });
    // 2. Parse unquoted CSS url(...) paths
    const withoutUrls = withoutQuoted.replace(urlVideoRefRe, (_full, rawPath) => {
      recordVideoRef(rawPath);
      return ' ';
    });
    // 3. Parse remaining unquoted paths (e.g. unquoted HTML src=assets/clip.mp4)
    unquotedVideoRefRe.lastIndex = 0;
    let m;
    while ((m = unquotedVideoRefRe.exec(withoutUrls)) !== null) {
      recordVideoRef(m[1]);
    }
    if (depth < maxDepth) {
      const baseDir = path.dirname(filePath);
      for (const relSub of linkedFiles) {
        const resolvedSub = resolveSafeLocalTextFile(relSub, baseDir);
        if (resolvedSub) scanFile(resolvedSub, depth + 1);
      }
    }
  };

  // Primary pass: scan ONLY entryHtml and local scripts/styles/manifests actually referenced by it,
  // so unreferenced Director helper scripts or sidecar JSON notes mentioning raw .mov files never pollute proxy refs.
  let entryScanned = false;
  try {
    const entryLst = lstatSync(entryHtml);
    if (!entryLst.isSymbolicLink() && entryLst.isFile() && entryLst.size <= MAX_SCAN_BYTES) {
      const entryReal = realpathSync(entryHtml);
      if (isPathInsideRoot(entryReal, workReal, platform)) {
        entryScanned = true;
        scanFile(entryReal, 0);
      }
    }
  } catch {}

  // Fallback pass: ONLY if entryHtml has dynamic <video> usage with zero literal video filenames found in reachable files,
  // scan remaining non-ignored workspace text files up to maxDepth.
  if (entryScanned && refs.size === 0 && hasVideoElement) {
    const walkText = (dir, depth) => {
      if (depth > maxDepth) return;
      let entries = [];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (!ent?.name || ent.name.startsWith('.')) continue;
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory() && SKIP_DIRS.has(ent.name)) continue;
        if (depth === 0 && IGNORED_WORK_FILES.has(ent.name.toLowerCase())) continue;
        const full = path.join(dir, ent.name);
        let st;
        try { st = statSync(full); } catch { continue; }
        if (st.isDirectory()) {
          walkText(full, depth + 1);
          continue;
        }
        if (!st.isFile() || st.size > MAX_SCAN_BYTES) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (!TEXT_EXTS.has(ext)) continue;
        try {
          const real = realpathSync(full);
          if (isPathInsideRoot(real, workReal, platform)) scanFile(real, depth);
        } catch {}
      }
    };
    walkText(workReal, 0);
  }

  if (refs.size > 0) {
    return { mode: 'referenced', refs, basenames };
  }
  if (!hasVideoElement) {
    return { mode: 'none', refs, basenames };
  }
  return { mode: 'all', refs, basenames };
}

function collectCandidateVideos(workDir, {
  htmlPath = null,
  allowedRoots = null,
  blockedPaths = null,
  platform = process.platform,
  maxDepth = 4,
} = {}) {
  const workReal = realpathSync(workDir);
  const canonicalRoots = [workReal];
  for (const r of (Array.isArray(allowedRoots) ? allowedRoots : [])) {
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

  const refFilter = extractReferencedVideos(workReal, { htmlPath, platform });
  if (refFilter.mode === 'none') {
    return [];
  }
  const caseFold = platform === 'darwin' || platform === 'win32';
  const normKey = (s) => (caseFold ? s.toLowerCase() : s);

  const SKIP_DIRS = new Set(['.git', 'node_modules', STYLE_REF_DIR_NAME, '.render_proxies', 'out']);
  const seenReal = new Map();
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (!ent?.name || ent.name.startsWith('.')) continue;
      if (ent.isDirectory() && SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(workReal, full).split(path.sep).join('/');
      if (isStyleRefBlockedRequest(rel, null, blockedReals, platform)) continue;
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) {
        if (!ent.isSymbolicLink()) walk(full, depth + 1);
        continue;
      }
      if (!st.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!VIDEO_PROXY_EXTENSIONS.includes(ext)) continue;
      if (refFilter.mode === 'referenced') {
        const relKey = normKey(rel);
        const baseKey = normKey(path.posix.basename(rel));
        if (!refFilter.refs.has(relKey) && !refFilter.basenames.has(baseKey)) {
          continue;
        }
      }
      let real;
      try { real = realpathSync(full); } catch { continue; }
      if (!canonicalRoots.some((rootDir) => isPathInsideRoot(real, rootDir, platform))) continue;
      if (isStyleRefBlockedRequest(rel, real, blockedReals, platform)) continue;
      if (!seenReal.has(real)) {
        seenReal.set(real, { real, rel, ext: path.extname(real).toLowerCase() || ext });
      }
    }
  };
  walk(workReal, 0);
  return dedupeProxyVideoCandidates(Array.from(seenReal.values()), { platform });
}

/**
 * When BOTH an original video (e.g. assets/IMG_3345.mov) AND an already-proxy sibling
 * (e.g. assets/IMG_3345_proxy.mp4) appear in the candidate list (same directory + base stem),
 * avoid transcoding BOTH in parallel — keep only the non-empty proxy sibling.
 */
export function dedupeProxyVideoCandidates(candidates, { platform = process.platform } = {}) {
  if (!Array.isArray(candidates) || candidates.length <= 1) return candidates || [];
  const caseFold = platform === 'darwin' || platform === 'win32';
  const norm = (s) => (caseFold ? String(s).toLowerCase() : String(s));

  const parseStem = (relPath) => {
    const posixRel = String(relPath || '').replace(/\\/g, '/');
    const dir = norm(path.posix.dirname(posixRel));
    const base = path.posix.basename(posixRel);
    const ext = path.posix.extname(base);
    const stem = ext ? base.slice(0, base.length - ext.length) : base;
    const pm = /^(.+?)(?:[._-]proxy)$/i.exec(stem);
    if (pm) {
      return { dir, baseStem: norm(pm[1]), isProxy: true };
    }
    return { dir, baseStem: norm(stem), isProxy: false };
  };

  const validProxyKeys = new Set();
  for (const cand of candidates) {
    const info = parseStem(cand?.rel || cand?.real || '');
    if (!info.isProxy) continue;
    let nonEmpty = true;
    if (cand?.real) {
      try {
        nonEmpty = statSync(cand.real).size > 1024;
      } catch {
        nonEmpty = false;
      }
    }
    if (nonEmpty) {
      validProxyKeys.add(`${info.dir}|${info.baseStem}`);
    }
  }
  if (validProxyKeys.size === 0) return candidates;

  return candidates.filter((cand) => {
    const info = parseStem(cand?.rel || cand?.real || '');
    if (!info.isProxy && validProxyKeys.has(`${info.dir}|${info.baseStem}`)) {
      return false;
    }
    return true;
  });
}

/**
 * Transcode heavy, oversized, B-frame, or long-GOP video inputs ACTUALLY referenced from workDir
 * into ephemeral fast-seeking local render proxies (without ever mutating original inputs).
 * Runs with bounded concurrency, strict per-clip & total wall-clock caps, and universal hardware
 * acceleration with automatic instant libx264 fallback.
 */
export async function prepareFastSeekVideoProxies({
  workDir,
  htmlPath = null,
  outDir,
  allowedRoots = null,
  blockedPaths = null,
  ffmpegPath,
  ffprobePath = null,
  targetFps = 30,
  targetCodec = 'h264',
  videoEncoder = null,
  gop = null,
  threads = 2,
  concurrency = DEFAULT_PROXY_CONCURRENCY,
  proxyTimeoutMs = null,
  hwProxyTimeoutMs = null,
  maxTotalProxyMs = null,
  platform = process.platform,
  signal = null,
  onProxyProgress = null,
  log = () => {},
} = {}) {
  let proxyDir = null;
  const proxyMap = new Map();
  if (!workDir || !existsSync(workDir) || !ffmpegPath) {
    return { proxyDir, proxyRoot: null, proxyMap, transcodedCount: 0, skippedCount: 0, candidateVideoCount: 0, neededTranscodeCount: 0, videoEncoder: videoEncoder || 'libx264', hwEncoderFailed: false };
  }
  const resolvedProxyOutDir = outDir ? path.resolve(outDir) : outDir;
  const candidates = collectCandidateVideos(workDir, { htmlPath, allowedRoots, blockedPaths, platform });
  const candidateVideoCount = candidates.length;
  if (candidateVideoCount === 0) {
    return { proxyDir, proxyRoot: null, proxyMap, transcodedCount: 0, skippedCount: 0, candidateVideoCount: 0, neededTranscodeCount: 0, videoEncoder: videoEncoder || 'libx264', hwEncoderFailed: false };
  }

  let transcodedCount = 0;
  let skippedCount = 0;
  const toTranscode = [];
  for (const cand of candidates) {
    if (signal?.aborted) {
      throw new WorkerInterruptedError('Fast-seek proxy preparation aborted by worker shutdown');
    }
    let probe;
    try {
      probe = await probeMedia(cand.real, { ffmpegPath, ffprobePath, platform, signal });
      if (probe.hasVideo && !hasAlphaPixelFormat(probe.pixFmt, { alphaMode: probe.alphaMode })) {
        probe.gopFrames = await probeVideoMaxGop(cand.real, { ffmpegPath, ffprobePath, platform, signal });
      }
    } catch (err) {
      if (err instanceof WorkerInterruptedError || signal?.aborted) throw err;
      skippedCount += 1;
      continue;
    }
    const decision = shouldTranscodeForFastSeek(probe, {
      ext: cand.ext,
      targetCodec,
      targetFps,
    });
    if (!decision.needed) {
      log(`Skipping fast-seek proxy for ${cand.rel} (reason=${decision.reason}, gop=${probe.gopFrames ?? 'n/a'}, bf=${probe.hasBFrames ?? 'n/a'}).`);
      skippedCount += 1;
      continue;
    }
    toTranscode.push({ cand, probe, decision });
  }

  if (toTranscode.length === 0) {
    return { proxyDir, proxyRoot: null, proxyMap, transcodedCount: 0, skippedCount, candidateVideoCount, neededTranscodeCount: 0, videoEncoder: videoEncoder || 'libx264', hwEncoderFailed: false };
  }
  // Proxy shortest clips first (short B-roll <=45s completes in ~1-4s each before long raw takes run).
  const orderedToTranscode = sortProxyCandidatesShortestFirst(toTranscode);
  toTranscode.length = 0;
  toTranscode.push(...orderedToTranscode);

  let activeHwEncoder = 'libx264';
  const KNOWN_HW_ENCODERS = new Set(['h264_videotoolbox', 'h264_nvenc', 'h264_amf', 'h264_qsv']);
  if (targetCodec === 'h264') {
    if (videoEncoder) {
      activeHwEncoder = KNOWN_HW_ENCODERS.has(videoEncoder) ? videoEncoder : 'libx264';
    } else {
      const probed = await probeHardwareVideoEncoder(ffmpegPath, { platform, signal, log });
      activeHwEncoder = probed.encoder;
    }
  }
  const activeVtRateControl = getCachedHardwareEncoderConfig(ffmpegPath, platform).vtRateControl || 'qscale';
  let hwEncoderFailed = false;

  mkdirSync(resolvedProxyOutDir, { recursive: true });
  proxyDir = mkdtempSync(path.join(resolvedProxyOutDir, '.render_proxies-'));
  const outExt = targetCodec === 'vp8' ? '.webm' : '.mp4';
  const contentType = targetCodec === 'vp8' ? 'video/webm' : 'video/mp4';
  const effConcurrency = Math.max(1, Math.min(Math.round(Number(concurrency) || DEFAULT_PROXY_CONCURRENCY), toTranscode.length));
  const perJobThreads = Math.max(1, Math.floor((Number(threads) || 2) / effConcurrency));
  const explicitSwTimeoutMs = proxyTimeoutMs != null ? Math.max(1_000, Number(proxyTimeoutMs) || DEFAULT_PROXY_TIMEOUT_MS) : null;
  const explicitHwTimeoutMs = hwProxyTimeoutMs != null ? Math.max(1_000, Number(hwProxyTimeoutMs) || DEFAULT_HW_PROXY_TIMEOUT_MS) : null;
  const usesHwPath = targetCodec === 'h264' && activeHwEncoder !== 'libx264';
  const maxClipSwTimeoutMs = toTranscode.reduce(
    (acc, item) => Math.max(acc, explicitSwTimeoutMs ?? computeProxyTimeoutMs(item.probe?.durationS)),
    explicitSwTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS,
  );
  const totalBudgetMs = computeProxyTotalBudgetMs(
    toTranscode.map((item) => item.probe?.durationS),
    { usesHwPath, proxyTimeoutMs, hwProxyTimeoutMs, maxTotalProxyMs },
  );
  const prepDeadline = Date.now() + (maxTotalProxyMs != null ? totalBudgetMs : Math.max(maxClipSwTimeoutMs, totalBudgetMs));

  const emitProgress = (completed, rel = null) => {
    if (typeof onProxyProgress === 'function') {
      try {
        onProxyProgress({ completed, total: toTranscode.length, rel, transcodedCount, skippedCount });
      } catch {}
    }
  };
  emitProgress(0, null);

  let nextIdx = 0;
  let completedCount = 0;
  let abortErr = null;

  const worker = async () => {
    while (true) {
      if (abortErr) return;
      if (signal?.aborted) {
        abortErr = new WorkerInterruptedError('Fast-seek proxy preparation aborted by worker shutdown');
        return;
      }
      const idx = nextIdx;
      if (idx >= toTranscode.length) return;
      nextIdx += 1;

      const { cand, probe, decision } = toTranscode[idx];
      const remainingClipsCount = toTranscode.length - idx;
      const remainingBudgetMs = prepDeadline - Date.now();
      if (remainingBudgetMs <= 1_000) {
        log(`Fast-seek proxy total budget reached; using original for ${cand.rel}`);
        skippedCount += 1;
        completedCount += 1;
        emitProgress(completedCount, cand.rel);
        continue;
      }

      const key = createHash('sha256').update(cand.real).digest('hex').slice(0, 16);
      const nonce = randomBytes(4).toString('hex');
      const proxyPath = path.join(proxyDir, `proxy_${key}${outExt}`);
      const tmpPath = path.join(proxyDir, `proxy_${key}.${nonce}.tmp`);
      const t0 = Date.now();
      const effectiveGop = Number.isFinite(Number(gop)) && Number(gop) > 0
        ? Math.round(Number(gop))
        : computeFastSeekProxyGop(probe?.durationS);

      try {
        let encoded = false;
        let usedEncoder = targetCodec === 'vp8' ? 'libvpx' : 'libx264';

        const clipSwTimeoutMs = explicitSwTimeoutMs ?? computeProxyTimeoutMs(probe?.durationS);
        const clipHwTimeoutMs = explicitHwTimeoutMs ?? computeProxyTimeoutMs(probe?.durationS, { hardware: true });

        const skipVtForAllIntra = (effectiveGop === 1 && activeHwEncoder === 'h264_videotoolbox');
        const clipUsesHw = targetCodec === 'h264' && !hwEncoderFailed && activeHwEncoder !== 'libx264' && !skipVtForAllIntra;
        const clipCap = computePerClipProxyCapMs({
          remainingBudgetMs,
          remainingClipsCount,
          clipHwTimeoutMs,
          clipSwTimeoutMs,
          usesHwPath: clipUsesHw,
        });
        const clipDeadline = Math.min(prepDeadline, Date.now() + clipCap.combinedCapMs);

        if (clipUsesHw) {
          const hwCapMs = Math.min(clipCap.hwCapMs, Math.max(1_000, clipDeadline - Date.now()));
          try {
            const hwArgs = buildFastSeekProxyArgs({
              inputPath: cand.real,
              outputPath: tmpPath,
              targetCodec,
              videoEncoder: activeHwEncoder,
              vtRateControl: activeVtRateControl,
              gop: effectiveGop,
              targetFps,
              sourceFps: probe.fps,
              probe,
              threads: perJobThreads,
            });
            await runFfmpegExec(ffmpegPath, hwArgs, { cwd: proxyDir, platform, signal, timeoutMs: hwCapMs });
            encoded = true;
            usedEncoder = activeHwEncoder;
          } catch (hwErr) {
            if (hwErr instanceof WorkerInterruptedError || signal?.aborted) throw hwErr;
            const isHwTimeout = Boolean(hwErr?.isFfmpegTimeout) || /ffmpeg timed out after \d+ms/i.test(String(hwErr?.message || ''));
            if (!isHwTimeout) {
              hwEncoderFailed = true;
              downgradeHardwareEncoderCache(ffmpegPath, platform);
            }
            try { rmSync(tmpPath, { force: true }); } catch {}
            log(`Fast-seek proxy ${activeHwEncoder} fallback to libx264 for ${cand.rel}: ${hwErr?.message?.slice(0, 120) || hwErr}`);
          }
        }

        if (!encoded) {
          const swRemainingMs = clipDeadline - Date.now();
          if (swRemainingMs <= 1_000) {
            log(`Fast-seek proxy budget exhausted before libx264 fallback; using original for ${cand.rel}`);
            skippedCount += 1;
            continue;
          }
          const swCapMs = Math.min(clipSwTimeoutMs, swRemainingMs);
          const swArgs = buildFastSeekProxyArgs({
            inputPath: cand.real,
            outputPath: tmpPath,
            targetCodec,
            videoEncoder: 'libx264',
            gop: effectiveGop,
            targetFps,
            sourceFps: probe.fps,
            probe,
            threads: perJobThreads,
          });
          await runFfmpegExec(ffmpegPath, swArgs, { cwd: proxyDir, platform, signal, timeoutMs: swCapMs });
        }

        if (existsSync(tmpPath) && statSync(tmpPath).size > 1024) {
          renameSync(tmpPath, proxyPath);
          proxyMap.set(cand.real, { proxyPath, contentType });
          transcodedCount += 1;
          log(`Prepared fast-seek ${targetCodec.toUpperCase()} proxy (${usedEncoder}) for ${cand.rel} (reason=${decision.reason}, ${Date.now() - t0}ms).`);
        } else {
          try { rmSync(tmpPath, { force: true }); } catch {}
          skippedCount += 1;
        }
      } catch (err) {
        try { rmSync(tmpPath, { force: true }); } catch {}
        if (err instanceof WorkerInterruptedError || signal?.aborted) {
          abortErr = err instanceof WorkerInterruptedError
            ? err
            : new WorkerInterruptedError('Fast-seek proxy preparation aborted by worker shutdown');
          return;
        }
        log(`Fast-seek proxy skipped for ${cand.rel} (using original): ${err?.message?.slice(0, 160) || err}`);
        skippedCount += 1;
      } finally {
        completedCount += 1;
        emitProgress(completedCount, cand.rel);
      }
    }
  };

  await Promise.all(Array.from({ length: effConcurrency }, () => worker()));
  if (abortErr) {
    try { rmSync(proxyDir, { recursive: true, force: true }); } catch {}
    throw abortErr;
  }

  const proxyRoot = proxyDir && existsSync(proxyDir) ? realpathSync(proxyDir) : null;
  return {
    proxyDir,
    proxyRoot,
    proxyMap,
    transcodedCount,
    skippedCount,
    candidateVideoCount,
    neededTranscodeCount: toTranscode.length,
    videoEncoder: hwEncoderFailed ? 'libx264' : activeHwEncoder,
    hwEncoderFailed,
  };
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
export async function seekPageToTime(page, timeSec, {
  videoSeekTimeoutMs = DEFAULT_VIDEO_SEEK_TIMEOUT_MS,
  maxConsecutiveTimeouts = MAX_CONSECUTIVE_VIDEO_SEEK_TIMEOUTS,
} = {}) {
  const safeTimeoutMs = Math.max(20, Math.round(Number(videoSeekTimeoutMs) || DEFAULT_VIDEO_SEEK_TIMEOUT_MS));
  const safeMaxTimeouts = Math.max(1, Math.round(Number(maxConsecutiveTimeouts) || MAX_CONSECUTIVE_VIDEO_SEEK_TIMEOUTS));
  await page.evaluate(async ({ t, timeoutMs, maxTimeouts }) => {
    window.__panfluenceCurrentTime = t;
    const stalledVideos = window.__panfluenceStalledVideos || (window.__panfluenceStalledVideos = new WeakSet());
    const timeoutCounts = window.__panfluenceVideoTimeoutCounts || (window.__panfluenceVideoTimeoutCounts = new WeakMap());

    const videos = Array.from(document.querySelectorAll('video'));
    const prevTimes = videos.map((v) => v.currentTime || 0);
    let handledVideo = false;
    let hasCustomSeek = false;
    if (typeof window.__panfluenceSeek === 'function') {
      hasCustomSeek = true;
      const r = await window.__panfluenceSeek(t);
      if (r === 'video-handled') handledVideo = true;
    } else if (typeof window.renderAt === 'function') {
      hasCustomSeek = true;
      const r = await window.renderAt(t);
      if (r === 'video-handled') handledVideo = true;
    } else if (window.__hf && typeof window.__hf.seek === 'function') {
      hasCustomSeek = true;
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

    const hasCanvas = document.querySelector('canvas') !== null;
    const isElementHidden = (v) => {
      try {
        const cs = window.getComputedStyle(v);
        const rect = v.getBoundingClientRect();
        return cs.display === 'none'
          || cs.visibility === 'hidden'
          || cs.visibility === 'collapse'
          || Number(cs.opacity) <= 0.001
          || rect.width <= 0
          || rect.height <= 0;
      } catch {
        return false;
      }
    };

    const waitVideoReady = (v, setTarget = null) => new Promise((resolve) => {
      if (setTarget !== null && Math.abs((v.currentTime || 0) - setTarget) <= 0.015 && !v.seeking) {
        timeoutCounts.set(v, 0);
        return resolve();
      }
      if (setTarget === null && !v.seeking && v.readyState >= 2) {
        timeoutCounts.set(v, 0);
        return resolve();
      }
      let done = false;
      let timer = null;
      let vfcFallback = null;
      let vfcRegistered = false;
      let vfcFired = false;
      let vfcHandle = null;
      let seekedReady = false;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (vfcFallback) {
          clearTimeout(vfcFallback);
          vfcFallback = null;
        }
        if (vfcHandle !== null && typeof v.cancelVideoFrameCallback === 'function') {
          try { v.cancelVideoFrameCallback(vfcHandle); } catch {}
          vfcHandle = null;
        }
        try { v.removeEventListener('seeked', onSeeked); } catch {}
        try { v.removeEventListener('error', onReady); } catch {}
        try { v.removeEventListener('loadeddata', onReady); } catch {}
        try { v.removeEventListener('canplay', onReady); } catch {}
      };
      const finish = (timedOut) => {
        if (!done) {
          done = true;
          cleanup();
          if (timedOut) {
            const count = (timeoutCounts.get(v) || 0) + 1;
            timeoutCounts.set(v, count);
            const canQuarantine = Boolean(v.error || v.networkState === 3 || v.readyState < 2 || isElementHidden(v));
            if (count >= maxTimeouts && canQuarantine) {
              stalledVideos.add(v);
            }
          } else {
            timeoutCounts.set(v, 0);
          }
          resolve();
        }
      };
      const onReady = () => finish(false);
      const onSeeked = () => {
        if (v.readyState >= 2) {
          seekedReady = true;
          if (!vfcRegistered || vfcFired) {
            finish(false);
            return;
          }
          // rVFC was registered before currentTime was set; give compositor up to 40ms to present if not already fired
          vfcFallback = setTimeout(() => finish(false), 40);
        } else {
          v.addEventListener('loadeddata', onReady, { once: true });
          v.addEventListener('canplay', onReady, { once: true });
        }
      };
      v.addEventListener('seeked', onSeeked, { once: true });
      v.addEventListener('error', onReady, { once: true });
      timer = setTimeout(() => finish(true), timeoutMs);
      // Register requestVideoFrameCallback BEFORE assigning currentTime so Chromium fires it when the seeked
      // frame commits (registering after `seeked` misses the already-presented frame and stalls 80ms per frame).
      if (typeof v.requestVideoFrameCallback === 'function') {
        const registerRvfc = (allowRetry) => {
          vfcHandle = v.requestVideoFrameCallback((_now, metadata) => {
            vfcHandle = null;
            if (allowRetry && v.seeking && setTarget !== null
              && metadata && Number.isFinite(metadata.mediaTime)
              && Math.abs(metadata.mediaTime - setTarget) > 0.08) {
              try {
                registerRvfc(false);
                return;
              } catch {}
            }
            vfcFired = true;
            if (seekedReady) finish(false);
          });
        };
        try {
          vfcRegistered = true;
          registerRvfc(true);
        } catch {
          vfcRegistered = false;
        }
      }
      if (setTarget !== null) {
        try {
          v.currentTime = setTarget;
        } catch {
          finish(true);
        }
      } else if (!v.seeking) {
        onSeeked();
      }
    });

    if (videos.length > 0) {
      await Promise.all(videos.map((v, vi) => (async () => {
        try {
          if (stalledVideos.has(v)) return;
          if (v.error || v.readyState < 1 || v.networkState === 3 || (!v.currentSrc && !v.src)) return;
          v.pause();
          const hidden = isElementHidden(v);
          const customMutated = handledVideo || v.seeking || Math.abs((v.currentTime || 0) - prevTimes[vi]) > 1e-4;
          if (customMutated) {
            if (!v.seeking) {
              timeoutCounts.set(v, 0);
              return;
            }
            if (!hasCanvas && hidden) return;
            await waitVideoReady(v, null);
            return;
          }
          if (!hasCanvas) {
            if (hidden) return;
          } else {
            const dsStart = v.dataset.start !== undefined && v.dataset.start !== '' ? Number(v.dataset.start) : null;
            const dsEnd = v.dataset.end !== undefined && v.dataset.end !== '' ? Number(v.dataset.end) : null;
            if ((dsStart !== null && Number.isFinite(dsStart) && t < dsStart - 0.05)
              || (dsEnd !== null && Number.isFinite(dsEnd) && t > dsEnd + 0.05)) {
              return;
            }
            // Hidden <video> stuck below HAVE_CURRENT_DATA cannot be drawn to canvas and only causes timeouts
            if (hidden && v.readyState < 2) return;
            // When the composition provides a deterministic seek hook (__panfluenceSeek/renderAt/__hf.seek)
            // and did NOT touch a hidden <video> (and it has no data-start/end/canvasSource opt-in), skip it
            // so inactive multi-scene videos are never force-decoded just because an unrelated <canvas> exists.
            if (hidden && hasCustomSeek
              && dsStart === null && dsEnd === null
              && v.dataset.canvasSource === undefined) {
              return;
            }
          }
          const start = Number(v.dataset.start || 0);
          const trim = Number(v.dataset.trimStart || 0);
          const rate = Number(v.dataset.rate || 1) || 1;
          const rawTarget = Math.max(0, trim + Math.max(0, t - start) * rate);
          const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : rawTarget;
          const target = Math.min(Math.max(0, dur - 0.01), rawTarget);
          if (Math.abs((v.currentTime || 0) - target) <= 0.015 && !v.seeking) {
            timeoutCounts.set(v, 0);
            return;
          }
          await waitVideoReady(v, target);
        } catch {}
      })()));
    }

    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, { t: timeSec, timeoutMs: safeTimeoutMs, maxTimeouts: safeMaxTimeouts });
}

/**
 * Pro Audio Mix:
 *  - Voice track (48kHz)
 *  - Ducked background music (looped/trimmed to durationS, smooth fade in/out, sidechaincompress keyed on voice)
 *  - Timestamped SFX hits (adelay + gain)
 *  - EBU R128 loudness normalized (-14 LUFS, -1.5 dBFS true peak, 48kHz stereo WAV)
 */
function isRegularNonSymlinkInWorkDir(workDir, relFile, blockedReals = [], platform = process.platform) {
  if (typeof relFile !== 'string' || !relFile.trim()) return null;
  if (isStyleRefBlockedRequest(relFile, null, blockedReals, platform)) return null;
  let logical;
  try {
    logical = safeJobPath(workDir, relFile);
  } catch {
    return null;
  }
  if (!existsSync(logical)) return null;
  let workReal;
  try {
    workReal = realpathSync(workDir);
  } catch {
    return null;
  }
  const relNorm = relFile.replace(/\\/g, '/');
  const parts = relNorm.split('/').filter(Boolean);
  let cursor = path.resolve(workDir);
  for (const seg of parts) {
    cursor = path.join(cursor, seg);
    let lst;
    try {
      lst = lstatSync(cursor);
    } catch {
      return null;
    }
    if (lst.isSymbolicLink()) return null;
  }
  let targetLstat;
  try {
    targetLstat = lstatSync(logical);
  } catch {
    return null;
  }
  if (targetLstat.isSymbolicLink() || !targetLstat.isFile()) return null;
  let real;
  try {
    real = realpathSync(logical);
  } catch {
    return null;
  }
  if (!isPathInsideRoot(real, workReal, platform)) return null;
  if (isStyleRefBlockedRequest(relFile, real, blockedReals, platform)) return null;
  return real;
}

function isConfinedAudioInAllowedRoots(workDir, relFile, allowedRoots = [], blockedReals = [], platform = process.platform) {
  if (typeof relFile !== 'string' || !relFile.trim()) return null;
  if (isStyleRefBlockedRequest(relFile, null, blockedReals, platform)) return null;
  let logical;
  try {
    logical = safeJobPath(workDir, relFile);
  } catch {
    return null;
  }
  if (!existsSync(logical)) return null;
  let real;
  try {
    real = realpathSync(logical);
  } catch {
    return null;
  }
  let st;
  try {
    st = statSync(real);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  if (!allowedRoots.some((rootDir) => isPathInsideRoot(real, rootDir, platform))) return null;
  if (isStyleRefBlockedRequest(relFile, real, blockedReals, platform)) return null;
  return real;
}

/**
 * Resolve optional edited voice_path or voice_segments from mixManifest.
 * Allows files inside workDir and symlinks into inputsDir (e.g. staged assets/voice.wav),
 * while strictly blocking '..', external escapes, and _style_ref/ style references.
 */
export function resolveEditedVoiceFromMixManifest(mixManifest, {
  workDir = null,
  inputsDir = null,
  allowedRoots = null,
  blockedPaths = null,
  platform = process.platform,
} = {}) {
  if (!mixManifest || typeof mixManifest !== 'object') {
    return { voicePath: null, voiceSegments: [], segmentsDurationS: 0 };
  }
  const blockedReals = [];
  if (workDir) {
    const srDir = path.join(workDir, STYLE_REF_DIR_NAME);
    if (existsSync(srDir)) {
      try { blockedReals.push(realpathSync(srDir)); } catch {}
    }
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

  const effectiveAllowedRoots = [];
  if (workDir) {
    try {
      effectiveAllowedRoots.push(realpathSync(workDir));
    } catch {
      effectiveAllowedRoots.push(path.resolve(workDir));
    }
    const candidateInputs = inputsDir || path.join(path.dirname(path.resolve(workDir)), 'inputs');
    if (candidateInputs && existsSync(candidateInputs)) {
      try {
        const cr = realpathSync(candidateInputs);
        if (!effectiveAllowedRoots.includes(cr)) effectiveAllowedRoots.push(cr);
      } catch {}
    }
  }
  for (const ar of (Array.isArray(allowedRoots) ? allowedRoots : [])) {
    if (!ar) continue;
    try {
      if (existsSync(ar)) {
        const cr = realpathSync(ar);
        if (!effectiveAllowedRoots.includes(cr)) effectiveAllowedRoots.push(cr);
      }
    } catch {}
  }

  let resolvedVoice = null;
  const rawRel = typeof mixManifest.voice_path === 'string' ? mixManifest.voice_path.trim() : '';
  const rawAbs = typeof mixManifest.voice_resolved_path === 'string' ? mixManifest.voice_resolved_path.trim() : '';

  if (workDir) {
    if (rawRel) {
      resolvedVoice = isConfinedAudioInAllowedRoots(workDir, rawRel, effectiveAllowedRoots, blockedReals, platform);
    } else if (rawAbs) {
      const hasControlChars = /[\x00-\x1f\x7f]/.test(rawAbs);
      const isWinPlatform = platform === 'win32';
      const isStrictAbs = isWinPlatform
        ? /^[a-zA-Z]:[\\/]/.test(rawAbs)
        : rawAbs.startsWith('/');
      const hasParentSeg = rawAbs.replace(/\\/g, '/').split('/').some((seg) => seg === '..');
      if (!hasControlChars && isStrictAbs && !hasParentSeg && existsSync(rawAbs)) {
        try {
          const realAbs = realpathSync(rawAbs);
          const st = statSync(realAbs);
          if (
            st.isFile()
            && effectiveAllowedRoots.some((rootDir) => isPathInsideRoot(realAbs, rootDir, platform))
            && !isStyleRefBlockedRequest(rawAbs, realAbs, blockedReals, platform)
          ) {
            resolvedVoice = realAbs;
          }
        } catch {
          resolvedVoice = null;
        }
      }
    }
  }

  const voiceSegments = [];
  if (!resolvedVoice && Array.isArray(mixManifest.voice_segments) && mixManifest.voice_segments.length > 0) {
    for (const seg of mixManifest.voice_segments.slice(0, 1024)) {
      if (!seg || typeof seg !== 'object') continue;
      if (typeof seg.start === 'boolean' || typeof seg.end === 'boolean') continue;
      const s = Number(seg.start);
      const e = Number(seg.end);
      if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s + 0.02 || e > 3601) continue;
      voiceSegments.push({
        start: Math.round(s * 1000) / 1000,
        end: Math.round(e * 1000) / 1000,
      });
    }
  }
  const segmentsDurationS = voiceSegments.length > 0
    ? Math.round(voiceSegments.reduce((acc, seg) => acc + (seg.end - seg.start), 0) * 1000) / 1000
    : 0;

  return {
    voicePath: resolvedVoice,
    voiceSegments,
    segmentsDurationS,
  };
}

export async function mixMasterAudio({
  voicePath = null,
  mixManifest = null,
  workDir = null,
  inputsDir = null,
  blockedPaths = null,
  durationS = 5.0,
  outPath,
  ffmpegPath,
  ffmpegThreads = computeFfmpegThreads(),
  platform = process.platform,
  signal = null,
} = {}) {
  mkdirSync(path.dirname(outPath), { recursive: true });
  const safeDur = Math.max(1.0, Number(durationS) || 5.0);
  const threads = String(Math.max(1, Number(ffmpegThreads) || 2));
  const editedVoice = resolveEditedVoiceFromMixManifest(mixManifest, { workDir, inputsDir, blockedPaths, platform });
  const effectiveVoicePath = editedVoice.voicePath || voicePath;
  const activeVoiceSegments = (!editedVoice.voicePath && editedVoice.voiceSegments.length > 0)
    ? editedVoice.voiceSegments
    : null;
  const hasVoice = Boolean(effectiveVoicePath && existsSync(effectiveVoicePath));
  const musicSpec = mixManifest?.music?.resolvedPath && existsSync(mixManifest.music.resolvedPath)
    ? mixManifest.music
    : null;
  const sfxList = Array.isArray(mixManifest?.sfx)
    ? mixManifest.sfx.filter((s) => s?.resolvedPath && existsSync(s.resolvedPath))
    : [];
  const manifestSfxCueCount = sfxList.length > 0
    ? sfxList.length
    : (Array.isArray(mixManifest?.sfx)
      ? mixManifest.sfx.filter((s) => s && typeof s === 'object' && typeof s.file === 'string' && s.file.trim()).length
      : 0);
  const hasFallbackMixSources = Boolean(hasVoice || musicSpec || sfxList.length > 0);

  // Shared 2-pass linear EBU R128 mastering helper (-14 LUFS, -1.5 dBTP ceiling, level=disabled so alimiter never boosts gain).
  const applyTwoPassLoudnormMaster = async (inputAudioPath, { rejectIfSilentOrUnreadable = false, minDurationS = 0 } = {}) => {
    let linearNormFilter = 'loudnorm=I=-14:TP=-1.5:LRA=11';
    let pass1Failed = false;
    let isSilent = false;
    let measuredDurS = null;
    try {
      const p1 = await runFfmpegExec(
        ffmpegPath,
        [
          '-nostats', '-hide_banner',
          '-i', inputAudioPath,
          '-af', `atrim=0:${safeDur.toFixed(3)},asetpts=PTS-STARTPTS,loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json`,
          '-f', 'null', '-',
        ],
        { cwd: path.dirname(outPath), platform, signal, timeoutMs: 120_000 },
      );
      const stderrText = String(p1.stderr || '');
      const durMatch = stderrText.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
      if (durMatch) {
        const parsedDur = Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
        if (Number.isFinite(parsedDur) && parsedDur >= 0) measuredDurS = parsedDur;
      }
      const m = stderrText.match(/\{[^{}]*"input_i"[^{}]*\}/);
      if (m) {
        const stats = JSON.parse(m[0]);
        const mi = Number(stats.input_i);
        const mtp = Number(stats.input_tp);
        const mlra = Number(stats.input_lra);
        const mth = Number(stats.input_thresh);
        const off = Number(stats.target_offset);
        if (!Number.isFinite(mi) || mi <= -65) {
          isSilent = true;
        } else if (
          [mi, mtp, mlra, mth, off].every((n) => Number.isFinite(n))
          && mi <= 0
          && mth >= -99 && mth <= 0
          && mlra >= 0 && mlra <= 99
          && mtp >= -99 && mtp <= 99
          && off >= -99 && off <= 99
        ) {
          linearNormFilter = `loudnorm=I=-14:TP=-1.5:LRA=11:linear=true:measured_I=${mi}:measured_TP=${mtp}:measured_LRA=${mlra}:measured_thresh=${mth}:offset=${off}`;
        }
      } else {
        pass1Failed = true;
      }
    } catch (err) {
      if (signal?.aborted || err?.isRemoteJobAbort || err?.name === 'WorkerInterruptedError' || err?.interrupted) {
        throw err;
      }
      pass1Failed = true;
    }

    if (rejectIfSilentOrUnreadable) {
      if (pass1Failed) return { ok: false, reason: 'unreadable' };
      if (isSilent) return { ok: false, reason: 'silent' };
      if (minDurationS > 0 && measuredDurS !== null && measuredDurS < minDurationS) {
        return { ok: false, reason: 'truncated', measuredDurS };
      }
    }

    // Pass 2: apply linear loudnorm + true-peak-safe limiter (limit=0.84 ~ -1.51 dBFS, level=disabled prevents auto makeup boost)
    await runFfmpegExec(
      ffmpegPath,
      [
        '-y',
        '-i', inputAudioPath,
        '-af', `aformat=sample_rates=48000:channel_layouts=stereo,${linearNormFilter},aresample=48000,alimiter=limit=0.84:level=disabled,apad=whole_dur=${safeDur.toFixed(3)},atrim=0:${safeDur.toFixed(3)},asetpts=PTS-STARTPTS`,
        '-threads', threads,
        '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le',
        outPath,
      ],
      { cwd: path.dirname(outPath), platform, signal },
    );
    return { ok: true, measuredDurS };
  };

  // Cloud V2 Parity (P1-1): confined Director master audio passthrough (art/audio.wav or mixManifest.master_audio_path)
  if (workDir && mixManifest?.use_master_audio !== false && mixManifest?.master_audio_path !== false && mixManifest?.master_audio_path !== null) {
    const blockedReals = [];
    const srDir = path.join(workDir, STYLE_REF_DIR_NAME);
    if (existsSync(srDir)) {
      try { blockedReals.push(realpathSync(srDir)); } catch {}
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
    const rawMasterPathStr = (typeof mixManifest?.master_audio_path === 'string' && mixManifest.master_audio_path.trim())
      ? mixManifest.master_audio_path.trim()
      : null;
    const explicitMasterRel = (rawMasterPathStr && mixManifest?.master_audio_explicit !== false)
      ? rawMasterPathStr
      : null;
    const masterRel = rawMasterPathStr || 'art/audio.wav';
    const masterAudioResolved = isRegularNonSymlinkInWorkDir(workDir, masterRel, blockedReals, platform);
    if (masterAudioResolved) {
      let masterStat = null;
      try { masterStat = statSync(masterAudioResolved); } catch {}
      if (masterStat && masterStat.size > 44) {
        // Reject silent, unreadable, or severely truncated/stale implicit art/audio.wav when mix_manifest.json sources exist.
        const minMasterDurS = (!explicitMasterRel && hasFallbackMixSources && safeDur >= 3.0)
          ? safeDur * 0.5
          : (hasFallbackMixSources ? 0.2 : 0);
        const mastered = await applyTwoPassLoudnormMaster(masterAudioResolved, {
          rejectIfSilentOrUnreadable: hasFallbackMixSources,
          minDurationS: minMasterDurS,
        });
        if (mastered.ok) {
          return {
            audioPath: outPath,
            hasVoice: true,
            usedMasterAudio: true,
            usedEditedVoice: false,
            voicePath: null,
            hasMusic: true,
            musicFile: masterRel,
            sfxCount: manifestSfxCueCount,
          };
        }
      }
    }
  }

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
      { cwd: path.dirname(outPath), platform, signal },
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
    inputs.push('-i', effectiveVoicePath);
    idx += 1;
    const voiceCleanChain = 'highpass=f=75';
    if (activeVoiceSegments && activeVoiceSegments.length === 1) {
      const seg = activeVoiceSegments[0];
      filters.push(
        `[${voiceIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=start=${seg.start.toFixed(3)}:end=${seg.end.toFixed(3)},asetpts=PTS-STARTPTS,${voiceCleanChain},apad=whole_dur=${safeDur.toFixed(3)},atrim=0:${safeDur.toFixed(3)},asetpts=PTS-STARTPTS[v_raw]`,
      );
    } else if (activeVoiceSegments && activeVoiceSegments.length > 1) {
      const splitLabels = activeVoiceSegments.map((_, k) => `[vs_${k}]`).join('');
      filters.push(`[${voiceIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo,asplit=${activeVoiceSegments.length}${splitLabels}`);
      for (let k = 0; k < activeVoiceSegments.length; k += 1) {
        const seg = activeVoiceSegments[k];
        filters.push(
          `[vs_${k}]atrim=start=${seg.start.toFixed(3)}:end=${seg.end.toFixed(3)},asetpts=PTS-STARTPTS[vc_${k}]`,
        );
      }
      // 25ms triangular acrossfade between adjacent voice segments eliminates jump-cut clicks/pops
      let prevLbl = '[vc_0]';
      let prevDur = Math.max(0.02, activeVoiceSegments[0].end - activeVoiceSegments[0].start);
      for (let k = 1; k < activeVoiceSegments.length; k += 1) {
        const curDur = Math.max(0.02, activeVoiceSegments[k].end - activeVoiceSegments[k].start);
        const fadeD = Math.min(0.025, prevDur * 0.3, curDur * 0.3);
        const nextLbl = k === activeVoiceSegments.length - 1 ? '[vc_joined]' : `[vxf_${k}]`;
        if (fadeD >= 0.005) {
          filters.push(`${prevLbl}[vc_${k}]acrossfade=d=${fadeD.toFixed(4)}:c1=tri:c2=tri${nextLbl}`);
          prevDur = Math.max(0.02, prevDur + curDur - fadeD);
        } else {
          filters.push(`${prevLbl}[vc_${k}]concat=n=2:v=0:a=1${nextLbl}`);
          prevDur = prevDur + curDur;
        }
        prevLbl = nextLbl;
      }
      filters.push(
        `[vc_joined]${voiceCleanChain},apad=whole_dur=${safeDur.toFixed(3)},atrim=0:${safeDur.toFixed(3)},asetpts=PTS-STARTPTS[v_raw]`,
      );
    } else {
      // Pad/trim voice to exact reel duration, convert to 48kHz stereo, highpass rumble & gently de-ess
      filters.push(
        `[${voiceIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo,${voiceCleanChain},apad=whole_dur=${safeDur.toFixed(3)},atrim=0:${safeDur.toFixed(3)},asetpts=PTS-STARTPTS[v_raw]`,
      );
    }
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
      `highpass=f=90`,
      `apad=whole_dur=${safeDur.toFixed(3)}`,
      `atrim=0:${safeDur.toFixed(3)}`,
      `asetpts=PTS-STARTPTS`,
      `volume=${volDb}dB`,
    ];
    if (fadeIn > 0.01) mFilters.push(`afade=t=in:st=0:d=${fadeIn.toFixed(3)}`);
    if (fadeOut > 0.01) mFilters.push(`afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOut.toFixed(3)}`);
    filters.push(`[${mIdx}:a]${mFilters.join(',')}[m_bed]`);

    if (hasVoice) {
      const duckDb = Math.abs(parseOptNum(musicSpec.duck_db, 0));
      if (duckDb > 0.01) {
        filters.push(`[v_raw]asplit=2[v_main][v_key]`);
        const ratio = Math.max(1.5, Math.min(4, Number((1 + duckDb * 0.25).toFixed(2))));
        filters.push(
          `[m_bed][v_key]sidechaincompress=threshold=0.04:ratio=${ratio}:attack=40:release=400:makeup=1[m_ducked]`,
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
    if (item.loop) {
      inputs.push('-stream_loop', '-1', '-i', item.resolvedPath);
    } else {
      inputs.push('-i', item.resolvedPath);
    }
    idx += 1;
    const atS = Math.max(0, Number(item.at_s) || 0);
    const delayMs = Math.max(0, Math.round(atS * 1000));
    const sVol = Number.isFinite(Number(item.volume_db)) ? Number(item.volume_db) : -10;
    const trimStart = Number.isFinite(Number(item.trim_start_s)) && Number(item.trim_start_s) > 0
      ? Number(item.trim_start_s)
      : 0;
    const maxRemDur = Math.max(0.05, safeDur - atS);
    const durOpt = Number.isFinite(Number(item.duration_s)) && Number(item.duration_s) > 0
      ? Math.min(maxRemDur, Number(item.duration_s))
      : (item.loop ? maxRemDur : null);
    const sFadeIn = Number.isFinite(Number(item.fade_in_s)) && Number(item.fade_in_s) > 0
      ? Number(item.fade_in_s)
      : 0;
    const sFadeOut = Number.isFinite(Number(item.fade_out_s)) && Number(item.fade_out_s) > 0
      ? Number(item.fade_out_s)
      : 0;
    const sFilters = ['aformat=sample_rates=48000:channel_layouts=stereo'];
    if (trimStart > 0 && durOpt !== null) {
      sFilters.push(`atrim=start=${trimStart.toFixed(3)}:duration=${durOpt.toFixed(3)}`, 'asetpts=PTS-STARTPTS');
    } else if (trimStart > 0) {
      sFilters.push(`atrim=start=${trimStart.toFixed(3)}`, 'asetpts=PTS-STARTPTS');
    } else if (durOpt !== null) {
      sFilters.push(`atrim=0:${durOpt.toFixed(3)}`, 'asetpts=PTS-STARTPTS');
    }
    if (sFadeIn > 0.005) sFilters.push(`afade=t=in:st=0:d=${sFadeIn.toFixed(3)}`);
    if (sFadeOut > 0.005 && durOpt !== null) {
      const foSt = Math.max(0, durOpt - sFadeOut);
      sFilters.push(`afade=t=out:st=${foSt.toFixed(3)}:d=${sFadeOut.toFixed(3)}`);
    }
    sFilters.push(
      `volume=${sVol}dB`,
      `adelay=${delayMs}|${delayMs}`,
      `apad=whole_dur=${safeDur.toFixed(3)}`,
      `atrim=0:${safeDur.toFixed(3)}`,
      'asetpts=PTS-STARTPTS',
    );
    const lbl = `[sfx_${s}]`;
    filters.push(`[${sIdx}:a]${sFilters.join(',')}${lbl}`);
    mixInputs.push(lbl);
  }

  // Build pre-master mix bus, then run 2-pass linear EBU R128 loudnorm (preserves dynamic range / LRA)
  const preMixFilters = [...filters];
  if (mixInputs.length === 1) {
    preMixFilters.push(`${mixInputs[0]}apad=whole_dur=${safeDur.toFixed(3)},atrim=0:${safeDur.toFixed(3)},asetpts=PTS-STARTPTS[a_pre]`);
  } else {
    preMixFilters.push(`${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0,apad=whole_dur=${safeDur.toFixed(3)},atrim=0:${safeDur.toFixed(3)},asetpts=PTS-STARTPTS[a_pre]`);
  }

  const preMixPath = `${outPath}.premix.wav`;
  try {
    await runFfmpegExec(
      ffmpegPath,
      [
        '-y',
        ...inputs,
        '-filter_complex', preMixFilters.join(';'),
        '-map', '[a_pre]',
        '-threads', threads,
        '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le',
        preMixPath,
      ],
      { cwd: path.dirname(outPath), platform, signal },
    );

    await applyTwoPassLoudnormMaster(preMixPath, { rejectIfSilentOrUnreadable: false });
  } finally {
    try { rmSync(preMixPath, { force: true }); } catch {}
  }

  return {
    audioPath: outPath,
    hasVoice,
    usedMasterAudio: false,
    usedEditedVoice: Boolean(editedVoice.voicePath || (hasVoice && activeVoiceSegments)),
    voicePath: hasVoice ? effectiveVoicePath : null,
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
  signal = null,
} = {}) {
  if (!reelPath || !existsSync(reelPath)) {
    throw new QualityGateError('Quality gate failed: reel.mp4 was not produced');
  }
  const probe = await probeMedia(reelPath, { ffmpegPath, platform, signal });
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
    { captureStdout: true, platform, timeoutMs: 30_000, signal },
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
      { captureStdout: true, platform, timeoutMs: 30_000, signal },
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
function waitForDrainOrExit(stream, ffDone, { signal = null } = {}) {
  if (signal?.aborted) {
    return Promise.reject(new WorkerInterruptedError('Stage 4 render aborted while draining ffmpeg stdin'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = signal ? () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new WorkerInterruptedError('Stage 4 render aborted while draining ffmpeg stdin'));
    } : null;
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('close', onClose);
      stream.off('error', onError);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true });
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

/**
 * Resolve exact Stage 4 composition duration in seconds.
 * Honors authored reel duration (window.__panfluenceDuration, window.__hf.duration,
 * data-duration, mixManifest.duration_s, bundle.duration_seconds) before falling back to
 * full raw voice/source duration so uncut 5-minute source takes are never rendered in full
 * when the composition edits a shorter reel.
 */
export function resolveCompositionDuration({
  explicitDurationS = null,
  pageDurationS = null,
  mixDurationS = null,
  editedVoiceDurationS = null,
  bundleDurationS = null,
  wordsDurationS = null,
  audioDurationS = null,
  fallbackDurationS = 5.0,
} = {}) {
  const valid = (v) => {
    if (v === null || v === undefined || v === '') return 0;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0.5 && n <= 3600 ? n : 0;
  };
  const chosen = valid(explicitDurationS)
    || valid(pageDurationS)
    || valid(mixDurationS)
    || valid(editedVoiceDurationS)
    || valid(wordsDurationS)
    || valid(audioDurationS)
    || valid(bundleDurationS)
    || valid(fallbackDurationS)
    || 5.0;
  return Math.max(1.0, Math.round(chosen * 1000) / 1000);
}

/**
 * Compute safe parallel Stage 4 capture lane count scaled by CPU cores, total RAM, free RAM,
 * video asset presence, and total frame count to prevent unified-memory swap thrashing:
 *  - <= 12 GiB RAM (<= 12.5 GiB), <= 2 CPU cores, or < 2.5 GiB available RAM -> 1 lane
 *  - 14-18.5 GiB unified-memory laptops (e.g. 16GB M1 Pro, 18GB M3 Pro, 16GB Windows):
 *      * NEVER exceed 2 lanes (3+ lanes swap-thrash 16GB unified memory)
 *      * Sweet spot: 2 lanes for long/video reels when cpuCount >= 6 (and >= 2.5 GiB free)
 *      * Drops to 1 lane on < 6 cores for long/video reels, <= 12 GiB laptops, < 2.5 GiB free,
 *        or when candidate video(s) needed fast-seek proxy transcode and fell back to proxies=0
 *  - >= 24 GiB RAM:
 *      * 2 lanes for long video reels (hasVideoAssets && totalFrames > 900)
 *      * 3-4 lanes for short reels and 3D/non-video reels (scaled by CPU + free RAM)
 *  - Short clips (< minFramesForMultiLane, default 120 frames) -> 1 lane
 */
export function computeRenderLanes({
  totalFrames = 300,
  cpuCount = os.cpus().length,
  totalMemBytes = os.totalmem(),
  freeMemBytes = os.freemem(),
  hasVideoAssets = false,
  candidateVideoCount = 0,
  proxiesPrepared = null,
  proxyNeededCount = 0,
  unproxiedVideoFallback = false,
  override = null,
  minFramesForMultiLane = MIN_FRAMES_FOR_MULTI_LANE,
} = {}) {
  const safeFrames = Math.max(1, Math.round(Number(totalFrames) || 1));
  if (override !== null && override !== undefined && override !== '') {
    const n = Math.round(Number(override));
    if (Number.isFinite(n) && n >= 1) {
      return Math.max(1, Math.min(MAX_RENDER_LANES, n, safeFrames));
    }
  }
  if (safeFrames < Math.max(2, Number(minFramesForMultiLane) || MIN_FRAMES_FOR_MULTI_LANE)) {
    return 1;
  }
  const cpus = Math.max(1, Number(cpuCount) || 1);
  const ramGb = Number(totalMemBytes || 0) / (1024 ** 3);
  const freeGb = (freeMemBytes !== null && freeMemBytes !== undefined && Number.isFinite(Number(freeMemBytes)))
    ? Number(freeMemBytes) / (1024 ** 3)
    : null;
  const hasVideo = Boolean(hasVideoAssets) || (Number(candidateVideoCount) > 0);
  const isLongOrVideoReel = safeFrames > 1800 || (hasVideo && safeFrames > 900);
  const fellBackToUnproxiedVideo = Boolean(unproxiedVideoFallback) || (
    Number(candidateVideoCount) > 0
    && proxiesPrepared !== null
    && proxiesPrepared !== undefined
    && Number(proxiesPrepared) === 0
    && Number(proxyNeededCount) > 0
  );

  if (cpus <= 2 || ramGb <= 12.5) return 1;
  if (freeGb !== null && freeGb < 2.5) return 1;

  let lanes = 2;
  if (ramGb <= 18.5) {
    lanes = (fellBackToUnproxiedVideo || (isLongOrVideoReel && (ramGb < 13.5 || cpus < 6))) ? 1 : 2;
  } else if (ramGb >= 23.5 && cpus >= 10 && (freeGb === null || freeGb >= 8.0)) {
    lanes = 4;
  } else if (cpus >= 8 && (freeGb === null || freeGb >= 4.0)) {
    lanes = 3;
  } else {
    lanes = 2;
  }

  if (ramGb > 18.5 && hasVideo && safeFrames > 900) {
    lanes = Math.min(lanes, 2);
  }

  const maxUseful = Math.max(1, Math.floor(safeFrames / 30));
  return Math.max(1, Math.min(MAX_RENDER_LANES, lanes, maxUseful));
}

/**
 * Partition [0, totalFrames) into `lanes` balanced, contiguous, non-overlapping half-open ranges.
 */
export function planFrameChunks(totalFrames, lanes = 1) {
  const safeFrames = Math.max(1, Math.round(Number(totalFrames) || 1));
  const safeLanes = Math.max(1, Math.min(Math.round(Number(lanes) || 1), safeFrames));
  const chunks = [];
  const base = Math.floor(safeFrames / safeLanes);
  const rem = safeFrames % safeLanes;
  let cursor = 0;
  for (let i = 0; i < safeLanes; i += 1) {
    const count = base + (i < rem ? 1 : 0);
    const startFrame = cursor;
    const endFrame = cursor + count;
    chunks.push({ laneIndex: i, startFrame, endFrame });
    cursor = endFrame;
  }
  return chunks;
}

/**
 * Losslessly concatenate parallel lane MP4 segments into a single exact-frame-count video track.
 * Uses relative basenames inside lanesDir with FFmpeg -safe 1 and -protocol_whitelist file.
 */
export async function concatLaneVideos({
  lanePaths,
  outputPath,
  ffmpegPath,
  cwd,
  platform = process.platform,
  signal = null,
} = {}) {
  if (!Array.isArray(lanePaths) || lanePaths.length === 0) {
    throw new Error('Cannot concat empty lane video list');
  }
  const resolvedCwd = path.resolve(cwd);
  const listPath = path.join(resolvedCwd, 'concat.txt');
  const lines = lanePaths.map((lp) => {
    const resolvedLp = path.resolve(resolvedCwd, lp);
    const base = path.basename(resolvedLp);
    if (path.resolve(path.dirname(resolvedLp)) !== resolvedCwd || !/^[a-zA-Z0-9_.-]+$/.test(base) || base.startsWith('.')) {
      throw new Error(`Unsafe lane filename for concat: ${base}`);
    }
    let lst;
    try { lst = lstatSync(resolvedLp); } catch {
      throw new Error(`Missing lane video for concat: ${base}`);
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Unsafe lane file type for concat: ${base}`);
    }
    return `file '${base}'`;
  });
  writeFileSync(listPath, lines.join('\n') + '\n', 'utf8');
  await runFfmpegExec(
    ffmpegPath,
    [
      '-nostdin', '-y',
      '-protocol_whitelist', 'file',
      '-f', 'concat',
      '-safe', '1',
      '-i', 'concat.txt',
      '-c', 'copy',
      '-movflags', '+faststart',
      outputPath,
    ],
    { cwd, platform, signal, timeoutMs: 60_000 },
  );
  return outputPath;
}

export async function setupAndPreloadRenderPage(page, {
  serverBaseUrl,
  relHtml,
  pageGotoTimeoutMs = DEFAULT_PAGE_GOTO_TIMEOUT_MS,
  signal = null,
  pageErrors = null,
} = {}) {
  // Force preserveDrawingBuffer: true on WebGL/WebGL2 contexts so Three.js / shaders never capture black frames
  if (typeof page.addInitScript === 'function') {
    await page.addInitScript(WEBGL_PRESERVE_DRAWING_BUFFER_INIT_SCRIPT);
  }
  // Block all non-loopback network egress so Chromium cannot leak local assets or depend on external CDNs
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith(`${serverBaseUrl}/`) || u === serverBaseUrl || u.startsWith('data:') || u.startsWith('blob:') || u.startsWith('about:')) {
      return route.continue();
    }
    return route.abort('blockedbyclient');
  });
  if (Array.isArray(pageErrors)) {
    page.on('pageerror', (err) => pageErrors.push(err?.message || String(err)));
  }
  const gotoTimeoutMs = Math.max(1_000, Number(pageGotoTimeoutMs) || DEFAULT_PAGE_GOTO_TIMEOUT_MS);
  await withFrameTimeout(
    page.goto(`${serverBaseUrl}/${relHtml}`, { waitUntil: 'load', timeout: gotoTimeoutMs }),
    gotoTimeoutMs,
    'page.goto',
    { signal },
  );
  // Soft-cap document.fonts.ready at 3s so a blocked/hanging @font-face NEVER fails Stage 4!
  await withFrameTimeout(
    page.evaluate(async () => {
      try {
        if (document.fonts?.ready) {
          await Promise.race([
            document.fonts.ready.catch(() => {}),
            new Promise((r) => setTimeout(r, 3000)),
          ]);
        }
      } catch {}
      const vids = Array.from(document.querySelectorAll('video'));
      await Promise.all(vids.map((v) => new Promise((resolve) => {
        try { v.pause(); } catch {}
        if (v.error || v.readyState >= 2 || v.networkState === 3 || (!v.currentSrc && !v.src)) return resolve();
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          clearTimeout(t);
          try { v.removeEventListener('loadeddata', done); } catch {}
          try { v.removeEventListener('canplay', done); } catch {}
          try { v.removeEventListener('error', done); } catch {}
          resolve();
        };
        const t = setTimeout(done, 4000);
        v.addEventListener('loadeddata', done, { once: true });
        v.addEventListener('canplay', done, { once: true });
        v.addEventListener('error', done, { once: true });
      })));
    }),
    15_000,
    'preload fonts/videos',
    { signal },
  );
}

async function inspectLoadedRenderPage(page, { signal = null } = {}) {
  return await withFrameTimeout(
    page.evaluate(() => {
      let webglRenderer = 'unavailable';
      try {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl2') || c.getContext('webgl') || c.getContext('experimental-webgl');
        if (gl) {
          const dbg = gl.getExtension('WEBGL_debug_renderer_info');
          const renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
          const vendor = dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
          webglRenderer = [vendor, renderer].filter(Boolean).join(' / ') || 'unknown';
          try { gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch {}
        }
      } catch {
        webglRenderer = 'unavailable';
      }
      const hasDeterministicSeek = typeof window.__panfluenceSeek === 'function'
        || typeof window.renderAt === 'function'
        || Boolean(window.__hf && typeof window.__hf.seek === 'function');

      const rawDurs = [
        window.__panfluenceDuration,
        window.__hf?.duration,
        document.documentElement?.dataset?.duration,
        document.body?.dataset?.duration,
      ];
      let pageDurationS = null;
      for (const d of rawDurs) {
        if (d === null || d === undefined || d === '') continue;
        const n = Number(d);
        if (Number.isFinite(n) && n >= 0.5 && n <= 3600) {
          pageDurationS = n;
          break;
        }
      }
      const videoElementCount = document.querySelectorAll('video').length;
      return { webglRenderer, hasDeterministicSeek, pageDurationS, videoElementCount };
    }),
    10_000,
    'inspect page capabilities',
    { signal },
  );
}

function isFatalCaptureError(err, signal = null) {
  if (signal?.aborted || err instanceof WorkerInterruptedError || err?.interrupted || err?.name === 'AbortError') {
    return true;
  }
  const msg = String(err?.message || '');
  return /Target page, context or browser has been closed|Browser has been closed|Session closed|Connection closed/i.test(msg);
}

function isFrameWatchdogTimeoutError(err) {
  return /Stage 4 render watchdog timeout/i.test(String(err?.message || ''));
}

/**
 * Capture a single deterministic frame via CDP Page.captureScreenshot (or Playwright page.screenshot fallback)
 * with 1 immediate in-place retry on transient GC/GPU stalls or unsupported optimizeForSpeed CDP params,
 * so a single transient frame hiccup never throws away hundreds of already-rendered frames.
 */
export async function captureFrameWithRetry({
  cdp = null,
  page = null,
  stepTimeoutMs = DEFAULT_FRAME_TIMEOUT_MS,
  frameIndex = 0,
  totalFrames = 1,
  captureFormat = DEFAULT_CAPTURE_FORMAT,
  jpegQuality = DEFAULT_CAPTURE_JPEG_QUALITY,
  cdpUseOptimizeForSpeed = true,
  laneSignal = null,
  getEarlyError = null,
  log = () => {},
} = {}) {
  const frameNum = frameIndex + 1;
  const usePng = String(captureFormat || DEFAULT_CAPTURE_FORMAT).toLowerCase() === 'png';
  const safeQuality = Math.max(50, Math.min(100, Math.round(Number(jpegQuality) || DEFAULT_CAPTURE_JPEG_QUALITY)));
  const doCapture = async (useOptSpeed) => {
    if (cdp) {
      const baseParams = usePng
        ? { format: 'png', fromSurface: true }
        : { format: 'jpeg', quality: safeQuality, fromSurface: true };
      const captureParams = useOptSpeed
        ? { ...baseParams, optimizeForSpeed: true }
        : baseParams;
      const res = await withFrameTimeout(
        cdp.send('Page.captureScreenshot', captureParams),
        stepTimeoutMs,
        `frame ${frameNum}/${totalFrames} captureScreenshot`,
        { signal: laneSignal },
      );
      if (!res || typeof res.data !== 'string' || res.data.length === 0) {
        throw new Error(`Empty captureScreenshot response at frame ${frameNum}/${totalFrames}`);
      }
      return Buffer.from(res.data, 'base64');
    }
    const shotOpts = usePng ? { type: 'png' } : { type: 'jpeg', quality: safeQuality };
    const buf = await withFrameTimeout(
      page.screenshot(shotOpts),
      stepTimeoutMs,
      `frame ${frameNum}/${totalFrames} page.screenshot`,
      { signal: laneSignal },
    );
    if (!buf || buf.length === 0) {
      throw new Error(`Empty page.screenshot response at frame ${frameNum}/${totalFrames}`);
    }
    return buf;
  };

  let nextOptSpeed = Boolean(cdpUseOptimizeForSpeed);
  try {
    const frameBuf = await doCapture(nextOptSpeed);
    return { frameBuf, cdpUseOptimizeForSpeed: nextOptSpeed, retried: false };
  } catch (firstErr) {
    if (isFatalCaptureError(firstErr, laneSignal)) {
      throw firstErr;
    }
    const earlyErr = typeof getEarlyError === 'function' ? getEarlyError() : null;
    if (earlyErr) {
      throw earlyErr;
    }
    // Only disable optimizeForSpeed on non-timeout CDP errors (e.g. Chromium build rejecting that CDP param);
    // keep optimizeForSpeed enabled across a pure transient GPU/GC stall timeout.
    if (cdp && nextOptSpeed && !isFrameWatchdogTimeoutError(firstErr)) {
      nextOptSpeed = false;
    }
    log(`Stage 4 frame ${frameNum}/${totalFrames} ${cdp ? 'captureScreenshot' : 'page.screenshot'} transient error (${firstErr?.message?.slice(0, 140) || firstErr}); retrying once in-place.`);
    const frameBuf = await doCapture(nextOptSpeed);
    return { frameBuf, cdpUseOptimizeForSpeed: nextOptSpeed, retried: true };
  }
}

async function stopFfmpegChildCleanly(childToStop, { platform = process.platform, removePath = null } = {}) {
  if (!childToStop) return;
  try { childToStop.stdin?.destroy(); } catch {}
  terminateProcessTree(childToStop, { platform, graceMs: 1500 });
  await new Promise((resolve) => {
    if (childToStop.exitCode !== null || childToStop.signalCode !== null) return resolve();
    const done = () => resolve();
    childToStop.once('close', done);
    const t = setTimeout(done, 3000);
    if (typeof t.unref === 'function') t.unref();
  });
  if (removePath) {
    try { rmSync(removePath, { force: true }); } catch {}
  }
}

function isHardwareEncodeFailure(err) {
  if (!err) return false;
  if (err instanceof WorkerInterruptedError) return false;
  const msg = String(err?.message || '');
  return /^ffmpeg video encode exited\b/i.test(msg);
}

/**
 * Read optional valid finite cover_time_s (0 <= t <= durationS) from packaging.json.
 * Returns null if absent, unreadable, or outside [0, durationS].
 */
export function resolveCoverTimeFromPackaging(workDir, durationS, { packaging = null } = {}) {
  const maxDur = Number(durationS);
  if (!Number.isFinite(maxDur) || maxDur <= 0) return null;
  let doc = packaging && typeof packaging === 'object' ? packaging : null;
  if (!doc && workDir) {
    try {
      const pkgPath = path.join(workDir, 'packaging.json');
      if (existsSync(pkgPath)) {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) doc = parsed;
      }
    } catch {
      doc = null;
    }
  }
  if (!doc) return null;
  const raw = doc.cover_time_s !== undefined && doc.cover_time_s !== null && doc.cover_time_s !== ''
    ? doc.cover_time_s
    : doc.hook_cover_time_s;
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return null;
  const t = Number(raw);
  if (!Number.isFinite(t) || t < 0 || t > maxDur) return null;
  return Math.round(t * 1000) / 1000;
}

/**
 * Convert a captured PNG (or existing JPEG) frame buffer into a valid JPEG poster.jpg.
 */
async function writePosterJpegFromFrameBuffer(frameBuf, posterPath, { ffmpegPath, cwd, platform = process.platform, signal = null, timeoutMs = 30_000 } = {}) {
  if (!frameBuf || frameBuf.length < 4) return false;
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Poster JPEG conversion aborted');
  }
  if (frameBuf[0] === 0xff && frameBuf[1] === 0xd8 && frameBuf[2] === 0xff) {
    writeFileSync(posterPath, frameBuf);
    return true;
  }
  if (!ffmpegPath) return false;
  const safeTimeoutMs = Math.max(1_000, Number(timeoutMs) || 30_000);
  await new Promise((resolve, reject) => {
    const child = spawnTool(
      ffmpegPath,
      ['-y', '-f', 'image2pipe', '-vcodec', 'png', '-i', 'pipe:0', '-frames:v', '1', '-q:v', '2', posterPath],
      { cwd, platform, polite: true, stdio: ['pipe', 'ignore', 'pipe'] },
    );
    let stderr = '';
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const killChild = () => {
      try { child.stdin?.destroy(); } catch {}
      try { terminateProcessTree(child, { platform, graceMs: 500 }); } catch {}
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(new WorkerInterruptedError('Poster JPEG conversion aborted'));
    };
    child.stderr?.on('data', (d) => { if (stderr.length < 4096) stderr += d.toString(); });
    child.stdin?.on('error', () => {});
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0 && existsSync(posterPath)) resolve();
      else reject(new Error(`Poster JPEG conversion exited ${code}: ${stderr.slice(-300)}`));
    });
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(new Error(`Poster JPEG conversion timed out after ${safeTimeoutMs}ms`));
    }, safeTimeoutMs);
    timer.unref?.();
    child.stdin.end(frameBuf);
  });
  return true;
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
  packaging = null,
  durationSeconds = null,
  width = null,
  height = null,
  fps = null,
  ffmpegThreads = computeFfmpegThreads(),
  platform = process.platform,
  buildPromoExcerptFn = null,
  frameTimeoutMs = DEFAULT_FRAME_TIMEOUT_MS,
  videoSeekTimeoutMs = DEFAULT_VIDEO_SEEK_TIMEOUT_MS,
  enableFastSeekProxies = true,
  enableGpu = true,
  lanes = null,
  cpuCount = undefined,
  totalMemBytes = undefined,
  freeMemBytes = undefined,
  readMemoryPressureFn = readMemoryPressure,
  videoEncoder = null,
  captureFormat = DEFAULT_CAPTURE_FORMAT,
  jpegQuality = DEFAULT_CAPTURE_JPEG_QUALITY,
  signal = null,
  onProgress = null,
  onProxyProgress = null,
  onStage = null,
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
  outDir = path.resolve(outDir);
  mkdirSync(outDir, { recursive: true });

  const profile = bundle?.render_profile || {};
  const targetWidth = Math.round(Number(width || profile.width) || 1080);
  const targetHeight = Math.round(Number(height || profile.height) || 1920);
  const targetFps = Math.round(Number(fps || profile.fps) || 30);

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
    if (a?.localPath && ['template_contact', 'template_poster', 'template_preview', 'template_html_graphic'].includes(a.kind)) {
      styleBlocked.push(a.localPath);
    }
  }

  const editedVoice = resolveEditedVoiceFromMixManifest(mixManifest, {
    workDir: serveRoot,
    inputsDir: candidateInputs,
    blockedPaths: styleBlocked,
    platform,
  });
  let effectiveVoicePath = audioPath;
  let editedVoiceDurationS = null;
  let audioDurationS = 0;

  if (editedVoice.voicePath) {
    try {
      const p = await probeMedia(editedVoice.voicePath, { ffmpegPath: runtime.ffmpegPath, platform, signal });
      if (p.hasAudio !== false && p.durationS > 0.2) {
        effectiveVoicePath = editedVoice.voicePath;
        editedVoiceDurationS = p.durationS;
        audioDurationS = p.durationS;
        log(`Using edited voice track from mix_manifest.json (${mixManifest?.voice_path || path.basename(editedVoice.voicePath)}, ${p.durationS}s).`);
      } else {
        log(`Ignoring edited mix_manifest voice_path (${mixManifest?.voice_path || editedVoice.voicePath}): no playable audio stream detected.`);
      }
    } catch (err) {
      if (err instanceof WorkerInterruptedError || signal?.aborted) throw err;
      log(`Edited mix_manifest voice_path probe warning (${err?.message || String(err)}); falling back to raw voice track.`);
    }
  }

  if (editedVoiceDurationS === null && audioPath && existsSync(audioPath)) {
    try {
      const p = await probeMedia(audioPath, { ffmpegPath: runtime.ffmpegPath, platform, signal });
      if (p.durationS > 0.2) audioDurationS = p.durationS;
    } catch (err) {
      if (err instanceof WorkerInterruptedError || signal?.aborted) throw err;
    }
    if (editedVoice.voiceSegments.length > 0 && editedVoice.segmentsDurationS >= 0.5) {
      editedVoiceDurationS = editedVoice.segmentsDurationS;
    }
  }

  const effectiveMixManifest = (editedVoice.voicePath && effectiveVoicePath !== editedVoice.voicePath && mixManifest && typeof mixManifest === 'object')
    ? { ...mixManifest, voice_path: undefined, voice_resolved_path: undefined }
    : mixManifest;

  const threads = Math.max(1, Number(ffmpegThreads || computeFfmpegThreads()));
  const chromium = await loadChromium(runtime.playwrightRef);
  const videoProxyMap = new Map();
  const server = await startLocalAssetServer(serveRoot, {
    allowedRoots: allowedDirs,
    threeVendorDir: effectiveThreeVendor,
    blockedPaths: styleBlocked,
    videoProxyMap,
    platform,
  });

  const videoOnlyPath = path.join(outDir, '.video_only.mp4');
  const masterAudioPath = path.join(outDir, '.master_audio.wav');
  const posterPath = path.join(outDir, 'poster.jpg');
  const reelPath = path.join(outDir, 'reel.mp4');
  let createdProxyDir = null;
  let browser = null;
  let proxiesPrepared = 0;
  let gpuMode = 'software';
  let webglRenderer = 'unknown';
  let durationS = 5.0;
  let totalFrames = targetFps * 5;
  let effectiveLanes = 1;
  let finalEncoderUsed = 'libx264';

  try {
    if (signal?.aborted) {
      throw new WorkerInterruptedError('Stage 4 render aborted by worker shutdown');
    }
    const executablePath = runtime?.chromiumExecutablePath || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
    const launched = await launchRenderBrowser(chromium, {
      platform,
      executablePath,
      gpu: enableGpu,
      log,
    });
    browser = launched.browser;
    gpuMode = launched.gpuMode;
    if (signal?.aborted) {
      throw new WorkerInterruptedError('Stage 4 render aborted after Chromium launch');
    }
    try { applyPolitePriority(browser.process?.()?.pid, { platform }); } catch {}

    const primaryContext = await browser.newContext({
      viewport: { width: targetWidth, height: targetHeight },
      deviceScaleFactor: 1,
    });
    const primaryPage = await primaryContext.newPage();

    const probedEnc = videoEncoder
      ? { encoder: videoEncoder, hardware: videoEncoder !== 'libx264' }
      : await probeHardwareVideoEncoder(runtime.ffmpegPath, { platform, signal, log });
    let activeVideoEncoder = probedEnc.encoder;

    let proxyCandidateVideoCount = 0;
    let proxyNeededCount = 0;
    if (enableFastSeekProxies) {
      const h264Supported = await primaryPage.evaluate(() => {
        try {
          const v = document.createElement('video');
          return Boolean(
            v.canPlayType('video/mp4; codecs="avc1.42E01E"')
            || v.canPlayType('video/mp4; codecs="avc1.640028"'),
          );
        } catch {
          return false;
        }
      }).catch(() => true);
      let proxyStageEmitted = false;
      const proxyRes = await prepareFastSeekVideoProxies({
        workDir: serveRoot,
        htmlPath,
        outDir,
        allowedRoots: allowedDirs,
        blockedPaths: styleBlocked,
        ffmpegPath: runtime.ffmpegPath,
        targetFps,
        targetCodec: h264Supported ? 'h264' : 'vp8',
        videoEncoder: activeVideoEncoder,
        threads,
        platform,
        signal,
        onProxyProgress: (info) => {
          if (!proxyStageEmitted && info?.total > 0) {
            proxyStageEmitted = true;
            if (typeof onStage === 'function') {
              try { onStage('preparing_proxies', info); } catch {}
            }
          }
          if (typeof onProxyProgress === 'function') {
            try { onProxyProgress(info); } catch {}
          }
        },
        log,
      });
      createdProxyDir = proxyRes.proxyDir;
      if (proxyRes.proxyRoot) {
        server.setProxyRoot(proxyRes.proxyRoot);
      }
      for (const [k, v] of proxyRes.proxyMap.entries()) {
        videoProxyMap.set(k, v);
      }
      proxiesPrepared = proxyRes.transcodedCount;
      proxyCandidateVideoCount = Number(proxyRes.candidateVideoCount) || 0;
      proxyNeededCount = Number(proxyRes.neededTranscodeCount) || 0;
      if (h264Supported && proxyRes.hwEncoderFailed && activeVideoEncoder !== 'libx264') {
        activeVideoEncoder = 'libx264';
      }
    }

    if (typeof onStage === 'function') {
      try { onStage('lighting_scene'); } catch {}
    }

    const pageErrors = [];
    await setupAndPreloadRenderPage(primaryPage, {
      serverBaseUrl: server.baseUrl,
      relHtml,
      signal,
      pageErrors,
    });

    const pageMeta = await inspectLoadedRenderPage(primaryPage, { signal });
    webglRenderer = pageMeta.webglRenderer || 'unknown';

    durationS = resolveCompositionDuration({
      explicitDurationS: durationSeconds,
      pageDurationS: pageMeta.pageDurationS,
      mixDurationS: mixManifest?.duration_s ?? mixManifest?.duration_seconds ?? null,
      editedVoiceDurationS,
      bundleDurationS: bundle?.duration_seconds ?? bundle?.render_profile?.duration_s ?? bundle?.brief?.duration_s ?? null,
      wordsDurationS: wordsManifest?.duration_s ?? null,
      audioDurationS,
    });
    totalFrames = Math.max(targetFps, Math.ceil(durationS * targetFps));

    let effectiveFreeMemBytes = freeMemBytes;
    if (effectiveFreeMemBytes === undefined && typeof readMemoryPressureFn === 'function') {
      try {
        const memInfo = await readMemoryPressureFn({ platform });
        if (memInfo && Number.isFinite(memInfo.availableBytes) && memInfo.availableBytes > 0) {
          effectiveFreeMemBytes = memInfo.availableBytes;
        }
      } catch {
        // fall back to os.freemem() inside computeRenderLanes
      }
    }
    const candidateVideoCount = Math.max(proxyCandidateVideoCount, Number(pageMeta.videoElementCount) || 0);
    const hasVideoAssets = candidateVideoCount > 0;
    const requestedLanes = computeRenderLanes({
      totalFrames,
      ...(cpuCount !== undefined ? { cpuCount } : {}),
      ...(totalMemBytes !== undefined ? { totalMemBytes } : {}),
      ...(effectiveFreeMemBytes !== undefined ? { freeMemBytes: effectiveFreeMemBytes } : {}),
      hasVideoAssets,
      candidateVideoCount,
      proxiesPrepared,
      proxyNeededCount,
      override: lanes,
    });
    effectiveLanes = pageMeta.hasDeterministicSeek ? requestedLanes : 1;
    if (
      effectiveLanes === 1
      && (lanes === null || lanes === undefined || lanes === '')
      && candidateVideoCount > 0
      && proxiesPrepared === 0
      && proxyNeededCount > 0
      && (Number(totalMemBytes ?? os.totalmem()) / (1024 ** 3)) <= 18.5
    ) {
      log(`Stage 4 lane safety: forcing lanes=1 on <=18.5 GiB RAM after unproxied video fallback (videos=${candidateVideoCount}, proxies=0/${proxyNeededCount}).`);
    }

    // Honor packaging.json.cover_time_s (0 <= t <= durationS) first; fall back cleanly to multi-point selection
    const coverTimeS = resolveCoverTimeFromPackaging(serveRoot, durationS, { packaging });
    const coverFrameIndex = coverTimeS !== null
      ? Math.min(totalFrames - 1, Math.max(0, Math.round(coverTimeS * targetFps)))
      : null;

    // Pick candidate poster frames around 1.5s-2.5s and midpoints (NEVER black frame 0)
    const posterCandidates = new Set([
      Math.min(totalFrames - 1, Math.max(1, Math.round(Math.min(2.0, durationS * 0.25) * targetFps))),
      Math.min(totalFrames - 1, Math.max(1, Math.round(durationS * 0.42 * targetFps))),
      Math.min(totalFrames - 1, Math.max(1, Math.round(durationS * 0.65 * targetFps))),
    ]);

    log(`Stage 4 GPU renderer: ${webglRenderer} (launchMode=${gpuMode}, encoder=${activeVideoEncoder}, lanes=${effectiveLanes}, videos=${candidateVideoCount})`);
    if (typeof onStage === 'function') {
      try {
        onStage('gpu_info', {
          gpuRenderer: webglRenderer,
          hwEncoder: activeVideoEncoder,
          gpuMode,
          lanes: effectiveLanes,
        });
      } catch {}
    }
    const effectiveCaptureFormat = String(captureFormat || DEFAULT_CAPTURE_FORMAT).toLowerCase() === 'png' ? 'png' : 'jpeg';
    const effectiveJpegQuality = Math.max(50, Math.min(100, Math.round(Number(jpegQuality) || DEFAULT_CAPTURE_JPEG_QUALITY)));
    const captureLabel = effectiveCaptureFormat === 'png' ? 'lossless PNG' : `JPEG q=${effectiveJpegQuality}`;
    log(`Rendering ${totalFrames} deterministic ${captureLabel} frames (${targetWidth}x${targetHeight} @ ${targetFps}fps, ${durationS}s, lanes=${effectiveLanes}, proxies=${proxiesPrepared}${coverTimeS !== null ? `, cover_time_s=${coverTimeS}s` : ''})...`);

    const runLaneCapture = async ({
      laneIndex,
      startFrame,
      endFrame,
      laneOutPath,
      laneThreads,
      encoderName,
      reuseContext = null,
      reusePage = null,
      laneSignal,
      onLaneFrame,
    }) => {
      let ownContext = null;
      let page = reusePage;
      let context = reuseContext;
      let cdp = null;
      let ffmpegChild = null;
      let bestPosterBuf = null;
      let bestPosterScore = -1;
      let coverPosterBuf = null;
      const laneFrameCount = endFrame - startFrame;
      try {
        if (laneSignal?.aborted) {
          throw new WorkerInterruptedError(`Stage 4 lane ${laneIndex} aborted before start`);
        }
        if (!page) {
          ownContext = await browser.newContext({
            viewport: { width: targetWidth, height: targetHeight },
            deviceScaleFactor: 1,
          });
          context = ownContext;
          page = await ownContext.newPage();
          await setupAndPreloadRenderPage(page, {
            serverBaseUrl: server.baseUrl,
            relHtml,
            signal: laneSignal,
            pageErrors,
          });
        }

        try {
          cdp = await context.newCDPSession(page);
        } catch {
          cdp = null;
        }

        const encodeArgsBuilder = effectiveCaptureFormat === 'png' ? buildPngEncodeArgs : buildMjpegEncodeArgs;
        ffmpegChild = spawnTool(
          runtime.ffmpegPath,
          encodeArgsBuilder({
            targetWidth,
            targetHeight,
            targetFps,
            threads: laneThreads,
            videoOnlyPath: laneOutPath,
            videoEncoder: encoderName,
            vtRateControl: getCachedHardwareEncoderConfig(runtime.ffmpegPath, platform).vtRateControl || 'qscale',
          }),
          { cwd: path.dirname(laneOutPath), platform, polite: true, stdio: ['pipe', 'ignore', 'pipe'] },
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
          ffmpegChild.once('close', (code, closeSignal) => {
            if (code === 0) {
              resolve();
            } else if (closeSignal === 'SIGTERM' || closeSignal === 'SIGINT' || closeSignal === 'SIGKILL') {
              const err = new WorkerInterruptedError(`ffmpeg video encode interrupted by ${closeSignal}`);
              ffEarlyError = err;
              reject(err);
            } else {
              const err = new Error(`ffmpeg video encode exited ${code}: ${ffStderr.slice(-400)}`);
              ffEarlyError = err;
              reject(err);
            }
          });
        });
        ffDone.catch(() => {});

        let cdpUseOptimizeForSpeed = true;
        for (let f = startFrame; f < endFrame; f += 1) {
          if (laneSignal?.aborted) {
            throw new WorkerInterruptedError(`Stage 4 render aborted at frame ${f}/${totalFrames}`);
          }
          if (ffEarlyError) throw ffEarlyError;
          const isWarmupFrame = f === startFrame;
          const stepTimeoutMs = isWarmupFrame
            ? Math.max(frameTimeoutMs, DEFAULT_WARMUP_FRAME_TIMEOUT_MS)
            : frameTimeoutMs;
          const t = f / targetFps;
          await withFrameTimeout(
            seekPageToTime(page, t, { videoSeekTimeoutMs }),
            stepTimeoutMs,
            `frame ${f + 1}/${totalFrames} seek`,
            { signal: laneSignal },
          );
          if (ffEarlyError) throw ffEarlyError;

          const cap = await captureFrameWithRetry({
            cdp,
            page,
            stepTimeoutMs,
            frameIndex: f,
            totalFrames,
            captureFormat: effectiveCaptureFormat,
            jpegQuality: effectiveJpegQuality,
            cdpUseOptimizeForSpeed,
            laneSignal,
            getEarlyError: () => ffEarlyError,
            log,
          });
          cdpUseOptimizeForSpeed = cap.cdpUseOptimizeForSpeed;
          const frameBuf = cap.frameBuf;

          if (coverFrameIndex !== null && f === coverFrameIndex) {
            coverPosterBuf = frameBuf;
          }
          if (posterCandidates.has(f) && frameBuf.length > bestPosterScore) {
            bestPosterScore = frameBuf.length;
            bestPosterBuf = frameBuf;
          }

          if (ffEarlyError) throw ffEarlyError;
          if (!ffmpegChild.stdin.write(frameBuf)) {
            await waitForDrainOrExit(ffmpegChild.stdin, ffDone, { signal: laneSignal });
          }

          onLaneFrame(laneIndex, f - startFrame + 1, laneFrameCount);
        }

        ffmpegChild.stdin.end();
        await withFrameTimeout(ffDone, 120_000, `ffmpeg finalize lane ${laneIndex}`, { signal: laneSignal });
        ffmpegChild = null;
        return { laneIndex, bestPosterBuf, bestPosterScore, coverPosterBuf, frames: laneFrameCount };
      } finally {
        if (cdp) {
          const sessionToDetach = cdp;
          cdp = null;
          try { await sessionToDetach.detach(); } catch {}
        }
        if (ffmpegChild) {
          const childToStop = ffmpegChild;
          ffmpegChild = null;
          await stopFfmpegChildCleanly(childToStop, { platform, removePath: laneOutPath });
        }
        if (ownContext) {
          try { await withFrameTimeout(ownContext.close(), 5_000, `close lane ${laneIndex} context`); } catch {}
        }
      }
    };

    const runCapturePass = async (encoderName) => {
      const loopStartedAt = Date.now();
      let lastProgressCbAt = loopStartedAt;
      let lastDiagLogAt = loopStartedAt;
      let lastReportedDone = 0;
      const progressStride = Math.max(1, Math.min(targetFps, 15));
      const chunks = planFrameChunks(totalFrames, effectiveLanes);
      const laneCompleted = new Array(chunks.length).fill(0);

      const handleLaneFrame = (laneIdx, doneInLane) => {
        laneCompleted[laneIdx] = doneInLane;
        let totalDone = 0;
        for (let i = 0; i < laneCompleted.length; i += 1) totalDone += laneCompleted[i];
        const now = Date.now();
        if (
          typeof onProgress === 'function'
          && (totalDone >= totalFrames || (totalDone - lastReportedDone) >= progressStride || (now - lastProgressCbAt) >= 2000)
        ) {
          lastProgressCbAt = now;
          lastReportedDone = totalDone;
          const elapsedMs = Math.max(1, now - loopStartedAt);
          const msPerFrame = Math.round((elapsedMs / Math.max(1, totalDone)) * 10) / 10;
          try {
            onProgress(totalDone, totalFrames, {
              msPerFrame,
              gpuRenderer: webglRenderer,
              hwEncoder: encoderName,
              lanes: chunks.length,
            });
          } catch {}
        }
        if ((now - lastDiagLogAt) >= 15_000 || totalDone >= totalFrames) {
          lastDiagLogAt = now;
          const elapsedMs = Math.max(1, now - loopStartedAt);
          const msPerFrame = (elapsedMs / Math.max(1, totalDone)).toFixed(1);
          log(`Stage 4 frame ${totalDone}/${totalFrames} (${((totalDone / totalFrames) * 100).toFixed(0)}%, ${msPerFrame} ms/frame avg, lanes=${chunks.length})`);
        }
      };

      if (chunks.length === 1) {
        const res = await runLaneCapture({
          laneIndex: 0,
          startFrame: 0,
          endFrame: totalFrames,
          laneOutPath: videoOnlyPath,
          laneThreads: threads,
          encoderName,
          reuseContext: primaryContext,
          reusePage: primaryPage,
          laneSignal: signal,
          onLaneFrame: handleLaneFrame,
        });
        return { bestPosterBuf: res.bestPosterBuf, coverPosterBuf: res.coverPosterBuf };
      }

      const lanesDir = mkdtempSync(path.join(outDir, '.render_lanes-'));
      const laneAbort = new AbortController();
      const linked = linkAbortSignals(signal, laneAbort.signal);
      const laneThreads = Math.max(1, Math.floor(threads / chunks.length));
      const lanePaths = chunks.map((c) => path.join(lanesDir, `lane_${c.laneIndex}.mp4`));

      try {
        let firstErr = null;
        const settled = await Promise.allSettled(chunks.map((chunk, i) => runLaneCapture({
          laneIndex: chunk.laneIndex,
          startFrame: chunk.startFrame,
          endFrame: chunk.endFrame,
          laneOutPath: lanePaths[i],
          laneThreads,
          encoderName,
          reuseContext: i === 0 ? primaryContext : null,
          reusePage: i === 0 ? primaryPage : null,
          laneSignal: linked.signal,
          onLaneFrame: handleLaneFrame,
        }).catch((err) => {
          if (!firstErr && !(err instanceof WorkerInterruptedError)) {
            firstErr = err;
          }
          if (!laneAbort.signal.aborted) {
            try { laneAbort.abort(err); } catch {}
          }
          throw err;
        })));

        if (signal?.aborted) {
          throw new WorkerInterruptedError('Stage 4 multi-lane render aborted by worker shutdown');
        }
        if (firstErr) throw firstErr;
        const rejected = settled.find((r) => r.status === 'rejected');
        if (rejected) throw rejected.reason;

        let bestPosterBuf = null;
        let bestPosterScore = -1;
        let coverPosterBuf = null;
        for (const r of settled) {
          if (r.value?.coverPosterBuf && !coverPosterBuf) {
            coverPosterBuf = r.value.coverPosterBuf;
          }
          if (r.value?.bestPosterBuf && r.value.bestPosterScore > bestPosterScore) {
            bestPosterScore = r.value.bestPosterScore;
            bestPosterBuf = r.value.bestPosterBuf;
          }
        }

        await concatLaneVideos({
          lanePaths,
          outputPath: videoOnlyPath,
          ffmpegPath: runtime.ffmpegPath,
          cwd: lanesDir,
          platform,
          signal,
        });
        return { bestPosterBuf, coverPosterBuf };
      } finally {
        linked.cleanup();
        try { rmSync(lanesDir, { recursive: true, force: true }); } catch {}
      }
    };

    let captureResult;
    finalEncoderUsed = activeVideoEncoder;
    try {
      captureResult = await runCapturePass(activeVideoEncoder);
    } catch (encErr) {
      if (activeVideoEncoder !== 'libx264' && !signal?.aborted && isHardwareEncodeFailure(encErr)) {
        log(`Stage 4 hardware encoder ${activeVideoEncoder} failed; falling back to libx264: ${encErr?.message?.slice(0, 140) || encErr}`);
        downgradeHardwareEncoderCache(runtime.ffmpegPath, platform);
        try { rmSync(videoOnlyPath, { force: true }); } catch {}
        finalEncoderUsed = 'libx264';
        if (typeof onStage === 'function') {
          try {
            onStage('gpu_info', {
              gpuRenderer: webglRenderer,
              hwEncoder: 'libx264',
              gpuMode,
              lanes: effectiveLanes,
            });
          } catch {}
        }
        captureResult = await runCapturePass('libx264');
      } else {
        throw encErr;
      }
    }

    const chosenPosterBuf = captureResult?.coverPosterBuf || captureResult?.bestPosterBuf;
    if (chosenPosterBuf) {
      await writePosterJpegFromFrameBuffer(chosenPosterBuf, posterPath, {
        ffmpegPath: runtime.ffmpegPath,
        cwd: outDir,
        platform,
        signal,
      });
    }

    if (pageErrors.length > 0) {
      log(`Render pageerror warnings (${pageErrors.length}): ${pageErrors[0].slice(0, 180)}`);
    }
  } finally {
    if (browser) {
      const browserProc = browser.process?.();
      try {
        await withFrameTimeout(browser.close(), 5_000, 'browser.close');
      } catch {
        if (browserProc) {
          try { terminateProcessTree(browserProc, { platform, graceMs: 1000 }); } catch {}
        }
      }
    }
    await server.close();
    if (createdProxyDir) {
      try { rmSync(createdProxyDir, { recursive: true, force: true }); } catch {}
    }
  }

  if (signal?.aborted) {
    throw new WorkerInterruptedError('Stage 4 render aborted before audio mix');
  }
  // Stage 4: Pro Audio Mix (voice + ducked music + SFX -> EBU R128 -14 LUFS)
  const audioMixResult = await mixMasterAudio({
    voicePath: effectiveVoicePath,
    mixManifest: effectiveMixManifest,
    workDir: serveRoot,
    inputsDir: candidateInputs,
    blockedPaths: styleBlocked,
    durationS,
    outPath: masterAudioPath,
    ffmpegPath: runtime.ffmpegPath,
    ffmpegThreads: threads,
    platform,
    signal,
  });

  // Final mux with clean public MP4 metadata & +faststart (NEVER bake internal instructions/asks/notes into MP4 tags!)
  const brief = bundle?.brief || {};
  const metaTitle = cleanLine(brief.title || 'Reel').slice(0, 160) || 'Reel';
  const metaArgs = [
    '-metadata', `title=${metaTitle}`,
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
    { cwd: outDir, platform, signal },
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
    signal,
  });

  return {
    reelPath,
    posterPath,
    width: targetWidth,
    height: targetHeight,
    fps: targetFps,
    durationS,
    totalFrames,
    lanes: effectiveLanes,
    gpuMode,
    webglRenderer,
    videoEncoder: finalEncoderUsed,
    audioMix: audioMixResult,
    qualityGate,
  };
}
