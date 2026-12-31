// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWriteFile } from './checkpoint.mjs';
import { panfluenceHome, runtimeDir, spawnTool, terminateProcessTree } from './platform.mjs';

export const WHISPER_WORKER_LOG_PREFIX = '__PF_WHISPER_LOG__:';
export const WHISPER_WORKER_RESULT_PREFIX = '__PF_WHISPER_RESULT__:';
export const WHISPER_WORKER_ERROR_PREFIX = '__PF_WHISPER_ERROR__:';

export const DEFAULT_WHISPER_MODEL = 'onnx-community/whisper-base_timestamped';
export const DEFAULT_WHISPER_DTYPE = 'q8';
export const WHISPER_SAMPLE_RATE = 16000;
export const DEFAULT_WHISPER_DISPOSE_TIMEOUT_MS = 500;

export function computeWhisperThreads(cpuCount = os.cpus()?.length || 4) {
  const cpus = Number(cpuCount);
  if (!Number.isFinite(cpus) || cpus <= 1) return 1;
  return Math.min(4, Math.max(1, Math.floor(cpus / 2)));
}
const MAX_PCM_BYTES = 512 * 1024 * 1024; // 512 MiB (~133 min of 16kHz mono f32)

let exiting = false;
let resultDelivered = false;
const activeFfmpegChildren = new Set();

const WHISPER_SUPPORTED_LANGUAGES = new Set([
  'en', 'zh', 'de', 'es', 'ru', 'ko', 'fr', 'ja', 'pt', 'tr',
  'pl', 'ca', 'nl', 'ar', 'sv', 'it', 'id', 'hi', 'fi', 'vi',
  'he', 'uk', 'el', 'ms', 'cs', 'ro', 'da', 'hu', 'ta', 'no',
  'th', 'ur', 'hr', 'bg', 'lt', 'la', 'mi', 'ml', 'cy', 'sk',
  'te', 'fa', 'lv', 'bn', 'sr', 'az', 'sl', 'kn', 'et', 'mk',
  'br', 'eu', 'is', 'hy', 'ne', 'mn', 'bs', 'kk', 'sq', 'sw',
  'gl', 'mr', 'pa', 'si', 'km', 'sn', 'yo', 'so', 'af', 'oc',
  'ka', 'be', 'tg', 'sd', 'gu', 'am', 'yi', 'lo', 'uz', 'fo',
  'ht', 'ps', 'tk', 'nn', 'mt', 'sa', 'lb', 'my', 'bo', 'tl',
  'mg', 'as', 'tt', 'haw', 'ln', 'ha', 'ba', 'jw', 'su',
]);

