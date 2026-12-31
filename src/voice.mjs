// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync, statSync, copyFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  modelsDir,
  panfluenceHome,
  runtimeDir,
  spawnTool,
  terminateProcessTree,
  WorkerInterruptedError,
} from './platform.mjs';
import { applyPolitePriority, computeFfmpegThreads } from './resources.mjs';
import { probeMedia } from './transcribe.mjs';

export const KOKORO_MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
export const KOKORO_DEFAULT_DTYPE = 'q8';
export const DEFAULT_KOKORO_TIMEOUT_MS = 180_000;

/**
 * Scale Kokoro-82M synthesis timeout dynamically with script length:
 * minimum 180s (covers cold ONNX load/download), or 180ms/char for long scripts.
 */
export function computeKokoroTimeoutMs(text) {
  const chars = String(text || '').trim().length;
  return Math.max(DEFAULT_KOKORO_TIMEOUT_MS, chars * 180);
}
export const DEFAULT_VOICE_WORKER_SCRIPT = fileURLToPath(new URL('./voice-worker.mjs', import.meta.url));
const VOICE_WORKER_LOG_PREFIX = '__PF_VOICE_LOG__:';
const VOICE_WORKER_RESULT_PREFIX = '__PF_VOICE_RESULT__:';
const VOICE_WORKER_ERROR_PREFIX = '__PF_VOICE_ERROR__:';

export const DEFAULT_KOKORO_VOICE = 'am_michael';
export const DEFAULT_KOKORO_FEMALE_VOICE = 'af_heart';

export const KOKORO_VOICES = Object.freeze({
  am_michael: { id: 'am_michael', label: 'Michael (US Male, Studio Clear)', accent: 'en-US', gender: 'male', grade: 'C+' },
  am_puck: { id: 'am_puck', label: 'Puck (US Male, Bright Fast)', accent: 'en-US', gender: 'male', grade: 'C+' },
  af_heart: { id: 'af_heart', label: 'Heart (US Female, Studio Warm)', accent: 'en-US', gender: 'female', grade: 'A' },
  af_bella: { id: 'af_bella', label: 'Bella (US Female, Crisp)', accent: 'en-US', gender: 'female', grade: 'A-' },
  am_fenrir: { id: 'am_fenrir', label: 'Fenrir (US Male, Deep Bold)', accent: 'en-US', gender: 'male', grade: 'C+' },
  bm_george: { id: 'bm_george', label: 'George (UK Male, Editorial)', accent: 'en-GB', gender: 'male', grade: 'C' },
  af_nicole: { id: 'af_nicole', label: 'Nicole (US Female, Intimate)', accent: 'en-US', gender: 'female', grade: 'B-' },
  af_nova: { id: 'af_nova', label: 'Nova (US Female, Modern)', accent: 'en-US', gender: 'female', grade: 'C' },
  af_sarah: { id: 'af_sarah', label: 'Sarah (US Female, Natural)', accent: 'en-US', gender: 'female', grade: 'C+' },
  bf_emma: { id: 'bf_emma', label: 'Emma (UK Female, Studio)', accent: 'en-GB', gender: 'female', grade: 'B-' },
  bm_daniel: { id: 'bm_daniel', label: 'Daniel (UK Male, Calm)', accent: 'en-GB', gender: 'male', grade: 'C' },
});

const KOKORO_ALIASES = Object.freeze({
  michael: 'am_michael',
  puck: 'am_puck',
  heart: 'af_heart',
  bella: 'af_bella',
  fenrir: 'am_fenrir',
  george: 'bm_george',
  nicole: 'af_nicole',
  nova: 'af_nova',
  sarah: 'af_sarah',
  emma: 'bf_emma',
  daniel: 'bm_daniel',
});

export const EDGE_TTS_VOICES = Object.freeze({
  en: 'en-US-AndrewNeural',
  ru: 'ru-RU-DmitryNeural',
  uk: 'uk-UA-OstapNeural',
  es: 'es-ES-AlvaroNeural',
  fr: 'fr-FR-HenriNeural',
  de: 'de-DE-ConradNeural',
  pt: 'pt-BR-AntonioNeural',
  it: 'it-IT-DiegoNeural',
  pl: 'pl-PL-MarekNeural',
  tr: 'tr-TR-AhmetNeural',
});

export const EDGE_TTS_VOICES_BY_GENDER = Object.freeze({
  male: EDGE_TTS_VOICES,
  female: Object.freeze({
    en: 'en-US-EmmaMultilingualNeural',
    ru: 'ru-RU-SvetlanaNeural',
    uk: 'uk-UA-PolinaNeural',
    es: 'es-ES-ElviraNeural',
    fr: 'fr-FR-DeniseNeural',
    de: 'de-DE-KatjaNeural',
    pt: 'pt-BR-FranciscaNeural',
    it: 'it-IT-ElsaNeural',
    pl: 'pl-PL-ZofiaNeural',
    tr: 'tr-TR-EmelNeural',
  }),
});

