import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKER_VERSION } from '../src/cli.mjs';
import { WorkerInterruptedError } from '../src/platform.mjs';
import {
  buildWordsManifest,
  computeWhisperTimeoutMs,
  DEFAULT_ONNX_WHISPER_TIMEOUT_MS,
  DEFAULT_WHISPER_RESULT_EXIT_GRACE_MS,
  MAX_ONNX_WHISPER_TIMEOUT_MS,
  MIN_ONNX_WHISPER_TIMEOUT_MS,
  tryLocalOnnxWhisper,
} from '../src/transcribe.mjs';
import {
  computeWhisperThreads,
  DEFAULT_WHISPER_DISPOSE_TIMEOUT_MS,
  DEFAULT_WHISPER_DTYPE,
  DEFAULT_WHISPER_MODEL,
  transcribeWithOnnxWhisperInProcess,
  WHISPER_WORKER_ERROR_PREFIX,
  WHISPER_WORKER_RESULT_PREFIX,
} from '../src/whisper-worker.mjs';

function makeTmpDir(prefix = 'pf-v1110-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeToneWav(outPath, freqHz = 440, durationS = 1.5, sampleRate = 16000) {
  mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=${freqHz}:sample_rate=${sampleRate}:duration=${durationS}`,
    '-ac', '1', '-c:a', 'pcm_s16le', outPath,
  ], { stdio: 'pipe' });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilPidDead(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

describe('F633 v1.1.10: Fast local ONNX Whisper + zero teardown hangs + duration-scaled timeout', () => {
  it('bumps package.json and WORKER_VERSION to 1.1.10', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.17');
    assert.equal(WORKER_VERSION, '1.1.17');
  });

  it('resolves cleanly in ~1.5s and kills child when child emits WHISPER_WORKER_RESULT_PREFIX then hangs forever', async () => {
    const tmp = makeTmpDir('pf-v1110-result-hang-');
    try {
      const wavPath = path.join(tmp, 'a.wav');
      makeToneWav(wavPath, 440, 1.2);
      const pidFile = path.join(tmp, 'child.pid');
      const outPathFile = path.join(tmp, 'out.path');

      const hangAfterStdoutWorker = path.join(tmp, 'hang-after-stdout.mjs');
      writeFileSync(hangAfterStdoutWorker, `
import { writeFileSync } from 'node:fs';
const outPath = process.argv.slice(2).find((a) => a.startsWith('--out=')).slice(6);
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
writeFileSync(${JSON.stringify(outPathFile)}, outPath, 'utf8');
// Emit valid result over stdout, then hang forever (simulating deadlocked native ORT C++ dispose)
const payload = {
  text: 'Saved via stdout before hang.',
  words: [
    { word: 'Saved', start: 0.05, end: 0.35 },
    { word: 'via', start: 0.36, end: 0.52 },
    { word: 'stdout', start: 0.53, end: 0.85 },
    { word: 'before', start: 0.86, end: 1.05 },
    { word: 'hang.', start: 1.06, end: 1.2 },
  ],
  method: 'whisper_onnx_local',
  model: 'onnx-community/whisper-base_timestamped',
};
process.stdout.write('\\n' + ${JSON.stringify(WHISPER_WORKER_RESULT_PREFIX)} + JSON.stringify(payload) + '\\n');
setInterval(() => {}, 1000);
`, 'utf8');

      assert.equal(DEFAULT_WHISPER_RESULT_EXIT_GRACE_MS, 1500);
      const logs = [];
      const t0 = Date.now();
      const res = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: hangAfterStdoutWorker,
        timeoutMs: 30_000,
        log: (m) => logs.push(m),
      });
      const elapsedMs = Date.now() - t0;

      assert.ok(res, `Expected delivered transcript to resolve without waiting for 30s timeout; logs=${JSON.stringify(logs)}`);
      assert.deepEqual(res.words.map((w) => w.word), ['Saved', 'via', 'stdout', 'before', 'hang.']);
      assert.ok(elapsedMs >= 1300 && elapsedMs < 8000, `Expected ~1.5s exit-grace resolution, took ${elapsedMs}ms`);
      assert.ok(
        logs.some((l) => /did not exit within 1500ms after delivering result/i.test(l)),
        `Expected exit-grace log, got: ${JSON.stringify(logs)}`,
      );

      const childPid = Number(readFileSync(pidFile, 'utf8').trim());
      assert.equal(await waitUntilPidDead(childPid, 4000), true, `Hung child PID ${childPid} must be terminated`);

      const seenOutPath = readFileSync(outPathFile, 'utf8').trim();
      assert.equal(existsSync(path.dirname(seenOutPath)), false, 'Per-attempt temp dir must be cleaned up');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('settles promptly on valid empty silence result when child hangs, and rejects if worker emits error before grace expires', async () => {
    const tmp = makeTmpDir('pf-v1110-silence-and-err-');
    try {
      const wavPath = path.join(tmp, 'silence.wav');
      makeToneWav(wavPath, 440, 1.0);
      const pidFile = path.join(tmp, 'silence.pid');

      // 1. Valid empty silence result -> settles after exit-grace (returns null quickly, never hangs until 30s timeout)
      const silenceHangWorker = path.join(tmp, 'silence-hang.mjs');
      writeFileSync(silenceHangWorker, `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
const payload = { text: '', words: [], method: 'whisper_onnx_local', model: 'onnx-community/whisper-base_timestamped' };
process.stdout.write('\\n' + ${JSON.stringify(WHISPER_WORKER_RESULT_PREFIX)} + JSON.stringify(payload) + '\\n');
setInterval(() => {}, 1000);
`, 'utf8');

      const t0 = Date.now();
      const silenceRes = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: silenceHangWorker,
        timeoutMs: 30_000,
        resultExitGraceMs: 250,
      });
      const elapsedMs = Date.now() - t0;
      assert.equal(silenceRes, null, 'Empty silence transcript returns null so caller can fall back cleanly');
      assert.ok(elapsedMs < 3000, `Expected fast silence settlement (~250ms), took ${elapsedMs}ms`);
      const silencePid = Number(readFileSync(pidFile, 'utf8').trim());
      assert.equal(await waitUntilPidDead(silencePid, 3000), true, 'Hung silence child must be terminated');

      // 2. Result followed by explicit WHISPER_WORKER_ERROR_PREFIX before grace expires -> must cancel grace and fail
      const resultThenErrWorker = path.join(tmp, 'result-then-err.mjs');
      writeFileSync(resultThenErrWorker, `
const res = { text: 'Bad', words: [{ word: 'Bad', start: 0.1, end: 0.3 }], method: 'whisper_onnx_local' };
process.stdout.write('\\n' + ${JSON.stringify(WHISPER_WORKER_RESULT_PREFIX)} + JSON.stringify(res) + '\\n');
setTimeout(() => {
  process.stdout.write('\\n' + ${JSON.stringify(WHISPER_WORKER_ERROR_PREFIX)} + JSON.stringify({ message: 'Explicit post-result failure' }) + '\\n');
  setTimeout(() => process.exit(1), 50);
}, 60);
`, 'utf8');
      const errLogs = [];
      const errRes = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: resultThenErrWorker,
        timeoutMs: 10_000,
        resultExitGraceMs: 500,
        log: (m) => errLogs.push(m),
      });
      assert.equal(errRes, null, 'Explicit WHISPER_WORKER_ERROR_PREFIX must override earlier result');
      assert.ok(
        errLogs.some((l) => /Explicit post-result failure/i.test(l)),
        `Expected error log, got: ${JSON.stringify(errLogs)}`,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('recovers atomic --out on main timeout when non-aborted & error-free, while STILL rejecting on AbortSignal, error prefix, symlink, or missing --out', async () => {
    const tmp = makeTmpDir('pf-v1110-timeout-recovery-');
    try {
      const wavPath = path.join(tmp, 'a.wav');
      makeToneWav(wavPath, 440, 1.0);
      const pidFile = path.join(tmp, 'timeout-child.pid');

      // 1. Atomic --out written (no stdout result), then child hangs until main timeout -> RECOVERED!
      const atomicHangWorker = path.join(tmp, 'atomic-hang.mjs');
      writeFileSync(atomicHangWorker, `
import { renameSync, writeFileSync } from 'node:fs';
const outPath = process.argv.slice(2).find((a) => a.startsWith('--out=')).slice(6);
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
writeFileSync(outPath + '.tmp', JSON.stringify({
  ok: true,
  text: 'Recovered on timeout',
  words: [
    { word: 'Recovered', start: 0.1, end: 0.45 },
    { word: 'on', start: 0.46, end: 0.6 },
    { word: 'timeout', start: 0.61, end: 0.95 },
  ],
  method: 'whisper_onnx_local',
  model: 'onnx-community/whisper-base_timestamped',
}), 'utf8');
renameSync(outPath + '.tmp', outPath);
setInterval(() => {}, 1000);
`, 'utf8');

      const recLogs = [];
      const recovered = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: atomicHangWorker,
        timeoutMs: 1500,
        log: (m) => recLogs.push(m),
      });
      assert.ok(recovered, `Expected valid --out to be recovered on timeout; logs=${JSON.stringify(recLogs)}`);
      assert.deepEqual(recovered.words.map((w) => w.word), ['Recovered', 'on', 'timeout']);
      const recPid = Number(readFileSync(pidFile, 'utf8').trim());
      assert.equal(await waitUntilPidDead(recPid, 3000), true, 'Timed-out child must be killed after recovery');

      // 2. Atomic --out written + WHISPER_WORKER_ERROR_PREFIX emitted + hang -> MUST REJECT (return null)
      const errAtomicHangWorker = path.join(tmp, 'err-atomic-hang.mjs');
      writeFileSync(errAtomicHangWorker, `
import { renameSync, writeFileSync } from 'node:fs';
const outPath = process.argv.slice(2).find((a) => a.startsWith('--out=')).slice(6);
writeFileSync(outPath + '.tmp', JSON.stringify({
  ok: true,
  text: 'Must not recover',
  words: [{ word: 'Must', start: 0.1, end: 0.4 }],
  method: 'whisper_onnx_local',
}), 'utf8');
renameSync(outPath + '.tmp', outPath);
process.stdout.write('\\n' + ${JSON.stringify(WHISPER_WORKER_ERROR_PREFIX)} + JSON.stringify({ message: 'ORT fatal error' }) + '\\n');
setInterval(() => {}, 1000);
`, 'utf8');

      const errTimedOut = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: errAtomicHangWorker,
        timeoutMs: 1200,
      });
      assert.equal(errTimedOut, null, 'Must NEVER recover --out on timeout when WHISPER_WORKER_ERROR_PREFIX was emitted');

      // 3. Atomic --out written + AbortSignal fired -> MUST reject with WorkerInterruptedError
      const readyFlag = path.join(tmp, 'abort-ready.flag');
      const abortWorker = path.join(tmp, 'abort-atomic.mjs');
      writeFileSync(abortWorker, `
import { renameSync, writeFileSync } from 'node:fs';
const outPath = process.argv.slice(2).find((a) => a.startsWith('--out=')).slice(6);
writeFileSync(outPath + '.tmp', JSON.stringify({
  ok: true,
  text: 'Must reject on abort',
  words: [{ word: 'Abort', start: 0.1, end: 0.4 }],
  method: 'whisper_onnx_local',
}), 'utf8');
renameSync(outPath + '.tmp', outPath);
writeFileSync(${JSON.stringify(readyFlag)}, '1', 'utf8');
setInterval(() => {}, 1000);
`, 'utf8');
      const ac = new AbortController();
      const abortPromise = tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: abortWorker,
        signal: ac.signal,
      });
      const deadline = Date.now() + 5000;
      while (!existsSync(readyFlag) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(existsSync(readyFlag), true);
      ac.abort();
      await assert.rejects(() => abortPromise, (err) => err instanceof WorkerInterruptedError);

      // 4. Symlink at --out + hang -> MUST reject symlink on timeout
      const targetJson = path.join(tmp, 'outside.json');
      writeFileSync(targetJson, JSON.stringify({
        ok: true,
        text: 'Symlink target',
        words: [{ word: 'Symlink', start: 0.1, end: 0.4 }],
      }), 'utf8');
      const symlinkHangWorker = path.join(tmp, 'symlink-hang.mjs');
      writeFileSync(symlinkHangWorker, `
import { symlinkSync } from 'node:fs';
const outPath = process.argv.slice(2).find((a) => a.startsWith('--out=')).slice(6);
symlinkSync(${JSON.stringify(targetJson)}, outPath);
setInterval(() => {}, 1000);
`, 'utf8');
      const symRes = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: symlinkHangWorker,
        timeoutMs: 1000,
      });
      assert.equal(symRes, null, 'Symlink --out must NEVER be accepted on timeout');

      // 5. True hang with no --out and no stdout -> returns null cleanly
      const pureHangWorker = path.join(tmp, 'pure-hang.mjs');
      writeFileSync(pureHangWorker, 'setInterval(() => {}, 1000);\n', 'utf8');
      const pureHangRes = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: pureHangWorker,
        timeoutMs: 350,
      });
      assert.equal(pureHangRes, null, 'Pure hang without saved output must fail with null');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('real whisper-worker.mjs bounds hanging transcriber.dispose() to 500ms and exits cleanly with code 0', async () => {
    const tmp = makeTmpDir('pf-v1110-bounded-dispose-');
    try {
      const wavPath = path.join(tmp, 'a.wav');
      makeToneWav(wavPath, 440, 1.0);

      // 1. Direct in-process test with never-resolving dispose()
      assert.equal(DEFAULT_WHISPER_DISPOSE_TIMEOUT_MS, 500);
      const inProcLogs = [];
      const t0 = Date.now();
      const inProcRes = await transcribeWithOnnxWhisperInProcess({
        audioPath: wavPath,
        ffmpegPath: 'ffmpeg',
        cacheDir: path.join(tmp, 'cache'),
        disposeTimeoutMs: 120,
        decodePcmFn: async () => new Float32Array(16000),
        loadTransformersFn: async () => ({
          pipeline: async () => {
            const fn = async () => ({
              text: 'Bounded dispose works',
              chunks: [
                { text: ' Bounded', timestamp: [0.05, 0.35] },
                { text: ' dispose', timestamp: [0.36, 0.7] },
                { text: ' works', timestamp: [0.71, 0.95] },
              ],
            });
            fn.dispose = () => new Promise(() => {}); // hangs forever!
            return fn;
          },
        }),
        log: (m) => inProcLogs.push(m),
      });
      const inProcElapsed = Date.now() - t0;
      assert.deepEqual(inProcRes.words.map((w) => w.word), ['Bounded', 'dispose', 'works']);
      assert.ok(inProcElapsed < 2000, `Bounded dispose must not block; took ${inProcElapsed}ms`);
      assert.ok(
        inProcLogs.some((l) => /dispose\(\) did not finish within 120ms/i.test(l)),
        `Expected bounded dispose warning, got: ${JSON.stringify(inProcLogs)}`,
      );

      // 2. Real out-of-process whisper-worker.mjs with hanging dispose() -> completes in ~500ms, never hits 15s timeout
      const home = path.join(tmp, '.panfluence');
      const rtDir = path.join(home, 'runtime');
      const distDir = path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'dist');
      mkdirSync(distDir, { recursive: true });
      writeFileSync(
        path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'package.json'),
        JSON.stringify({ name: '@huggingface/transformers', version: '3.8.1', type: 'module' }),
        'utf8',
      );
      const metaPath = path.join(tmp, 'worker-meta.json');
      writeFileSync(path.join(distDir, 'transformers.node.mjs'), `
import { writeFileSync } from 'node:fs';
export const env = { cacheDir: null };
export async function pipeline(_task, modelId, opts) {
  const fn = async (_pcm, callOpts) => {
    writeFileSync(${JSON.stringify(metaPath)}, JSON.stringify({
      modelId,
      dtype: opts?.dtype,
      sessionOptions: opts?.session_options || null,
      task: callOpts?.task || null,
      language: callOpts?.language || null,
      returnTimestamps: callOpts?.return_timestamps,
    }), 'utf8');
    return {
      text: 'Привет мир',
      chunks: [
        { text: ' Привет', timestamp: [0.05, 0.45] },
        { text: ' мир', timestamp: [0.46, 0.9] },
      ],
    };
  };
  fn.dispose = () => new Promise(() => {}); // simulates hung ORT dispose promise!
  return fn;
}
`, 'utf8');

      const subLogs = [];
      const tSub = Date.now();
      const subRes = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        language: 'Russian',
        runtime: { home, runtimeDir: rtDir, ffmpegPath: 'ffmpeg' },
        timeoutMs: 15_000,
        log: (m) => subLogs.push(m),
      });
      const subElapsed = Date.now() - tSub;
      assert.ok(subRes, `Expected real whisper-worker.mjs to complete cleanly despite hanging dispose(); logs=${JSON.stringify(subLogs)}`);
      assert.deepEqual(subRes.words.map((w) => w.word), ['Привет', 'мир']);
      assert.ok(subElapsed < 8000, `Expected ~500ms bounded dispose exit (well below 15s timeout), took ${subElapsed}ms`);

      // Verify optimal session_options (nested session.intra_op.allow_spinning) + multilingual support intact
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      assert.equal(meta.modelId, DEFAULT_WHISPER_MODEL);
      assert.equal(meta.dtype, DEFAULT_WHISPER_DTYPE);
      assert.equal(meta.task, 'transcribe');
      assert.equal(meta.language, 'ru', 'Multilingual non-English language must be preserved');
      assert.equal(meta.returnTimestamps, 'word');
      assert.equal(meta.sessionOptions.interOpNumThreads, 1);
      assert.equal(meta.sessionOptions.extra?.session?.intra_op?.allow_spinning, '0');
      assert.ok(meta.sessionOptions.intraOpNumThreads >= 1 && meta.sessionOptions.intraOpNumThreads <= 4);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('computeWhisperTimeoutMs scales dynamically with audio duration and buildWordsManifest forwards audioDurationS', async () => {
    assert.equal(MIN_ONNX_WHISPER_TIMEOUT_MS, 180_000);
    assert.equal(DEFAULT_ONNX_WHISPER_TIMEOUT_MS, 300_000);
    assert.equal(MAX_ONNX_WHISPER_TIMEOUT_MS, 600_000);

    // Unknown / invalid durations -> 300s default
    assert.equal(computeWhisperTimeoutMs(null), 300_000);
    assert.equal(computeWhisperTimeoutMs(undefined), 300_000);
    assert.equal(computeWhisperTimeoutMs(0), 300_000);
    assert.equal(computeWhisperTimeoutMs(-10), 300_000);
    assert.equal(computeWhisperTimeoutMs(NaN), 300_000);

    // Short 20s clip -> 180s min
    assert.equal(computeWhisperTimeoutMs(20), 180_000);
    // Medium 111.6s clip (IMG_3344) -> ~287.4s
    assert.equal(computeWhisperTimeoutMs(111.6), 287_400);
    // Long 302s clip (IMG_3345) -> 573s (well above 300s!)
    assert.equal(computeWhisperTimeoutMs(302), 573_000);
    assert.ok(computeWhisperTimeoutMs(302) > 500_000);
    // Very long 600s+ clip -> capped at 600s
    assert.equal(computeWhisperTimeoutMs(600), 600_000);
    assert.equal(computeWhisperTimeoutMs(3600), 600_000);

    // Verify monotonic scaling from 20s -> 111.6s -> 302s -> 600s
    assert.ok(computeWhisperTimeoutMs(20) < computeWhisperTimeoutMs(111.6));
    assert.ok(computeWhisperTimeoutMs(111.6) < computeWhisperTimeoutMs(302));
    assert.ok(computeWhisperTimeoutMs(302) < computeWhisperTimeoutMs(600));

    // Verify buildWordsManifest forwards probed audioDurationS to tryOnnxWhisperFn
    const tmp = makeTmpDir('pf-v1110-duration-fwd-');
    try {
      const wavPath = path.join(tmp, 'clip.wav');
      makeToneWav(wavPath, 440, 2.4);
      let seenDurationS = null;
      const { manifest } = await buildWordsManifest({
        audioPath: wavPath,
        language: 'en',
        workDir: tmp,
        runtime: { ffmpegPath: 'ffmpeg' },
        tryWhisperFn: null,
        tryOnnxWhisperFn: async (opts) => {
          seenDurationS = opts.audioDurationS;
          return {
            method: 'whisper_onnx_local',
            model: DEFAULT_WHISPER_MODEL,
            text: 'Duration forwarded',
            words: [
              { word: 'Duration', start: 0.1, end: 1.0 },
              { word: 'forwarded', start: 1.1, end: 2.1 },
            ],
          };
        },
      });
      assert.ok(Number.isFinite(seenDurationS) && seenDurationS >= 2.2 && seenDurationS <= 2.6, `Expected ~2.4s duration, got ${seenDurationS}`);
      assert.equal(manifest.words.length, 2);

      // When probeMedia cannot run (no runtime.ffmpegPath), buildWordsManifest must pass null (300s default), NOT fallbackDurationS (180s)
      let unprobedDurationS = '__unset__';
      await buildWordsManifest({
        audioPath: wavPath,
        language: 'en',
        fallbackDurationS: 6.0,
        workDir: tmp,
        runtime: {},
        tryWhisperFn: null,
        tryOnnxWhisperFn: async (opts) => {
          unprobedDurationS = opts.audioDurationS;
          return {
            method: 'whisper_onnx_local',
            model: DEFAULT_WHISPER_MODEL,
            text: 'Unprobed',
            words: [{ word: 'Unprobed', start: 0.1, end: 0.5 }],
          };
        },
      });
      assert.equal(unprobedDurationS, null, 'Unprobed duration must forward null so timeout stays at 300s default');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('covers edge cases: malformed stdout result ignored, fast exit has no 1500ms penalty, disposeTimeoutMs=0/neg/late-reject, and timeout stdoutLineBuf flush + atomic precedence', async () => {
    const tmp = makeTmpDir('pf-v1110-edges-');
    try {
      const wavPath = path.join(tmp, 'edge.wav');
      makeToneWav(wavPath, 440, 1.0);

      // 1. Fast normal child exit has ZERO 1500ms grace penalty
      const fastWorker = path.join(tmp, 'fast-exit.mjs');
      writeFileSync(fastWorker, `
const payload = { text: 'Fast exit', words: [{ word: 'Fast', start: 0.1, end: 0.4 }, { word: 'exit', start: 0.45, end: 0.8 }], method: 'whisper_onnx_local' };
process.stdout.write('\\n' + ${JSON.stringify(WHISPER_WORKER_RESULT_PREFIX)} + JSON.stringify(payload) + '\\n');
process.exit(0);
`, 'utf8');
      const tFast = Date.now();
      const fastRes = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: fastWorker,
        resultExitGraceMs: 5000,
      });
      const fastMs = Date.now() - tFast;
      assert.ok(fastRes);
      assert.deepEqual(fastRes.words.map((w) => w.word), ['Fast', 'exit']);
      assert.ok(fastMs < 3500, `Fast normal exit must not wait for 5000ms exit-grace timer; took ${fastMs}ms`);

      // 2. Malformed stdout result lines must NOT arm exit-grace timer
      const badStdoutWorker = path.join(tmp, 'bad-stdout.mjs');
      writeFileSync(badStdoutWorker, `
const p = ${JSON.stringify(WHISPER_WORKER_RESULT_PREFIX)};
process.stdout.write('\\n' + p + '{not-json\\n');
process.stdout.write('\\n' + p + JSON.stringify({ text: '', words: [] }) + '\\n');
process.stdout.write('\\n' + p + JSON.stringify({ text: 'nonempty', words: [], method: 'whisper_onnx_local' }) + '\\n');
process.stdout.write('\\n' + p + JSON.stringify({ text: 'bad ts', words: [{ word: 'bad', start: 0.5, end: 0.2 }], method: 'whisper_onnx_local' }) + '\\n');
setInterval(() => {}, 1000);
`, 'utf8');
      const badLogs = [];
      const badRes = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: badStdoutWorker,
        resultExitGraceMs: 120,
        timeoutMs: 600,
        log: (m) => badLogs.push(m),
      });
      assert.equal(badRes, null, 'Malformed stdout results must not resolve via exit-grace');
      assert.equal(
        badLogs.some((l) => /after delivering result/i.test(l)),
        false,
        `Malformed stdout results must never arm exit-grace timer; logs=${JSON.stringify(badLogs)}`,
      );

      // 3. Unterminated stdoutLineBuf (no trailing newline) flushed on main timeout + atomic --out takes precedence over stdout
      const noNlWorker = path.join(tmp, 'no-nl-timeout.mjs');
      writeFileSync(noNlWorker, `
import { renameSync, writeFileSync } from 'node:fs';
const outPath = process.argv.slice(2).find((a) => a.startsWith('--out=')).slice(6);
writeFileSync(outPath + '.tmp', JSON.stringify({
  ok: true,
  text: 'Atomic wins',
  words: [{ word: 'Atomic', start: 0.1, end: 0.4 }, { word: 'wins', start: 0.45, end: 0.8 }],
  method: 'whisper_onnx_local',
  model: 'onnx-community/whisper-base_timestamped',
}), 'utf8');
renameSync(outPath + '.tmp', outPath);
const stdoutPayload = { text: 'Stdout second', words: [{ word: 'Stdout', start: 0.1, end: 0.5 }], method: 'whisper_onnx_local' };
// Deliberately omit trailing newline so stdoutPayload stays in stdoutLineBuf until timeout
process.stdout.write(${JSON.stringify(WHISPER_WORKER_RESULT_PREFIX)} + JSON.stringify(stdoutPayload));
setInterval(() => {}, 1000);
`, 'utf8');
      const precRes = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: noNlWorker,
        timeoutMs: 1000,
      });
      assert.ok(precRes);
      assert.deepEqual(precRes.words.map((w) => w.word), ['Atomic', 'wins'], 'Valid atomic --out must take precedence over stdout on timeout');

      // 4. disposeTimeoutMs=0/negative skips dispose(); late-rejecting dispose() produces zero unhandledRejection
      let disposeCalls = 0;
      await transcribeWithOnnxWhisperInProcess({
        audioPath: wavPath,
        ffmpegPath: 'ffmpeg',
        cacheDir: path.join(tmp, 'cache'),
        disposeTimeoutMs: 0,
        decodePcmFn: async () => new Float32Array(16000),
        loadTransformersFn: async () => ({
          pipeline: async () => {
            const fn = async () => ({ text: 'Skip', chunks: [{ text: ' Skip', timestamp: [0.05, 0.4] }] });
            fn.dispose = async () => { disposeCalls += 1; };
            return fn;
          },
        }),
      });
      assert.equal(disposeCalls, 0, 'disposeTimeoutMs=0 must skip dispose()');

      let unhandledCount = 0;
      const onUnhandled = () => { unhandledCount += 1; };
      process.on('unhandledRejection', onUnhandled);
      try {
        await transcribeWithOnnxWhisperInProcess({
          audioPath: wavPath,
          ffmpegPath: 'ffmpeg',
          cacheDir: path.join(tmp, 'cache'),
          disposeTimeoutMs: 80,
          decodePcmFn: async () => new Float32Array(16000),
          loadTransformersFn: async () => ({
            pipeline: async () => {
              const fn = async () => ({ text: 'Late reject', chunks: [{ text: ' Late', timestamp: [0.05, 0.4] }] });
              fn.dispose = () => new Promise((_, reject) => setTimeout(() => reject(new Error('late ORT dispose error')), 160));
              return fn;
            },
          }),
        });
        await new Promise((r) => setTimeout(r, 250));
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
      assert.equal(unhandledCount, 0, 'Late-rejecting dispose() after timeout must never trigger unhandledRejection');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('computeWhisperThreads stays in [1, 4], preserves multilingual model default, and keeps parent RAM isolation intact', () => {
    assert.equal(computeWhisperThreads(1), 1);
    assert.equal(computeWhisperThreads(2), 1);
    assert.equal(computeWhisperThreads(4), 2);
    assert.equal(computeWhisperThreads(6), 3);
    assert.equal(computeWhisperThreads(8), 4);
    assert.equal(computeWhisperThreads(16), 4);
    assert.equal(computeWhisperThreads(NaN), 1);

    // Default model must remain multilingual (NOT .en)
    assert.equal(DEFAULT_WHISPER_MODEL, 'onnx-community/whisper-base_timestamped');
    assert.equal(/\.en(?:$|[_-])/.test(DEFAULT_WHISPER_MODEL), false);

    // Parent src/transcribe.mjs must never import @huggingface/transformers or onnxruntime-node directly
    const transcribeSrc = readFileSync(new URL('../src/transcribe.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(transcribeSrc, /from\s+['"]@huggingface\/transformers['"]/);
    assert.doesNotMatch(transcribeSrc, /from\s+['"]onnxruntime-node['"]/);
  });
});