const WHISPER_LANGUAGE_ALIASES = {
  ua: 'uk', ukr: 'uk',
  eng: 'en', rus: 'ru', spa: 'es', fra: 'fr', fre: 'fr', deu: 'de', ger: 'de',
  por: 'pt', ita: 'it', jpn: 'ja', kor: 'ko', zho: 'zh', chi: 'zh', cmn: 'zh',
  ara: 'ar', hin: 'hi', tur: 'tr', pol: 'pl', nld: 'nl', dut: 'nl', swe: 'sv',
  nor: 'no', nob: 'no', nb: 'no', nno: 'nn', dan: 'da', fin: 'fi', ces: 'cs',
  cze: 'cs', ron: 'ro', rum: 'ro', hun: 'hu', ell: 'el', gre: 'el', heb: 'he',
  iw: 'he', vie: 'vi', tha: 'th', ind: 'id', in: 'id', msa: 'ms', may: 'ms',
  fil: 'tl', tgl: 'tl', cat: 'ca', hrv: 'hr', bul: 'bg', lit: 'lt', slk: 'sk',
  slo: 'sk', slv: 'sl', srp: 'sr', fas: 'fa', per: 'fa', ben: 'bn', tam: 'ta',
  tel: 'te', urd: 'ur', jav: 'jw', jv: 'jw', mya: 'my', bur: 'my', kat: 'ka',
  geo: 'ka', hye: 'hy', arm: 'hy', kaz: 'kk', bel: 'be', uzb: 'uz', aze: 'az',
  est: 'et', lav: 'lv', sqi: 'sq', alb: 'sq', mkd: 'mk', mac: 'mk', bos: 'bs',
  isl: 'is', ice: 'is', cym: 'cy', wel: 'cy', eus: 'eu', baq: 'eu', glg: 'gl',
  afr: 'af', swa: 'sw', nep: 'ne', mon: 'mn', khm: 'km', lao: 'lo', bod: 'bo',
  tib: 'bo', amh: 'am', mar: 'mr', pan: 'pa', guj: 'gu', kan: 'kn', mal: 'ml',
  sin: 'si', sun: 'su', mlg: 'mg', mri: 'mi', mao: 'mi',
};
const WHISPER_LANGUAGE_NAMES = {
  english: 'en', chinese: 'zh', mandarin: 'zh', german: 'de', spanish: 'es',
  castilian: 'es', russian: 'ru', korean: 'ko', french: 'fr', japanese: 'ja',
  portuguese: 'pt', turkish: 'tr', polish: 'pl', catalan: 'ca', valencian: 'ca',
  dutch: 'nl', flemish: 'nl', arabic: 'ar', swedish: 'sv', italian: 'it',
  indonesian: 'id', hindi: 'hi', finnish: 'fi', vietnamese: 'vi', hebrew: 'he',
  ukrainian: 'uk', greek: 'el', malay: 'ms', czech: 'cs', romanian: 'ro',
  moldavian: 'ro', moldovan: 'ro', danish: 'da', hungarian: 'hu', tamil: 'ta',
  norwegian: 'no', thai: 'th', urdu: 'ur', croatian: 'hr', bulgarian: 'bg',
  lithuanian: 'lt', latin: 'la', maori: 'mi', malayalam: 'ml', welsh: 'cy',
  slovak: 'sk', telugu: 'te', persian: 'fa', farsi: 'fa', latvian: 'lv',
  bengali: 'bn', serbian: 'sr', azerbaijani: 'az', slovenian: 'sl', kannada: 'kn',
  estonian: 'et', macedonian: 'mk', breton: 'br', basque: 'eu', icelandic: 'is',
  armenian: 'hy', nepali: 'ne', mongolian: 'mn', bosnian: 'bs', kazakh: 'kk',
  albanian: 'sq', swahili: 'sw', galician: 'gl', marathi: 'mr', punjabi: 'pa',
  panjabi: 'pa', sinhala: 'si', sinhalese: 'si', khmer: 'km', shona: 'sn',
  yoruba: 'yo', somali: 'so', afrikaans: 'af', occitan: 'oc', georgian: 'ka',
  belarusian: 'be', tajik: 'tg', sindhi: 'sd', gujarati: 'gu', amharic: 'am',
  yiddish: 'yi', lao: 'lo', uzbek: 'uz', faroese: 'fo', 'haitian creole': 'ht',
  haitian: 'ht', pashto: 'ps', pushto: 'ps', turkmen: 'tk', nynorsk: 'nn',
  maltese: 'mt', sanskrit: 'sa', luxembourgish: 'lb', letzeburgesch: 'lb',
  myanmar: 'my', burmese: 'my', tibetan: 'bo', tagalog: 'tl', filipino: 'tl',
  malagasy: 'mg', assamese: 'as', tatar: 'tt', hawaiian: 'haw', lingala: 'ln',
  hausa: 'ha', bashkir: 'ba', javanese: 'jw', sundanese: 'su',
};


function terminateActiveFfmpegChildren(platform = process.platform) {
  for (const child of activeFfmpegChildren) {
    try {
      terminateProcessTree(child, { platform, graceMs: 0 });
    } catch {}
    try {
      child.kill('SIGKILL');
    } catch {}
  }
  activeFfmpegChildren.clear();
}

function writeLine(prefix, payload, cb) {
  try {
    process.stdout.write(`\n${prefix}${JSON.stringify(payload)}\n`, cb);
  } catch {
    if (typeof cb === 'function') cb();
  }
}

function writeLineAsync(prefix, payload) {
  return new Promise((resolve) => {
    writeLine(prefix, payload, () => resolve());
  });
}

export function parseWhisperWorkerOutArg(argv = process.argv.slice(2)) {
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i] ?? '');
    if (arg.startsWith('--out=')) {
      const val = arg.slice('--out='.length).trim();
      return val || null;
    }
    if (arg === '--out' && i + 1 < list.length) {
      const val = String(list[i + 1] ?? '').trim();
      return val || null;
    }
  }
  return null;
}