const EDGE_VOICE_RE = /^[a-z]{2,3}-[A-Z]{2}-[A-Za-z0-9]+Neural$/;
const EDGE_TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_CHROMIUM_FULL_VERSION = '143.0.3650.75';
const EDGE_CHROMIUM_MAJOR_VERSION = EDGE_CHROMIUM_FULL_VERSION.split('.')[0];
export const EDGE_SEC_MS_GEC_VERSION = `2-${EDGE_CHROMIUM_FULL_VERSION}`;
const EDGE_WS_BASE = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
const EDGE_WS_ORIGIN = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold';
const EDGE_USER_AGENT = (
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36`
  + ` (KHTML, like Gecko) Chrome/${EDGE_CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36`
  + ` Edg/${EDGE_CHROMIUM_MAJOR_VERSION}.0.0.0`
);
const WIN_EPOCH_OFFSET_S = 11644473600;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// Microsoft Edge-TTS v2 Sec-MS-GEC constants (CS64 + keyed SHA-256)
const _SHA256_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
const _SHA256_STATE = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a,
  0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
];
const _SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba,
  0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33,
  0xd258b060, 0x72766564,
];
const _SHA256_ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const _SHA256_ADJUSTMENT = 0xc9dc06a7;
const _SHA256_BLOCK_CONSTANTS = [
  ..._SHA256_ROUND_CONSTANTS.slice(0, 14),
  _SHA256_ADJUSTMENT,
  ..._SHA256_ROUND_CONSTANTS.slice(15),
];
const _SHA256_SIGMA0_ADJUSTMENT = 0x059c0b80;
const _SHA256_SIGMA1_ADJUSTMENT = 0x000b92c0;
const _CS64_COEFFICIENTS = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167],
];
const _CS64_FACTOR = 0x82893933;
const _CS64_ADJUSTMENT0 = 0xf2f90b1a;
const _CS64_ADJUSTMENT1 = 0x0b1a0000;

const _kokoroInstanceCache = new Map();
const _kokoroLoadPromises = new Map();

function isInterruptError(err, signal = null) {
  return Boolean(
    signal?.aborted
    || err instanceof WorkerInterruptedError
    || err?.interrupted
    || err?.name === 'AbortError'
  );
}

export function normalizeLanguage(language) {
  const raw = String(language || '').trim().toLowerCase();
  if (!raw) return 'en';
  const base = raw.split(/[-_]/)[0];
  if (base === 'ua') return 'uk';
  return base || 'en';
}

export function isEnglishLanguage(language) {
  return normalizeLanguage(language) === 'en';
}

function _normalizeGender(gender) {
  const g = String(gender || '').trim().toLowerCase();
  if (g === 'female' || g === 'f') return 'female';
  if (g === 'male' || g === 'm') return 'male';
  return null;
}

function _stripKokoroPrefix(requested) {
  const raw = String(requested || '').trim().toLowerCase();
  if (!raw) return '';
  return raw.startsWith('kokoro:') ? raw.slice('kokoro:'.length).trim() : raw;
}

function _stripEdgePrefix(requested) {
  const raw = String(requested || '').trim();
  if (!raw) return '';
  return raw.toLowerCase().startsWith('edge:') ? raw.slice('edge:'.length).trim() : raw;
}

function _matchKokoroVoice(requested) {
  const raw = _stripKokoroPrefix(requested);
  if (!raw) return null;
  if (KOKORO_VOICES[raw]) return raw;
  if (KOKORO_ALIASES[raw]) return KOKORO_ALIASES[raw];
  return null;
}

function _inferVoiceGender(requested, { gender = null, defaultVoice = null } = {}) {
  const direct = _matchKokoroVoice(requested);
  if (direct && KOKORO_VOICES[direct]?.gender) return KOKORO_VOICES[direct].gender;
  const fallback = _matchKokoroVoice(defaultVoice);
  if (fallback && KOKORO_VOICES[fallback]?.gender) return KOKORO_VOICES[fallback].gender;
  return _normalizeGender(gender) || 'male';
}

export function resolveKokoroVoice(requested, { gender = null, defaultVoice = null } = {}) {
  const direct = _matchKokoroVoice(requested);
  if (direct) return direct;
  const fallback = _matchKokoroVoice(defaultVoice);
  if (fallback) return fallback;
  if (_normalizeGender(gender) === 'female') return DEFAULT_KOKORO_FEMALE_VOICE;
  return DEFAULT_KOKORO_VOICE;
}

export function resolveEdgeVoice(requested, language = 'en', { gender = null, defaultVoice = null } = {}) {
  const stripped = _stripEdgePrefix(requested);
  if (EDGE_VOICE_RE.test(stripped)) return stripped;
  const lang = normalizeLanguage(language);
  const g = _inferVoiceGender(requested, { gender, defaultVoice });
  const table = EDGE_TTS_VOICES_BY_GENDER[g] || EDGE_TTS_VOICES_BY_GENDER.male;
  return table[lang] || table.en;
}

export function selectVoiceEngine({
  mode = 'auto',
  hasRecordedAudio = false,
  narrationInput = null,
  language = 'en',
  voice = null,
  templateVoice = null,
  defaultVoice = null,
  gender = null,
} = {}) {
  const normLang = normalizeLanguage(language);
  const rawVoice = String(voice || '').trim();
  const rawTplVoice = String(templateVoice || '').trim();
  const rawDefVoice = String(defaultVoice || '').trim();
  // Only accept locally supported Kokoro or Edge-TTS voices at each precedence tier so unsupported cloud specs
  // (clone:<id>, elevenlabs:<id>), 'auto', or unknown IDs cleanly fall through brief -> template -> default -> Male.
  const usable = (v) => {
    if (!v) return '';
    if (_matchKokoroVoice(v)) return v;
    if (EDGE_VOICE_RE.test(_stripEdgePrefix(v))) return v;
    return '';
  };
  const reqVoice = usable(rawVoice) || usable(rawTplVoice) || usable(rawDefVoice);
  const edgeCandidate = _stripEdgePrefix(reqVoice);
  const forceEdit = mode === 'edit' || (mode === 'auto' && hasRecordedAudio && narrationInput !== 'script_tts');
  if (forceEdit) {
    return {
      engine: 'edit_mode',
      voiceId: 'recorded_audio',
      language: normLang,
    };
  }
  if (mode === 'edge_tts' || EDGE_VOICE_RE.test(edgeCandidate) || !isEnglishLanguage(normLang)) {
    return {
      engine: 'edge_tts',
      voiceId: resolveEdgeVoice(reqVoice, normLang, { gender, defaultVoice: rawDefVoice }),
      language: normLang,
    };
  }
  const kokoroId = resolveKokoroVoice(reqVoice, { gender, defaultVoice: rawDefVoice });
  return {
    engine: 'kokoro',
    voiceId: kokoroId,
    fallbackVoiceId: resolveEdgeVoice(kokoroId, normLang, { gender, defaultVoice: rawDefVoice }),
    language: 'en',
  };
}

export function escapeXml(text) {
  // Strip XML 1.0 illegal control characters (C0 except TAB/LF/CR) before entity escaping.
  return String(text || '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function _rotr32(v, n) {
  return ((v >>> n) | (v << (32 - n))) >>> 0;
}

function _rol16(v) {
  return (((v << 16) | (v >>> 16)) >>> 0);
}

function _mul32(a, b) {
  return Math.imul(a, b) >>> 0;
}

function _sigma0(v) {
  return (_rotr32(v, 7) ^ _rotr32(v, 18) ^ (v >>> 3)) >>> 0;
}

function _sigma1(v) {
  return (_rotr32(v, 17) ^ _rotr32(v, 19) ^ (v >>> 10)) >>> 0;
}

function _expandSha256Schedule(words, firstWord = 16) {
  for (let i = firstWord; i < 64; i += 1) {
    const x = words[i - 2];
    const y = words[i - 15];
    words[i] = ((_sigma1(x) + words[i - 7] + _sigma0(y) + words[i - 16]) >>> 0);
  }
}

function _sha256Rounds(state, words, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = state;
  const constants = firstRound === 14 ? _SHA256_BLOCK_CONSTANTS : _SHA256_ROUND_CONSTANTS;
  for (let i = firstRound; i < 64; i += 1) {
    const s1 = (_rotr32(e, 6) ^ _rotr32(e, 11) ^ _rotr32(e, 25)) >>> 0;
    const ch = (g ^ (e & (f ^ g))) >>> 0;
    const t1 = (h + s1 + ch + constants[i] + words[i]) >>> 0;
    const s0 = (_rotr32(a, 2) ^ _rotr32(a, 13) ^ _rotr32(a, 22)) >>> 0;
    const maj = ((a & b) | (c & (a | b))) >>> 0;
    const t2 = (s0 + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h];
}

function _sha256Init(data) {
  const words = new Array(64).fill(0);
  words[14] = ((data[0] << 16) | (data[1] << 8) | data[2]) >>> 0;
  words[15] = ((data[3] << 24) | (data[4] << 16) | (data[5] << 8) | data[6]) >>> 0;
  for (let i = 16; i < 30; i += 1) {
    let val = _SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) {
      val += i === 16 ? ((_sigma1(words[i - 2]) ^ _SHA256_SIGMA1_ADJUSTMENT) >>> 0) : _sigma1(words[i - 2]);
    }
    if (i - 7 >= 14) {
      val += words[i - 7];
    }
    if (i - 15 >= 14) {
      val += i === 29 ? ((_sigma0(words[i - 15]) ^ _SHA256_SIGMA0_ADJUSTMENT) >>> 0) : _sigma0(words[i - 15]);
    }
    words[i] = val >>> 0;
  }
  words[30] = (
    _sigma1(words[28])
    + words[23]
    + _sigma0(words[15])
    + words[14]
    + _SHA256_ADJUSTMENT
    - _SHA256_ROUND_CONSTANTS[14]
  ) >>> 0;
  _expandSha256Schedule(words, 31);
  const working = _sha256Rounds(_SHA256_STATE, words, 14);
  return _SHA256_INITIAL.map((x, idx) => (x + working[idx]) >>> 0);
}

function _edgeSha256Digest(data) {
  const length = 57 + data.length;
  const zeroPadLen = (55 - (length % 64) + 64) % 64;
  const tail = data.subarray(7);
  const padded = Buffer.alloc(tail.length + 1 + zeroPadLen + 8);
  tail.copy(padded, 0);
  padded[tail.length] = 0x80;
  const bitLen = BigInt(length) * 8n;
  padded.writeBigUInt64BE(bitLen, padded.length - 8);

  let state = _sha256Init(data.subarray(0, 7));
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = new Array(64);
    for (let j = 0; j < 16; j += 1) {
      words[j] = padded.readUInt32BE(offset + j * 4);
    }
    _expandSha256Schedule(words, 16);
    const working = _sha256Rounds(state, words, 0);
    state = state.map((x, idx) => (x + working[idx]) >>> 0);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i += 1) out.writeUInt32BE(state[i], i * 4);
  return out;
}

function _wordsLe4Even(buf) {
  const rem = (4 - (buf.length % 4)) % 4;
  const padded = rem ? Buffer.concat([buf, Buffer.alloc(rem)]) : buf;
  if (padded.length === 0) return [];
  const words = [];
  for (let i = 0; i < padded.length; i += 4) {
    words.push(padded.readUInt32LE(i));
  }
  if (words.length % 2 === 1) words.push(0);
  return words;
}

function _cs64Digest(data, digest) {
  const keyA = (digest.readUInt32LE(0) | 1) >>> 0;
  const keyB = (digest.readUInt32LE(4) | 1) >>> 0;
  const factors = [_mul32(keyA, _CS64_FACTOR), _mul32(keyB, _CS64_FACTOR)];
  const terms = _CS64_COEFFICIENTS.map(([coeff], idx) => _mul32(coeff, factors[idx % 2]));
  const offsets = _CS64_COEFFICIENTS.map(([, off]) => off >>> 0);

  const prefixed = Buffer.concat([Buffer.from([0]), data]);
  const words = _wordsLe4Even(prefixed);
  for (let idx = 0; idx < words.length; idx += 1) {
    const w = words[idx];
    let term = _mul32(w, idx % 2 === 0 ? keyA : keyB);
    let offset = _mul32(_rol16(w), idx % 2 === 0 ? 0xef0569fb : 0xc31713db);
    if (idx === 0) {
      term = (term + _mul32(_CS64_ADJUSTMENT0, factors[0])) >>> 0;
      offset = (offset + _CS64_ADJUSTMENT1) >>> 0;
    }
    terms.push(term >>> 0);
    offsets.push(offset >>> 0);
  }

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i];
    const y = terms[i + 1];
    let t = _rol16((offsets[i] + x) >>> 0);
    let q = _mul32(t, 0x76f50f34);
    swapAcc = (swapAcc + ((_mul32(_rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0;

    t = _rol16((offsets[i + 1] + y) >>> 0);
    q = _mul32(t, 0x1881ce3c);
    swapLast = (_mul32(_rol16(q), 0x35bd1ec9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (_mul32(state, keyA) + x) >>> 0;
    state = _mul32(_rol16(state), 0xcf98b111);
    state = _mul32(_rol16(state), 0x87085b9f);
    state = _mul32(_rol16(state), 0x12ceb96d);
    state = _mul32(_rol16(state), 0x257e1d83);
    acc = (acc + state) >>> 0;

    t = (_mul32(state, keyB) + y) >>> 0;
    t = _mul32(_rol16(t), 0xa27416f5);
    t = _mul32(_rol16(t), 0xd38396ff);
    state = _mul32(_rol16(_mul32(_rol16(t), 0x7c932b89)), 0xbfa49f69);
    acc = (acc + state) >>> 0;
  }

  const out = Buffer.alloc(8);
  out.writeUInt32LE((swapLast ^ state) >>> 0, 0);
  out.writeUInt32LE((swapAcc ^ acc) >>> 0, 4);
  return out.toString('hex').toUpperCase();
}

/**
 * Compute Microsoft Edge Read Aloud v2 Sec-MS-GEC token ("<16-hex-CS64>-<64-hex-SHA256>").
 */
export function computeSecMsGec(nowMs = Date.now()) {
  let secs = Math.floor(nowMs / 1000) + WIN_EPOCH_OFFSET_S;
  secs -= secs % 300;
  const ticks = BigInt(secs) * 10_000_000n;
  const data = Buffer.from(`${ticks.toString()}${EDGE_TRUSTED_CLIENT_TOKEN}`, 'ascii');
  const digest = _edgeSha256Digest(data);
  const cs64 = _cs64Digest(data, digest);
  return `${cs64}-${digest.toString('hex').toUpperCase()}`;
}

export function buildEdgeHeaders() {
  const muid = randomBytes(16).toString('hex').toUpperCase();
  return {
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    Origin: EDGE_WS_ORIGIN,
    'User-Agent': EDGE_USER_AGENT,
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Language': 'en-US,en;q=0.9',
    Cookie: `muid=${muid};`,
  };
}

function encodeClientWsFrame(opcode, payloadBuf) {
  const mask = randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payloadBuf[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

/**
 * Minimal zero-dependency RFC 6455 TLS WebSocket client over node:https (works on Node >= 20 with custom headers).
 */
export function openEdgeWebSocket(wsUrl, headers = buildEdgeHeaders()) {
  const listeners = new Map();
  const emit = (type, event) => {
    for (const fn of (listeners.get(type) || [])) {
      try { fn(event); } catch {}
    }
  };

  const parsed = new URL(wsUrl);
  const key = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(key + WS_GUID, 'ascii').digest('base64');

  let socket = null;
  let closed = false;
  let recvBuf = Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks = [];

  const handleFrame = (fin, opcode, payload) => {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      if (!closed) {
        closed = true;
        try { socket?.end(encodeClientWsFrame(0x8, Buffer.alloc(0))); } catch {}
        emit('close', { code });
      }
      return;
    }
    if (opcode === 0x9) {
      if (socket && !socket.destroyed) {
        socket.write(encodeClientWsFrame(0x0a, payload));
      }
      return;
    }
    if (opcode === 0x0a) {
      return;
    }
    if (opcode === 0x0) {
      if (!fragOpcode) return;
      fragChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(fragChunks);
        const op = fragOpcode;
        fragOpcode = 0;
        fragChunks = [];
        emit('message', { data: op === 0x1 ? full.toString('utf8') : full });
      }
      return;
    }
    if (!fin) {
      fragOpcode = opcode;
      fragChunks = [payload];
      return;
    }
    emit('message', { data: opcode === 0x1 ? payload.toString('utf8') : payload });
  };

  const drainFrames = () => {
    while (recvBuf.length >= 2) {
      const b0 = recvBuf[0];
      const b1 = recvBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (recvBuf.length < offset + 2) return;
        len = recvBuf.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (recvBuf.length < offset + 8) return;
        len = Number(recvBuf.readBigUInt64BE(offset));
        offset += 8;
      }
      const maskLen = masked ? 4 : 0;
      if (recvBuf.length < offset + maskLen + len) return;
      let payload = recvBuf.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const maskKey = recvBuf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ maskKey[i & 3];
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      recvBuf = recvBuf.subarray(offset + maskLen + len);
      handleFrame(fin, opcode, payload);
    }
  };

  const req = https.request({
    hostname: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 443,
    path: `${parsed.pathname}${parsed.search}`,
    method: 'GET',
    headers: {
      ...headers,
      Host: parsed.host,
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
    },
  });

  req.on('upgrade', (res, sock, head) => {
    if (res.statusCode !== 101 || res.headers['sec-websocket-accept'] !== expectedAccept) {
      sock.destroy();
      const err = new Error(`WebSocket upgrade rejected (status=${res.statusCode})`);
      err.statusCode = res.statusCode;
      err.headers = res.headers;
      emit('error', err);
      return;
    }
    socket = sock;
    if (head && head.length > 0) {
      recvBuf = Buffer.concat([recvBuf, head]);
    }
    sock.on('data', (chunk) => {
      recvBuf = recvBuf.length > 0 ? Buffer.concat([recvBuf, chunk]) : chunk;
      drainFrames();
    });
    sock.on('error', (err) => emit('error', err));
    sock.on('close', () => {
      if (!closed) {
        closed = true;
        emit('close', { code: 1006 });
      }
    });
    emit('open', {});
    if (recvBuf.length > 0) drainFrames();
  });

  req.on('response', (res) => {
    res.resume();
    const err = new Error(`Non-101 WebSocket handshake response (HTTP ${res.statusCode})`);
    err.statusCode = res.statusCode;
    err.headers = res.headers;
    emit('error', err);
  });

  req.on('error', (err) => {
    emit('error', err);
  });

  req.end();

  return {
    binaryType: 'arraybuffer',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    send(msg) {
      if (!socket || socket.destroyed || closed) return;
      const payload = typeof msg === 'string' ? Buffer.from(msg, 'utf8') : Buffer.from(msg);
      const op = typeof msg === 'string' ? 0x1 : 0x2;
      socket.write(encodeClientWsFrame(op, payload));
    },
    close() {
      if (closed) return;
      closed = true;
      try { req.destroy(); } catch {}
      try {
        if (socket && !socket.destroyed) {
          socket.end(encodeClientWsFrame(0x8, Buffer.alloc(0)));
          socket.destroy();
        }
      } catch {}
    },
  };
}

export function writePcm16Wav(outPath, float32Samples, sampleRate = 24000) {
  const numSamples = float32Samples.length;
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16);        // PCM chunk size
  buf.writeUInt16LE(1, 20);         // PCM format
  buf.writeUInt16LE(1, 22);         // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);         // block align
  buf.writeUInt16LE(16, 34);        // bits per sample
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, float32Samples[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, buf);
  return outPath;
}

export function writeSilentWav(outPath, durationSeconds = 1.0, sampleRate = 24000) {
  const count = Math.max(1, Math.round(durationSeconds * sampleRate));
  return writePcm16Wav(outPath, new Float32Array(count), sampleRate);
}

export async function loadKokoroModule({ home = panfluenceHome(), rtDir = runtimeDir(home) } = {}) {
  const candidates = [
    path.join(rtDir, 'node_modules', 'kokoro-js', 'dist', 'kokoro.js'),
    path.join(rtDir, 'node_modules', 'kokoro-js', 'index.js'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      return await import(pathToFileURL(p).href);
    }
  }
  return await import('kokoro-js');
}

async function configureTransformersCacheDir(cacheDir, rtDir) {
  mkdirSync(cacheDir, { recursive: true });
  process.env.HF_HOME = cacheDir;
  process.env.TRANSFORMERS_CACHE = cacheDir;
  const tfCandidates = [
    path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs'),
    path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.js'),
  ];
  for (const p of tfCandidates) {
    if (existsSync(p)) {
      try {
        const tf = await import(pathToFileURL(p).href);
        if (tf?.env) tf.env.cacheDir = cacheDir;
        return;
      } catch {
        // ignore and try generic import
      }
    }
  }
  try {
    const tf = await import('@huggingface/transformers');
    if (tf?.env) tf.env.cacheDir = cacheDir;
  } catch {
    // kokoro-js will still honor HF_HOME / TRANSFORMERS_CACHE
  }
}

export function clearKokoroCache() {
  _kokoroInstanceCache.clear();
  _kokoroLoadPromises.clear();
}

/**
 * In-process Kokoro-82M quantized ONNX synthesis (runs inside isolated src/voice-worker.mjs child
 * process in production, or directly in unit tests injecting a mock loadKokoroFn).
 */
export async function synthesizeWithKokoroInProcess({
  text,
  outPath,
  voice = DEFAULT_KOKORO_VOICE,
  home = panfluenceHome(),
  rtDir = runtimeDir(home),
  cacheDir = modelsDir(home),
  modelId = KOKORO_MODEL_ID,
  dtype = KOKORO_DEFAULT_DTYPE,
  loadKokoroFn = loadKokoroModule,
  log = () => {},
}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('Kokoro TTS requires non-empty text');
  const voiceId = resolveKokoroVoice(voice);
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(path.dirname(outPath), { recursive: true });

  await configureTransformersCacheDir(cacheDir, rtDir);

  const cacheKey = `${cacheDir}::${modelId}::${dtype}`;
  let tts = _kokoroInstanceCache.get(cacheKey);
  if (!tts) {
    let pending = _kokoroLoadPromises.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const mod = await loadKokoroFn({ home, rtDir });
        const KokoroTTS = mod?.KokoroTTS || mod?.default?.KokoroTTS;
        if (!KokoroTTS || typeof KokoroTTS.from_pretrained !== 'function') {
          throw new Error('kokoro-js module does not export KokoroTTS.from_pretrained');
        }
        log(`Loading Kokoro-82M (${dtype}, CPU) into ${cacheDir}...`);
        const loaded = await KokoroTTS.from_pretrained(modelId, { dtype, device: 'cpu' });
        // Keep peak RAM bounded to at most 1 cached Kokoro model instance.
        if (_kokoroInstanceCache.size >= 1 && !_kokoroInstanceCache.has(cacheKey)) {
          _kokoroInstanceCache.clear();
        }
        _kokoroInstanceCache.set(cacheKey, loaded);
        return loaded;
      })().finally(() => {
        _kokoroLoadPromises.delete(cacheKey);
      });
      _kokoroLoadPromises.set(cacheKey, pending);
    }
    tts = await pending;
  }

  const audio = await tts.generate(cleanText, { voice: voiceId });
  if (audio && typeof audio.save === 'function') {
    await audio.save(outPath);
  } else if (audio && audio.audio && audio.sampling_rate) {
    writePcm16Wav(outPath, audio.audio, audio.sampling_rate);
  } else {
    throw new Error('Kokoro TTS returned unexpected audio result');
  }

  return {
    engine: 'kokoro',
    voiceId,
    language: 'en',
    audioPath: outPath,
    modelId,
    cacheDir,
  };
}

/**
 * Out-of-process isolated Kokoro-82M synthesis via src/voice-worker.mjs.
 * Keeps ONNX Runtime C++ threads & native crashes completely outside the main worker event loop,
 * guarantees <=30s lease heartbeats keep firing, releases 100% of ONNX RAM on child exit,
 * and terminates cleanly on timeout or AbortSignal (stop()).
 */
export async function synthesizeWithKokoroSubprocess({
  text,
  outPath,
  voice = DEFAULT_KOKORO_VOICE,
  home = panfluenceHome(),
  rtDir = runtimeDir(home),
  cacheDir = modelsDir(home),
  modelId = KOKORO_MODEL_ID,
  dtype = KOKORO_DEFAULT_DTYPE,
  timeoutMs = null,
  signal = null,
  platform = process.platform,
  workerScript = DEFAULT_VOICE_WORKER_SCRIPT,
  nodePath = process.execPath,
  log = () => {},
}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('Kokoro TTS requires non-empty text');
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Kokoro-82M voice synthesis aborted by worker shutdown');
  }
  const voiceId = resolveKokoroVoice(voice);
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(path.dirname(outPath), { recursive: true });
  // Write to a unique per-attempt temp WAV and atomically rename on success so a late-dying
  // timed-out/aborted child can NEVER delete or overwrite a subsequent Edge-TTS fallback voice.wav.
  const tmpOutPath = `${outPath}.kokoro-${process.pid}-${randomBytes(4).toString('hex')}.tmp.wav`;

  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    const upper = key.toUpperCase();
    if (upper === 'PANFLUENCE_WORKER_TOKEN' || upper === 'PANFLUENCE_TOKEN') {
      delete childEnv[key];
    }
  }
  childEnv.HF_HOME = cacheDir;
  childEnv.TRANSFORMERS_CACHE = cacheDir;
  if (!childEnv.OMP_NUM_THREADS) {
    const cpus = os.cpus()?.length || 4;
    childEnv.OMP_NUM_THREADS = String(Math.min(4, Math.max(1, Math.floor(cpus / 2))));
  }

  const payload = {
    op: 'kokoro',
    text: cleanText,
    outPath: tmpOutPath,
    voice: voiceId,
    home,
    rtDir,
    cacheDir,
    modelId,
    dtype,
  };

  return await new Promise((resolve, reject) => {
    const child = spawn(nodePath, [workerScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: childEnv,
    });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    if (child.pid) {
      applyPolitePriority(child.pid, { platform });
    }

    let settled = false;
    let abortedOrTimedOut = false;
    let stdoutLineBuf = '';
    let stderrTail = '';
    let parsedResult = null;
    let parsedError = null;

    const cleanupPartialOut = () => {
      try { rmSync(tmpOutPath, { force: true }); } catch {}
    };

    const cleanupListeners = () => {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };

    const handleStdoutLine = (rawLine) => {
      const line = rawLine.replace(/\r$/, '');
      if (!line) return;
      if (line.startsWith(VOICE_WORKER_LOG_PREFIX)) {
        try {
          const msg = JSON.parse(line.slice(VOICE_WORKER_LOG_PREFIX.length));
          log(String(msg));
        } catch {}
        return;
      }
      if (line.startsWith(VOICE_WORKER_RESULT_PREFIX)) {
        try {
          parsedResult = JSON.parse(line.slice(VOICE_WORKER_RESULT_PREFIX.length));
        } catch {}
        return;
      }
      if (line.startsWith(VOICE_WORKER_ERROR_PREFIX)) {
        try {
          parsedError = JSON.parse(line.slice(VOICE_WORKER_ERROR_PREFIX.length));
        } catch {}
      }
    };

    const onAbort = signal ? () => {
      if (settled) return;
      settled = true;
      abortedOrTimedOut = true;
      cleanupListeners();
      terminateProcessTree(child, { platform });
      cleanupPartialOut();
      reject(new WorkerInterruptedError('Kokoro-82M voice synthesis aborted by worker shutdown'));
    } : null;

    if (signal && onAbort) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const defaultScaledTimeoutMs = computeKokoroTimeoutMs(cleanText);
    const safeTimeoutMs = (timeoutMs !== null && timeoutMs !== undefined && Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0)
      ? Math.max(50, Number(timeoutMs))
      : defaultScaledTimeoutMs;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      abortedOrTimedOut = true;
      cleanupListeners();
      terminateProcessTree(child, { platform });
      cleanupPartialOut();
      reject(new Error(`Kokoro-82M voice subprocess timed out after ${safeTimeoutMs}ms`));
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
      if (settled) return;
      settled = true;
      cleanupListeners();
      cleanupPartialOut();
      reject(new Error(`Kokoro-82M voice subprocess failed to start: ${err.message}`));
    });

    child.on('close', (code, sig) => {
      if (stdoutLineBuf.trim()) {
        handleStdoutLine(stdoutLineBuf);
        stdoutLineBuf = '';
      }
      cleanupListeners();
      if (abortedOrTimedOut) {
        cleanupPartialOut();
      }
      if (settled) return;
      settled = true;

      if (code === 0 && parsedResult && existsSync(tmpOutPath) && statSync(tmpOutPath).size > 44) {
        try {
          renameSync(tmpOutPath, outPath);
        } catch (renameErr) {
          cleanupPartialOut();
          reject(new Error(`Kokoro-82M failed to finalize WAV output: ${renameErr.message}`));
          return;
        }
        resolve({
          engine: 'kokoro',
          voiceId: parsedResult.voiceId || voiceId,
          language: parsedResult.language || 'en',
          audioPath: outPath,
          modelId: parsedResult.modelId || modelId,
          cacheDir: parsedResult.cacheDir || cacheDir,
        });
        return;
      }

      cleanupPartialOut();
      const errSnippet = stderrTail.trim().slice(-300);
      if (parsedError?.message) {
        reject(new Error(`Kokoro-82M subprocess error: ${parsedError.message}`));
      } else if (sig) {
        reject(new Error(`Kokoro-82M subprocess crashed with signal ${sig}${errSnippet ? `: ${errSnippet}` : ''}`));
      } else if (code !== 0) {
        reject(new Error(`Kokoro-82M subprocess exited with code ${code}${errSnippet ? `: ${errSnippet}` : ''}`));
      } else {
        reject(new Error('Kokoro-82M subprocess produced missing or empty WAV output'));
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
}

/**
 * Primary zero-cost local CPU TTS via Kokoro-82M quantized ONNX (cached once in ~/.panfluence/models/).
 * Runs out-of-process in src/voice-worker.mjs by default so ONNX native threads can never stall
 * heartbeats or crash the parent worker daemon. Direct in-process execution is used only when a
 * caller explicitly injects loadKokoroFn or sets inProcess: true.
 */
export async function synthesizeWithKokoro(opts = {}) {
  if (typeof opts.loadKokoroFn === 'function' || opts.inProcess === true) {
    return await synthesizeWithKokoroInProcess(opts);
  }
  return await synthesizeWithKokoroSubprocess(opts);
}

function _formatEdgeVoiceName(shortVoice) {
  const m = String(shortVoice).match(/^([a-z]{2,})-([A-Z]{2,})-(.+Neural)$/);
  if (!m) return shortVoice;
  let [, lang, region, name] = m;
  const dash = name.indexOf('-');
  if (dash !== -1) {
    region = `${region}-${name.slice(0, dash)}`;
    name = name.slice(dash + 1);
  }
  return `Microsoft Server Speech Text to Speech Voice (${lang}-${region}, ${name})`;
}

function buildEdgeSsml({ text, voice, rate = '+0%', pitch = '+0Hz' }) {
  const safeVoice = resolveEdgeVoice(voice, 'en');
  const fullVoice = _formatEdgeVoiceName(safeVoice);
  const safeRate = /^[+-]\d{1,3}%$/.test(String(rate)) ? String(rate) : '+0%';
  const safePitch = /^[+-]\d{1,3}Hz$/.test(String(pitch)) ? String(pitch) : '+0Hz';
  return (
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>`
    + `<voice name='${fullVoice}'>`
    + `<prosody pitch='${safePitch}' rate='${safeRate}' volume='+0%'>`
    + `${escapeXml(text)}`
    + `</prosody></voice></speak>`
  );
}

