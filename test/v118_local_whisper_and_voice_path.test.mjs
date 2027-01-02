import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ensureRuntime, tryImportTransformers } from '../src/bootstrap.mjs';
import { computeFileSha256, createEmptyCheckpoint, verifyCheckpointArtifacts, writeCheckpoint } from '../src/checkpoint.mjs';
import { WORKER_VERSION } from '../src/cli.mjs';
import { executeJob } from '../src/pipeline.mjs';
import { buildV2DirectorPrompt, resolveConfinedWorkDirRegularFile, sanitizeMixManifest, stageDirectorWorkspace } from '../src/director.mjs';
import { WorkerInterruptedError } from '../src/platform.mjs';
import { mixMasterAudio, renderV2Timeline, resolveCompositionDuration, resolveEditedVoiceFromMixManifest } from '../src/render.mjs';
import { VoiceMutex } from '../src/resources.mjs';
import {
  buildWordsManifest,
  DEFAULT_WHISPER_WORKER_SCRIPT,
  deriveSilenceGapsFromWords,
  detectSilenceGaps,
  probeMedia,
  tryLocalOnnxWhisper,
} from '../src/transcribe.mjs';
import {
  extractWordsFromWhisperChunks,
  normalizeWhisperLanguage,
  transcribeWithOnnxWhisperInProcess,
} from '../src/whisper-worker.mjs';

function makeTmpDir(prefix = 'pf-v118-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeToneWav(outPath, freqHz = 440, durationS = 2.0, sampleRate = 24000) {
  mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=${freqHz}:sample_rate=${sampleRate}:duration=${durationS}`,
    '-ac', '1', '-c:a', 'pcm_s16le', outPath,
  ], { stdio: 'pipe' });
}

function makeWavWithSilenceGap(outPath, { tone1S = 1.5, silenceS = 1.4, tone2S = 1.5, sampleRate = 24000 } = {}) {
  mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${sampleRate}:duration=${tone1S}`,
    '-f', 'lavfi', '-i', `anullsrc=r=${sampleRate}:cl=mono:d=${silenceS}`,
    '-f', 'lavfi', '-i', `sine=frequency=520:sample_rate=${sampleRate}:duration=${tone2S}`,
    '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]',
    '-map', '[out]', '-ac', '1', '-c:a', 'pcm_s16le', outPath,
  ], { stdio: 'pipe' });
}

function makeFakeTransformersPackage(rtDir, {
  metaOutPath = null,
  emitChatter = false,
  throwCrossAttention = false,
  sleepMs = 0,
} = {}) {
  const distDir = path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'dist');
  mkdirSync(distDir, { recursive: true });
  writeFileSync(
    path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'package.json'),
    JSON.stringify({ name: '@huggingface/transformers', version: '3.8.1', type: 'module' }),
    'utf8',
  );
  const code = `import { writeFileSync } from 'node:fs';
export const env = { cacheDir: null };
export async function pipeline(task, modelId, opts) {
  if (${Boolean(emitChatter)}) {
    process.stdout.write('No language specified - defaulting to English (en).');
  }
  const fn = async (pcm, callOpts) => {
    if (${Boolean(emitChatter)}) {
      process.stdout.write('ORT info chatter without trailing newline');
    }
    const sleepMs = ${Number(sleepMs) || 0};
    if (sleepMs > 0) {
      await new Promise((r) => setTimeout(r, sleepMs));
    }
    if (${Boolean(throwCrossAttention)} && callOpts?.return_timestamps === 'word') {
      throw new Error('Model outputs must contain cross attentions to extract timestamps. This is most likely because the model was not exported with output_attentions=True.');
    }
    const metaOutPath = ${JSON.stringify(metaOutPath)};
    if (metaOutPath) {
      writeFileSync(metaOutPath, JSON.stringify({
        pid: process.pid,
        task,
        modelId,
        dtype: opts?.dtype || null,
        cacheDir: opts?.cache_dir || null,
        envCacheDir: env.cacheDir || null,
        pcmLength: pcm?.length || 0,
        returnTimestamps: callOpts?.return_timestamps,
        language: callOpts?.language || null,
        hasWorkerToken: Object.keys(process.env).some((k) => k.toUpperCase() === 'PANFLUENCE_WORKER_TOKEN'),
        hasToken: Object.keys(process.env).some((k) => k.toUpperCase() === 'PANFLUENCE_TOKEN'),
        ompThreads: process.env.OMP_NUM_THREADS || null,
        hfHome: process.env.HF_HOME || null,
      }), 'utf8');
    }
    if (callOpts?.return_timestamps === true) {
      return {
        text: 'Real freedom starts now.',
        chunks: [{ text: ' Real freedom starts now.', timestamp: [0.1, 2.3] }],
      };
    }
    return {
      text: 'Real freedom starts when you own your time.',
      chunks: [
        { text: ' Real', timestamp: [0.1, 0.4] },
        { text: ' freedom', timestamp: [0.42, 0.85] },
        { text: ' starts', timestamp: [0.88, 1.25] },
        { text: ' when', timestamp: [2.75, 3.0] },
        { text: ' you', timestamp: [3.02, 3.2] },
        { text: ' own', timestamp: [3.22, 3.5] },
        { text: ' your', timestamp: [3.52, 3.75] },
        { text: ' time.', timestamp: [3.78, null] },
      ],
    };
  };
  fn.dispose = async () => {};
  return fn;
}
`;
  writeFileSync(path.join(distDir, 'transformers.node.mjs'), code, 'utf8');
}

