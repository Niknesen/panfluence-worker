import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ensureRuntime } from '../src/bootstrap.mjs';
import { WORKER_VERSION } from '../src/cli.mjs';
import { executeJob, WorkerInterruptedError } from '../src/pipeline.mjs';
import { VoiceMutex } from '../src/resources.mjs';
import { WorkerRunner } from '../src/runner.mjs';
import {
  clearKokoroCache,
  DEFAULT_VOICE_WORKER_SCRIPT,
  prepareVoiceTrack,
  synthesizeWithKokoro,
  synthesizeWithKokoroSubprocess,
  writeSilentWav,
} from '../src/voice.mjs';

function makeTmpDir(prefix = 'pf-v109-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeKokoroPackage(rtDir, { spinMs = 0, metaOutPath = null, emitChatter = false } = {}) {
  const distDir = path.join(rtDir, 'node_modules', 'kokoro-js', 'dist');
  mkdirSync(distDir, { recursive: true });
  writeFileSync(
    path.join(rtDir, 'node_modules', 'kokoro-js', 'package.json'),
    JSON.stringify({ name: 'kokoro-js', version: '1.2.1', type: 'module', main: './dist/kokoro.js' }),
    'utf8',
  );
  const code = `import { writeFileSync } from 'node:fs';
export class KokoroTTS {
  static async from_pretrained(modelId, opts) {
    if (${Boolean(emitChatter)}) {
      process.stdout.write('Downloading model.onnx 100%\\r');
    }
    return new KokoroTTS(modelId, opts);
  }
  constructor(modelId, opts) {
    this.modelId = modelId;
    this.opts = opts;
  }
  async generate(text, genOpts) {
    if (${Boolean(emitChatter)}) {
      process.stdout.write('ORT warning without trailing newline');
    }
    const spinMs = ${Number(spinMs) || 0};
    if (spinMs > 0) {
      const end = Date.now() + spinMs;
      while (Date.now() < end) {
        // Intentional synchronous CPU spin simulating blocking ONNX C++ inference
      }
    }
    const metaOutPath = ${JSON.stringify(metaOutPath)};
    if (metaOutPath) {
      writeFileSync(metaOutPath, JSON.stringify({
        pid: process.pid,
        hasWorkerToken: Object.keys(process.env).some((k) => k.toUpperCase() === 'PANFLUENCE_WORKER_TOKEN'),
        ompThreads: process.env.OMP_NUM_THREADS || null,
        hfHome: process.env.HF_HOME || null,
        voice: genOpts?.voice || null,
        textLength: String(text || '').length,
      }), 'utf8');
    }
    return {
      sampling_rate: 24000,
      audio: new Float32Array(2400),
    };
  }
}
`;
  writeFileSync(path.join(distDir, 'kokoro.js'), code, 'utf8');
}

function makeMockClient({ jobs = [], onHeartbeat = null } = {}) {
  const queue = [...jobs];
  const heartbeats = [];
  const completed = [];
  const failed = [];
  const progress = [];
  return {
    heartbeats,
    completed,
    failed,
    progress,
    async heartbeat(payload) {
      const entry = { at: Date.now(), ...payload };
      heartbeats.push(entry);
      if (typeof onHeartbeat === 'function') onHeartbeat(entry);
      return { ok: true, lease_renewed: true };
    },
    async claim() {
      const next = queue.shift() || null;
      return { job: next };
    },
    async getBundle(jobId) {
      return {
        bundle_version: 2,
        job_id: jobId,
        render_profile: { width: 1080, height: 1920, fps: 30 },
        brief: {
          title: `Test ${jobId}`,
          language: 'en',
          voice: 'af_heart',
          script_text: `Parallel voice isolation test for ${jobId}.`,
        },
        assets: [],
        template_assets: [],
        audio_assets: [],
      };
    },
    async reportProgress(jobId, info) {
      progress.push({ jobId, ...info, at: Date.now() });
      return { ok: true };
    },
    async getUploadUrls(_jobId, { files = [] } = {}) {
      const uploads = {};
      for (const f of files) {
        uploads[f] = { url: `https://storage.example/${f}`, method: 'PUT', content_type: 'application/octet-stream' };
      }
      return { uploads };
    },
    async uploadFile() {
      return { ok: true };
    },
    async completeJob(jobId, payload) {
      completed.push({ jobId, payload });
      return { ok: true, status: 'completed' };
    },
    async failJob(jobId, payload) {
      failed.push({ jobId, payload });
      return { ok: true };
    },
  };
}