export function writeAtomicWhisperResult(outPath, result, { platform = process.platform } = {}) {
  if (!outPath || typeof outPath !== 'string') return false;
  const payload = {
    ok: true,
    text: String(result?.text || ''),
    words: Array.isArray(result?.words) ? result.words : [],
    method: String(result?.method || 'whisper_onnx_local'),
    model: String(result?.model || DEFAULT_WHISPER_MODEL),
  };
  atomicWriteFile(outPath, `${JSON.stringify(payload)}\n`, { platform });
  return true;
}

async function readStdinUtf8() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function exitWithError(err) {
  if (exiting) return;
  exiting = true;
  const payload = {
    name: err?.name || 'Error',
    message: err?.message || String(err),
  };
  writeLine(WHISPER_WORKER_ERROR_PREFIX, payload, () => {
    process.exit(1);
  });
}

export function normalizeWhisperLanguage(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'auto' || trimmed === 'source') return null;
  if (Object.prototype.hasOwnProperty.call(WHISPER_LANGUAGE_NAMES, trimmed)) {
    return WHISPER_LANGUAGE_NAMES[trimmed];
  }
  const m = trimmed.match(/^([a-z]{2,3})(?:[-_][a-z0-9]+)?$/);
  if (!m) return null;
  const mapped = WHISPER_LANGUAGE_ALIASES[m[1]] || m[1];
  return WHISPER_SUPPORTED_LANGUAGES.has(mapped) ? mapped : null;
}