const FFMPEG_BANNER_LINE_RE = /^(?:ffmpeg version |\s*built with |\s*configuration:|\s*lib(?:av|sw|postproc)\w+\s+\d+\.|\s*Copyright \(c\))/i;

export function formatFfmpegStderrTail(stderr, maxChars = 400) {
  const raw = String(stderr || '').trim();
  if (!raw) return '';
  const filtered = raw
    .split(/\r?\n/)
    .filter((line) => !FFMPEG_BANNER_LINE_RE.test(line))
    .join('\n')
    .trim();
  const body = filtered || raw;
  return body.length > maxChars ? body.slice(-maxChars).trim() : body;
}

function runFfmpeg(ffmpegPath, args, { cwd, platform = process.platform, timeoutMs = 120_000, signal = null } = {}) {
  if (signal?.aborted) {
    return Promise.reject(new WorkerInterruptedError('ffmpeg aborted by worker shutdown'));
  }
  const baseArgs = args.length > 0 && !args.includes('-hide_banner')
    ? ['-hide_banner', ...args]
    : args;
  const fullArgs = baseArgs.includes('-threads') || baseArgs.length === 0
    ? baseArgs
    : [...baseArgs.slice(0, -1), '-threads', String(computeFfmpegThreads()), baseArgs[baseArgs.length - 1]];
  return new Promise((resolve, reject) => {
    const child = spawnTool(ffmpegPath, fullArgs, {
      cwd,
      platform,
      polite: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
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
      reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 32_768) stderr = stderr.slice(-16_384);
    });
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
      if (code === 0) resolve({ stderr });
      else reject(new Error(`ffmpeg exited ${code}: ${formatFfmpegStderrTail(stderr, 400)}`));
    });
  });
}