function makeHostInfo(overrides = {}) {
  return {
    machine_id: 'mach-v109-test',
    hostname: 'macbook-pro-test',
    os_platform: process.platform,
    arch: process.arch,
    cpu_count: 10,
    ram_gb: 16,
    gpu_info: 'Apple M3 Pro',
    has_claude: true,
    has_codex: false,
    claude_version: '1.0.0',
    codex_version: null,
    worker_version: WORKER_VERSION,
    ...overrides,
  };
}

describe('F616 v1.0.9 P0: Stage 2 VoiceMutex Serialization & Out-of-Process Kokoro ONNX Isolation', () => {
  it('bumps package.json and WORKER_VERSION to 1.0.9', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.16');
    assert.equal(WORKER_VERSION, '1.1.16');
    assert.equal(existsSync(DEFAULT_VOICE_WORKER_SCRIPT), true);
  });

  it('VoiceMutex enforces strict 1-at-a-time FIFO ordering, double-release safety, AbortSignal cancellation, and destroy()', async () => {
    const mutex = new VoiceMutex();
    const order = [];
    let active = 0;
    let maxActive = 0;
    const waitEvents = [];

    const runSlot = async (id, holdMs, signal = null) => {
      const release = await mutex.acquire({
        jobId: id,
        signal,
        createAbortError: (msg) => new WorkerInterruptedError(msg),
        onWait: (info) => waitEvents.push({ id, ...info }),
      });
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`start:${id}`);
      try {
        await new Promise((r) => setTimeout(r, holdMs));
        order.push(`end:${id}`);
      } finally {
        active -= 1;
        release();
        // Verify idempotent double-release cannot corrupt activeCount
        release();
      }
    };

    const acCancel = new AbortController();
    const p1 = runSlot('j1', 40);
    const p2 = runSlot('j2', 30);
    const pCancel = runSlot('j_cancel', 30, acCancel.signal);
    const p3 = runSlot('j3', 20);

    assert.equal(mutex.activeCount, 1);
    assert.equal(mutex.queueLength, 3);
    assert.equal(waitEvents.length, 3);

    // Abort j_cancel while queued — must reject immediately without disturbing j1/j2/j3
    acCancel.abort();
    await assert.rejects(() => pCancel, (err) => err instanceof WorkerInterruptedError);
    assert.equal(mutex.queueLength, 2);

    await Promise.all([p1, p2, p3]);
    assert.equal(maxActive, 1);
    assert.equal(mutex.activeCount, 0);
    assert.equal(mutex.queueLength, 0);
    assert.deepEqual(order, ['start:j1', 'end:j1', 'start:j2', 'end:j2', 'start:j3', 'end:j3']);

    // destroy() rejects queued waiters and future acquires
    const releaseHold = await mutex.acquire({ jobId: 'hold' });
    const queuedAfter = mutex.acquire({
      jobId: 'queued',
      createAbortError: (msg) => new WorkerInterruptedError(msg),
    });
    mutex.destroy();
    await assert.rejects(() => queuedAfter, (err) => err instanceof WorkerInterruptedError);
    await assert.rejects(() => mutex.acquire({ jobId: 'after_destroy' }), /aborted/i);
    releaseHold();
    assert.equal(mutex.activeCount, 0);
  });

  it('runs Kokoro out-of-process in src/voice-worker.mjs so CPU-blocking ONNX work NEVER blocks parent event-loop heartbeats (<100ms drift) and strips PANFLUENCE_WORKER_TOKEN', async () => {
    clearKokoroCache();
    const tmp = makeTmpDir('pf-v109-subproc-');
    const home = path.join(tmp, '.panfluence');
    const rtDir = path.join(home, 'runtime');
    const cacheDir = path.join(home, 'models');
    const outWav = path.join(tmp, 'job1', 'voice.wav');
    const metaFile = path.join(tmp, 'child-meta.json');
    makeFakeKokoroPackage(rtDir, { spinMs: 350, metaOutPath: metaFile, emitChatter: true });

    const prevToken = process.env.PANFLUENCE_WORKER_TOKEN;
    const prevLowerToken = process.env.panfluence_worker_token;
    process.env.PANFLUENCE_WORKER_TOKEN = 'pflw_secret_must_not_leak';
    process.env.panfluence_worker_token = 'pflw_lowercase_secret_must_not_leak';
    const logs = [];

    // Monitor parent event-loop timer drift at 25ms intervals during 350ms child CPU spin
    const ticks = [];
    const timer = setInterval(() => {
      ticks.push(Date.now());
    }, 25);

    try {
      const startAt = Date.now();
      const res = await synthesizeWithKokoro({
        text: 'Three parallel jobs on a MacBook Pro stay responsive.',
        outPath: outWav,
        voice: 'af_heart',
        home,
        rtDir,
        cacheDir,
        log: (m) => logs.push(m),
      });
      const elapsed = Date.now() - startAt;
      clearInterval(timer);

      assert.equal(res.engine, 'kokoro');
      assert.equal(res.voiceId, 'af_heart');
      assert.equal(res.audioPath, outWav);
      assert.equal(existsSync(outWav), true);
      const wavBuf = readFileSync(outWav);
      assert.equal(wavBuf.subarray(0, 4).toString('ascii'), 'RIFF');
      assert.equal(wavBuf.subarray(8, 12).toString('ascii'), 'WAVE');
      assert.ok(wavBuf.length > 44);
      assert.ok(elapsed >= 300, `Expected child CPU spin >=300ms, got ${elapsed}ms`);

      const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
      assert.notEqual(meta.pid, process.pid, 'Kokoro MUST execute in an isolated child process PID');
      assert.equal(meta.hasWorkerToken, false, 'PANFLUENCE_WORKER_TOKEN must be stripped from voice child env');
      assert.equal(meta.voice, 'af_heart');
      assert.equal(meta.hfHome, cacheDir);
      assert.ok(logs.some((l) => l.includes('Loading Kokoro-82M')), 'Child log lines should forward to parent log');

      // Verify parent event-loop stayed completely unblocked during 350ms child CPU spin
      assert.ok(ticks.length >= 8, `Expected >=8 parent ticks during 350ms child spin, got ${ticks.length}`);
      let maxGapMs = 0;
      for (let i = 1; i < ticks.length; i += 1) {
        maxGapMs = Math.max(maxGapMs, ticks[i] - ticks[i - 1]);
      }
      assert.ok(maxGapMs < 100, `Parent event-loop heartbeat timer drifted ${maxGapMs}ms (must be <100ms)`);

      // Verify ensureRuntime locates kokoro-js without importing ONNX into parent
      const rt = await ensureRuntime({
        home,
        autoInstall: false,
        execFileFn: async () => { throw new Error('not found'); },
      });
      assert.ok(rt.kokoroRef && rt.kokoroRef.includes('kokoro.js'));
    } finally {
      clearInterval(timer);
      if (prevToken === undefined) delete process.env.PANFLUENCE_WORKER_TOKEN;
      else process.env.PANFLUENCE_WORKER_TOKEN = prevToken;
      if (prevLowerToken === undefined) delete process.env.panfluence_worker_token;
      else process.env.panfluence_worker_token = prevLowerToken;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('survives child SIGKILL/crash and subprocess timeout by falling back cleanly to Edge-TTS, and aborts without fallback on stop()', async () => {
    const tmp = makeTmpDir('pf-v109-crash-');
    const home = path.join(tmp, '.panfluence');
    const crashScript = path.join(tmp, 'crash-worker.mjs');
    const hangScript = path.join(tmp, 'hang-worker.mjs');
    writeFileSync(
      crashScript,
      `process.stderr.write('simulated native ONNX SIGSEGV\\n');\nprocess.kill(process.pid, 'SIGKILL');\n`,
      'utf8',
    );
    writeFileSync(
      hangScript,
      `import { writeFileSync } from 'node:fs';
let stdinRaw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { stdinRaw += d; });
process.stdin.on('end', () => {
  let req = {};
  try { req = JSON.parse(stdinRaw); } catch {}
  // Simulate a hung ONNX child that delays exit after SIGTERM (e.g. during SIGTERM->SIGKILL grace window)
  // so Edge-TTS fallback finishes writing voice.wav BEFORE this child closes.
  process.on('SIGTERM', () => {
    setTimeout(() => {
      try { if (req.outPath) writeFileSync(req.outPath, Buffer.from('partial-kokoro-junk')); } catch {}
      process.exit(143);
    }, 220);
  });
});
const t = setInterval(() => {}, 10_000);
`,
      'utf8',
    );

    try {
      // 1. Native child crash (SIGKILL) -> parent catches and falls back cleanly to Edge-TTS
      let edgeFallbackCalls = 0;
      const resCrash = await prepareVoiceTrack({
        brief: { script_text: 'Crash isolation test.', language: 'en', voice: 'af_heart' },
        workDir: path.join(tmp, 'job-crash'),
        runtime: { home, runtimeDir: path.join(home, 'runtime'), modelsDir: path.join(home, 'models') },
        kokoroFn: (opts) => synthesizeWithKokoroSubprocess({ ...opts, workerScript: crashScript }),
        edgeTtsFn: async ({ outPath, voice, language }) => {
          edgeFallbackCalls += 1;
          writeSilentWav(outPath, 0.5, 24000);
          return { engine: 'edge_tts', voiceId: voice, language, audioPath: outPath };
        },
      });
      assert.equal(edgeFallbackCalls, 1);
      assert.equal(resCrash.engine, 'edge_tts');
      assert.equal(resCrash.fallbackFrom, 'kokoro');
      assert.equal(existsSync(resCrash.audioPath), true);

      // 2. Hung child process (ignores SIGTERM for 220ms) -> timeout kills child & falls back cleanly to Edge-TTS;
      //    verify Edge-TTS voice.wav STILL EXISTS with intact bytes AFTER the late-dying child closes, and zero .tmp.wav remain!
      const timeoutJobDir = path.join(tmp, 'job-timeout');
      const resTimeout = await prepareVoiceTrack({
        brief: { script_text: 'Timeout isolation test.', language: 'en', voice: 'af_heart' },
        workDir: timeoutJobDir,
        runtime: { home, runtimeDir: path.join(home, 'runtime'), modelsDir: path.join(home, 'models') },
        kokoroFn: (opts) => synthesizeWithKokoroSubprocess({ ...opts, workerScript: hangScript, timeoutMs: 120 }),
        edgeTtsFn: async ({ outPath, voice, language }) => {
          edgeFallbackCalls += 1;
          writeSilentWav(outPath, 0.5, 24000);
          return { engine: 'edge_tts', voiceId: voice, language, audioPath: outPath };
        },
      });
      assert.equal(edgeFallbackCalls, 2);
      assert.equal(resTimeout.engine, 'edge_tts');
      assert.equal(resTimeout.fallbackFrom, 'kokoro');
      assert.equal(existsSync(resTimeout.audioPath), true);
      const edgeWavBytes = readFileSync(resTimeout.audioPath);
      assert.equal(edgeWavBytes.subarray(0, 4).toString('ascii'), 'RIFF');
      // Wait past the 220ms late-exit window so child.on('close') cleanup runs
      await new Promise((r) => setTimeout(r, 380));
      assert.equal(existsSync(resTimeout.audioPath), true, 'Late-dying Kokoro child close MUST NOT delete Edge-TTS fallback voice.wav');
      assert.deepEqual(readFileSync(resTimeout.audioPath), edgeWavBytes, 'Edge-TTS fallback voice.wav bytes must remain intact');
      const leftovers = readdirSync(timeoutJobDir).filter((f) => f.includes('.tmp.wav'));
      assert.deepEqual(leftovers, [], 'No stale .tmp.wav files should remain after late child exit');

      // 3. AbortSignal (worker stop()) -> kills child immediately and throws WorkerInterruptedError WITHOUT Edge-TTS fallback
      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), 80);
      try {
        await assert.rejects(
          () => prepareVoiceTrack({
            brief: { script_text: 'Stop abort test.', language: 'en', voice: 'af_heart' },
            workDir: path.join(tmp, 'job-abort'),
            runtime: { home, runtimeDir: path.join(home, 'runtime'), modelsDir: path.join(home, 'models') },
            signal: ac.signal,
            kokoroFn: (opts) => synthesizeWithKokoroSubprocess({ ...opts, workerScript: hangScript, timeoutMs: 10_000 }),
            edgeTtsFn: async () => {
              edgeFallbackCalls += 1;
              throw new Error('Edge-TTS fallback MUST NOT run after intentional stop() abort');
            },
          }),
          (err) => err instanceof WorkerInterruptedError,
        );
        assert.equal(edgeFallbackCalls, 2, 'Edge-TTS must NOT be invoked when aborted by stop()');
      } finally {
        clearTimeout(abortTimer);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('3 concurrent WorkerRunner jobs serialize Stage 2 via VoiceMutex, keep heartbeats ticking (<100ms drift), preserve 3x parallel Stage 3 & 1x Stage 4, and survive a child crash in Job 1', async () => {
    const tmp = makeTmpDir('pf-v109-e2e-');
    const home = path.join(tmp, '.panfluence');
    const rtDir = path.join(home, 'runtime');
    const mDir = path.join(home, 'models');
    const jDir = path.join(home, 'jobs');
    mkdirSync(jDir, { recursive: true });
    makeFakeKokoroPackage(rtDir, { spinMs: 160 });

    const crashScript = path.join(tmp, 'crash-job1.mjs');
    writeFileSync(crashScript, `process.exit(139);\n`, 'utf8');

    const runtime = {
      home,
      runtimeDir: rtDir,
      modelsDir: mDir,
      jobsDir: jDir,
      ffmpegPath: null,
      playwrightRef: null,
    };

    const jobs = [
      { job_id: 'job_v109_1', lease_token: 'lease_1' },
      { job_id: 'job_v109_2', lease_token: 'lease_2' },
      { job_id: 'job_v109_3', lease_token: 'lease_3' },
    ];
    const client = makeMockClient({ jobs });

    let activeVoice = 0;
    let maxConcurrentVoice = 0;
    let activeAuthor = 0;
    let maxConcurrentAuthor = 0;
    let activeRender = 0;
    let maxConcurrentRender = 0;
    const voiceEnginesByJob = new Map();

    // Release barrier so all 3 jobs overlap in Stage 3 authoring once they pass serialized Stage 2
    let authorEntered = 0;
    let releaseAuthorBarrier = null;
    const authorBarrier = new Promise((r) => { releaseAuthorBarrier = r; });

    // Track event-loop timer drift independently alongside WorkerRunner's 50ms lease heartbeat loop
    const loopTicks = [];
    const loopTimer = setInterval(() => loopTicks.push(Date.now()), 25);

    const runner = new WorkerRunner({
      client,
      runtime,
      hostInfo: makeHostInfo({ ram_gb: 16, cpu_count: 10 }),
      maxConcurrentJobs: 3,
      pollMs: 10,
      maxBackoffMs: 40,
      backoffHeartbeatChunkMs: 50,
      leaseTtlS: 180,
      home,
      readMemoryPressureFn: async () => ({ usedRatio: 0.45, source: 'mock' }),
      executeJobFn: (opts) => executeJob({
        ...opts,
        voiceFn: async (vOpts) => {
          activeVoice += 1;
          maxConcurrentVoice = Math.max(maxConcurrentVoice, activeVoice);
          try {
            const isCrashJob = opts.claim.job_id === 'job_v109_1';
            const res = await prepareVoiceTrack({
              ...vOpts,
              kokoroFn: (kOpts) => synthesizeWithKokoroSubprocess({
                ...kOpts,
                ...(isCrashJob ? { workerScript: crashScript } : {}),
              }),
              edgeTtsFn: async ({ outPath, voice, language }) => {
                writeSilentWav(outPath, 0.5, 24000);
                return { engine: 'edge_tts', voiceId: voice, language, audioPath: outPath };
              },
            });
            voiceEnginesByJob.set(opts.claim.job_id, res);
            return res;
          } finally {
            activeVoice -= 1;
          }
        },
        transcribeFn: async ({ workDir, scriptText }) => {
          const wordsPath = path.join(workDir, 'words.json');
          const manifest = {
            version: 1,
            duration_s: 3.0,
            fps: 30,
            total_frames: 90,
            method: 'mock',
            text: scriptText,
            words: [{ index: 0, word: 'Test', start: 0.1, end: 0.5 }],
            phrases: [{ index: 0, text: 'Test', start: 0.1, end: 0.5, word_start: 0, word_end: 0 }],
          };
          writeFileSync(wordsPath, JSON.stringify(manifest), 'utf8');
          return { wordsPath, manifest };
        },
        authorFn: async ({ workDir }) => {
          activeAuthor += 1;
          maxConcurrentAuthor = Math.max(maxConcurrentAuthor, activeAuthor);
          authorEntered += 1;
          if (authorEntered >= 3 && releaseAuthorBarrier) releaseAuthorBarrier();
          try {
            await Promise.race([authorBarrier, new Promise((r) => setTimeout(r, 1500))]);
            await new Promise((r) => setTimeout(r, 25));
            const htmlPath = path.join(workDir, 'scene.html');
            const pkgPath = path.join(workDir, 'packaging.json');
            writeFileSync(htmlPath, '<!doctype html><html><body>ok</body></html>', 'utf8');
            writeFileSync(pkgPath, JSON.stringify({ title: 'ok' }), 'utf8');
            return { htmlPath, pkgPath, authoredBy: 'mock' };
          } finally {
            activeAuthor -= 1;
          }
        },
        renderFn: async ({ outDir }) => {
          activeRender += 1;
          maxConcurrentRender = Math.max(maxConcurrentRender, activeRender);
          try {
            await new Promise((r) => setTimeout(r, 40));
            const reelPath = path.join(outDir, 'reel.mp4');
            const posterPath = path.join(outDir, 'poster.jpg');
            writeFileSync(reelPath, Buffer.from('ftypmp42mock'));
            writeFileSync(posterPath, Buffer.from('jpgmock'));
            return { reelPath, posterPath, fps: 30, width: 1080, height: 1920, durationS: 3, totalFrames: 90 };
          } finally {
            activeRender -= 1;
          }
        },
      }),
    });

    try {
      const runPromise = runner.run();
      const deadline = Date.now() + 10_000;
      while (client.completed.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      runner.stop('SIGTERM');
      await runPromise;
      clearInterval(loopTimer);

      assert.equal(client.completed.length, 3, 'All 3 jobs must complete despite Job 1 child Kokoro crash');
      assert.equal(client.failed.length, 0, 'Zero jobs should fail');
      assert.equal(maxConcurrentVoice, 1, 'Stage 2 voice synthesis MUST be strictly serialized (max 1 concurrent)');
      assert.equal(maxConcurrentAuthor, 3, 'Stage 3 authoring MUST remain 3x parallel');
      assert.equal(maxConcurrentRender, 1, 'Stage 4 rendering MUST remain 1-at-a-time on 16GB RAM');
      assert.equal(runner.voiceMutex.activeCount, 0);
      assert.equal(runner.voiceMutex.queueLength, 0);
      assert.equal(runner.renderSemaphore.activeCount, 0);

      // Job 1 fell back cleanly from crashed Kokoro child to Edge-TTS; Jobs 2 & 3 used isolated Kokoro subprocess
      assert.equal(voiceEnginesByJob.get('job_v109_1')?.engine, 'edge_tts');
      assert.equal(voiceEnginesByJob.get('job_v109_1')?.fallbackFrom, 'kokoro');
      assert.equal(voiceEnginesByJob.get('job_v109_2')?.engine, 'kokoro');
      assert.equal(voiceEnginesByJob.get('job_v109_3')?.engine, 'kokoro');

      // Lease heartbeats kept firing during serialized voice synthesis for all 3 jobs
      const activeJobHeartbeats = new Set(client.heartbeats.map((h) => h.active_job_id).filter(Boolean));
      assert.equal(activeJobHeartbeats.has('job_v109_1'), true);
      assert.equal(activeJobHeartbeats.has('job_v109_2'), true);
      assert.equal(activeJobHeartbeats.has('job_v109_3'), true);
      assert.ok(client.heartbeats.length >= 6, `Expected continuous lease heartbeats, got ${client.heartbeats.length}`);

      // Event loop drift stayed < 100ms throughout all subprocess runs
      let maxLoopGap = 0;
      for (let i = 1; i < loopTicks.length; i += 1) {
        maxLoopGap = Math.max(maxLoopGap, loopTicks[i] - loopTicks[i - 1]);
      }
      assert.ok(maxLoopGap < 100, `Parent event-loop drifted ${maxLoopGap}ms (must be <100ms)`);
    } finally {
      clearInterval(loopTimer);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stop() immediately aborts jobs queued on VoiceMutex and kills active voice subprocess cleanly', async () => {
    const tmp = makeTmpDir('pf-v109-stop-');
    const home = path.join(tmp, '.panfluence');
    const rtDir = path.join(home, 'runtime');
    const mDir = path.join(home, 'models');
    const jDir = path.join(home, 'jobs');
    mkdirSync(jDir, { recursive: true });
    const hangScript = path.join(tmp, 'hang-voice.mjs');
    writeFileSync(hangScript, `setInterval(() => {}, 10_000);\n`, 'utf8');

    const runtime = { home, runtimeDir: rtDir, modelsDir: mDir, jobsDir: jDir, ffmpegPath: null, playwrightRef: null };
    const jobs = [
      { job_id: 'job_stop_1', lease_token: 'lease_s1' },
      { job_id: 'job_stop_2', lease_token: 'lease_s2' },
      { job_id: 'job_stop_3', lease_token: 'lease_s3' },
    ];
    const client = makeMockClient({ jobs });

    const runner = new WorkerRunner({
      client,
      runtime,
      hostInfo: makeHostInfo({ ram_gb: 16, cpu_count: 10 }),
      maxConcurrentJobs: 3,
      pollMs: 10,
      maxBackoffMs: 40,
      backoffHeartbeatChunkMs: 50,
      leaseTtlS: 180,
      home,
      readMemoryPressureFn: async () => ({ usedRatio: 0.4, source: 'mock' }),
      executeJobFn: (opts) => executeJob({
        ...opts,
        voiceFn: (vOpts) => prepareVoiceTrack({
          ...vOpts,
          kokoroFn: (kOpts) => synthesizeWithKokoroSubprocess({ ...kOpts, workerScript: hangScript, timeoutMs: 30_000 }),
          edgeTtsFn: async () => {
            throw new Error('Edge-TTS fallback must not execute on stop() abort');
          },
        }),
      }),
    });

    try {
      const runPromise = runner.run();
      const waitDeadline = Date.now() + 5000;
      while ((runner.voiceMutex.activeCount < 1 || runner.voiceMutex.queueLength < 2) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(runner.voiceMutex.activeCount, 1);
      assert.equal(runner.voiceMutex.queueLength, 2);

      const stopAt = Date.now();
      runner.stop('SIGTERM');
      await runPromise;
      const drainMs = Date.now() - stopAt;

      assert.ok(drainMs < 2000, `Expected clean immediate abort drain <2000ms, took ${drainMs}ms`);
      assert.equal(runner.voiceMutex.activeCount, 0);
      assert.equal(runner.voiceMutex.queueLength, 0);
      assert.equal(client.failed.length, 0, 'Graceful stop() abort must NOT report /fail');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
