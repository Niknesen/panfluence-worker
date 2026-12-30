import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './checkpoint.mjs';
import { detectCommand, spawnTool, terminateProcessTree, WorkerInterruptedError } from './platform.mjs';
import { computeFfmpegThreads } from './resources.mjs';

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
    if (silences.length === 0) {
      return [{ start: 0, end: durationS }];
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
  } catch (err) {
    if (isInterruptErr(err, signal)) throw err;
    return [{ start: 0, end: durationS }];
  }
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

export async function tryLocalWhisper({
  audioPath,
  language = null,
  workDir,
  platform = process.platform,
  signal = null,
  log = () => {},
} = {}) {
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Local Whisper aborted by worker shutdown');
  }
  if (!audioPath || !existsSync(audioPath)) return null;
  const whisperBin = await detectCommand('whisper', { platform });
  if (!whisperBin) return null;

  const outDir = path.join(workDir, '.whisper_tmp');
  mkdirSync(outDir, { recursive: true });
  try {
    const args = [
      audioPath,
      '--model', 'tiny',
      '--output_format', 'json',
      '--word_timestamps', 'True',
      '--output_dir', outDir,
    ];
    if (language && /^[a-z]{2,3}$/i.test(String(language).trim())) {
      args.push('--language', String(language).trim().toLowerCase());
    }
    const res = await runToolCapture(whisperBin, args, {
      cwd: workDir,
      timeoutMs: 120_000,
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

export async function buildWordsManifest({
  audioPath = null,
  sourceVideoPath = null,
  scriptText = '',
  nativeWordTimings = null,
  language = 'en',
  fps = 30,
  fallbackDurationS = 5.0,
  workDir,
  runtime = null,
  platform = process.platform,
  signal = null,
  tryWhisperFn = tryLocalWhisper,
  log = () => {},
} = {}) {
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Word timing alignment aborted by worker shutdown');
  }
  mkdirSync(workDir, { recursive: true });
  const ffmpegPath = runtime?.ffmpegPath || null;

  let durationS = fallbackDurationS;
  const probeTarget = (audioPath && existsSync(audioPath))
    ? audioPath
    : ((sourceVideoPath && existsSync(sourceVideoPath)) ? sourceVideoPath : null);
  if (probeTarget && ffmpegPath) {
    try {
      const probed = await probeMedia(probeTarget, { ffmpegPath, platform, signal });
      if (probed.durationS > 0.2) durationS = probed.durationS;
    } catch (err) {
      if (isInterruptErr(err, signal)) throw err;
      log(`Media duration probe warning: ${err?.message || String(err)}`);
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
    const asr = await tryWhisperFn({ audioPath, language, workDir, platform, signal, log });
    if (asr && Array.isArray(asr.words) && asr.words.length > 0) {
      const norm = normalizeTimedWords(asr.words, durationS);
      if (norm.length > 0) {
        aligned = {
          method: asr.method || 'whisper_local',
          words: norm,
          phrases: groupWordsIntoPhrases(norm),
        };
        if (!finalText) finalText = asr.text || norm.map((w) => w.word).join(' ');
      }
    }
  }

  if (!aligned) {
    const speechSegments = (audioPath && existsSync(audioPath) && ffmpegPath)
      ? await detectSpeechSegments(audioPath, { ffmpegPath, durationS, platform, signal })
      : [{ start: 0.08, end: Math.max(0.25, durationS - 0.08) }];
    aligned = alignWordsToSpeech({
      text: finalText,
      durationS,
      speechSegments,
    });
  }

  const manifest = {
    version: 1,
    duration_s: durationS,
    fps,
    total_frames: totalFrames,
    method: aligned.method,
    text: finalText,
    words: aligned.words,
    phrases: aligned.phrases,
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