function _toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(data);
}

const _EDGE_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const _EDGE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Same-gender language fallbacks ONLY (default voice per language is Male; NEVER cross-gender flip!).
const _EDGE_FALLBACK_VOICES = Object.freeze({
  en: 'en-US-BrianNeural',
  es: 'es-MX-JorgeNeural',
  fr: 'fr-FR-RemyMultilingualNeural',
  de: 'de-DE-KillianNeural',
  pt: 'pt-BR-FabioNeural',
  it: 'it-IT-GiuseppeMultilingualNeural',
});

// Same-gender per-voice fallbacks ONLY when Microsoft transiently resets a specific voice endpoint (ZERO cross-gender swaps).
export const EDGE_VOICE_FALLBACKS = Object.freeze({
  'en-US-AndrewNeural': 'en-US-BrianNeural',
  'en-US-BrianNeural': 'en-US-GuyNeural',
  'en-US-GuyNeural': 'en-US-AndrewNeural',
  'en-GB-RyanNeural': 'en-US-AndrewNeural',
  'en-US-EmmaMultilingualNeural': 'en-US-AvaNeural',
  'en-US-AvaNeural': 'en-US-JennyNeural',
  'en-US-JennyNeural': 'en-US-AriaNeural',
  'en-GB-SoniaNeural': 'en-US-AvaNeural',
  'ru-RU-SvetlanaNeural': 'ru-RU-DariyaNeural',
  'ru-RU-DariyaNeural': 'ru-RU-SvetlanaNeural',
  'es-ES-AlvaroNeural': 'es-MX-JorgeNeural',
  'es-ES-ElviraNeural': 'es-MX-DaliaNeural',
  'de-DE-ConradNeural': 'de-DE-KillianNeural',
  'de-DE-KatjaNeural': 'de-DE-AmalaNeural',
  'fr-FR-HenriNeural': 'fr-FR-RemyMultilingualNeural',
  'fr-FR-DeniseNeural': 'fr-FR-VivienneMultilingualNeural',
});
const _EDGE_VOICE_FALLBACKS = EDGE_VOICE_FALLBACKS;

