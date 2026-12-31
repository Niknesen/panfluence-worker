// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tryImportTransformers } from './bootstrap.mjs';
import { atomicWriteFile } from './checkpoint.mjs';
import {
  detectCommand,
  panfluenceHome,
  runtimeDir,
  spawnTool,
  terminateProcessTree,
  WorkerInterruptedError,
} from './platform.mjs';
import { applyPolitePriority, computeFfmpegThreads } from './resources.mjs';
import {
  computeWhisperThreads,
  DEFAULT_WHISPER_DTYPE,
  DEFAULT_WHISPER_MODEL,
  WHISPER_WORKER_ERROR_PREFIX,
  WHISPER_WORKER_LOG_PREFIX,
  WHISPER_WORKER_RESULT_PREFIX,
} from './whisper-worker.mjs';

export const DEFAULT_WHISPER_WORKER_SCRIPT = fileURLToPath(new URL('./whisper-worker.mjs', import.meta.url));
export const MIN_ONNX_WHISPER_TIMEOUT_MS = 180_000;
export const DEFAULT_ONNX_WHISPER_TIMEOUT_MS = 300_000;
export const MAX_ONNX_WHISPER_TIMEOUT_MS = 600_000;
export const DEFAULT_WHISPER_RESULT_EXIT_GRACE_MS = 1_500;
export const DEFAULT_SILENCE_GAP_MIN_S = 0.6;

/**
 * Scale ONNX Whisper timeout dynamically with audio duration:
 * - Unknown / non-positive duration: 300s default
 * - Short clips (e.g. 20s): 180s minimum (covers first-run ONNX model download)
 * - Long clips (e.g. 302s = 5 min): ~573s, capped at 600s (10 min)
 */
export function computeWhisperTimeoutMs(audioDurationS) {
  const dur = Number(audioDurationS);
  if (!Number.isFinite(dur) || dur <= 0) {
    return DEFAULT_ONNX_WHISPER_TIMEOUT_MS;
  }
  const scaled = 120_000 + Math.ceil(dur * 1_500);
  return Math.min(MAX_ONNX_WHISPER_TIMEOUT_MS, Math.max(MIN_ONNX_WHISPER_TIMEOUT_MS, scaled));
}

function isInterruptErr(err, signal = null) {
  return Boolean(
    signal?.aborted
    || err instanceof WorkerInterruptedError
    || err?.interrupted
    || err?.name === 'AbortError'
  );
}