export function decodeAudioToFloat32Pcm16k(audioPath, {
  ffmpegPath = 'ffmpeg',
  platform = process.platform,
  timeoutMs = 120_000,
  maxPcmBytes = MAX_PCM_BYTES,
} = {}) {
  if (!audioPath || !existsSync(audioPath)) {
    return Promise.reject(new Error(`Audio file not found for Whisper decode: ${audioPath}`));
  }
  const pcmFmt = os.endianness() === 'BE' ? 'f32be' : 'f32le';
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'error',
    '-i', audioPath,
    '-vn', '-sn', '-dn',
    '-ac', '1',
    '-ar', String(WHISPER_SAMPLE_RATE),
    '-f', pcmFmt,
    'pipe:1',
  ];

  return new Promise((resolve, reject) => {
    const child = spawnTool(ffmpegPath, args, {
      platform,
      polite: true,
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeFfmpegChildren.add(child);
    const chunks = [];
    let totalBytes = 0;
    let stderrTail = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      activeFfmpegChildren.delete(child);
    };

    const safeTimeoutMs = Math.max(5_000, Number(timeoutMs) || 120_000);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateProcessTree(child, { platform });
      reject(new Error(`FFmpeg 16kHz PCM decode timed out after ${safeTimeoutMs}ms`));
    }, safeTimeoutMs);

    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxPcmBytes) {
        settled = true;
        cleanup();
        terminateProcessTree(child, { platform });
        reject(new Error(`Decoded PCM exceeded ${maxPcmBytes} byte safety limit`));
        return;
      }
      chunks.push(buf);
    });

    child.stderr?.on('data', (chunk) => {
      stderrTail += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderrTail.length > 2048) stderrTail = stderrTail.slice(-2048);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`FFmpeg PCM decode failed to start: ${err.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        reject(new Error(`FFmpeg PCM decode exited with code ${code}${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`));
        return;
      }
      const rawBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
      const usableBytes = rawBuf.byteLength - (rawBuf.byteLength % 4);
      if (usableBytes <= 0) {
        resolve(new Float32Array(0));
        return;
      }
      if (rawBuf.byteOffset % 4 === 0) {
        resolve(new Float32Array(rawBuf.buffer, rawBuf.byteOffset, usableBytes / 4));
      } else {
        const aligned = new Uint8Array(usableBytes);
        aligned.set(rawBuf.subarray(0, usableBytes));
        resolve(new Float32Array(aligned.buffer, 0, usableBytes / 4));
      }
    });
  });
}

export async function loadTransformersModule({
  home = panfluenceHome(),
  rtDir = runtimeDir(home),
  transformersRef = null,
} = {}) {
  const candidates = [];
  if (transformersRef && transformersRef !== '@huggingface/transformers' && existsSync(transformersRef)) {
    candidates.push(transformersRef);
  }
  candidates.push(
    path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs'),
    path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.js'),
    path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.cjs'),
  );
  for (const p of candidates) {
    if (existsSync(p)) {
      return await import(pathToFileURL(p).href);
    }
  }
  return await import('@huggingface/transformers');
}

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

export function extractWordsFromWhisperChunks(chunks, audioDurationS = 0) {
  const list = Array.isArray(chunks) ? chunks : [];
  const safeDur = Math.max(0, Number(audioDurationS) || 0);
  const words = [];
  let prevEnd = 0;

  for (let i = 0; i < list.length; i += 1) {
    const chunk = list[i];
    const rawText = String(chunk?.text || chunk?.word || '').trim();
    if (!rawText) continue;

    const ts = Array.isArray(chunk?.timestamp) ? chunk.timestamp : [chunk?.start, chunk?.end];
    const rawStart = (ts[0] !== null && ts[0] !== undefined && ts[0] !== '') ? Number(ts[0]) : NaN;
    const rawEnd = (ts[1] !== null && ts[1] !== undefined && ts[1] !== '') ? Number(ts[1]) : NaN;

    let start = Number.isFinite(rawStart) ? Math.max(0, rawStart) : prevEnd;
    let end = Number.isFinite(rawEnd) ? Math.max(start, rawEnd) : NaN;
    if (!Number.isFinite(end)) {
      const nextChunk = list[i + 1];
      const nextTs = Array.isArray(nextChunk?.timestamp) ? nextChunk.timestamp : [nextChunk?.start, nextChunk?.end];
      const nextStart = (nextTs[0] !== null && nextTs[0] !== undefined && nextTs[0] !== '') ? Number(nextTs[0]) : NaN;
      if (Number.isFinite(nextStart) && nextStart > start) {
        end = nextStart;
      } else if (safeDur > start) {
        end = safeDur;
      } else {
        end = start + 0.25;
      }
    }
    if (end <= start) end = start + 0.04;

    const tokens = rawText.split(/\s+/).filter(Boolean);
    if (tokens.length === 1) {
      words.push({ word: tokens[0], start: round3(start), end: round3(end) });
    } else if (tokens.length > 1) {
      // Segment-level fallback: distribute tokens proportionally across [start, end]
      const weights = tokens.map((t) => Math.max(1, t.replace(/[^\p{L}\p{N}]/gu, '').length));
      const totalWeight = weights.reduce((a, b) => a + b, 0) || tokens.length;
      const span = Math.max(0.04 * tokens.length, end - start);
      let acc = 0;
      for (let t = 0; t < tokens.length; t += 1) {
        const wStart = start + (acc / totalWeight) * span;
        acc += weights[t];
        const wEnd = start + (acc / totalWeight) * span;
        words.push({
          word: tokens[t],
          start: round3(wStart),
          end: round3(Math.max(wStart + 0.02, wEnd)),
        });
      }
    }
    prevEnd = end;
  }

  return words;
}

export async function transcribeWithOnnxWhisperInProcess({
  audioPath,
  ffmpegPath = 'ffmpeg',
  language = null,
  home = panfluenceHome(),
  rtDir = runtimeDir(home),
  cacheDir = path.join(rtDir, 'hf-cache'),
  modelId = DEFAULT_WHISPER_MODEL,
  dtype = DEFAULT_WHISPER_DTYPE,
  transformersRef = null,
  outPath = null,
  onResult = null,
  disposeTimeoutMs = DEFAULT_WHISPER_DISPOSE_TIMEOUT_MS,
  platform = process.platform,
  loadTransformersFn = loadTransformersModule,
  decodePcmFn = decodeAudioToFloat32Pcm16k,
  log = () => {},
} = {}) {
  if (!audioPath || !existsSync(audioPath)) {
    throw new Error(`Whisper ASR audio file does not exist: ${audioPath}`);
  }
  mkdirSync(cacheDir, { recursive: true });
  process.env.HF_HOME = cacheDir;
  process.env.TRANSFORMERS_CACHE = cacheDir;

  const pcm = await decodePcmFn(audioPath, { ffmpegPath, platform });
  if (!pcm || pcm.length === 0) {
    const emptyResult = {
      text: '',
      words: [],
      method: 'whisper_onnx_local',
      model: modelId,
    };
    if (outPath) {
      try {
        writeAtomicWhisperResult(outPath, emptyResult, { platform });
      } catch (writeErr) {
        log(`Warning: failed to write atomic Whisper --out file (${writeErr?.message || String(writeErr)}); continuing via stdout.`);
      }
    }
    if (typeof onResult === 'function') {
      await onResult(emptyResult);
    }
    return emptyResult;
  }
  const audioDurationS = pcm.length / WHISPER_SAMPLE_RATE;

  const tf = await loadTransformersFn({ home, rtDir, transformersRef });
  const pipelineFn = tf?.pipeline || tf?.default?.pipeline;
  if (typeof pipelineFn !== 'function') {
    throw new Error('@huggingface/transformers module does not export pipeline()');
  }
  if (tf?.env) {
    tf.env.cacheDir = cacheDir;
  } else if (tf?.default?.env) {
    tf.default.env.cacheDir = cacheDir;
  }

  const ompThreads = Number(process.env.OMP_NUM_THREADS);
  const intraOpNumThreads = Number.isFinite(ompThreads) && ompThreads >= 1
    ? Math.min(4, Math.floor(ompThreads))
    : computeWhisperThreads(os.cpus()?.length || 4);

  const loadStartMs = Date.now();
  log(`Loading local ONNX Whisper (${modelId}, ${dtype}, CPU, threads=${intraOpNumThreads}) into ${cacheDir}...`);
  const transcriber = await pipelineFn('automatic-speech-recognition', modelId, {
    dtype,
    cache_dir: cacheDir,
    device: 'cpu',
    session_options: {
      intraOpNumThreads,
      interOpNumThreads: 1,
      logSeverityLevel: 3,
      extra: {
        session: {
          intra_op: {
            allow_spinning: '0',
          },
        },
      },
    },
  });
  log(`Local ONNX Whisper model ready in ${((Date.now() - loadStartMs) / 1000).toFixed(1)}s; transcribing ${audioDurationS.toFixed(1)}s audio...`);

  try {
    const normLang = normalizeWhisperLanguage(language);
    const isEnglishOnlyModel = /\.en(?:$|[_-])/.test(String(modelId || ''));
    const baseOpts = {
      chunk_length_s: 30,
      stride_length_s: 5,
      ...(isEnglishOnlyModel ? {} : { task: 'transcribe' }),
      ...(!isEnglishOnlyModel && normLang ? { language: normLang } : {}),
    };

    const runTranscriberWithTimestampFallback = async (opts) => {
      try {
        return await transcriber(pcm, {
          ...opts,
          return_timestamps: 'word',
        });
      } catch (wordTsErr) {
        if (/cross attentions|output_attentions/i.test(String(wordTsErr?.message || ''))) {
          log(`Model ${modelId} lacks cross-attention word timestamps; retrying with segment timestamps.`);
          return await transcriber(pcm, {
            ...opts,
            return_timestamps: true,
          });
        }
        throw wordTsErr;
      }
    };

    const inferStartMs = Date.now();
    let output;
    try {
      output = await runTranscriberWithTimestampFallback(baseOpts);
    } catch (asrErr) {
      if (baseOpts.language && /language.*not supported/i.test(String(asrErr?.message || ''))) {
        log(`Whisper rejected language "${baseOpts.language}"; retrying with auto-detect.`);
        const retryOpts = { ...baseOpts };
        delete retryOpts.language;
        output = await runTranscriberWithTimestampFallback(retryOpts);
      } else {
        throw asrErr;
      }
    }

    const words = extractWordsFromWhisperChunks(output?.chunks, audioDurationS);
    const text = String(output?.text || '').trim() || words.map((w) => w.word).join(' ');
    log(`Local ONNX Whisper inference finished in ${((Date.now() - inferStartMs) / 1000).toFixed(1)}s (${words.length} words); persisting result...`);

    const result = {
      text,
      words,
      method: 'whisper_onnx_local',
      model: modelId,
    };

    // Persist atomic --out result & flush stdout BEFORE calling transcriber.dispose() or exiting,
    // so a macOS onnxruntime-node C++ teardown SIGABRT never discards a completed transcript.
    if (outPath) {
      try {
        writeAtomicWhisperResult(outPath, result, { platform });
      } catch (writeErr) {
        log(`Warning: failed to write atomic Whisper --out file (${writeErr?.message || String(writeErr)}); continuing via stdout.`);
      }
    }
    if (typeof onResult === 'function') {
      await onResult(result);
    }

    return result;
  } finally {
    if (typeof transcriber?.dispose === 'function') {
      const rawDisposeMs = (disposeTimeoutMs === null || disposeTimeoutMs === undefined)
        ? DEFAULT_WHISPER_DISPOSE_TIMEOUT_MS
        : Number(disposeTimeoutMs);
      const safeDisposeMs = Number.isFinite(rawDisposeMs)
        ? Math.max(0, rawDisposeMs)
        : DEFAULT_WHISPER_DISPOSE_TIMEOUT_MS;
      if (safeDisposeMs > 0) {
        let disposeTimer = null;
        try {
          const disposePromise = Promise.resolve().then(() => transcriber.dispose()).catch(() => {});
          await Promise.race([
            disposePromise,
            new Promise((resolve) => {
              disposeTimer = setTimeout(() => {
                log(`Local ONNX Whisper dispose() did not finish within ${safeDisposeMs}ms; skipping teardown wait.`);
                resolve('timeout');
              }, safeDisposeMs);
            }),
          ]);
        } catch {
          // Ignore native teardown errors after result delivery
        } finally {
          if (disposeTimer) clearTimeout(disposeTimer);
        }
      }
    }
  }
}

export async function runWhisperWorkerMain(argv = process.argv.slice(2)) {
  const cliOutPath = parseWhisperWorkerOutArg(argv);
  const raw = (await readStdinUtf8()).trim();
  if (!raw) {
    throw new Error('whisper-worker received empty stdin payload');
  }
  const req = JSON.parse(raw);
  if (req?.op && req.op !== 'whisper') {
    throw new Error(`Unsupported whisper-worker op: ${req.op}`);
  }
  const effectiveOutPath = cliOutPath || (typeof req.outPath === 'string' && req.outPath.trim() ? req.outPath.trim() : null);
  let emittedResult = false;
  await transcribeWithOnnxWhisperInProcess({
    audioPath: req.audioPath,
    ffmpegPath: req.ffmpegPath,
    language: req.language ?? null,
    home: req.home,
    rtDir: req.rtDir,
    cacheDir: req.cacheDir,
    modelId: req.modelId || DEFAULT_WHISPER_MODEL,
    dtype: req.dtype || DEFAULT_WHISPER_DTYPE,
    transformersRef: req.transformersRef || null,
    outPath: effectiveOutPath,
    disposeTimeoutMs: req.disposeTimeoutMs ?? DEFAULT_WHISPER_DISPOSE_TIMEOUT_MS,
    onResult: async (res) => {
      emittedResult = true;
      await writeLineAsync(WHISPER_WORKER_RESULT_PREFIX, res);
      resultDelivered = true;
      exiting = true;
    },
    platform: req.platform || process.platform,
    log: (msg) => {
      writeLine(WHISPER_WORKER_LOG_PREFIX, String(msg));
    },
  });
  exiting = true;
  if (!emittedResult) {
    process.exit(1);
  }
  process.exit(0);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (path.basename(selfPath).toLowerCase() !== 'whisper-worker.mjs') return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(selfPath);
  }
}

if (isMainModule()) {
  const handleShutdownSignal = (sig) => {
    exiting = true;
    terminateActiveFfmpegChildren(process.platform);
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGTERM', () => handleShutdownSignal('SIGTERM'));
  process.on('SIGINT', () => handleShutdownSignal('SIGINT'));
  process.stdout.on('error', () => {
    terminateActiveFfmpegChildren(process.platform);
    process.exit(1);
  });
  process.on('uncaughtException', (err) => {
    terminateActiveFfmpegChildren(process.platform);
    if (resultDelivered) {
      process.exit(0);
    }
    exitWithError(err);
  });
  process.on('unhandledRejection', (reason) => {
    terminateActiveFfmpegChildren(process.platform);
    if (resultDelivered) {
      process.exit(0);
    }
    exitWithError(reason instanceof Error ? reason : new Error(String(reason)));
  });
  runWhisperWorkerMain().catch((err) => {
    terminateActiveFfmpegChildren(process.platform);
    exitWithError(err);
  });
}