const _TRANSIENT_EDGE_ERR_RE = /(?:ECONNRESET|ETIMEDOUT|EPIPE|ECONNABORTED|socket hang up|closed unexpectedly)/i;

function _edgeTimestamp(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${_EDGE_DAYS[d.getUTCDay()]} ${_EDGE_MONTHS[d.getUTCMonth()]} ${pad(d.getUTCDate())} ${d.getUTCFullYear()} `
    + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`
  );
}

async function _streamEdgeAudio({
  cleanText,
  voiceId,
  rate,
  pitch,
  WebSocketCtor,
  timeoutMs,
  effectiveNowMs,
  signal = null,
}) {
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Edge-TTS synthesis aborted by worker shutdown');
  }
  const reqId = randomUUID().replace(/-/g, '');
  const secMsGec = computeSecMsGec(effectiveNowMs);
  const wsUrl = (
    `${EDGE_WS_BASE}?TrustedClientToken=${EDGE_TRUSTED_CLIENT_TOKEN}`
    + `&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}`
    + `&ConnectionId=${reqId}`
  );
  const headers = buildEdgeHeaders();

  const audioChunks = [];
  const wordTimings = [];
  await new Promise((resolve, reject) => {
    let settled = false;
    const ws = typeof WebSocketCtor === 'function'
      ? new WebSocketCtor(wsUrl, { headers })
      : openEdgeWebSocket(wsUrl, headers);
    ws.binaryType = 'arraybuffer';

    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      try { ws.close(); } catch {}
      if (err) reject(err);
      else resolve();
    };

    const onAbort = signal ? () => {
      done(new WorkerInterruptedError('Edge-TTS synthesis aborted by worker shutdown'));
    } : null;
    if (signal && onAbort) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      done(new Error(`Edge-TTS timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      const ts = _edgeTimestamp(effectiveNowMs);
      const configMsg = (
        `X-Timestamp:${ts}\r\n`
        + `Content-Type:application/json; charset=utf-8\r\n`
        + `Path:speech.config\r\n\r\n`
        + JSON.stringify({
          context: {
            synthesis: {
              audio: {
                metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'true' },
                outputFormat: 'audio-24khz-96kbitrate-mono-mp3',
              },
            },
          },
        })
      );
      const ssmlMsg = (
        `X-RequestId:${reqId}\r\n`
        + `Content-Type:application/ssml+xml\r\n`
        + `X-Timestamp:${ts}\r\n`
        + `Path:ssml\r\n\r\n`
        + buildEdgeSsml({ text: cleanText, voice: voiceId, rate, pitch })
      );
      ws.send(configMsg);
      ws.send(ssmlMsg);
    });

    ws.addEventListener('message', (event) => {
      const data = event.data;
      if (typeof data === 'string') {
        if (data.includes('Path:audio.metadata')) {
          const splitIdx = data.indexOf('\r\n\r\n');
          if (splitIdx !== -1) {
            try {
              const meta = JSON.parse(data.slice(splitIdx + 4));
              const items = Array.isArray(meta?.Metadata) ? meta.Metadata : [];
              for (const item of items) {
                if (item?.Type === 'WordBoundary' && item?.Data) {
                  const text = String(item.Data?.text?.Text || '').trim();
                  const offsetTicks = Number(item.Data.Offset);
                  const durTicks = Number(item.Data.Duration);
                  if (text && Number.isFinite(offsetTicks) && Number.isFinite(durTicks)) {
                    const start = Math.max(0, Math.round((offsetTicks / 1e7) * 1000) / 1000);
                    const end = Math.max(start + 0.04, Math.round(((offsetTicks + durTicks) / 1e7) * 1000) / 1000);
                    wordTimings.push({ word: text, start, end });
                  }
                }
              }
            } catch {
              // ignore malformed metadata chunk
            }
          }
          return;
        }
        if (data.includes('Path:turn.end')) {
          done(null);
        }
        return;
      }
      const buf = _toBuffer(data);
      if (buf.length < 2) return;
      const headerLen = buf.readUInt16BE(0);
      const headerEnd = 2 + headerLen;
      if (headerEnd > buf.length) return;
      const headerStr = buf.subarray(2, headerEnd).toString('utf8');
      if (headerStr.includes('Path:audio')) {
        const payload = buf.subarray(headerEnd);
        if (payload.length > 0) audioChunks.push(payload);
      }
    });

    ws.addEventListener('error', (err) => {
      const outErr = new Error(`Edge-TTS WebSocket error: ${err?.message || 'connection failed'}`);
      if (err?.statusCode) outErr.statusCode = err.statusCode;
      if (err?.headers) outErr.headers = err.headers;
      done(outErr);
    });

    ws.addEventListener('close', (ev) => {
      if (!settled) {
        if (audioChunks.length > 0) done(null);
        else done(new Error(`Edge-TTS WebSocket closed unexpectedly (code=${ev?.code ?? 'unknown'})`));
      }
    });
  });

  return { audioChunks, wordTimings };
}

/**
 * Free multi-language Microsoft Edge-TTS neural synthesis over TLS WebSocket (pure Node >=20, zero API keys).
 */
export async function synthesizeWithEdgeTts({
  text,
  outPath,
  voice = null,
  language = 'en',
  rate = '+0%',
  pitch = '+0Hz',
  ffmpegPath = null,
  platform = process.platform,
  WebSocketCtor = null,
  timeoutMs = 45_000,
  nowMs = Date.now(),
  signal = null,
}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('Edge-TTS requires non-empty text');
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Edge-TTS synthesis aborted by worker shutdown');
  }
  let voiceId = resolveEdgeVoice(voice, language);
  const normLang = normalizeLanguage(language);

  const attemptOnce = async (vId) => {
    try {
      return await _streamEdgeAudio({
        cleanText,
        voiceId: vId,
        rate,
        pitch,
        WebSocketCtor,
        timeoutMs,
        effectiveNowMs: nowMs,
        signal,
      });
    } catch (err) {
      if (isInterruptError(err, signal)) throw err;
      // Handle Edge-TTS 403 clock skew once using server Date header (same recovery as edge-tts DRM).
      const serverDate = err?.headers?.date || err?.headers?.Date;
      const parsedServerMs = serverDate ? Date.parse(serverDate) : NaN;
      if (err?.statusCode === 403 && Number.isFinite(parsedServerMs)) {
        return await _streamEdgeAudio({
          cleanText,
          voiceId: vId,
          rate,
          pitch,
          WebSocketCtor,
          timeoutMs,
          effectiveNowMs: parsedServerMs,
          signal,
        });
      }
      throw err;
    }
  };

  const attempt = async (vId) => {
    try {
      return await attemptOnce(vId);
    } catch (err) {
      if (isInterruptError(err, signal)) throw err;
      if (_TRANSIENT_EDGE_ERR_RE.test(String(err?.message || ''))) {
        if (!WebSocketCtor) {
          await new Promise((r) => setTimeout(r, 250));
        }
        if (signal?.aborted) {
          throw new WorkerInterruptedError('Edge-TTS synthesis aborted by worker shutdown');
        }
        return await attemptOnce(vId);
      }
      throw err;
    }
  };

  let streamed;
  try {
    streamed = await attempt(voiceId);
  } catch (err) {
    if (isInterruptError(err, signal)) throw err;
    const altVoice = _EDGE_VOICE_FALLBACKS[voiceId] || (!voice ? _EDGE_FALLBACK_VOICES[normLang] : null);
    if (altVoice && altVoice !== voiceId) {
      voiceId = altVoice;
      streamed = await attempt(voiceId);
    } else {
      throw err;
    }
  }
  const audioChunks = Array.isArray(streamed) ? streamed : (streamed?.audioChunks || []);
  const wordTimings = Array.isArray(streamed?.wordTimings) ? streamed.wordTimings : [];

  if (audioChunks.length === 0) {
    throw new Error('Edge-TTS returned zero audio bytes');
  }

  mkdirSync(path.dirname(outPath), { recursive: true });
  const mp3Buf = Buffer.concat(audioChunks);
  const wantWav = path.extname(outPath).toLowerCase() === '.wav';
  if (wantWav && ffmpegPath) {
    const tmpMp3 = `${outPath}.edge.mp3`;
    writeFileSync(tmpMp3, mp3Buf);
    try {
      await runFfmpeg(ffmpegPath, ['-y', '-i', tmpMp3, '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', outPath], { platform, signal });
    } finally {
      try { rmSync(tmpMp3, { force: true }); } catch {}
    }
    return {
      engine: 'edge_tts',
      voiceId,
      language: normalizeLanguage(language),
      audioPath: outPath,
      wordTimings,
    };
  }
  const finalPath = wantWav ? outPath.replace(/\.wav$/i, '.mp3') : outPath;
  writeFileSync(finalPath, mp3Buf);
  return {
    engine: 'edge_tts',
    voiceId,
    language: normalizeLanguage(language),
    audioPath: finalPath,
    wordTimings,
  };
}

/**
 * Edit Mode: extracts the user's own recorded audio track via local ffmpeg (ZERO TTS call needed).
 */
export const MIN_EDIT_MODE_AUDIO_BYTES = 45;
export const MIN_EDIT_MODE_DURATION_S = 0.2;

export async function extractEditModeAudio({
  sourcePath,
  outPath,
  ffmpegPath,
  platform = process.platform,
  signal = null,
  probeMediaFn = probeMedia,
}) {
  if (signal?.aborted) {
    throw new WorkerInterruptedError('Edit mode audio extraction aborted by worker shutdown');
  }
  if (!sourcePath || !existsSync(sourcePath)) {
    throw new Error('Edit mode requires an existing recorded source file');
  }
  if (!ffmpegPath) {
    throw new Error('Edit mode audio extraction requires local ffmpeg');
  }
  let sourceDurationS = 0;
  try {
    const probed = await probeMediaFn(sourcePath, { ffmpegPath, platform, signal });
    if (probed && Number.isFinite(probed.durationS) && probed.durationS > MIN_EDIT_MODE_DURATION_S) {
      sourceDurationS = probed.durationS;
    }
    if (probed && !probed.hasAudio && sourceDurationS > MIN_EDIT_MODE_DURATION_S) {
      return {
        engine: 'edit_mode_silent',
        voiceId: 'none',
        language: 'source',
        audioPath: null,
        durationS: sourceDurationS,
      };
    }
  } catch (err) {
    if (isInterruptError(err, signal)) throw err;
    // proceed to ffmpeg extraction if probe failed unexpectedly
  }
  mkdirSync(path.dirname(outPath), { recursive: true });
  await runFfmpeg(
    ffmpegPath,
    ['-y', '-i', sourcePath, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', outPath],
    { platform, signal },
  );
  const outBytes = existsSync(outPath) ? statSync(outPath).size : 0;
  if (outBytes <= 44) {
    try { rmSync(outPath, { force: true }); } catch {}
    throw new Error(`Edit Mode audio extraction produced empty or missing WAV (${outBytes} bytes)`);
  }
  let extractedDurationS = sourceDurationS;
  try {
    const outProbed = await probeMediaFn(outPath, { ffmpegPath, platform, signal });
    if (outProbed && Number.isFinite(outProbed.durationS) && outProbed.durationS > MIN_EDIT_MODE_DURATION_S) {
      extractedDurationS = outProbed.durationS;
    }
  } catch (err) {
    if (isInterruptError(err, signal)) throw err;
  }
  return {
    engine: 'edit_mode',
    voiceId: 'recorded_audio',
    language: 'source',
    audioPath: outPath,
    ...(extractedDurationS > MIN_EDIT_MODE_DURATION_S ? { durationS: extractedDurationS } : {}),
  };
}

/**
 * Unified local voice preparation for panfluence-worker:
 *  1. Edit Mode: user's own recorded audio via local ffmpeg (zero TTS).
 *  2. English Script Mode: Kokoro-82M ONNX primary -> automatic Edge-TTS fallback.
 *  3. Non-English Script Mode (or explicit *Neural voice): Edge-TTS neural voices directly.
 */
function _normalizeServerWordTimings(wordsManifest) {
  const raw = Array.isArray(wordsManifest?.words)
    ? wordsManifest.words
    : (Array.isArray(wordsManifest) ? wordsManifest : null);
  if (!raw || raw.length === 0) return null;
  const out = [];
  for (const w of raw) {
    if (!w || typeof w !== 'object') continue;
    const word = String(w.word ?? w.w ?? '').trim();
    if (!word) continue;
    const start = Number(w.start);
    const end = Number(w.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    out.push({ word, start: Math.max(0, start), end: Math.max(Math.max(0, start), end) });
  }
  return out.length > 0 ? out : null;
}

export async function prepareVoiceTrack({
  brief = {},
  template = null,
  defaultVoice = null,
  gender = null,
  serverVoicePath = null,
  voiceAudioUrl = null,
  wordsManifest = null,
  downloadVoiceFn = null,
  sourceAudioPath = null,
  workDir,
  runtime = {},
  dryRun = false,
  platform = process.platform,
  signal = null,
  kokoroFn = synthesizeWithKokoro,
  edgeTtsFn = synthesizeWithEdgeTts,
  extractAudioFn = extractEditModeAudio,
  probeMediaFn = probeMedia,
  log = () => {},
} = {}) {
  const scriptText = String(brief.script_text || '').trim();
  const hasRecordedAudio = Boolean(sourceAudioPath && existsSync(sourceAudioPath));
  const choice = selectVoiceEngine({
    hasRecordedAudio,
    narrationInput: brief.narration_input || null,
    language: brief.language || 'en',
    voice: brief.voice || null,
    templateVoice: template?.voice || brief.template_voice || null,
    defaultVoice: defaultVoice || brief.default_voice || null,
    gender: gender || brief.default_gender || brief.inferred_gender || null,
  });

  const outWav = path.join(workDir, 'voice.wav');
  const localServerVoice = typeof serverVoicePath === 'string' && serverVoicePath.trim() ? serverVoicePath.trim() : null;
  const serverUrl = typeof voiceAudioUrl === 'string' && voiceAudioUrl.trim() ? voiceAudioUrl.trim() : null;
  const serverWordTimings = _normalizeServerWordTimings(wordsManifest);

  // F604 operator ElevenLabs hook: when the server provides a pre-synthesized voice_audio_url
  // (downloaded & checksum-verified in Stage 1 or via downloadVoiceFn), use it and skip local Kokoro/Edge-TTS.
  if ((localServerVoice || serverUrl) && choice.engine !== 'edit_mode' && choice.engine !== 'none') {
    const serverVoiceId = String(brief.voice || wordsManifest?.voice || 'server_voice').trim() || 'server_voice';
    const serverLang = normalizeLanguage(brief.language || wordsManifest?.language || choice.language);
    mkdirSync(path.dirname(outWav), { recursive: true });
    if (localServerVoice) {
      if (!existsSync(localServerVoice) || statSync(localServerVoice).size === 0) {
        throw new Error('Verified server voice audio file is missing or empty');
      }
      log(`Voice: Using server-synthesized voice (${serverVoiceId})...`);
      copyFileSync(localServerVoice, outWav);
      return {
        engine: 'server_voice',
        voiceId: serverVoiceId,
        language: serverLang,
        audioPath: outWav,
        wordTimings: serverWordTimings,
        wordsManifest: wordsManifest || null,
        ...(dryRun ? { dryRun: true } : {}),
      };
    }
    if (dryRun) {
      if (typeof downloadVoiceFn === 'function') {
        await downloadVoiceFn(serverUrl, outWav);
      } else {
        writeSilentWav(outWav, 0.5, 24000);
      }
      return {
        engine: 'server_voice',
        voiceId: serverVoiceId,
        language: serverLang,
        audioPath: outWav,
        wordTimings: serverWordTimings,
        wordsManifest: wordsManifest || null,
        dryRun: true,
      };
    }
    if (typeof downloadVoiceFn !== 'function') {
      throw new Error('Server voice_audio_url provided without downloadVoiceFn');
    }
    log(`Voice: Downloading server-synthesized voice (${serverVoiceId})...`);
    await downloadVoiceFn(serverUrl, outWav);
    if (!existsSync(outWav) || statSync(outWav).size === 0) {
      throw new Error('Downloaded server voice audio file is missing or empty');
    }
    return {
      engine: 'server_voice',
      voiceId: serverVoiceId,
      language: serverLang,
      audioPath: outWav,
      wordTimings: serverWordTimings,
      wordsManifest: wordsManifest || null,
    };
  }

  if (dryRun) {
    if (choice.engine === 'edit_mode') {
      if (runtime?.ffmpegPath && sourceAudioPath && existsSync(sourceAudioPath)) {
        try {
          const probed = await probeMedia(sourceAudioPath, { ffmpegPath: runtime.ffmpegPath, platform });
          if (!probed.hasAudio) {
            return {
              engine: 'edit_mode_silent',
              voiceId: 'none',
              language: choice.language,
              audioPath: null,
              durationS: probed.durationS || 0,
            };
          }
        } catch {}
      }
      return { engine: 'edit_mode', voiceId: 'recorded_audio', language: choice.language, audioPath: sourceAudioPath };
    }
    if (!scriptText) {
      return { engine: 'none', voiceId: null, language: choice.language, audioPath: null };
    }
    writeSilentWav(outWav, 0.5, 24000);
    return { engine: choice.engine, voiceId: choice.voiceId, language: choice.language, audioPath: outWav, dryRun: true };
  }

  if (choice.engine === 'edit_mode') {
    log('Voice: Edit Mode — using recorded source audio via local ffmpeg (zero TTS).');
    const probeDurationIfPossible = async (targetPath) => {
      if (!targetPath || !existsSync(targetPath) || !runtime?.ffmpegPath) return null;
      try {
        const p = await probeMediaFn(targetPath, { ffmpegPath: runtime.ffmpegPath, platform, signal });
        return (p && Number.isFinite(p.durationS) && p.durationS > MIN_EDIT_MODE_DURATION_S) ? p.durationS : 0;
      } catch (err) {
        if (isInterruptError(err, signal)) throw err;
        return 0;
      }
    };

    let lastFailure = 'unknown error';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal?.aborted) {
        throw new WorkerInterruptedError('Edit mode audio extraction aborted by worker shutdown');
      }
      try {
        const res = await extractAudioFn({
          sourcePath: sourceAudioPath,
          outPath: outWav,
          ffmpegPath: runtime.ffmpegPath,
          platform,
          signal,
        });
        if (res?.engine === 'edit_mode_silent') {
          let dur = Number(res.durationS) || 0;
          if (!(dur > MIN_EDIT_MODE_DURATION_S)) {
            const probedSrc = await probeDurationIfPossible(sourceAudioPath);
            if (probedSrc && probedSrc > MIN_EDIT_MODE_DURATION_S) dur = probedSrc;
          }
          if (dur > MIN_EDIT_MODE_DURATION_S) {
            return { ...res, durationS: dur };
          }
          lastFailure = `silent source video duration is invalid (${dur}s <= ${MIN_EDIT_MODE_DURATION_S}s)`;
        } else {
          const audioPath = res?.audioPath || null;
          const bytes = audioPath && existsSync(audioPath) ? statSync(audioPath).size : 0;
          if (bytes > 44) {
            let dur = Number(res?.durationS) || 0;
            if (!(dur > MIN_EDIT_MODE_DURATION_S) && runtime?.ffmpegPath) {
              const probedAudio = await probeDurationIfPossible(audioPath);
              if (probedAudio && probedAudio > MIN_EDIT_MODE_DURATION_S) {
                dur = probedAudio;
              } else {
                const probedSrc = await probeDurationIfPossible(sourceAudioPath);
                if (probedSrc && probedSrc > MIN_EDIT_MODE_DURATION_S) dur = probedSrc;
              }
            }
            const durationOk = dur > MIN_EDIT_MODE_DURATION_S
              || (!runtime?.ffmpegPath && res?.durationS === undefined);
            if (durationOk) {
              return {
                ...res,
                ...(dur > MIN_EDIT_MODE_DURATION_S ? { durationS: dur } : {}),
              };
            }
            lastFailure = `probed audio/source duration is invalid (${dur}s <= ${MIN_EDIT_MODE_DURATION_S}s)`;
          } else {
            lastFailure = `extracted audio missing or empty (${bytes} bytes <= 44)`;
          }
          if (audioPath === outWav && existsSync(outWav)) {
            try { rmSync(outWav, { force: true }); } catch {}
          }
        }
      } catch (err) {
        if (isInterruptError(err, signal)) throw err;
        lastFailure = err?.message || String(err);
        if (existsSync(outWav)) {
          try { rmSync(outWav, { force: true }); } catch {}
        }
      }
      if (attempt === 0) {
        log(`Voice: Edit Mode audio/duration validation failed (${lastFailure}); retrying once...`);
      }
    }
    throw new Error(`Edit Mode audio/duration check failed for ${path.basename(sourceAudioPath || 'source')}: ${lastFailure}`);
  }

  if (!scriptText) {
    return { engine: 'none', voiceId: null, language: choice.language, audioPath: null };
  }

  if (choice.engine === 'kokoro') {
    try {
      log(`Voice: Synthesizing locally with Kokoro-82M (${choice.voiceId}, CPU ONNX)...`);
      return await kokoroFn({
        text: scriptText,
        outPath: outWav,
        voice: choice.voiceId,
        timeoutMs: computeKokoroTimeoutMs(scriptText),
        home: runtime.home || panfluenceHome(),
        rtDir: runtime.runtimeDir || runtimeDir(runtime.home || panfluenceHome()),
        cacheDir: runtime.modelsDir || modelsDir(runtime.home || panfluenceHome()),
        signal,
        platform,
        log,
      });
    } catch (err) {
      if (isInterruptError(err, signal)) {
        throw err;
      }
      log(`Kokoro-82M unavailable (${err.message}); falling back automatically to Edge-TTS (${choice.fallbackVoiceId})...`);
      const res = await edgeTtsFn({
        text: scriptText,
        outPath: outWav,
        voice: choice.fallbackVoiceId,
        language: choice.language,
        ffmpegPath: runtime.ffmpegPath,
        platform,
        signal,
      });
      return { ...res, fallbackFrom: 'kokoro' };
    }
  }

  log(`Voice: Synthesizing with Edge-TTS (${choice.voiceId}, lang=${choice.language})...`);
  return await edgeTtsFn({
    text: scriptText,
    outPath: outWav,
    voice: choice.voiceId,
    language: choice.language,
    ffmpegPath: runtime.ffmpegPath,
    platform,
    signal,
  });
}