function runToolCapture(cmdPath, args, { cwd, timeoutMs = 90_000, platform = process.platform, polite = true, signal = null } = {}) {
  if (signal?.aborted) {
    return Promise.reject(new WorkerInterruptedError(`${path.basename(cmdPath)} aborted by worker shutdown`));
  }
  return new Promise((resolve, reject) => {
    const child = spawnTool(cmdPath, args, {
      cwd,
      platform,
      polite,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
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
      reject(new WorkerInterruptedError(`${path.basename(cmdPath)} aborted by worker shutdown`));
    } : null;
    if (signal && onAbort) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateProcessTree(child, { platform });
      reject(new Error(`${path.basename(cmdPath)} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function parseHmsToSeconds(hms) {
  const m = String(hms || '').match(/(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function parseFpsFraction(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (s.includes('/')) {
    const [a, b] = s.split('/').map(Number);
    if (Number.isFinite(a) && Number.isFinite(b) && b > 0) return Math.round((a / b) * 1000) / 1000;
    return null;
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) / 1000 : null;
}

export async function findFfprobePath({ ffmpegPath = null, platform = process.platform } = {}) {
  if (ffmpegPath) {
    const dir = path.dirname(ffmpegPath);
    const ext = path.extname(ffmpegPath);
    const sibling = path.join(dir, `ffprobe${ext}`);
    if (existsSync(sibling)) return sibling;
  }
  return await detectCommand('ffprobe', { platform });
}

/**
 * Probe exact media duration, dimensions, fps, and stream presence using ffprobe,
 * with an automatic zero-dependency fallback to `ffmpeg -i` stderr parsing (for ffmpeg-static).
 */
export async function probeMedia(filePath, {
  ffmpegPath = null,
  ffprobePath = null,
  platform = process.platform,
  signal = null,
} = {}) {
  if (!filePath || !existsSync(filePath)) {
    throw new Error(`Cannot probe missing media file: ${filePath}`);
  }
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Media probe aborted by worker shutdown');
  }
  const probeBin = ffprobePath || await findFfprobePath({ ffmpegPath, platform });
  if (probeBin) {
    try {
      const res = await runToolCapture(
        probeBin,
        ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
        { timeoutMs: 30_000, platform, polite: true, signal },
      );
      if (res.code === 0 && res.stdout.trim()) {
        const doc = JSON.parse(res.stdout);
        const streams = Array.isArray(doc.streams) ? doc.streams : [];
        const vStream = streams.find((s) => s.codec_type === 'video') || null;
        const aStream = streams.find((s) => s.codec_type === 'audio') || null;
        const durCandidates = [doc?.format?.duration, vStream?.duration, aStream?.duration]
          .map((v) => Number(v))
          .filter((n) => Number.isFinite(n) && n > 0);
        const durationS = durCandidates.length > 0 ? Math.round(durCandidates[0] * 1000) / 1000 : 0;
        const fps = parseFpsFraction(vStream?.avg_frame_rate) || parseFpsFraction(vStream?.r_frame_rate) || null;
        return {
          durationS,
          width: vStream ? Number(vStream.width) || 0 : 0,
          height: vStream ? Number(vStream.height) || 0 : 0,
          fps,
          pixFmt: vStream?.pix_fmt || null,
          colorSpace: vStream?.color_space || null,
          colorRange: vStream?.color_range || null,
          videoCodec: vStream?.codec_name || null,
          hasBFrames: vStream && vStream.has_b_frames !== undefined && vStream.has_b_frames !== null ? Number(vStream.has_b_frames) : null,
          alphaMode: vStream?.tags?.alpha_mode ?? vStream?.tags?.ALPHA_MODE ?? null,
          audioCodec: aStream?.codec_name || null,
          sampleRate: aStream ? Number(aStream.sample_rate) || 0 : 0,
          hasVideo: Boolean(vStream),
          hasAudio: Boolean(aStream),
        };
      }
    } catch (err) {
      if (isInterruptErr(err, signal)) throw err;
      // fall through to ffmpeg -i parsing
    }
  }

  if (!ffmpegPath) {
    throw new Error('Neither ffprobe nor ffmpeg is available to probe media');
  }
  const res = await runToolCapture(ffmpegPath, ['-hide_banner', '-i', filePath], {
    timeoutMs: 30_000,
    platform,
    polite: true,
    signal,
  });
  const text = `${res.stderr}\n${res.stdout}`;
  const durMatch = text.match(/Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/i);
  const durationS = durMatch ? (parseHmsToSeconds(durMatch[1]) || 0) : 0;
  const vLine = text.split(/\r?\n/).find((l) => /Stream\s+#.*Video:/i.test(l)) || '';
  const aLine = text.split(/\r?\n/).find((l) => /Stream\s+#.*Audio:/i.test(l)) || '';
  let width = 0;
  let height = 0;
  let fps = null;
  let pixFmt = null;
  let colorSpace = null;
  let colorRange = null;
  if (vLine) {
    const dimMatch = vLine.match(/\b(\d{2,5})x(\d{2,5})\b/);
    if (dimMatch) {
      width = Number(dimMatch[1]);
      height = Number(dimMatch[2]);
    }
    const fpsMatch = vLine.match(/(\d+(?:\.\d+)?)\s*fps\b/i);
    if (fpsMatch) fps = Number(fpsMatch[1]);
    const pixMatch = vLine.match(/\b(yuva\w+|rgba\w*|bgra\w*|argb|abgr|gbrap\w*|ya\d+\w*|pal8|ayuv\w*|yuv420p10le|yuv420p10be|yuvj420p|yuvj422p|yuvj444p|yuv420p|yuv422p|yuv444p|rgb24|nv12)\b(?:\(([^)]+)\))?/i);
    if (pixMatch) {
      pixFmt = pixMatch[1].toLowerCase();
      const colorDesc = pixMatch[2] || '';
      const tokens = colorDesc.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
      for (const tok of tokens) {
        if (tok === 'tv' || tok === 'pc') {
          colorRange = tok;
          continue;
        }
        // Skip scan-order and chroma-location tokens emitted by avcodec_string
        if (
          tok === 'progressive'
          || /^(top|bottom)\b/.test(tok)
          || ['left', 'center', 'topleft', 'top', 'bottomleft', 'bottom', 'unspecified'].includes(tok)
        ) {
          continue;
        }
        // Color descriptor is either "<space>" or "<space>/<primaries>/<trc>" — only read the matrix component
        const spaceToken = tok.split('/')[0].trim();
        if (spaceToken && spaceToken !== 'unknown' && spaceToken !== 'reserved') {
          colorSpace = spaceToken;
        }
        break;
      }
    }
  }
  const alphaMode = /\balpha_mode\s*:\s*1\b/i.test(text) ? '1' : null;
  return {
    durationS: Math.round(durationS * 1000) / 1000,
    width,
    height,
    fps,
    pixFmt,
    colorSpace,
    colorRange,
    videoCodec: vLine ? (vLine.match(/Video:\s*([a-z0-9_]+)/i)?.[1] || null) : null,
    hasBFrames: null,
    alphaMode,
    audioCodec: aLine ? (aLine.match(/Audio:\s*([a-z0-9_]+)/i)?.[1] || null) : null,
    sampleRate: aLine ? (Number(aLine.match(/(\d+)\s*Hz/i)?.[1]) || 0) : 0,
    hasVideo: Boolean(vLine),
    hasAudio: Boolean(aLine),
  };
}

async function detectSilencesRaw(audioPath, {
  ffmpegPath,
  durationS = 0,
  noiseDb = -32,
  minSilenceS = 0.12,
  platform = process.platform,
  signal = null,
} = {}) {
  if (!ffmpegPath || !audioPath || !existsSync(audioPath) || durationS <= 0) {
    return [];
  }
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Silence detection aborted by worker shutdown');
  }
  const res = await runToolCapture(
    ffmpegPath,
    [
      '-hide_banner',
      '-i', audioPath,
      '-af', `silencedetect=noise=${noiseDb}dB:d=${minSilenceS}`,
      '-f', 'null',
      '-',
    ],
    { timeoutMs: 45_000, platform, polite: true, signal },
  );
  const silences = [];
  let openStart = null;
  for (const line of String(res.stderr || '').split(/\r?\n/)) {
    const mStart = line.match(/silence_start:\s*(-?\d+(?:\.\d+)?)/);
    if (mStart) {
      openStart = Math.max(0, Number(mStart[1]));
      continue;
    }
    const mEnd = line.match(/silence_end:\s*(-?\d+(?:\.\d+)?)/);
    if (mEnd) {
      const end = Math.min(durationS, Math.max(0, Number(mEnd[1])));
      const start = openStart !== null ? openStart : 0;
      if (end > start) silences.push({ start, end });
      openStart = null;
    }
  }
  if (openStart !== null && openStart < durationS) {
    silences.push({ start: openStart, end: durationS });
  }
  return silences;
}

function silencesToSpeechSegments(silences, durationS) {
  if (!Array.isArray(silences) || silences.length === 0) {
    return durationS > 0 ? [{ start: 0, end: durationS }] : [];
  }
  const speech = [];
  let cursor = 0;
  for (const s of silences) {
    if (s.start - cursor > 0.04) {
      speech.push({ start: round3(cursor), end: round3(s.start) });
    }
    cursor = Math.max(cursor, s.end);
  }
  if (durationS - cursor > 0.04) {
    speech.push({ start: round3(cursor), end: round3(durationS) });
  }
  return speech.length > 0 ? speech : [{ start: 0, end: durationS }];
}

function formatSilenceGaps(silences, minSilenceS = DEFAULT_SILENCE_GAP_MIN_S) {
  const threshold = Math.max(0.05, Number(minSilenceS) || DEFAULT_SILENCE_GAP_MIN_S);
  const gaps = [];
  for (const s of (Array.isArray(silences) ? silences : [])) {
    const start = Number(s?.start);
    const end = Number(s?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const dur = end - start;
    if (dur + 1e-6 >= threshold) {
      gaps.push({
        start: round3(start),
        end: round3(end),
        duration: round3(dur),
      });
    }
  }
  return gaps;
}

/**
 * Measure active speech islands [start, end] in an audio file using ffmpeg silencedetect.
 */
export async function detectSpeechSegments(audioPath, {
  ffmpegPath,
  durationS = 0,
  noiseDb = -32,
  minSilenceS = 0.12,
  platform = process.platform,
  signal = null,
} = {}) {
  if (!ffmpegPath || !audioPath || !existsSync(audioPath) || durationS <= 0) {
    return durationS > 0 ? [{ start: 0, end: durationS }] : [];
  }
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Speech detection aborted by worker shutdown');
  }
  try {
    const silences = await detectSilencesRaw(audioPath, {
      ffmpegPath,
      durationS,
      noiseDb,
      minSilenceS,
      platform,
      signal,
    });
    return silencesToSpeechSegments(silences, durationS);
  } catch (err) {
    if (isInterruptErr(err, signal)) throw err;
    return [{ start: 0, end: durationS }];
  }
}

/**
 * Detect acoustic dead-air silence gaps >= minSilenceS (default 0.6s) using ffmpeg silencedetect.
 * Returns [{ start, end, duration }] in seconds.
 */
export async function detectSilenceGaps(audioPath, {
  ffmpegPath,
  durationS = 0,
  noiseDb = -32,
  minSilenceS = DEFAULT_SILENCE_GAP_MIN_S,
  platform = process.platform,
  signal = null,
} = {}) {
  if (!ffmpegPath || !audioPath || !existsSync(audioPath) || durationS <= 0) {
    return [];
  }
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Silence gap detection aborted by worker shutdown');
  }
  try {
    const silences = await detectSilencesRaw(audioPath, {
      ffmpegPath,
      durationS,
      noiseDb,
      minSilenceS,
      platform,
      signal,
    });
    return formatSilenceGaps(silences, minSilenceS);
  } catch (err) {
    if (isInterruptErr(err, signal)) throw err;
    return [];
  }
}

/**
 * Fallback silence-gap derivation from word timestamps when FFmpeg acoustic scan is unavailable.
 */
export function deriveSilenceGapsFromWords(words, durationS = 0, { minSilenceS = DEFAULT_SILENCE_GAP_MIN_S } = {}) {
  const list = Array.isArray(words) ? words : [];
  if (list.length === 0) return [];
  const threshold = Math.max(0.05, Number(minSilenceS) || DEFAULT_SILENCE_GAP_MIN_S);
  const raw = [];
  if (Number.isFinite(list[0].start) && list[0].start >= threshold) {
    raw.push({ start: 0, end: list[0].start });
  }
  for (let i = 1; i < list.length; i += 1) {
    const prevEnd = Number(list[i - 1].end);
    const curStart = Number(list[i].start);
    if (Number.isFinite(prevEnd) && Number.isFinite(curStart) && curStart - prevEnd >= threshold) {
      raw.push({ start: prevEnd, end: curStart });
    }
  }
  const lastEnd = Number(list[list.length - 1].end);
  if (Number.isFinite(durationS) && Number.isFinite(lastEnd) && durationS - lastEnd >= threshold) {
    raw.push({ start: lastEnd, end: durationS });
  }
  return formatSilenceGaps(raw, threshold);
}

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

function estimateWordWeight(word) {
  const clean = String(word || '').replace(/[^\p{L}\p{N}]/gu, '');
  const vowelGroups = (clean.match(/[aeiouyаеёиоуыэюяіїє]+/giu) || []).length;
  const base = Math.max(1, vowelGroups * 1.35 + Math.max(1, clean.length) * 0.25);
  let pause = 0;
  if (/[.!?…]$/.test(word)) pause = 1.4;
  else if (/[,;:—–-]$/.test(word)) pause = 0.65;
  return base + pause;
}

export function tokenizeWords(text) {
  return String(text || '')
    .replace(/[\r\n\t]+/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter(Boolean);
}

export function groupWordsIntoPhrases(words, { maxWords = 4, maxChars = 30, maxGapS = 0.45 } = {}) {
  const list = Array.isArray(words) ? words : [];
  if (list.length === 0) return [];
  const phrases = [];
  let bucket = [];
  let charLen = 0;

  const flush = () => {
    if (bucket.length === 0) return;
    phrases.push({
      index: phrases.length,
      text: bucket.map((w) => w.word).join(' '),
      start: round3(bucket[0].start),
      end: round3(bucket[bucket.length - 1].end),
      word_start: bucket[0].index,
      word_end: bucket[bucket.length - 1].index,
    });
    bucket = [];
    charLen = 0;
  };

  for (let i = 0; i < list.length; i += 1) {
    const w = list[i];
    const prev = bucket.length > 0 ? bucket[bucket.length - 1] : null;
    const gap = prev ? (w.start - prev.end) : 0;
    const nextChars = charLen + (bucket.length > 0 ? 1 : 0) + w.word.length;
    if (bucket.length > 0 && (gap > maxGapS || bucket.length >= maxWords || nextChars > maxChars)) {
      flush();
    }
    bucket.push(w);
    charLen += (bucket.length > 1 ? 1 : 0) + w.word.length;
    if (/[.!?…]$/.test(w.word)) {
      flush();
    }
  }
  flush();
  return phrases;
}

export function normalizeTimedWords(rawWords, durationS) {
  const maxDur = Math.max(0.5, Number(durationS) || 0.5);
  const filtered = (Array.isArray(rawWords) ? rawWords : [])
    .map((item) => ({ item, word: String(item?.word || item?.text || '').trim() }))
    .filter((entry) => Boolean(entry.word));
  if (filtered.length === 0) return [];
  const minStep = Math.min(0.04, maxDur / (filtered.length + 1));
  const out = [];
  let prevEnd = 0;
  for (let i = 0; i < filtered.length; i += 1) {
    const { item, word } = filtered[i];
    const remaining = filtered.length - i;
    const latestStart = Math.max(prevEnd, maxDur - remaining * minStep);
    let start = Number(item?.start);
    let end = Number(item?.end);
    if (!Number.isFinite(start)) start = prevEnd;
    if (!Number.isFinite(end)) end = start + Math.max(minStep, 0.15);
    start = Math.max(prevEnd, Math.min(latestStart, start));
    const latestEnd = Math.max(start + minStep, maxDur - (remaining - 1) * minStep);
    end = Math.max(start + minStep, Math.min(latestEnd, end));
    end = Math.min(maxDur, end);
    start = Math.min(start, end);
    out.push({
      index: out.length,
      word,
      start: round3(start),
      end: round3(end),
    });
    prevEnd = end;
  }
  return out;
}

export function alignWordsToSpeech({
  text,
  durationS,
  speechSegments = null,
  nativeWordTimings = null,
} = {}) {
  const safeDur = Math.max(0.5, Number(durationS) || 3.0);

  if (Array.isArray(nativeWordTimings) && nativeWordTimings.length > 0) {
    const words = normalizeTimedWords(nativeWordTimings, safeDur);
    if (words.length > 0) {
      return {
        method: 'edge_word_boundary',
        words,
        phrases: groupWordsIntoPhrases(words),
      };
    }
  }

  const tokens = tokenizeWords(text);
  if (tokens.length === 0) {
    return { method: 'empty', words: [], phrases: [] };
  }

  const segments = (Array.isArray(speechSegments) && speechSegments.length > 0)
    ? speechSegments.filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    : [{ start: 0.06, end: Math.max(0.2, safeDur - 0.06) }];

  const totalSpeechS = segments.reduce((acc, s) => acc + (s.end - s.start), 0);
  const weights = tokens.map(estimateWordWeight);
  const totalWeight = weights.reduce((acc, w) => acc + w, 0) || 1;

  const mapVirtualTime = (u) => {
    let rem = Math.max(0, Math.min(totalSpeechS, u));
    for (const seg of segments) {
      const segLen = seg.end - seg.start;
      if (rem <= segLen + 1e-6) {
        return seg.start + Math.min(segLen, rem);
      }
      rem -= segLen;
    }
    const last = segments[segments.length - 1];
    return last ? last.end : safeDur;
  };

  const raw = [];
  let accWeight = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const u0 = (accWeight / totalWeight) * totalSpeechS;
    accWeight += weights[i];
    const u1 = (accWeight / totalWeight) * totalSpeechS;
    const t0 = mapVirtualTime(u0);
    const t1 = Math.max(t0 + 0.05, mapVirtualTime(u1));
    raw.push({ word: tokens[i], start: t0, end: t1 });
  }

  const words = normalizeTimedWords(raw, safeDur);
  return {
    method: 'acoustic_forced_align',
    words,
    phrases: groupWordsIntoPhrases(words),
  };
}

export const DEFAULT_CLI_WHISPER_MODEL = 'small';

const SAFE_CLI_WHISPER_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function resolveLocalWhisperCliModel(model = null, env = process.env) {
  const explicit = String(model || '').trim();
  if (explicit && SAFE_CLI_WHISPER_MODEL_RE.test(explicit)) return explicit;
  const cliEnv = String(env?.PANFLUENCE_WHISPER_CLI_MODEL || '').trim();
  if (cliEnv && SAFE_CLI_WHISPER_MODEL_RE.test(cliEnv)) return cliEnv;
  const genericEnv = String(env?.PANFLUENCE_WHISPER_MODEL || '').trim();
  if (genericEnv && SAFE_CLI_WHISPER_MODEL_RE.test(genericEnv)) return genericEnv;
  return DEFAULT_CLI_WHISPER_MODEL;
}

export async function tryLocalWhisper({
  audioPath,
  language = null,
  model = null,
  audioDurationS = null,
  timeoutMs = null,
  workDir,
  platform = process.platform,
  signal = null,
  detectCommandFn = detectCommand,
  runToolCaptureFn = runToolCapture,
  log = () => {},
} = {}) {
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Local Whisper aborted by worker shutdown');
  }
  if (!audioPath || !existsSync(audioPath)) return null;
  const whisperBin = await detectCommandFn('whisper', { platform });
  if (!whisperBin) return null;

  const effectiveModel = resolveLocalWhisperCliModel(model);
  const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.max(MIN_ONNX_WHISPER_TIMEOUT_MS, Number(timeoutMs))
    : computeWhisperTimeoutMs(audioDurationS);

  const outDir = path.join(workDir, '.whisper_tmp');
  mkdirSync(outDir, { recursive: true });
  try {
    const args = [
      audioPath,
      '--model', effectiveModel,
      '--output_format', 'json',
      '--word_timestamps', 'True',
      '--output_dir', outDir,
    ];
    if (language && /^[a-z]{2,3}$/i.test(String(language).trim())) {
      args.push('--language', String(language).trim().toLowerCase());
    }
    const res = await runToolCaptureFn(whisperBin, args, {
      cwd: workDir,
      timeoutMs: effectiveTimeoutMs,
      platform,
      polite: true,
      signal,
    });
    if (res.code !== 0) return null;
    const stem = path.basename(audioPath, path.extname(audioPath));
    const jsonPath = path.join(outDir, `${stem}.json`);
    if (!existsSync(jsonPath)) return null;
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'));
    const words = [];
    for (const seg of (parsed.segments || [])) {
      for (const w of (seg.words || [])) {
        const token = String(w.word || w.text || '').trim();
        if (token) {
          words.push({ word: token, start: Number(w.start), end: Number(w.end) });
        }
      }
    }
    if (words.length === 0) return null;
    log(`Local Whisper extracted ${words.length} exact word timestamps.`);
    return {
      method: 'whisper_local',
      model: effectiveModel,
      text: String(parsed.text || '').trim() || words.map((w) => w.word).join(' '),
      words,
    };
  } catch (err) {
    if (isInterruptErr(err, signal)) throw err;
    return null;
  } finally {
    try { rmSync(outDir, { recursive: true, force: true }); } catch {}
  }
}

const MAX_WHISPER_OUT_BYTES = 32 * 1024 * 1024; // 32 MiB

function validateWhisperResultPayload(doc, { requireOk = false, allowEmptyWords = false } = {}) {
  if (!doc || typeof doc !== 'object') return null;
  if (requireOk && doc.ok !== true) return null;
  if (!Array.isArray(doc.words)) return null;
  if (doc.words.length === 0) {
    if (!allowEmptyWords) return null;
    const text = typeof doc.text === 'string' ? doc.text.trim() : '';
    if (text !== '') return null;
    const method = typeof doc.method === 'string' && doc.method.trim() ? doc.method.trim() : '';
    if (!method) return null;
    return {
      text: '',
      words: [],
      method,
      model: typeof doc.model === 'string' && doc.model.trim() ? doc.model.trim() : null,
    };
  }
  const normalizedWords = [];
  for (const w of doc.words) {
    if (!w || typeof w !== 'object') return null;
    const token = typeof w.word === 'string' ? w.word.trim() : (typeof w.text === 'string' ? w.text.trim() : '');
    if (!token) return null;
    if (typeof w.start !== 'number' || !Number.isFinite(w.start)) return null;
    if (typeof w.end !== 'number' || !Number.isFinite(w.end)) return null;
    if (w.start < 0 || w.end < w.start) return null;
    normalizedWords.push({ word: token, start: w.start, end: w.end });
  }
  if (normalizedWords.length === 0) return null;
  return {
    text: typeof doc.text === 'string' ? doc.text : '',
    words: normalizedWords,
    method: typeof doc.method === 'string' && doc.method.trim() ? doc.method.trim() : 'whisper_onnx_local',
    model: typeof doc.model === 'string' && doc.model.trim() ? doc.model.trim() : null,
  };
}

function readAtomicWhisperOutFile(outPath) {
  if (!outPath) return null;
  try {
    const st = lstatSync(outPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_WHISPER_OUT_BYTES) {
      return null;
    }
    const raw = readFileSync(outPath, 'utf8');
    if (!raw || !raw.trim()) return null;
    const doc = JSON.parse(raw);
    return validateWhisperResultPayload(doc, { requireOk: true, allowEmptyWords: false });
  } catch {
    return null;
  }
}

/**
 * Built-in zero-dependency local ONNX Whisper ASR via isolated out-of-process src/whisper-worker.mjs.
 * Preserves zero-RAM-retention parent daemon isolation (0 MB ONNX retained after child exit),
 * strips worker secrets from child env, caps OMP_NUM_THREADS, enforces polite priority & AbortSignal tree kill.
 */
export async function tryLocalOnnxWhisper({
  audioPath,
  language = null,
  workDir = null,
  runtime = null,
  home = null,
  rtDir = null,
  cacheDir = null,
  ffmpegPath = null,
  transformersRef = null,
  modelId = null,
  dtype = DEFAULT_WHISPER_DTYPE,
  audioDurationS = null,
  timeoutMs = null,
  resultExitGraceMs = DEFAULT_WHISPER_RESULT_EXIT_GRACE_MS,
  voiceMutex = null,
  jobId = null,
  platform = process.platform,
  signal = null,
  workerScript = DEFAULT_WHISPER_WORKER_SCRIPT,
  nodePath = process.execPath,
  log = () => {},
} = {}) {
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Local ONNX Whisper aborted by worker shutdown');
  }
  if (!audioPath || !existsSync(audioPath)) return null;

  const effectiveFfmpeg = ffmpegPath || runtime?.ffmpegPath || await detectCommand('ffmpeg', { platform });
  if (!effectiveFfmpeg) return null;

  const effectiveHome = home || runtime?.home || panfluenceHome();
  const effectiveRtDir = rtDir || runtime?.runtimeDir || runtimeDir(effectiveHome);
  const effectiveCacheDir = cacheDir || path.join(effectiveRtDir, 'hf-cache');
  const effectiveModelId = String(modelId || process.env.PANFLUENCE_WHISPER_MODEL || DEFAULT_WHISPER_MODEL).trim() || DEFAULT_WHISPER_MODEL;

  const isDefaultWorker = workerScript === DEFAULT_WHISPER_WORKER_SCRIPT;
  let effectiveTransformersRef = transformersRef || runtime?.transformersRef || null;
  if (!effectiveTransformersRef && isDefaultWorker) {
    effectiveTransformersRef = await tryImportTransformers(effectiveRtDir);
    if (!effectiveTransformersRef) {
      return null;
    }
  }

  let releaseVoiceSlot = null;
  if (voiceMutex && typeof voiceMutex.acquire === 'function') {
    releaseVoiceSlot = await voiceMutex.acquire({
      jobId: jobId || 'whisper',
      signal,
      createAbortError: (msg) => new WorkerInterruptedError(msg),
    });
  }

  let attemptTmpDir = null;
  const cleanupAttemptTmpDir = () => {
    if (attemptTmpDir) {
      try { rmSync(attemptTmpDir, { recursive: true, force: true }); } catch {}
    }
  };
  try {
    if (signal?.aborted) {
      throw new WorkerInterruptedError('Local ONNX Whisper aborted by worker shutdown');
    }
    mkdirSync(effectiveCacheDir, { recursive: true });
    attemptTmpDir = mkdtempSync(path.join(os.tmpdir(), 'pf-whisper-out-'));
    const outPath = path.join(attemptTmpDir, 'result.json');

    const childEnv = { ...process.env };
    for (const key of Object.keys(childEnv)) {
      const upper = key.toUpperCase();
      if (upper === 'PANFLUENCE_WORKER_TOKEN' || upper === 'PANFLUENCE_TOKEN') {
        delete childEnv[key];
      }
    }
    childEnv.HF_HOME = effectiveCacheDir;
    childEnv.TRANSFORMERS_CACHE = effectiveCacheDir;
    if (!childEnv.OMP_NUM_THREADS) {
      childEnv.OMP_NUM_THREADS = String(computeWhisperThreads(os.cpus()?.length || 4));
    }

    const payload = {
      op: 'whisper',
      audioPath,
      ffmpegPath: effectiveFfmpeg,
      language: language ?? null,
      home: effectiveHome,
      rtDir: effectiveRtDir,
      cacheDir: effectiveCacheDir,
      modelId: effectiveModelId,
      dtype,
      transformersRef: effectiveTransformersRef,
      outPath,
      platform,
    };

    const result = await new Promise((resolve, reject) => {
      const child = spawn(nodePath, [workerScript, `--out=${outPath}`], {
        cwd: workDir || undefined,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: platform !== 'win32',
        windowsHide: true,
        env: childEnv,
      });
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      if (child.pid) {
        applyPolitePriority(child.pid, { platform });
      }

      let settled = false;
      let aborted = false;
      let timedOut = false;
      let stdoutLineBuf = '';
      let stderrTail = '';
      let parsedResult = null;
      let parsedError = null;
      let resultGraceTimer = null;

      const safeResultExitGraceMs = Math.max(
        50,
        Number(resultExitGraceMs) || DEFAULT_WHISPER_RESULT_EXIT_GRACE_MS,
      );

      const cleanupListeners = () => {
        clearTimeout(timer);
        if (resultGraceTimer) {
          clearTimeout(resultGraceTimer);
          resultGraceTimer = null;
        }
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };

      const schedulePostResultExitGrace = () => {
        if (settled || aborted || signal?.aborted || parsedError || resultGraceTimer) return;
        resultGraceTimer = setTimeout(() => {
          resultGraceTimer = null;
          if (settled || aborted || signal?.aborted) return;
          if (stdoutLineBuf.trim()) {
            handleStdoutLine(stdoutLineBuf);
            stdoutLineBuf = '';
          }
          if (settled || aborted || signal?.aborted || parsedError) return;
          const atomicResult = readAtomicWhisperOutFile(outPath);
          const chosen = atomicResult || parsedResult;
          if (!chosen) return;
          settled = true;
          cleanupListeners();
          terminateProcessTree(child, { platform, graceMs: 500 });
          cleanupAttemptTmpDir();
          log(`ONNX Whisper child did not exit within ${safeResultExitGraceMs}ms after delivering result; terminating hung child and using delivered transcript (${chosen.words.length} words).`);
          resolve(chosen);
        }, safeResultExitGraceMs);
        if (typeof resultGraceTimer.unref === 'function') resultGraceTimer.unref();
      };

      const handleStdoutLine = (rawLine) => {
        const line = rawLine.replace(/\r$/, '');
        if (!line) return;
        if (line.startsWith(WHISPER_WORKER_LOG_PREFIX)) {
          try {
            const msg = JSON.parse(line.slice(WHISPER_WORKER_LOG_PREFIX.length));
            log(String(msg));
          } catch {}
          return;
        }
        if (line.startsWith(WHISPER_WORKER_RESULT_PREFIX)) {
          try {
            const raw = JSON.parse(line.slice(WHISPER_WORKER_RESULT_PREFIX.length));
            const valid = validateWhisperResultPayload(raw, { requireOk: false, allowEmptyWords: true });
            if (valid) {
              parsedResult = valid;
              schedulePostResultExitGrace();
            }
          } catch {}
          return;
        }
        if (line.startsWith(WHISPER_WORKER_ERROR_PREFIX)) {
          if (resultGraceTimer) {
            clearTimeout(resultGraceTimer);
            resultGraceTimer = null;
          }
          try {
            const parsed = JSON.parse(line.slice(WHISPER_WORKER_ERROR_PREFIX.length));
            parsedError = (parsed && typeof parsed === 'object')
              ? parsed
              : { message: String(parsed || 'Malformed worker error payload') };
          } catch {
            parsedError = { message: 'Malformed worker error payload' };
          }
        }
      };

      const onAbort = signal ? () => {
        if (settled) return;
        aborted = true;
        settled = true;
        cleanupListeners();
        terminateProcessTree(child, { platform });
        reject(new WorkerInterruptedError('Local ONNX Whisper aborted by worker shutdown'));
      } : null;

      if (signal && onAbort) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const computedTimeoutMs = (timeoutMs !== null && timeoutMs !== undefined && Number(timeoutMs) > 0)
        ? Number(timeoutMs)
        : computeWhisperTimeoutMs(audioDurationS);
      const safeTimeoutMs = Math.max(50, computedTimeoutMs || DEFAULT_ONNX_WHISPER_TIMEOUT_MS);
      const timer = setTimeout(() => {
        if (settled) return;
        if (stdoutLineBuf.trim()) {
          handleStdoutLine(stdoutLineBuf);
          stdoutLineBuf = '';
        }
        if (settled) return;
        if (!aborted && !signal?.aborted && !parsedError) {
          const atomicResult = readAtomicWhisperOutFile(outPath);
          const recovered = atomicResult || parsedResult;
          if (recovered) {
            settled = true;
            cleanupListeners();
            terminateProcessTree(child, { platform, graceMs: 500 });
            cleanupAttemptTmpDir();
            log(`ONNX Whisper subprocess timed out after ${safeTimeoutMs}ms during teardown after saving valid transcript (${recovered.words.length} words); recovering saved result.`);
            resolve(recovered);
            return;
          }
        }
        timedOut = true;
        settled = true;
        cleanupListeners();
        terminateProcessTree(child, { platform });
        reject(new Error(`Local ONNX Whisper subprocess timed out after ${safeTimeoutMs}ms`));
      }, safeTimeoutMs);

      child.stdout?.on('data', (chunk) => {
        stdoutLineBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        let nlIdx;
        while ((nlIdx = stdoutLineBuf.indexOf('\n')) !== -1) {
          const line = stdoutLineBuf.slice(0, nlIdx);
          stdoutLineBuf = stdoutLineBuf.slice(nlIdx + 1);
          handleStdoutLine(line);
        }
      });

      child.stderr?.on('data', (chunk) => {
        stderrTail += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (stderrTail.length > 4096) {
          stderrTail = stderrTail.slice(-4096);
        }
      });

      child.on('error', (err) => {
        cleanupListeners();
        if (settled) {
          cleanupAttemptTmpDir();
          return;
        }
        settled = true;
        cleanupAttemptTmpDir();
        reject(new Error(`Local ONNX Whisper subprocess failed to start: ${err.message}`));
      });

      child.on('close', (code, sig) => {
        if (settled) {
          cleanupListeners();
          cleanupAttemptTmpDir();
          return;
        }
        settled = true;
        if (stdoutLineBuf.trim()) {
          handleStdoutLine(stdoutLineBuf);
          stdoutLineBuf = '';
        }
        cleanupListeners();

        if (aborted || signal?.aborted) {
          cleanupAttemptTmpDir();
          reject(new WorkerInterruptedError('Local ONNX Whisper aborted by worker shutdown'));
          return;
        }
        if (timedOut) {
          cleanupAttemptTmpDir();
          reject(new Error(`Local ONNX Whisper subprocess timed out after ${safeTimeoutMs}ms`));
          return;
        }
        if (parsedError) {
          cleanupAttemptTmpDir();
          reject(new Error(`Local ONNX Whisper subprocess error: ${parsedError.message || 'Unknown worker error'}`));
          return;
        }

        const atomicResult = readAtomicWhisperOutFile(outPath);
        cleanupAttemptTmpDir();

        if (code === 0 && !sig) {
          if (atomicResult) {
            resolve(atomicResult);
            return;
          }
          if (parsedResult && Array.isArray(parsedResult.words)) {
            resolve(parsedResult);
            return;
          }
        }

        // macOS Apple Silicon onnxruntime-node C++ static destructors can abort (SIGABRT)
        // during Node teardown AFTER the worker already finished and saved --out / stdout result.
        const teardownRecovered = atomicResult || (parsedResult && parsedResult.words.length > 0 ? parsedResult : null);
        if (teardownRecovered) {
          log(`ONNX Whisper child aborted during C++ teardown after saving valid transcript (${teardownRecovered.words.length} words); using saved result${sig ? ` (${sig})` : ` (exit ${code})`}`);
          resolve(teardownRecovered);
          return;
        }

        const errSnippet = stderrTail.trim().slice(-300);
        if (sig) {
          reject(new Error(`Local ONNX Whisper subprocess crashed with signal ${sig}${errSnippet ? `: ${errSnippet}` : ''}`));
        } else if (code !== 0) {
          reject(new Error(`Local ONNX Whisper subprocess exited with code ${code}${errSnippet ? `: ${errSnippet}` : ''}`));
        } else {
          reject(new Error('Local ONNX Whisper subprocess returned missing result payload'));
        }
      });

      child.stdin?.on('error', () => {
        // ignore EPIPE if child crashed before reading stdin
      });
      try {
        child.stdin?.end(JSON.stringify(payload));
      } catch {
        // close/error handler will settle
      }
    });

    if (!result || !Array.isArray(result.words) || result.words.length === 0) {
      return null;
    }
    log(`Local ONNX Whisper (${result.model || effectiveModelId}) extracted ${result.words.length} exact word timestamps.`);
    return {
      method: result.method || 'whisper_onnx_local',
      model: result.model || effectiveModelId,
      text: String(result.text || '').trim() || result.words.map((w) => w.word).join(' '),
      words: result.words,
    };
  } catch (err) {
    if (isInterruptErr(err, signal)) throw err;
    log(`Local ONNX Whisper unavailable/failed (${err?.message || String(err)}); falling back.`);
    return null;
  } finally {
    cleanupAttemptTmpDir();
    if (releaseVoiceSlot) {
      releaseVoiceSlot();
    }
  }
}

function _levenshtein(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array(n + 1);
  const curr = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j += 1) prev[j] = curr[j];
  }
  return prev[n];
}

function _normVocabWord(s) {
  return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * Deterministic post-Whisper proper-noun & brand vocabulary corrector (P1-4 parity with Cloud V2 brand_vocab).
 * Preserves per-word timestamps and leading/trailing punctuation; never mutates ordinary short words.
 */
export function applyPostWhisperVocabulary(words, vocabulary = null) {
  if (!Array.isArray(words) || words.length === 0 || !vocabulary) return words;
  const primaryRaw = Array.isArray(vocabulary)
    ? vocabulary
    : [
        ...(Array.isArray(vocabulary.primary) ? vocabulary.primary : []),
        ...(Array.isArray(vocabulary.all) ? vocabulary.all : []),
      ];
  const terms = [];
  const seenNorm = new Set();
  for (const item of primaryRaw) {
    const raw = typeof item === 'string' ? item.trim() : (typeof item?.term === 'string' ? item.term.trim() : '');
    if (!raw || raw.length > 64) continue;
    const norm = _normVocabWord(raw);
    if (!norm || norm.length < 3 || seenNorm.has(norm)) continue;
    seenNorm.add(norm);
    terms.push({ raw, norm, parts: raw.split(/\s+/).filter(Boolean) });
  }
  if (terms.length === 0) return words;

  const singleTerms = terms.filter((t) => t.parts.length === 1);
  const multiTerms = terms.filter((t) => t.parts.length >= 2 && t.parts.length <= 4);

  const out = words.map((w) => ({ ...w }));

  for (let i = 0; i < out.length; i += 1) {
    for (const mt of multiTerms) {
      if (i + mt.parts.length > out.length) continue;
      let matched = true;
      for (let k = 0; k < mt.parts.length; k += 1) {
        const wn = _normVocabWord(out[i + k].word || out[i + k].w);
        const tn = _normVocabWord(mt.parts[k]);
        if (!wn || !tn) { matched = false; break; }
        const maxDist = tn.length >= 6 ? 1 : 0;
        if (_levenshtein(wn, tn) > maxDist) { matched = false; break; }
      }
      if (matched) {
        for (let k = 0; k < mt.parts.length; k += 1) {
          const orig = String(out[i + k].word || out[i + k].w || '');
          const lead = (orig.match(/^[^\p{L}\p{N}]*/u) || [''])[0];
          const trail = (orig.match(/[^\p{L}\p{N}]*$/u) || [''])[0];
          const rep = `${lead}${mt.parts[k]}${trail}`;
          out[i + k].word = rep;
          if ('w' in out[i + k]) out[i + k].w = rep;
        }
        break;
      }
    }
  }

  for (let i = 0; i < out.length; i += 1) {
    const orig = String(out[i].word || out[i].w || '');
    const wn = _normVocabWord(orig);
    if (!wn) continue;
    let best = null;
    for (const st of singleTerms) {
      if (wn === st.norm) { best = st.raw; break; }
      if (st.norm.length >= 6 && wn.length >= 5 && Math.abs(wn.length - st.norm.length) <= 2 && wn[0] === st.norm[0]) {
        const d = _levenshtein(wn, st.norm);
        const thresh = st.norm.length >= 8 ? 2 : 1;
        if (d <= thresh) { best = st.raw; break; }
      }
    }
    if (best) {
      const lead = (orig.match(/^[^\p{L}\p{N}]*/u) || [''])[0];
      const trail = (orig.match(/[^\p{L}\p{N}]*$/u) || [''])[0];
      const rep = `${lead}${best}${trail}`;
      out[i].word = rep;
      if ('w' in out[i]) out[i].w = rep;
    }
  }
  return out;
}

export async function buildWordsManifest({
  audioPath = null,
  sourceVideoPath = null,
  scriptText = '',
  nativeWordTimings = null,
  language = 'en',
  vocabulary = null,
  fps = 30,
  fallbackDurationS = 5.0,
  workDir,
  runtime = null,
  voiceMutex = null,
  platform = process.platform,
  signal = null,
  tryWhisperFn = tryLocalWhisper,
  tryOnnxWhisperFn = tryLocalOnnxWhisper,
  probeMediaFn = probeMedia,
  log = () => {},
} = {}) {
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Word timing alignment aborted by worker shutdown');
  }
  mkdirSync(workDir, { recursive: true });
  const ffmpegPath = runtime?.ffmpegPath || null;

  let durationS = fallbackDurationS;
  let probedDurationS = null;
  const probeTargets = [];
  if (audioPath && existsSync(audioPath)) probeTargets.push(audioPath);
  if (sourceVideoPath && existsSync(sourceVideoPath) && sourceVideoPath !== audioPath) {
    probeTargets.push(sourceVideoPath);
  }
  if (ffmpegPath && probeTargets.length > 0) {
    for (const probeTarget of probeTargets) {
      try {
        const probed = await probeMediaFn(probeTarget, { ffmpegPath, platform, signal });
        if (probed && Number.isFinite(probed.durationS) && probed.durationS > 0.2) {
          durationS = probed.durationS;
          probedDurationS = round3(probed.durationS);
          break;
        }
      } catch (err) {
        if (isInterruptErr(err, signal)) throw err;
        log(`Media duration probe warning (${path.basename(probeTarget)}): ${err?.message || String(err)}`);
      }
    }
  }
  durationS = Math.max(1.0, round3(durationS));
  const totalFrames = Math.max(fps, Math.ceil(durationS * fps));

  let aligned = null;
  let finalText = String(scriptText || '').trim();

  if (Array.isArray(nativeWordTimings) && nativeWordTimings.length > 0) {
    aligned = alignWordsToSpeech({
      text: finalText,
      durationS,
      nativeWordTimings,
    });
    if (!finalText) finalText = aligned.words.map((w) => w.word).join(' ');
  }

  if (!aligned && audioPath && existsSync(audioPath) && typeof tryWhisperFn === 'function') {
    const asr = await tryWhisperFn({ audioPath, language, audioDurationS: probedDurationS, workDir, platform, signal, log });
    if (asr && Array.isArray(asr.words) && asr.words.length > 0) {
      const norm = normalizeTimedWords(asr.words, durationS);
      if (norm.length > 0) {
        aligned = {
          method: asr.method || 'whisper_local',
          ...(asr.model ? { model: asr.model } : {}),
          words: norm,
          phrases: groupWordsIntoPhrases(norm),
        };
        if (!finalText) finalText = asr.text || norm.map((w) => w.word).join(' ');
      }
    }
  }

  if (!aligned && audioPath && existsSync(audioPath) && typeof tryOnnxWhisperFn === 'function') {
    const asr = await tryOnnxWhisperFn({
      audioPath,
      language,
      audioDurationS: probedDurationS,
      workDir,
      runtime,
      voiceMutex,
      platform,
      signal,
      log,
    });
    if (asr && Array.isArray(asr.words) && asr.words.length > 0) {
      const norm = normalizeTimedWords(asr.words, durationS);
      if (norm.length > 0) {
        aligned = {
          method: asr.method || 'whisper_onnx_local',
          ...(asr.model ? { model: asr.model } : {}),
          words: norm,
          phrases: groupWordsIntoPhrases(norm),
        };
        if (!finalText) finalText = asr.text || norm.map((w) => w.word).join(' ');
      }
    }
  }

  let silenceGaps = null;
  if (!aligned) {
    let speechSegments = [{ start: 0.08, end: Math.max(0.25, durationS - 0.08) }];
    if (audioPath && existsSync(audioPath) && ffmpegPath) {
      try {
        const silences = await detectSilencesRaw(audioPath, {
          ffmpegPath,
          durationS,
          noiseDb: -32,
          minSilenceS: 0.12,
          platform,
          signal,
        });
        speechSegments = silencesToSpeechSegments(silences, durationS);
        silenceGaps = formatSilenceGaps(silences, DEFAULT_SILENCE_GAP_MIN_S);
      } catch (err) {
        if (isInterruptErr(err, signal)) throw err;
        speechSegments = [{ start: 0, end: durationS }];
        silenceGaps = [];
      }
    }
    aligned = alignWordsToSpeech({
      text: finalText,
      durationS,
      speechSegments,
    });
  }

  if (silenceGaps === null) {
    if (audioPath && existsSync(audioPath) && ffmpegPath) {
      silenceGaps = await detectSilenceGaps(audioPath, {
        ffmpegPath,
        durationS,
        minSilenceS: DEFAULT_SILENCE_GAP_MIN_S,
        platform,
        signal,
      });
    } else if (aligned.words.length > 0) {
      silenceGaps = deriveSilenceGapsFromWords(aligned.words, durationS, {
        minSilenceS: DEFAULT_SILENCE_GAP_MIN_S,
      });
    } else {
      silenceGaps = [];
    }
  }

  const correctedWords = (vocabulary && Array.isArray(aligned.words) && aligned.words.length > 0)
    ? applyPostWhisperVocabulary(aligned.words, vocabulary)
    : aligned.words;
  const correctedPhrases = (correctedWords !== aligned.words)
    ? groupWordsIntoPhrases(correctedWords)
    : aligned.phrases;
  const correctedText = (correctedWords !== aligned.words && correctedWords.length > 0)
    ? correctedWords.map((w) => w.word).join(' ')
    : finalText;

  const manifest = {
    version: 1,
    duration_s: durationS,
    duration_probed: probedDurationS !== null,
    fps,
    total_frames: totalFrames,
    method: aligned.method,
    ...(aligned.model ? { model: aligned.model } : {}),
    text: correctedText,
    words: correctedWords,
    phrases: correctedPhrases,
    silence_gaps: silenceGaps,
  };

  const wordsPath = path.join(workDir, 'words.json');
  atomicWriteFile(wordsPath, JSON.stringify(manifest, null, 2) + '\n');
  return { wordsPath, manifest };
}

/**
 * Plan evenly-spaced sample timestamps across [0, durationS) for fast input-seek contact sheets.
 */
export function planContactSheetTimestamps(durationS, count = 6) {
  const safeCount = Math.max(1, Math.round(Number(count) || 6));
  const safeDur = Math.max(0.5, Number(durationS) || 3.0);
  const maxT = Math.max(0, safeDur - 0.05);
  const out = [];
  for (let i = 0; i < safeCount; i += 1) {
    const raw = ((i + 0.5) / safeCount) * safeDur;
    const clamped = Math.max(0, Math.min(maxT, raw));
    out.push(Number(clamped.toFixed(3)));
  }
  return out;
}

/**
 * Build fast input-seek FFmpeg args (-ss <t> -noaccurate_seek BEFORE -i) so extracting
 * a single thumbnail frame from a 5-minute 4K .mov completes in milliseconds instead of decoding the full file.
 */
export function buildSourceContactSheetFrameArgs(videoPath, frameOutPath, {
  timestampS = 0,
  tileWidth = 360,
  threads = computeFfmpegThreads(),
  skipSeek = false,
} = {}) {
  const safeTs = Math.max(0, Number(timestampS) || 0).toFixed(3);
  const safeWidth = Math.max(64, Math.round(Number(tileWidth) || 360));
  const safeThreads = String(Math.max(1, Number(threads) || 1));
  return [
    '-nostdin',
    '-y',
    '-protocol_whitelist', 'file',
    ...(skipSeek ? [] : ['-ss', safeTs, '-noaccurate_seek']),
    '-i', videoPath,
    '-an', '-sn', '-dn',
    '-vf', `scale=${safeWidth}:-2:flags=lanczos`,
    '-frames:v', '1',
    '-q:v', '4',
    '-threads', safeThreads,
    frameOutPath,
  ];
}

export async function extractSourceContactSheet(videoPath, outPath, {
  ffmpegPath,
  durationS = 0,
  platform = process.platform,
  signal = null,
  count = 6,
  tileWidth = 360,
  perFrameTimeoutMs = 15_000,
  totalTimeoutMs = 45_000,
} = {}) {
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Contact sheet extraction aborted by worker shutdown');
  }
  if (!ffmpegPath || !videoPath || !existsSync(videoPath)) return null;
  let dur = Number(durationS) || 0;
  if (dur <= 0) {
    try {
      const info = await probeMedia(videoPath, { ffmpegPath, platform, signal });
      dur = info.durationS;
    } catch (err) {
      if (isInterruptErr(err, signal)) throw err;
      dur = 0;
    }
  }
  const safeDur = Math.max(0.5, dur || 3.0);
  const timestamps = planContactSheetTimestamps(safeDur, count);
  const outDir = path.dirname(outPath);
  mkdirSync(outDir, { recursive: true });
  const threads = computeFfmpegThreads();
  const tmpDir = mkdtempSync(path.join(outDir, '.source_contact-'));
  const deadline = Date.now() + Math.max(5_000, Number(totalTimeoutMs) || 45_000);

  try {
    const captured = [];
    for (let i = 0; i < timestamps.length; i += 1) {
      if (signal?.aborted) {
        throw new WorkerInterruptedError('Contact sheet extraction aborted by worker shutdown');
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 500) break;
      const framePath = path.join(tmpDir, `frame_${String(captured.length).padStart(2, '0')}.jpg`);
      const frameArgs = buildSourceContactSheetFrameArgs(videoPath, framePath, {
        timestampS: timestamps[i],
        tileWidth,
        threads,
      });
      try {
        const res = await runToolCapture(
          ffmpegPath,
          frameArgs,
          { timeoutMs: Math.min(perFrameTimeoutMs, remainingMs), platform, polite: true, signal },
        );
        if (res.code === 0 && existsSync(framePath) && statSync(framePath).size > 0) {
          captured.push(framePath);
        } else {
          try { rmSync(framePath, { force: true }); } catch {}
        }
      } catch (err) {
        try { rmSync(framePath, { force: true }); } catch {}
        if (isInterruptErr(err, signal)) throw err;
      }
    }

    if (captured.length === 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs > 500) {
        const fallbackPath = path.join(tmpDir, 'frame_00.jpg');
        try {
          const res = await runToolCapture(
            ffmpegPath,
            buildSourceContactSheetFrameArgs(videoPath, fallbackPath, {
              tileWidth,
              threads,
              skipSeek: true,
            }),
            { timeoutMs: Math.min(perFrameTimeoutMs, remainingMs), platform, polite: true, signal },
          );
          if (res.code === 0 && existsSync(fallbackPath) && statSync(fallbackPath).size > 0) {
            captured.push(fallbackPath);
          } else {
            try { rmSync(fallbackPath, { force: true }); } catch {}
          }
        } catch (err) {
          try { rmSync(fallbackPath, { force: true }); } catch {}
          if (isInterruptErr(err, signal)) throw err;
        }
      }
    }

    if (captured.length === 0) return null;
    if (captured.length === 1) {
      renameSync(captured[0], outPath);
      return existsSync(outPath) ? outPath : null;
    }

    const cols = Math.min(3, captured.length);
    const rows = Math.ceil(captured.length / cols);
    const tmpSheetPath = path.join(tmpDir, 'sheet.jpg');
    const remainingMs = Math.max(2_000, deadline - Date.now());
    const tileRes = await runToolCapture(
      ffmpegPath,
      [
        '-nostdin',
        '-y',
        '-protocol_whitelist', 'file',
        '-start_number', '0',
        '-i', path.join(tmpDir, 'frame_%02d.jpg'),
        '-vf', `tile=${cols}x${rows}`,
        '-frames:v', '1',
        '-q:v', '4',
        '-threads', String(Math.max(1, Number(threads) || 1)),
        tmpSheetPath,
      ],
      { timeoutMs: Math.min(15_000, remainingMs), platform, polite: true, signal },
    );
    if (tileRes.code === 0 && existsSync(tmpSheetPath) && statSync(tmpSheetPath).size > 0) {
      renameSync(tmpSheetPath, outPath);
      return existsSync(outPath) ? outPath : null;
    }
    return null;
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}
