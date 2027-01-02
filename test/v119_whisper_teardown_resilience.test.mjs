import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKER_VERSION } from '../src/cli.mjs';
import { executeJob } from '../src/pipeline.mjs';
import { WorkerInterruptedError } from '../src/platform.mjs';
import { buildWordsManifest, tryLocalOnnxWhisper } from '../src/transcribe.mjs';
import {
  normalizeWhisperLanguage,
  parseWhisperWorkerOutArg,
  transcribeWithOnnxWhisperInProcess,
  WHISPER_WORKER_ERROR_PREFIX,
  writeAtomicWhisperResult,
} from '../src/whisper-worker.mjs';

function makeTmpDir(prefix = 'pf-v119-') {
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

describe('v1.1.9: Local ONNX Whisper atomic --out & macOS C++ teardown SIGABRT resilience', () => {
  it('bumps package.json and WORKER_VERSION to 1.1.9', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.23');
    assert.equal(WORKER_VERSION, '1.1.23');
  });

  it('parseWhisperWorkerOutArg and writeAtomicWhisperResult write valid atomic JSON', () => {
    assert.equal(parseWhisperWorkerOutArg(['--out=/tmp/a/result.json']), '/tmp/a/result.json');
    assert.equal(parseWhisperWorkerOutArg(['--foo', '--out', '/tmp/b/result.json']), '/tmp/b/result.json');
    assert.equal(parseWhisperWorkerOutArg(['--out=']), null);
    assert.equal(parseWhisperWorkerOutArg([]), null);

    const tmp = makeTmpDir('pf-v119-atomic-');
    try {
      const outPath = path.join(tmp, 'nested', 'result.json');
      const ok = writeAtomicWhisperResult(outPath, {
        text: 'Hello world',
        words: [
          { word: 'Hello', start: 0.1, end: 0.4 },
          { word: 'world', start: 0.45, end: 0.9 },
        ],
        method: 'whisper_onnx_local',
        model: 'onnx-community/whisper-base_timestamped',
      });
      assert.equal(ok, true);
      const doc = JSON.parse(readFileSync(outPath, 'utf8'));
      assert.equal(doc.ok, true);
      assert.equal(doc.text, 'Hello world');
      assert.equal(doc.words.length, 2);
      assert.equal(doc.method, 'whisper_onnx_local');
      assert.equal(doc.model, 'onnx-community/whisper-base_timestamped');
      assert.deepEqual(readdirSync(path.dirname(outPath)), ['result.json'], 'Must leave zero leftover .tmp files');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('tryLocalOnnxWhisper recovers valid atomic --out transcript when child dies with SIGABRT during C++ teardown', async () => {
    const tmp = makeTmpDir('pf-v119-sigabrt-');
    try {
      const wavPath = path.join(tmp, 'speech.wav');
      makeToneWav(wavPath, 440, 1.5);
      const recordedOutPathFile = path.join(tmp, 'seen-out-path.txt');

      const sigabrtWorker = path.join(tmp, 'sigabrt-worker.mjs');
      writeFileSync(sigabrtWorker, `
import { renameSync, writeFileSync } from 'node:fs';
const outArg = process.argv.slice(2).find((a) => a.startsWith('--out='));
if (!outArg) process.exit(2);
const outPath = outArg.slice('--out='.length);
writeFileSync(${JSON.stringify(recordedOutPathFile)}, outPath, 'utf8');
const tmpOut = outPath + '.tmp';
writeFileSync(tmpOut, JSON.stringify({
  ok: true,
  text: 'Apple Silicon teardown survived.',
  words: [
    { word: 'Apple', start: 0.05, end: 0.35 },
    { word: 'Silicon', start: 0.38, end: 0.78 },
    { word: 'teardown', start: 0.82, end: 1.15 },
    { word: 'survived.', start: 1.18, end: 1.48 },
  ],
  method: 'whisper_onnx_local',
  model: 'onnx-community/whisper-base_timestamped',
}) + '\\n', 'utf8');
renameSync(tmpOut, outPath);
process.stderr.write('libc++abi: terminating due to uncaught exception of type std::__1::system_error: mutex lock failed: Invalid argument\\n');
process.kill(process.pid, 'SIGABRT');
`, 'utf8');

      const logs = [];
      const res = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        workDir: tmp,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: sigabrtWorker,
        log: (m) => logs.push(m),
      });

      assert.ok(res, `Expected recovered Whisper result after SIGABRT teardown crash; logs=${JSON.stringify(logs)}`);
      assert.equal(res.method, 'whisper_onnx_local');
      assert.equal(res.model, 'onnx-community/whisper-base_timestamped');
      assert.equal(res.text, 'Apple Silicon teardown survived.');
      assert.deepEqual(res.words.map((w) => w.word), ['Apple', 'Silicon', 'teardown', 'survived.']);
      assert.ok(
        logs.some((l) => l.includes('ONNX Whisper child aborted during C++ teardown after saving valid transcript (4 words); using saved result')),
        `Expected teardown recovery log, got: ${JSON.stringify(logs)}`,
      );

      // Verify per-attempt temp dir was cleaned up in finally
      const seenOutPath = readFileSync(recordedOutPathFile, 'utf8').trim();
      assert.ok(seenOutPath.endsWith('result.json'));
      assert.equal(existsSync(seenOutPath), false, 'Atomic --out file must be cleaned up in finally');
      assert.equal(existsSync(path.dirname(seenOutPath)), false, 'Per-attempt temp dir must be removed in finally');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('real whisper-worker.mjs writes atomic --out BEFORE dispose(), passes session_options, and survives SIGABRT inside dispose()', async () => {
    const tmp = makeTmpDir('pf-v119-real-worker-dispose-sigabrt-');
    try {
      const home = path.join(tmp, '.panfluence');
      const rtDir = path.join(home, 'runtime');
      const distDir = path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'dist');
      mkdirSync(distDir, { recursive: true });
      writeFileSync(
        path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'package.json'),
        JSON.stringify({ name: '@huggingface/transformers', version: '3.8.1', type: 'module' }),
        'utf8',
      );
      const metaPath = path.join(tmp, 'dispose-meta.json');
      writeFileSync(path.join(distDir, 'transformers.node.mjs'), `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
export const env = { cacheDir: null };
export async function pipeline(_task, _modelId, opts) {
  const outArg = process.argv.slice(2).find((a) => a.startsWith('--out='));
  const outPath = outArg ? outArg.slice('--out='.length) : null;
  const fn = async () => ({
    text: 'Saved before dispose.',
    chunks: [
      { text: ' Saved', timestamp: [0.05, 0.4] },
      { text: ' before', timestamp: [0.42, 0.85] },
      { text: ' dispose.', timestamp: [0.88, 1.3] },
    ],
  });
  fn.dispose = async () => {
    const outExistsBeforeDispose = Boolean(outPath && existsSync(outPath));
    const parsedBeforeDispose = outExistsBeforeDispose ? JSON.parse(readFileSync(outPath, 'utf8')) : null;
    writeFileSync(${JSON.stringify(metaPath)}, JSON.stringify({
      sessionOptions: opts?.session_options || null,
      outExistsBeforeDispose,
      outOkBeforeDispose: parsedBeforeDispose?.ok === true,
      outWordCountBeforeDispose: Array.isArray(parsedBeforeDispose?.words) ? parsedBeforeDispose.words.length : 0,
    }), 'utf8');
    process.stderr.write('libc++abi: terminating due to uncaught exception of type std::__1::system_error: mutex lock failed: Invalid argument\\n');
    process.kill(process.pid, 'SIGABRT');
  };
  return fn;
}
`, 'utf8');

      const wavPath = path.join(tmp, 'clip.wav');
      makeToneWav(wavPath, 440, 1.5);
      const logs = [];
      const res = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        language: 'English',
        workDir: tmp,
        runtime: { home, runtimeDir: rtDir, ffmpegPath: 'ffmpeg' },
        resultExitGraceMs: 10_000,
        log: (m) => logs.push(m),
      });

      assert.ok(res, `Expected real whisper-worker.mjs transcript to survive SIGABRT inside dispose(); logs=${JSON.stringify(logs)}`);
      assert.deepEqual(res.words.map((w) => w.word), ['Saved', 'before', 'dispose.']);
      assert.ok(logs.some((l) => l.includes('ONNX Whisper child aborted during C++ teardown after saving valid transcript (3 words); using saved result')));

      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      assert.equal(meta.outExistsBeforeDispose, true, 'Atomic --out must exist BEFORE dispose() runs');
      assert.equal(meta.outOkBeforeDispose, true);
      assert.equal(meta.outWordCountBeforeDispose, 3);
      assert.ok(meta.sessionOptions, 'Expected session_options passed to transformers.js pipeline()');
      assert.equal(meta.sessionOptions.interOpNumThreads, 1);
      assert.equal(meta.sessionOptions.logSeverityLevel, 3);
      assert.ok(meta.sessionOptions.intraOpNumThreads >= 1 && meta.sessionOptions.intraOpNumThreads <= 4);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('tryLocalOnnxWhisper recovers valid atomic --out on non-zero exit code without structured error, and rejects corrupt/empty --out', async () => {
    const tmp = makeTmpDir('pf-v119-nonzero-and-corrupt-');
    try {
      const wavPath = path.join(tmp, 'a.wav');
      makeToneWav(wavPath, 440, 1.0);

      // Non-zero exit (134 = 128 + SIGABRT on some wrappers) with valid --out
      const exit134Worker = path.join(tmp, 'exit134.mjs');
      writeFileSync(exit134Worker, `
import { renameSync, writeFileSync } from 'node:fs';
const outPath = process.argv.slice(2).find((a) => a.startsWith('--out=')).slice(6);
writeFileSync(outPath + '.tmp', JSON.stringify({
  ok: true,
  text: 'One two',
  words: [{ word: 'One', start: 0.1, end: 0.4 }, { word: 'two', start: 0.45, end: 0.8 }],
  method: 'whisper_onnx_local',
  model: 'onnx-community/whisper-base_timestamped',
}), 'utf8');
renameSync(outPath + '.tmp', outPath);
process.exit(134);
`, 'utf8');
      const okRes = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: exit134Worker,
      });
      assert.ok(okRes);
      assert.deepEqual(okRes.words.map((w) => w.word), ['One', 'two']);

      // Corrupt / invalid --out payloads on SIGABRT must NEVER be accepted
      const badPayloads = [
        '{not-json',
        JSON.stringify({ ok: false, words: [{ word: 'Bad', start: 0, end: 1 }] }),
        JSON.stringify({ ok: true, words: [] }),
        JSON.stringify({ ok: true, words: [{ word: 'Bad', start: null, end: 1 }] }),
        JSON.stringify({ ok: true, words: [{ word: 'Bad', start: 0.5, end: 0.2 }] }),
      ];
      for (let i = 0; i < badPayloads.length; i += 1) {
        const badWorker = path.join(tmp, `bad-${i}.mjs`);
        writeFileSync(badWorker, `
import { writeFileSync } from 'node:fs';
const outPath = process.argv.slice(2).find((a) => a.startsWith('--out=')).slice(6);
writeFileSync(outPath, ${JSON.stringify(badPayloads[i])}, 'utf8');
process.kill(process.pid, 'SIGABRT');
`, 'utf8');
        const badRes = await tryLocalOnnxWhisper({
          audioPath: wavPath,
          runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
          workerScript: badWorker,
        });
        assert.equal(badRes, null, `Bad payload #${i} must be rejected and return null`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parent AbortSignal STILL rejects cleanly (never accepting --out), while v1.1.10 recovers valid --out on teardown timeout and rejects empty timeout', async () => {
    const tmp = makeTmpDir('pf-v119-abort-timeout-');
    try {
      const wavPath = path.join(tmp, 'a.wav');
      makeToneWav(wavPath, 440, 1.0);
      const outPathsLog = path.join(tmp, 'out-paths.log');
      const readyFlag = path.join(tmp, 'ready.flag');

      const writeThenHangWorker = path.join(tmp, 'write-then-hang.mjs');
      writeFileSync(writeThenHangWorker, `
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
const outPath = process.argv.slice(2).find((a) => a.startsWith('--out=')).slice(6);
appendFileSync(${JSON.stringify(outPathsLog)}, outPath + '\\n', 'utf8');
writeFileSync(outPath + '.tmp', JSON.stringify({
  ok: true,
  text: 'Stale output must never be accepted',
  words: [{ word: 'Stale', start: 0.1, end: 0.5 }],
  method: 'whisper_onnx_local',
  model: 'onnx-community/whisper-base_timestamped',
}), 'utf8');
renameSync(outPath + '.tmp', outPath);
writeFileSync(${JSON.stringify(readyFlag)}, '1', 'utf8');
setInterval(() => {}, 1000);
`, 'utf8');

      // 1. Parent AbortSignal after child has ALREADY written valid --out -> MUST reject with WorkerInterruptedError
      const ac = new AbortController();
      const abortPromise = tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: writeThenHangWorker,
        signal: ac.signal,
      });
      const deadline = Date.now() + 5000;
      while (!existsSync(readyFlag) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(existsSync(readyFlag), true, 'Expected child to write --out before abort');
      ac.abort();
      await assert.rejects(
        () => abortPromise,
        (err) => err instanceof WorkerInterruptedError,
      );

      // 2. Timeout after child has ALREADY written valid --out (with no abort & no error) -> v1.1.10 recovers saved transcript cleanly
      rmSync(readyFlag, { force: true });
      const timeoutLogs = [];
      const timedOutRes = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: writeThenHangWorker,
        timeoutMs: 900,
        log: (m) => timeoutLogs.push(m),
      });
      assert.equal(existsSync(readyFlag), true, 'Expected child to finish writing --out before timeout fired');
      assert.ok(timedOutRes, 'v1.1.10 must recover valid atomic --out on teardown timeout when non-aborted and no worker error');
      assert.deepEqual(timedOutRes.words.map((w) => w.word), ['Stale']);
      assert.ok(
        timeoutLogs.some((l) => /recovering saved result/i.test(l)),
        `Expected timeout recovery log, got: ${JSON.stringify(timeoutLogs)}`,
      );

      // 3. Verify unique per-attempt --out paths and complete finally cleanup
      const seenPaths = readFileSync(outPathsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      assert.equal(seenPaths.length, 2);
      assert.notEqual(seenPaths[0], seenPaths[1], 'Each attempt must use a unique per-attempt --out path');
      assert.equal(existsSync(path.dirname(seenPaths[0])), false, 'First attempt temp dir must be cleaned up');
      assert.equal(existsSync(path.dirname(seenPaths[1])), false, 'Second attempt temp dir must be cleaned up');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('normalizeWhisperLanguage maps full language names, rejects source/auto/empty, and executeJob forwards bundle.language cleanly', async () => {
    assert.equal(normalizeWhisperLanguage('English'), 'en');
    assert.equal(normalizeWhisperLanguage('english'), 'en');
    assert.equal(normalizeWhisperLanguage('Russian'), 'ru');
    assert.equal(normalizeWhisperLanguage('Ukrainian'), 'uk');
    assert.equal(normalizeWhisperLanguage('Spanish'), 'es');
    assert.equal(normalizeWhisperLanguage('source'), null);
    assert.equal(normalizeWhisperLanguage('auto'), null);
    assert.equal(normalizeWhisperLanguage(''), null);
    assert.equal(normalizeWhisperLanguage(null), null);

    const cases = [
      { bundleLang: 'en', briefLang: '', voiceLang: 'source', expected: 'en' },
      { bundleLang: null, briefLang: null, voiceLang: 'source', expected: null },
      { bundleLang: 'ru', briefLang: 'uk', voiceLang: 'source', expected: 'uk' },
      { bundleLang: null, briefLang: '', voiceLang: 'en', expected: 'en' },
      { bundleLang: 'uk', briefLang: ' SOURCE ', voiceLang: 'source', expected: 'uk' },
      { bundleLang: null, briefLang: 'source', voiceLang: 'SOURCE', expected: null },
    ];
    for (let idx = 0; idx < cases.length; idx += 1) {
      const c = cases[idx];
      const tmp = makeTmpDir('pf-v119-lang-job-');
      try {
        const jobsDir = path.join(tmp, 'jobs');
        const jobId = `job-lang-${idx}`;
        const jobWorkDir = path.join(jobsDir, jobId, 'work');
        mkdirSync(jobWorkDir, { recursive: true });
        let capturedLang = '__unset__';
        const voicePath = path.join(jobWorkDir, 'voice.wav');
        makeToneWav(voicePath, 440, 1.0);

        const fakeClient = {
          getBundle: async () => ({
            job_id: jobId,
            mode: 'edit',
            ...(c.bundleLang ? { language: c.bundleLang } : {}),
            brief: {
              title: 'Lang Test',
              ...(c.briefLang !== null ? { language: c.briefLang } : {}),
              script_text: '',
            },
            render_profile: { fps: 30, width: 1080, height: 1920 },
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

        await executeJob({
          client: fakeClient,
          claim: { job_id: jobId, lease_token: 'lease-1' },
          runtime: { jobsDir, ffmpegPath: 'ffmpeg', runtimeDir: tmp, home: tmp },
          hostInfo: { cpu_count: 4 },
          dryRun: true,
          sleepFn: async () => {},
          transientDelaysMs: [1],
          pauseDelaysMs: [1],
          voiceFn: async () => ({
            engine: 'edit_mode',
            voiceId: 'recorded_audio',
            language: c.voiceLang,
            audioPath: voicePath,
          }),
          transcribeFn: async (opts) => {
            capturedLang = opts.language;
            return buildWordsManifest(opts);
          },
          authorFn: async ({ workDir: wd }) => {
            const htmlPath = path.join(wd, 'index.html');
            const pkgPath = path.join(wd, 'package.json');
            writeFileSync(htmlPath, '<!doctype html><html><body>ok</body></html>', 'utf8');
            writeFileSync(pkgPath, '{"name":"lang"}', 'utf8');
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
        assert.equal(capturedLang, c.expected, `Case ${JSON.stringify(c)} failed`);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it('rejects symlink at --out path and never reads symlink target', async () => {
    const tmp = makeTmpDir('pf-v119-symlink-');
    try {
      const wavPath = path.join(tmp, 'a.wav');
      makeToneWav(wavPath, 440, 1.0);
      const targetFile = path.join(tmp, 'real-target.json');
      writeFileSync(targetFile, JSON.stringify({
        ok: true,
        text: 'Symlink target must be ignored',
        words: [{ word: 'Symlink', start: 0.1, end: 0.5 }],
        method: 'whisper_onnx_local',
        model: 'onnx-community/whisper-base_timestamped',
      }), 'utf8');

      const symlinkWorker = path.join(tmp, 'symlink-worker.mjs');
      writeFileSync(symlinkWorker, `
import { symlinkSync } from 'node:fs';
const outPath = process.argv.slice(2).find((a) => a.startsWith('--out=')).slice(6);
symlinkSync(${JSON.stringify(targetFile)}, outPath);
process.kill(process.pid, 'SIGABRT');
`, 'utf8');

      const res = await tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: symlinkWorker,
      });
      assert.equal(res, null, 'Symlink at --out must be rejected by lstatSync check');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects valid --out whenever child emits structured or malformed WHISPER_WORKER_ERROR_PREFIX on exit 0 or SIGABRT', async () => {
    const tmp = makeTmpDir('pf-v119-err-gate-');
    try {
      const wavPath = path.join(tmp, 'a.wav');
      makeToneWav(wavPath, 440, 1.0);

      const errorCases = [
        { name: 'valid-error-exit0', errLine: `${WHISPER_WORKER_ERROR_PREFIX}${JSON.stringify({ message: 'boom exit0' })}\n`, exitStmt: 'process.exit(0);' },
        { name: 'valid-error-sigabrt', errLine: `${WHISPER_WORKER_ERROR_PREFIX}${JSON.stringify({ message: 'boom sigabrt' })}\n`, exitStmt: "process.kill(process.pid, 'SIGABRT');" },
        { name: 'malformed-error-sigabrt', errLine: `${WHISPER_WORKER_ERROR_PREFIX}{truncated-json\n`, exitStmt: "process.kill(process.pid, 'SIGABRT');" },
        { name: 'malformed-error-exit0', errLine: `${WHISPER_WORKER_ERROR_PREFIX}{truncated-json\n`, exitStmt: 'process.exit(0);' },
      ];

      for (const ec of errorCases) {
        const wPath = path.join(tmp, `${ec.name}.mjs`);
        writeFileSync(wPath, `
import { renameSync, writeFileSync } from 'node:fs';
const outPath = process.argv.slice(2).find((a) => a.startsWith('--out=')).slice(6);
writeFileSync(outPath + '.tmp', JSON.stringify({
  ok: true,
  text: 'Must be rejected due to error marker',
  words: [{ word: 'Rejected', start: 0.1, end: 0.4 }],
  method: 'whisper_onnx_local',
  model: 'onnx-community/whisper-base_timestamped',
}), 'utf8');
renameSync(outPath + '.tmp', outPath);
process.stdout.write(${JSON.stringify(ec.errLine)});
${ec.exitStmt}
`, 'utf8');

        const res = await tryLocalOnnxWhisper({
          audioPath: wavPath,
          runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
          workerScript: wPath,
        });
        assert.equal(res, null, `Case ${ec.name} must reject --out and return null`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('writeAtomicWhisperResult failure logs a warning and still delivers transcript via onResult', async () => {
    const tmp = makeTmpDir('pf-v119-out-fail-');
    try {
      const wavPath = path.join(tmp, 'a.wav');
      makeToneWav(wavPath, 440, 1.0);
      // Point outPath at an existing directory so atomic rename fails with EISDIR/EPERM/ENOTEMPTY
      const badOutPath = path.join(tmp, 'existing-dir');
      mkdirSync(badOutPath, { recursive: true });

      const logs = [];
      let delivered = null;
      const res = await transcribeWithOnnxWhisperInProcess({
        audioPath: wavPath,
        ffmpegPath: 'ffmpeg',
        cacheDir: path.join(tmp, 'cache'),
        outPath: badOutPath,
        decodePcmFn: async () => new Float32Array(16000),
        loadTransformersFn: async () => ({
          pipeline: async () => async () => ({
            text: 'Stdout survived',
            chunks: [
              { text: ' Stdout', timestamp: [0.0, 0.4] },
              { text: ' survived', timestamp: [0.45, 0.9] },
            ],
          }),
        }),
        onResult: async (r) => {
          delivered = r;
        },
        log: (m) => logs.push(m),
      });

      assert.ok(delivered, 'onResult must still be invoked when --out write fails');
      assert.equal(delivered.words.length, 2);
      assert.equal(res.words.length, 2);
      assert.ok(
        logs.some((l) => /failed to write atomic Whisper --out/i.test(l)),
        `Expected warning log on --out write failure, got: ${JSON.stringify(logs)}`,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('cleans up attemptTmpDir on child close even if dying child recreates dir after abort finally', async () => {
    const tmp = makeTmpDir('pf-v119-race-cleanup-');
    try {
      const wavPath = path.join(tmp, 'a.wav');
      makeToneWav(wavPath, 440, 1.0);
      const outPathFile = path.join(tmp, 'out-path.txt');
      const startedFlag = path.join(tmp, 'started.flag');
      const childExitedFlag = path.join(tmp, 'exited.flag');

      // Child catches SIGTERM, waits 120ms (long enough for parent finally to delete attemptTmpDir),
      // then recreates attemptTmpDir via mkdirSync + writes result.json, writes childExitedFlag, and exits.
      const raceWorker = path.join(tmp, 'race-worker.mjs');
      writeFileSync(raceWorker, `
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const outPath = process.argv.slice(2).find((a) => a.startsWith('--out=')).slice(6);
writeFileSync(${JSON.stringify(outPathFile)}, outPath, 'utf8');
process.on('SIGTERM', () => {
  setTimeout(() => {
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify({ ok: true, text: 'late', words: [{ word: 'late', start: 0, end: 0.2 }] }), 'utf8');
    writeFileSync(${JSON.stringify(childExitedFlag)}, '1', 'utf8');
    process.exit(0);
  }, 120);
});
writeFileSync(${JSON.stringify(startedFlag)}, '1', 'utf8');
setInterval(() => {}, 1000);
`, 'utf8');

      const ac = new AbortController();
      const promise = tryLocalOnnxWhisper({
        audioPath: wavPath,
        runtime: { runtimeDir: path.join(tmp, 'rt'), ffmpegPath: 'ffmpeg' },
        workerScript: raceWorker,
        signal: ac.signal,
      });

      const startDeadline = Date.now() + 5000;
      while (!existsSync(startedFlag) && Date.now() < startDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(existsSync(startedFlag), true);

      ac.abort();
      await assert.rejects(
        () => promise,
        (err) => err instanceof WorkerInterruptedError,
      );

      // Wait for child to finish its late mkdirSync + exit, then allow child 'close' handler to run
      const exitDeadline = Date.now() + 5000;
      while (!existsSync(childExitedFlag) && Date.now() < exitDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(existsSync(childExitedFlag), true, 'Expected dying child to recreate dir before exiting');
      await new Promise((r) => setTimeout(r, 100));

      const seenOutPath = readFileSync(outPathFile, 'utf8').trim();
      assert.equal(existsSync(path.dirname(seenOutPath)), false, 'child.on(close) must remove recreated attemptTmpDir');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