function makeFakePlaywrightModule(filePath, { framesRecordedPath = null } = {}) {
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

export const chromium = {
  async launch() {
    return {
      process() { return null; },
      async newContext() {
        let lastT = 0;
        const page = {
          async route() {},
          on() {},
          async goto() {},
          async evaluate(fn, arg) {
            if (arg && typeof arg === 'object' && 't' in arg) {
              lastT = arg.t;
              ${framesRecordedPath ? `appendFileSync(${JSON.stringify(framesRecordedPath)}, Math.round(lastT * 30) + '\\n');` : ''}
              return undefined;
            }
            const src = String(fn);
            if (src.includes('canPlayType')) return true;
            if (src.includes('hasDeterministicSeek')) {
              return { webglRenderer: 'Mock GPU', hasDeterministicSeek: true, pageDurationS: null, videoElementCount: 0 };
            }
            return undefined;
          },
          async screenshot() {
            return makeJpegForTime(lastT);
          },
          async close() {},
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
              async detach() {},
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

describe('F631 v1.1.8: Built-In Local ONNX Whisper ASR + Edited Voice Cut Support', () => {
  it('bumps package.json and WORKER_VERSION to 1.1.8', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.22');
    assert.equal(WORKER_VERSION, '1.1.22');
    assert.equal(existsSync(DEFAULT_WHISPER_WORKER_SCRIPT), true);
  });

  it('ensureRuntime resolves transformersRef without importing ONNX into parent and optionally installs @huggingface/transformers', async () => {
    const tmp = makeTmpDir('pf-v118-boot-');
    try {
      const home1 = path.join(tmp, 'home1');
      const rtDir1 = path.join(home1, 'runtime');
      makeFakeTransformersPackage(rtDir1);
      const ref1 = await tryImportTransformers(rtDir1);
      assert.ok(ref1 && ref1.endsWith('transformers.node.mjs'));

      const rt1 = await ensureRuntime({
        home: home1,
        autoInstall: false,
        execFileFn: async () => { throw new Error('not found'); },
      });
      assert.equal(rt1.transformersRef, ref1);

      // When missing and autoInstall=true, ensureRuntime runs npm install for @huggingface/transformers
      const home2 = path.join(tmp, 'home2');
      const npmCalls = [];
      await ensureRuntime({
        home: home2,
        autoInstall: true,
        platform: 'linux',
        execFileFn: async (cmd, args) => {
          if (cmd === 'which' && args[0] === 'npm') return { stdout: '/usr/bin/npm\\n' };
          if (cmd === 'which' && args[0] === 'ffmpeg') return { stdout: '/usr/bin/ffmpeg\\n' };
          if (cmd === 'which') throw new Error('not found');
          npmCalls.push({ cmd, args });
          return { stdout: '' };
        },
      });
      assert.ok(
        npmCalls.some((c) => Array.isArray(c.args) && c.args.includes('@huggingface/transformers')),
        `Expected npm install @huggingface/transformers, got: ${JSON.stringify(npmCalls)}`,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('whisper-worker.mjs runs out-of-process with leading-newline IPC, secret stripping, OMP cap, VoiceMutex, and cross-attention fallback', async () => {
    const tmp = makeTmpDir('pf-v118-whisper-ipc-');
    const prevWorkerToken = process.env.PANFLUENCE_WORKER_TOKEN;
    const prevLowerToken = process.env.panfluence_token;
    const prevModelEnv = process.env.PANFLUENCE_WHISPER_MODEL;
    try {
      process.env.PANFLUENCE_WORKER_TOKEN = 'secret-worker-token-do-not-leak';
      process.env.panfluence_token = 'secret-lower-token-do-not-leak';
      process.env.PANFLUENCE_WHISPER_MODEL = 'onnx-community/whisper-custom-test';

      const home = path.join(tmp, '.panfluence');
      const rtDir = path.join(home, 'runtime');
      const metaPath = path.join(tmp, 'child-meta.json');
      const wavPath = path.join(tmp, 'input.wav');
      makeToneWav(wavPath, 440, 4.2, 24000);
      makeFakeTransformersPackage(rtDir, { metaOutPath: metaPath, emitChatter: true });

      const mutex = new VoiceMutex();
      const logs = [];
      const res = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        language: 'en-US',
        workDir: tmp,
        runtime: { home, runtimeDir: rtDir, ffmpegPath: 'ffmpeg' },
        voiceMutex: mutex,
        log: (m) => logs.push(m),
      });

      assert.ok(res, 'Expected non-null Whisper result');
      assert.equal(res.method, 'whisper_onnx_local');
      assert.equal(res.model, 'onnx-community/whisper-custom-test');
      assert.equal(res.words.length, 8);
      assert.equal(res.words[0].word, 'Real');
      assert.equal(res.words[7].word, 'time.');
      assert.ok(Number.isFinite(res.words[7].end) && res.words[7].end > res.words[7].start);
      assert.equal(mutex.activeCount, 0, 'VoiceMutex must be released after completion');

      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      assert.notEqual(meta.pid, process.pid, 'Must run out-of-process');
      assert.equal(meta.hasWorkerToken, false, 'PANFLUENCE_WORKER_TOKEN must be stripped');
      assert.equal(meta.hasToken, false, 'PANFLUENCE_TOKEN must be stripped');
      assert.ok(Number(meta.ompThreads) >= 1 && Number(meta.ompThreads) <= 4, `OMP_NUM_THREADS must be capped, got ${meta.ompThreads}`);
      assert.equal(meta.cacheDir, path.join(rtDir, 'hf-cache'));
      assert.equal(meta.hfHome, path.join(rtDir, 'hf-cache'));
      assert.equal(meta.language, 'en');
      assert.ok(meta.pcmLength > 60000, `Expected 16kHz PCM samples for 4.2s audio, got ${meta.pcmLength}`);

      // Test automatic segment-timestamp fallback when a custom model lacks cross-attentions
      const rtDir2 = path.join(tmp, 'rt2');
      const metaPath2 = path.join(tmp, 'child-meta-2.json');
      makeFakeTransformersPackage(rtDir2, { metaOutPath: metaPath2, throwCrossAttention: true });
      const resFallback = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        language: 'en',
        workDir: tmp,
        runtime: { home, runtimeDir: rtDir2, ffmpegPath: 'ffmpeg' },
        modelId: 'onnx-community/whisper-base',
      });
      assert.ok(resFallback);
      assert.equal(resFallback.words.length, 4);
      assert.deepEqual(resFallback.words.map((w) => w.word), ['Real', 'freedom', 'starts', 'now.']);
    } finally {
      if (prevWorkerToken === undefined) delete process.env.PANFLUENCE_WORKER_TOKEN;
      else process.env.PANFLUENCE_WORKER_TOKEN = prevWorkerToken;
      if (prevLowerToken === undefined) delete process.env.panfluence_token;
      else process.env.panfluence_token = prevLowerToken;
      if (prevModelEnv === undefined) delete process.env.PANFLUENCE_WHISPER_MODEL;
      else process.env.PANFLUENCE_WHISPER_MODEL = prevModelEnv;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('tryLocalOnnxWhisper honors AbortSignal tree kill (rethrows WorkerInterruptedError) and falls back to null on crash/unavailable', async () => {
    const tmp = makeTmpDir('pf-v118-whisper-abort-');
    try {
      const wavPath = path.join(tmp, 'a.wav');
      makeToneWav(wavPath, 440, 1.0, 24000);

      // 1. Unavailable transformers -> returns null cleanly
      const emptyRt = path.join(tmp, 'empty-rt');
      mkdirSync(emptyRt, { recursive: true });
      const unavail = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: emptyRt, ffmpegPath: 'ffmpeg' },
      });
      assert.equal(unavail, null);

      // 2. Crash script -> returns null cleanly (graceful degradation)
      const crashWorker = path.join(tmp, 'crash-whisper.mjs');
      writeFileSync(crashWorker, 'process.stderr.write("simulated crash\\n"); process.exit(1);\n', 'utf8');
      const crashed = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: emptyRt, ffmpegPath: 'ffmpeg' },
        workerScript: crashWorker,
      });
      assert.equal(crashed, null);

      // 3. AbortSignal kills hanging child and rethrows WorkerInterruptedError
      const hangWorker = path.join(tmp, 'hang-whisper.mjs');
      writeFileSync(hangWorker, 'setInterval(() => {}, 1000);\n', 'utf8');
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 120);
      await assert.rejects(
        () => tryLocalOnnxWhisper({
          audioPath: wavPath,
          runtime: { runtimeDir: emptyRt, ffmpegPath: 'ffmpeg' },
          workerScript: hangWorker,
          signal: ac.signal,
        }),
        (err) => err instanceof WorkerInterruptedError,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('extractWordsFromWhisperChunks & normalizeWhisperLanguage handle edge cases cleanly', () => {
    assert.equal(normalizeWhisperLanguage('en-US'), 'en');
    assert.equal(normalizeWhisperLanguage('RU'), 'ru');
    assert.equal(normalizeWhisperLanguage('auto'), null);
    assert.equal(normalizeWhisperLanguage('bad lang!'), null);

    const words = extractWordsFromWhisperChunks([
      { text: ' Hello', timestamp: [0.0, 0.3] },
      { text: '  world again ', timestamp: [0.3, 1.1] },
      { text: ' end.', timestamp: [1.2, null] },
    ], 1.6);
    assert.deepEqual(words.map((w) => w.word), ['Hello', 'world', 'again', 'end.']);
    assert.equal(words[3].end, 1.6);
  });

  it('buildWordsManifest transcribes recorded mode (empty script) via local ONNX Whisper + detects real silence_gaps >= 0.6s', async () => {
    const tmp = makeTmpDir('pf-v118-recorded-');
    try {
      const home = path.join(tmp, '.panfluence');
      const rtDir = path.join(home, 'runtime');
      makeFakeTransformersPackage(rtDir);

      const wavPath = path.join(tmp, 'recorded_take.wav');
      makeWavWithSilenceGap(wavPath, { tone1S: 1.5, silenceS: 1.4, tone2S: 1.5 });

      const directGaps = await detectSilenceGaps(wavPath, { ffmpegPath: 'ffmpeg', durationS: 4.4, minSilenceS: 0.6 });
      assert.ok(directGaps.some((g) => g.duration >= 1.2 && g.start >= 1.3 && g.end <= 3.1), `Expected ~1.4s gap, got ${JSON.stringify(directGaps)}`);

      // Recorded mode: scriptText is EMPTY, external whisper CLI returns null -> built-in ONNX Whisper populates words, phrases, text, AND silence_gaps!
      const { wordsPath, manifest } = await buildWordsManifest({
        audioPath: wavPath,
        scriptText: '',
        language: 'en',
        fps: 30,
        workDir: tmp,
        runtime: { home, runtimeDir: rtDir, ffmpegPath: 'ffmpeg' },
        tryWhisperFn: async () => null,
      });

      assert.equal(existsSync(wordsPath), true);
      assert.equal(manifest.method, 'whisper_onnx_local');
      assert.equal(manifest.words.length, 8);
      assert.ok(manifest.phrases.length >= 2);
      assert.equal(manifest.text, 'Real freedom starts when you own your time.');
      assert.ok(Array.isArray(manifest.silence_gaps) && manifest.silence_gaps.length >= 1);
      assert.ok(manifest.silence_gaps.some((g) => g.duration >= 1.2), `Expected >=1.2s silence gap in words.json, got ${JSON.stringify(manifest.silence_gaps)}`);

      for (let i = 1; i < manifest.words.length; i += 1) {
        assert.ok(manifest.words[i].start >= manifest.words[i - 1].end - 0.001);
        assert.ok(manifest.words[i].end > manifest.words[i].start);
      }

      // Word-gap fallback helper works when FFmpeg is absent
      const derived = deriveSilenceGapsFromWords([
        { word: 'One', start: 0.8, end: 1.1 },
        { word: 'Two', start: 2.2, end: 2.6 },
      ], 3.5);
      assert.equal(derived.length, 3);
      assert.equal(derived[0].duration, 0.8);
      assert.equal(derived[1].duration, 1.1);
      assert.equal(derived[2].duration, 0.9);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('sanitizeMixManifest strictly confines voice_path inside workDir (rejects .., abs, symlinks, _style_ref/) and validates voice_segments', () => {
    const tmp = makeTmpDir('pf-v118-mix-confinement-');
    try {
      const workDir = path.join(tmp, 'work');
      const inputsDir = path.join(tmp, 'inputs');
      const outsideDir = path.join(tmp, 'outside');
      mkdirSync(path.join(workDir, 'assets'), { recursive: true });
      mkdirSync(path.join(workDir, '_style_ref'), { recursive: true });
      mkdirSync(inputsDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const validCut = path.join(workDir, 'assets', 'voice_cut.wav');
      const outsideWav = path.join(outsideDir, 'secret.wav');
      const inputsWav = path.join(inputsDir, 'raw.wav');
      const styleRefVid = path.join(workDir, '_style_ref', 'template_preview.mp4');
      const blockedAsset = path.join(workDir, 'assets', 'template_preview.mp4');
      writeFileSync(validCut, 'RIFF');
      writeFileSync(outsideWav, 'RIFF');
      writeFileSync(inputsWav, 'RIFF');
      writeFileSync(styleRefVid, 'MP4');
      writeFileSync(blockedAsset, 'MP4');

      // Direct symlink pointing to valid file inside workDir AND symlink pointing to inputsDir AND symlinked subdirectory
      const directSymlink = path.join(workDir, 'assets', 'link_voice.wav');
      const inputsSymlink = path.join(workDir, 'assets', 'link_inputs.wav');
      const linkedSubdir = path.join(workDir, 'assets', 'linked_dir');
      const realSubdir = path.join(workDir, 'real_sub');
      mkdirSync(realSubdir, { recursive: true });
      writeFileSync(path.join(realSubdir, 'nested.wav'), 'RIFF');
      symlinkSync(validCut, directSymlink);
      symlinkSync(inputsWav, inputsSymlink);
      symlinkSync(realSubdir, linkedSubdir);

      // Valid regular file inside workDir -> ACCEPTED
      const ok = sanitizeMixManifest(
        { voice_path: 'assets/voice_cut.wav', duration_s: 4.0, music: null, sfx: [] },
        workDir,
        {},
        12.0,
        { inputsDir },
      );
      assert.equal(ok.voice_path, 'assets/voice_cut.wav');
      assert.ok(ok.voice_resolved_path && ok.voice_resolved_path.endsWith(path.join('assets', 'voice_cut.wav')));
      assert.equal(ok.duration_s, 4.0);

      // v1.1.14: symlinks resolving inside workDir or inputsDir (e.g. staged assets/voice.wav) are ALLOWED for voice_path
      const okInputsLink = sanitizeMixManifest(
        { voice_path: 'assets/link_inputs.wav', music: null, sfx: [] },
        workDir,
        {},
        12.0,
        { inputsDir, blockedPaths: [styleRefVid] },
      );
      assert.equal(okInputsLink.voice_path, 'assets/link_inputs.wav');
      assert.ok(okInputsLink.voice_resolved_path);
      // resolveConfinedWorkDirRegularFile itself still rejects symlinks
      assert.equal(resolveConfinedWorkDirRegularFile(workDir, 'assets/link_voice.wav', [styleRefVid]), null);
      assert.equal(resolveConfinedWorkDirRegularFile(workDir, 'assets/link_inputs.wav', [styleRefVid]), null);

      const outsideSymlink = path.join(workDir, 'assets', 'escape_outside.wav');
      symlinkSync(outsideWav, outsideSymlink);

      // Reject ALL unsafe voice_path values (.., abs, external escape symlinks, _style_ref/)
      const badPaths = [
        '../outside/secret.wav',
        'assets/../../outside/secret.wav',
        outsideWav,
        '/etc/passwd',
        'C:\\\\Windows\\\\win.ini',
        'assets/escape_outside.wav',
        '_style_ref/template_preview.mp4',
        'assets/template_preview.mp4',
        'assets',
        'assets/nonexistent.wav',
      ];
      for (const bad of badPaths) {
        const res = sanitizeMixManifest(
          { voice_path: bad, music: null, sfx: [] },
          workDir,
          {},
          12.0,
          { inputsDir, blockedPaths: [styleRefVid] },
        );
        assert.equal(res.voice_path, undefined, `voice_path MUST be rejected: ${bad}`);
        assert.equal(res.voice_resolved_path, undefined, `voice_resolved_path MUST be rejected: ${bad}`);
        assert.equal(resolveConfinedWorkDirRegularFile(workDir, bad, [styleRefVid]), null);
      }

      // Valid voice_segments accepted; invalid / inverted / boolean rejected
      const segRes = sanitizeMixManifest(
        {
          voice_segments: [
            { start: 1.5, end: 3.5 },
            { start: 5.0, end: 7.0 },
            { start: 8.0, end: 7.0 },
            { start: false, end: 2.0 },
            { start: -1, end: 2.0 },
          ],
          music: null,
          sfx: [],
        },
        workDir,
        {},
        12.0,
      );
      assert.deepEqual(segRes.voice_segments, [
        { start: 1.5, end: 3.5 },
        { start: 5.0, end: 7.0 },
      ]);

      // Tampered voice_resolved_path with invalid voice_path is rejected by resolveEditedVoiceFromMixManifest
      const tampered = resolveEditedVoiceFromMixManifest(
        { voice_path: '../outside/secret.wav', voice_resolved_path: validCut },
        { workDir },
      );
      assert.equal(tampered.voicePath, null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('renderV2Timeline & mixMasterAudio honor edited mixManifest.voice_path (+ duration_s and standalone) so 12s raw audio edited to 4s renders a 4.0s MP4', async () => {
    const tmp = makeTmpDir('pf-v118-render-voice-cut-');
    try {
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const outWithDur = path.join(tmp, 'out-with-dur');
      const outVoiceOnly = path.join(tmp, 'out-voice-only');
      const outSegs = path.join(tmp, 'out-segs');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(outWithDur, { recursive: true });
      mkdirSync(outVoiceOnly, { recursive: true });
      mkdirSync(outSegs, { recursive: true });

      const rawVoice12s = path.join(tmp, 'source_audio_raw_12s.wav');
      const editedVoice4s = path.join(assetsDir, 'voice_cut.wav');
      makeToneWav(rawVoice12s, 220, 12.0, 24000);
      makeToneWav(editedVoice4s, 660, 4.0, 24000);

      // Build a real 4.0s (120-frame) sample video for pipe:0 mock capture
      const sample4sMp4 = path.join(tmp, 'sample_4s.mp4');
      execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=s=160x284:r=30:d=4',
        '-frames:v', '120',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
        '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709',
        '-an', sample4sMp4,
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
    copyFileSync(${JSON.stringify(sample4sMp4)}, outFile);
    process.exit(0);
  });
} else {
  const child = spawn('ffmpeg', args, { stdio: 'inherit' });
  child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
}
`, { mode: 0o755 });

      const pwPath = path.join(tmp, 'pw.mjs');
      const framesLog = path.join(tmp, 'frames.log');
      makeFakePlaywrightModule(pwPath, { framesRecordedPath: framesLog });

      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(htmlPath, '<!doctype html><html><body><div id="app">cut</div></body></html>', 'utf8');

      // Case A: mixManifest specifies BOTH voice_path (4.0s) AND duration_s (4.0) while raw audioPath & wordsManifest are 12.0s
      const mixWithDur = sanitizeMixManifest(
        { voice_path: 'assets/voice_cut.wav', duration_s: 4.0, music: null, sfx: [] },
        workDir,
        {},
        12.0,
      );
      const resA = await renderV2Timeline({
        htmlPath,
        workDir,
        outDir: outWithDur,
        runtime: { ffmpegPath: ffmpegWrap, playwrightRef: pwPath },
        audioPath: rawVoice12s,
        wordsManifest: { duration_s: 12.0, fps: 30, words: [] },
        mixManifest: mixWithDur,
        width: 160,
        height: 284,
        fps: 30,
        lanes: 1,
        enableFastSeekProxies: false,
        videoEncoder: 'libx264',
      });
      assert.equal(resA.durationS, 4.0);
      assert.equal(resA.totalFrames, 120);
      assert.equal(resA.audioMix.usedEditedVoice, true);
      assert.ok(resA.audioMix.voicePath.endsWith(path.join('assets', 'voice_cut.wav')));
      const probedA = await probeMedia(resA.reelPath, { ffmpegPath: 'ffmpeg' });
      assert.ok(probedA.durationS >= 3.8 && probedA.durationS <= 4.2, `Expected ~4.0s MP4, got ${probedA.durationS}s`);

      // Case B: mixManifest specifies ONLY voice_path (4.0s) WITHOUT duration_s — editedVoiceDurationS MUST still beat raw 12.0s wordsManifest/audioPath!
      const mixVoiceOnly = sanitizeMixManifest(
        { voice_path: 'assets/voice_cut.wav', music: null, sfx: [] },
        workDir,
        {},
        12.0,
      );
      const resB = await renderV2Timeline({
        htmlPath,
        workDir,
        outDir: outVoiceOnly,
        runtime: { ffmpegPath: ffmpegWrap, playwrightRef: pwPath },
        audioPath: rawVoice12s,
        wordsManifest: { duration_s: 12.0, fps: 30, words: [] },
        mixManifest: mixVoiceOnly,
        width: 160,
        height: 284,
        fps: 30,
        lanes: 1,
        enableFastSeekProxies: false,
        videoEncoder: 'libx264',
      });
      assert.equal(resB.durationS, 4.0);
      assert.equal(resB.totalFrames, 120);
      assert.equal(resB.audioMix.usedEditedVoice, true);
      const probedB = await probeMedia(resB.reelPath, { ffmpegPath: 'ffmpeg' });
      assert.ok(probedB.durationS >= 3.8 && probedB.durationS <= 4.2, `Expected ~4.0s MP4 without explicit duration_s, got ${probedB.durationS}s`);

      // Case C: mixMasterAudio directly with voice_segments slices 12s raw audio down to 4.0s (2.0s + 2.0s)
      const mixSegs = sanitizeMixManifest(
        { voice_segments: [{ start: 1.0, end: 3.0 }, { start: 8.0, end: 10.0 }], music: null, sfx: [] },
        workDir,
        {},
        12.0,
      );
      const segMasterWav = path.join(outSegs, 'master_segs.wav');
      const segMixRes = await mixMasterAudio({
        voicePath: rawVoice12s,
        mixManifest: mixSegs,
        workDir,
        durationS: 4.0,
        outPath: segMasterWav,
        ffmpegPath: 'ffmpeg',
      });
      assert.equal(segMixRes.hasVoice, true);
      assert.equal(segMixRes.usedEditedVoice, true);
      const probedSeg = await probeMedia(segMasterWav, { ffmpegPath: 'ffmpeg' });
      assert.ok(probedSeg.durationS >= 3.85 && probedSeg.durationS <= 4.15, `Expected ~4.0s segmented WAV, got ${probedSeg.durationS}s`);

      // Verify resolveCompositionDuration precedence directly
      assert.equal(
        resolveCompositionDuration({ editedVoiceDurationS: 4.0, wordsDurationS: 12.0, audioDurationS: 12.0 }),
        4.0,
      );
      assert.equal(
        resolveCompositionDuration({ mixDurationS: 3.5, editedVoiceDurationS: 4.0, wordsDurationS: 12.0 }),
        3.5,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stageDirectorWorkspace & buildV2DirectorPrompt document mechanical silence_gaps and mix_manifest voice_path/voice_segments fields', () => {
    const tmp = makeTmpDir('pf-v118-brief-');
    try {
      const workDir = path.join(tmp, 'work');
      const bundle = {
        render_profile: { width: 1080, height: 1920, fps: 30 },
        brief: { title: 'Test', language: 'en', captions: true },
        template: { id: 't1' },
      };
      const staged = stageDirectorWorkspace({
        workDir,
        bundle,
        downloadedAssets: [],
        wordsManifest: { duration_s: 12.0, words: [], phrases: [], silence_gaps: [{ start: 2.0, end: 4.0, duration: 2.0 }] },
      });
      const briefDoc = JSON.parse(readFileSync(path.join(workDir, 'brief.json'), 'utf8'));
      assert.ok(briefDoc.workspace_contract.words_json.includes('silence_gaps'));
      assert.ok(briefDoc.workspace_contract.mix_manifest_json.includes('voice_path'));
      assert.ok(briefDoc.workspace_contract.mix_manifest_json.includes('voice_segments'));

      const prompt = buildV2DirectorPrompt({ bundle, staged, wordsManifest: { duration_s: 12.0 }, buildHeroContextSummaryFn: () => '', sanitizeSocialTitleFn: (x) => String(x || '') });
      assert.ok(prompt.includes('silence_gaps'));
      assert.ok(prompt.includes('voice_path'));
      assert.ok(prompt.includes('voice_segments'));
      assert.ok(prompt.includes('duration_s'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  it('resolveEditedVoiceFromMixManifest fails closed when workDir is omitted and pre-rejects relative/parent/control-char voice_resolved_path', () => {
    const tmp = makeTmpDir('pf-v118-failclosed-');
    try {
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const styleRefDir = path.join(workDir, '_style_ref');
      const outsideDir = path.join(tmp, 'outside');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(styleRefDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const validCut = path.join(assetsDir, 'voice_cut.wav');
      const outsideFile = path.join(outsideDir, 'secret.wav');
      const styleRefVoice = path.join(styleRefDir, 'voice.wav');
      writeFileSync(validCut, 'cut');
      writeFileSync(outsideFile, 'secret');
      writeFileSync(styleRefVoice, 'ref');

      const linkedDir = path.join(assetsDir, 'linked_dir');
      symlinkSync(outsideDir, linkedDir);

      // P1 regression: omitting workDir MUST fail closed for every form of voice_resolved_path
      assert.equal(resolveEditedVoiceFromMixManifest({ voice_resolved_path: validCut }).voicePath, null);
      assert.equal(resolveEditedVoiceFromMixManifest({ voice_resolved_path: outsideFile }).voicePath, null);
      assert.equal(resolveEditedVoiceFromMixManifest({ voice_path: '../outside/secret.wav', voice_resolved_path: outsideFile }).voicePath, null);
      assert.equal(resolveEditedVoiceFromMixManifest({ voice_resolved_path: path.join(linkedDir, 'secret.wav') }).voicePath, null);
      assert.equal(resolveEditedVoiceFromMixManifest({ voice_resolved_path: styleRefVoice }).voicePath, null);

      // P2 regression: with workDir, voice_resolved_path-only branch MUST pre-reject relative paths, '..' segments, and control chars
      assert.equal(resolveEditedVoiceFromMixManifest({ voice_resolved_path: 'assets/voice_cut.wav' }, { workDir }).voicePath, null);
      assert.equal(
        resolveEditedVoiceFromMixManifest({ voice_resolved_path: `${assetsDir}/linked_dir/../voice_cut.wav` }, { workDir }).voicePath,
        null,
      );
      assert.equal(
        resolveEditedVoiceFromMixManifest({ voice_resolved_path: `${validCut}\x00` }, { workDir }).voicePath,
        null,
      );
      // Clean absolute path inside workDir (without '..' or symlinks) still resolves
      const cleanAbs = resolveEditedVoiceFromMixManifest({ voice_resolved_path: validCut }, { workDir });
      assert.ok(cleanAbs.voicePath && cleanAbs.voicePath.endsWith(path.join('assets', 'voice_cut.wav')));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('normalizeWhisperLanguage maps ua->uk and ISO-639-2 codes, drops unsupported codes, and retries auto-detect on unsupported language errors', async () => {
    assert.equal(normalizeWhisperLanguage('ua'), 'uk');
    assert.equal(normalizeWhisperLanguage('UA-ua'), 'uk');
    assert.equal(normalizeWhisperLanguage('ukr'), 'uk');
    assert.equal(normalizeWhisperLanguage('eng'), 'en');
    assert.equal(normalizeWhisperLanguage('rus'), 'ru');
    assert.equal(normalizeWhisperLanguage('spa'), 'es');
    assert.equal(normalizeWhisperLanguage('zho'), 'zh');
    assert.equal(normalizeWhisperLanguage('fil'), 'tl');
    assert.equal(normalizeWhisperLanguage('haw'), 'haw');
    assert.equal(normalizeWhisperLanguage('und'), null);
    assert.equal(normalizeWhisperLanguage('xyz'), null);
    assert.equal(normalizeWhisperLanguage('auto'), null);
    assert.equal(normalizeWhisperLanguage(''), null);

    // Defense-in-depth: if pipeline ever throws Language "..." is not supported, worker retries without language
    const tmp = makeTmpDir('pf-v118-lang-retry-');
    try {
      const wavPath = path.join(tmp, 'tone.wav');
      makeToneWav(wavPath, 440, 1.0, 16000);
      const calls = [];
      const res = await transcribeWithOnnxWhisperInProcess({
        audioPath: wavPath,
        ffmpegPath: 'ffmpeg',
        language: 'uk',
        home: tmp,
        rtDir: path.join(tmp, 'rt'),
        cacheDir: path.join(tmp, 'cache'),
        modelId: 'onnx-community/whisper-base_timestamped',
        loadTransformersFn: async () => ({
          pipeline: async () => {
            const fn = async (_pcm, opts) => {
              calls.push({ ...opts });
              if (opts.language) {
                throw new Error(`Language "${opts.language}" is not supported.`);
              }
              return {
                text: 'hello world',
                chunks: [
                  { text: ' hello', timestamp: [0.0, 0.4] },
                  { text: ' world', timestamp: [0.4, 0.9] },
                ],
              };
            };
            fn.dispose = async () => {};
            return fn;
          },
        }),
      });
      assert.equal(calls.length, 2);
      assert.equal(calls[0].language, 'uk');
      assert.equal('language' in calls[1], false);
      assert.equal(res.text, 'hello world');
      assert.equal(res.words.length, 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('tryLocalOnnxWhisper POSIX abort terminates both whisper-worker and its active ffmpeg child without orphans', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX process-group orphan check');
      return;
    }
    const tmp = makeTmpDir('pf-v118-pgid-kill-');
    try {
      const wavPath = path.join(tmp, 'dummy.wav');
      writeFileSync(wavPath, 'RIFF0000WAVE');
      const pidFile = path.join(tmp, 'ffmpeg.pid');
      const slowFfmpeg = path.join(tmp, 'slow-ffmpeg.mjs');
      writeFileSync(slowFfmpeg, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
setInterval(() => {}, 10_000);
`, { mode: 0o755 });

      const ac = new AbortController();
      const promise = tryLocalOnnxWhisper({
        audioPath: wavPath,
        workDir: tmp,
        runtime: { ffmpegPath: slowFfmpeg, runtimeDir: tmp },
        transformersRef: 'fake-transformers',
        workerScript: DEFAULT_WHISPER_WORKER_SCRIPT,
        timeoutMs: 15_000,
        signal: ac.signal,
      });

      // Wait until the nested fake ffmpeg actually starts and writes its PID
      const deadline = Date.now() + 5000;
      let ffmpegPid = null;
      while (Date.now() < deadline) {
        if (existsSync(pidFile)) {
          const parsed = Number(readFileSync(pidFile, 'utf8').trim());
          if (Number.isInteger(parsed) && parsed > 1) {
            ffmpegPid = parsed;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(ffmpegPid, 'Expected nested fake ffmpeg child to start and record its PID');

      ac.abort();
      await assert.rejects(promise, (err) => err instanceof WorkerInterruptedError);

      // Verify nested ffmpeg process was killed (no orphan)
      let alive = true;
      const killDeadline = Date.now() + 3000;
      while (Date.now() < killDeadline) {
        try {
          process.kill(ffmpegPid, 0);
          await new Promise((r) => setTimeout(r, 40));
        } catch {
          alive = false;
          break;
        }
      }
      if (alive) {
        try { process.kill(ffmpegPid, 'SIGKILL'); } catch {}
      }
      assert.equal(alive, false, `Nested ffmpeg PID ${ffmpegPid} was orphaned after abort!`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('executeJob dryRun disables external and local ONNX Whisper transcription', async () => {
    const tmp = makeTmpDir('pf-v118-dryrun-');
    try {
      const jobsDir = path.join(tmp, 'jobs');
      const workDir = path.join(jobsDir, 'job-dry-1');
      mkdirSync(workDir, { recursive: true });
      const capturedTranscribeArgs = [];

      const fakeClient = {
        getBundle: async () => ({
          job_id: 'job-dry-1',
          mode: 'generate',
          brief: { title: 'Dry Run Test', script_text: 'Hello world', language: 'en' },
          render_profile: { width: 1080, height: 1920, fps: 30 },
          assets: [],
        }),
        heartbeat: async () => ({ ok: true }),
        reportEvent: async () => ({ ok: true }),
        reportProgress: async () => ({ ok: true }),
        getUploadUrls: async () => ({
          uploads: {
            'reel.mp4': { url: 'http://127.0.0.1/upload/reel', content_type: 'video/mp4', headers: {} },
            'poster.jpg': { url: 'http://127.0.0.1/upload/poster', content_type: 'image/jpeg', headers: {} },
          },
        }),
        uploadFile: async () => ({ ok: true }),
        failJob: async () => ({ ok: true }),
        completeJob: async () => ({ status: 'completed' }),
        retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleepFn: async () => {} },
      };

      const res = await executeJob({
        client: fakeClient,
        claim: { job_id: 'job-dry-1', lease_token: 'lease-1' },
        runtime: { jobsDir, ffmpegPath: 'ffmpeg', runtimeDir: tmp, home: tmp },
        hostInfo: { cpu_count: 4 },
        dryRun: true,
        sleepFn: async () => {},
        transientDelaysMs: [1],
        pauseDelaysMs: [1],
        transcribeFn: async (opts) => {
          capturedTranscribeArgs.push(opts);
          return buildWordsManifest(opts);
        },
        authorFn: async ({ workDir: wd }) => {
          const htmlPath = path.join(wd, 'index.html');
          const pkgPath = path.join(wd, 'package.json');
          writeFileSync(htmlPath, '<!doctype html><html><body>ok</body></html>', 'utf8');
          writeFileSync(pkgPath, '{"name":"dry"}', 'utf8');
          return { htmlPath, pkgPath, mixPath: null, mixManifest: null, authoredBy: 'dry_run' };
        },
        renderFn: async ({ outDir }) => {
          mkdirSync(outDir, { recursive: true });
          const reelPath = path.join(outDir, 'reel.mp4');
          const posterPath = path.join(outDir, 'poster.jpg');
          writeFileSync(reelPath, 'mp4');
          writeFileSync(posterPath, 'jpg');
          return { reelPath, posterPath, durationS: 4.0, totalFrames: 120 };
        },
      });

      assert.equal(res.status, 'completed');
      assert.equal(capturedTranscribeArgs.length, 1);
      assert.equal(capturedTranscribeArgs[0].tryWhisperFn, null);
      assert.equal(capturedTranscribeArgs[0].tryOnnxWhisperFn, null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preview.mjs rejects boolean mix_manifest duration_s, honors numeric duration_s, and honors voice_segments duration', () => {
    const tmp = makeTmpDir('pf-v118-preview-dur-');
    try {
      const workDir = path.join(tmp, 'work');
      const pwPath = path.join(tmp, 'pw-preview.mjs');
      const timesLog = path.join(tmp, 'preview-times.json');
      writeFileSync(pwPath, `
import { writeFileSync } from 'node:fs';
const seen = [];
export const chromium = {
  launch: async () => ({
    newPage: async () => ({
      route: async () => {},
      on: () => {},
      goto: async () => {},
      evaluate: async (_fn, arg) => {
        if (typeof arg === 'number') seen.push(arg);
        return { ok: true };
      },
      screenshot: async (opts = {}) => {
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
        if (opts && opts.path) writeFileSync(opts.path, png);
        return png;
      },
    }),
    close: async () => {
      writeFileSync(${JSON.stringify(timesLog)}, JSON.stringify(seen));
    },
  }),
};
`, 'utf8');

      const bundle = {
        render_profile: { width: 160, height: 284, fps: 30 },
        brief: { title: 'Preview Test', language: 'en' },
        template: { id: 't1' },
      };
      stageDirectorWorkspace({
        workDir,
        bundle,
        downloadedAssets: [],
        wordsManifest: { duration_s: 12.0, words: [], phrases: [] },
        runtime: { playwrightRef: pwPath, ffmpegPath: 'ffmpeg' },
      });
      writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body>preview</body></html>', 'utf8');

      const runPreviewAndReadMaxTime = () => {
        execFileSync(process.execPath, [path.join(workDir, 'preview.mjs')], { cwd: workDir, stdio: 'pipe' });
        const times = JSON.parse(readFileSync(timesLog, 'utf8'));
        return Math.max(...times);
      };

      // 1. Boolean duration_s: true MUST be ignored -> stays at words.json 12.0s (last sample ~11.65s)
      writeFileSync(path.join(workDir, 'mix_manifest.json'), JSON.stringify({ duration_s: true }), 'utf8');
      const maxBool = runPreviewAndReadMaxTime();
      assert.ok(maxBool > 10.0, `Expected preview to ignore boolean duration_s:true and keep 12s, got max sample ${maxBool}s`);

      // 2. Explicit numeric duration_s: 4.0 -> last sample ~3.65s (<= 4.0s)
      writeFileSync(path.join(workDir, 'mix_manifest.json'), JSON.stringify({ duration_s: 4.0 }), 'utf8');
      const maxNum = runPreviewAndReadMaxTime();
      assert.ok(maxNum >= 3.0 && maxNum <= 4.0, `Expected preview to honor duration_s:4.0, got max sample ${maxNum}s`);

      // 3. voice_segments totaling 4.0s without duration_s -> last sample ~3.65s (<= 4.0s)
      writeFileSync(
        path.join(workDir, 'mix_manifest.json'),
        JSON.stringify({ voice_segments: [{ start: 1.0, end: 3.0 }, { start: 7.0, end: 9.0 }] }),
        'utf8',
      );
      const maxSeg = runPreviewAndReadMaxTime();
      assert.ok(maxSeg >= 3.0 && maxSeg <= 4.0, `Expected preview to honor voice_segments 4.0s total, got max sample ${maxSeg}s`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('renderV2Timeline falls back cleanly when voice_path is a muted video (hasAudio === false), checkpoint resume preserves voice_path/voice_segments, and mixMasterAudio handles 1-segment & N-segment+music+SFX', async () => {
    const tmp = makeTmpDir('pf-v118-edge-mix-');
    try {
      const jobRoot = path.join(tmp, 'job');
      const workDir = path.join(jobRoot, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const outMuted = path.join(tmp, 'out-muted');
      const outResume = path.join(tmp, 'out-resume');
      const outMix = path.join(tmp, 'out-mix');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(outMuted, { recursive: true });
      mkdirSync(outResume, { recursive: true });
      mkdirSync(outMix, { recursive: true });

      const rawVoice4s = path.join(jobRoot, 'voice_raw.wav');
      const rawVoice10s = path.join(tmp, 'voice_raw_10s.wav');
      const editedVoice3s = path.join(assetsDir, 'voice_cut_3s.wav');
      const musicWav = path.join(assetsDir, 'bg_music.wav');
      const sfxWav = path.join(assetsDir, 'whoosh.wav');
      makeToneWav(rawVoice4s, 330, 4.0, 24000);
      makeToneWav(rawVoice10s, 220, 10.0, 24000);
      makeToneWav(editedVoice3s, 660, 3.0, 24000);
      makeToneWav(musicWav, 180, 6.0, 24000);
      makeToneWav(sfxWav, 990, 0.4, 24000);

      // Muted MP4 (video-only, no audio stream)
      const mutedMp4 = path.join(assetsDir, 'muted_cut.mp4');
      execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=s=160x284:r=30:d=2',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
        '-pix_fmt', 'yuv420p', '-an', mutedMp4,
      ], { stdio: 'pipe' });

      const sample4sMp4 = path.join(tmp, 'sample_4s.mp4');
      execFileSync('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=s=160x284:r=30:d=4',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
        '-pix_fmt', 'yuv420p', '-an', sample4sMp4,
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
    copyFileSync(${JSON.stringify(sample4sMp4)}, outFile);
    process.exit(0);
  });
} else {
  const child = spawn('ffmpeg', args, { stdio: 'inherit' });
  child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
}
`, { mode: 0o755 });

      const pwPath = path.join(tmp, 'pw.mjs');
      makeFakePlaywrightModule(pwPath);

      const htmlPath = path.join(workDir, 'index.html');
      const pkgPath = path.join(workDir, 'package.json');
      writeFileSync(htmlPath, '<!doctype html><html><body>edge</body></html>', 'utf8');
      writeFileSync(pkgPath, '{"name":"edge"}', 'utf8');

      // 1. Muted video voice_path (hasAudio === false) MUST fall back cleanly to rawVoice4s without FFmpeg failure
      const mutedMix = sanitizeMixManifest({ voice_path: 'assets/muted_cut.mp4', music: null, sfx: [] }, workDir, {}, 4.0);
      assert.equal(mutedMix.voice_path, 'assets/muted_cut.mp4');
      const mutedRes = await renderV2Timeline({
        htmlPath,
        workDir,
        outDir: outMuted,
        runtime: { ffmpegPath: ffmpegWrap, playwrightRef: pwPath },
        audioPath: rawVoice4s,
        wordsManifest: { duration_s: 4.0, fps: 30, words: [] },
        mixManifest: mutedMix,
        width: 160,
        height: 284,
        fps: 30,
        lanes: 1,
        enableFastSeekProxies: false,
        videoEncoder: 'libx264',
      });
      assert.equal(mutedRes.audioMix.hasVoice, true);
      assert.equal(mutedRes.audioMix.usedEditedVoice, false);
      assert.equal(mutedRes.durationS, 4.0);

      // 2. Checkpoint resume (verifyCheckpointArtifacts -> renderV2Timeline) preserves voice_path & renders 3.0s cut
      const bundlePath = path.join(jobRoot, 'bundle.json');
      const wordsPath = path.join(jobRoot, 'words.json');
      const mixPath = path.join(workDir, 'mix_manifest.json');
      writeFileSync(bundlePath, JSON.stringify({ job_id: 'job-cp-1', brief: { title: 'CP' } }), 'utf8');
      writeFileSync(wordsPath, JSON.stringify({ duration_s: 10.0, fps: 30, words: [] }), 'utf8');
      const resumeMixDoc = sanitizeMixManifest({ voice_path: 'assets/voice_cut_3s.wav', music: null, sfx: [] }, workDir, {}, 10.0);
      writeFileSync(mixPath, JSON.stringify(resumeMixDoc, null, 2), 'utf8');

      const cp = createEmptyCheckpoint('job-cp-1');
      cp.stages.bundle = {
        completed_at: new Date().toISOString(),
        bundle_file: 'bundle.json',
        bundle_sha256: (await computeFileSha256(bundlePath)).sha256,
        assets: [],
      };
      cp.stages.voice = {
        completed_at: new Date().toISOString(),
        rel_path: 'voice_raw.wav',
        sha256: (await computeFileSha256(rawVoice4s)).sha256,
        words_rel_path: 'words.json',
        words_sha256: (await computeFileSha256(wordsPath)).sha256,
      };
      cp.stages.author = {
        completed_at: new Date().toISOString(),
        html_rel_path: 'work/index.html',
        html_sha256: (await computeFileSha256(htmlPath)).sha256,
        pkg_rel_path: 'work/package.json',
        pkg_sha256: (await computeFileSha256(pkgPath)).sha256,
        mix_rel_path: 'work/mix_manifest.json',
        mix_sha256: (await computeFileSha256(mixPath)).sha256,
        authored_by: 'local',
      };
      writeCheckpoint(jobRoot, cp);
      const verified = await verifyCheckpointArtifacts(jobRoot, cp);
      assert.equal(verified.authorValid, true);
      assert.equal(verified.authored.mixManifest.voice_path, 'assets/voice_cut_3s.wav');

      const resumeRes = await renderV2Timeline({
        htmlPath: verified.authored.htmlPath,
        workDir,
        outDir: outResume,
        runtime: { ffmpegPath: ffmpegWrap, playwrightRef: pwPath },
        audioPath: rawVoice10s,
        wordsManifest: { duration_s: 10.0, fps: 30, words: [] },
        mixManifest: verified.authored.mixManifest,
        width: 160,
        height: 284,
        fps: 30,
        lanes: 1,
        enableFastSeekProxies: false,
        videoEncoder: 'libx264',
      });
      assert.equal(resumeRes.durationS, 3.0);
      assert.equal(resumeRes.audioMix.usedEditedVoice, true);

      // 3. mixMasterAudio with 1 segment in voice_segments
      const oneSegMix = sanitizeMixManifest({ voice_segments: [{ start: 2.0, end: 4.5 }], music: null, sfx: [] }, workDir, {}, 10.0);
      const oneSegOut = path.join(outMix, 'one_seg.wav');
      const oneSegRes = await mixMasterAudio({
        voicePath: rawVoice10s,
        mixManifest: oneSegMix,
        workDir,
        durationS: 2.5,
        outPath: oneSegOut,
        ffmpegPath: 'ffmpeg',
      });
      assert.equal(oneSegRes.hasVoice, true);
      assert.equal(oneSegRes.usedEditedVoice, true);
      const pOne = await probeMedia(oneSegOut, { ffmpegPath: 'ffmpeg' });
      assert.ok(pOne.durationS >= 2.35 && pOne.durationS <= 2.65, `Expected ~2.5s single-segment WAV, got ${pOne.durationS}s`);

      // 4. mixMasterAudio with N segments + ducked music + SFX together
      const nSegFullMix = sanitizeMixManifest(
        {
          voice_segments: [{ start: 0.5, end: 2.0 }, { start: 5.0, end: 6.5 }],
          music: { file: 'assets/bg_music.wav', volume_db: -18, ducking_db: -12 },
          sfx: [{ file: 'assets/whoosh.wav', at_s: 1.0, volume_db: -8 }],
        },
        workDir,
        {},
        10.0,
      );
      assert.ok(nSegFullMix.music?.resolvedPath);
      assert.equal(nSegFullMix.sfx.length, 1);
      const nSegOut = path.join(outMix, 'n_seg_music_sfx.wav');
      const nSegRes = await mixMasterAudio({
        voicePath: rawVoice10s,
        mixManifest: nSegFullMix,
        workDir,
        durationS: 3.0,
        outPath: nSegOut,
        ffmpegPath: 'ffmpeg',
      });
      assert.equal(nSegRes.hasVoice, true);
      assert.equal(nSegRes.usedEditedVoice, true);
      assert.equal(nSegRes.hasMusic, true);
      assert.equal(nSegRes.sfxCount, 1);
      const pFull = await probeMedia(nSegOut, { ffmpegPath: 'ffmpeg' });
      assert.ok(pFull.durationS >= 2.85 && pFull.durationS <= 3.15, `Expected ~3.0s full mix WAV, got ${pFull.durationS}s`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

});
