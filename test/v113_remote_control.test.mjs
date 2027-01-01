import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEmptyCheckpoint, writeCheckpoint } from '../src/checkpoint.mjs';
import { WORKER_VERSION } from '../src/cli.mjs';
import { LocalWorkerClient } from '../src/client.mjs';
import { executeJob, WorkerJobAbortedError } from '../src/pipeline.mjs';
import {
  abortErrorFromSignal,
  controlStatePath,
  linkAbortSignals,
  spawnTool,
  workerLogPath,
} from '../src/platform.mjs';
import {
  clampTailLines,
  collectDiagnostics,
  isAllowedRemoteAction,
  isSafeJobId,
  MAX_DIAGNOSTICS_BYTES,
  MAX_DIAGNOSTICS_TAIL_LINES,
  readControlState,
  scrubDiagnosticsText,
} from '../src/remote-control.mjs';
import { WorkerRunner } from '../src/runner.mjs';

function makeTmpHome(prefix = 'pf-v113-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  mkdirSync(path.join(dir, 'jobs'), { recursive: true });
  return dir;
}

function makeHostInfo(overrides = {}) {
  return {
    machine_id: 'mach-test-113',
    hostname: 'test-box',
    os_platform: process.platform,
    arch: process.arch,
    cpu_count: 8,
    ram_gb: 32,
    gpu_info: 'Test GPU',
    has_claude: true,
    has_codex: true,
    claude_version: '1.0.0',
    codex_version: '1.0.0',
    claude_auth_issue: false,
    codex_auth_issue: false,
    worker_version: WORKER_VERSION,
    ...overrides,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(pred, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(stepMs);
  }
  return false;
}

test('v1.1.3 strict allowlist, job_id validation, and linkAbortSignals cleanup', () => {
  assert.equal(WORKER_VERSION, '1.1.19');

  // Strict 6-action allowlist (7 enum strings including pause/resume pair)
  for (const act of ['abort_job', 'force_update', 'restart', 'pause_claims', 'resume_claims', 'clear_job_checkpoint', 'fetch_diagnostics']) {
    assert.equal(isAllowedRemoteAction(act), true, `expected ${act} to be allowed`);
  }
  for (const bad of ['exec', 'shell', 'run_command', 'bash', 'eval', 'rm', 'download', '', null, undefined, 'ABORT_JOB']) {
    assert.equal(isAllowedRemoteAction(bad), false, `expected ${String(bad)} to be rejected`);
  }

  // Strict job_id validation (hex / UUID only, zero path traversal)
  assert.equal(isSafeJobId('abcdef0123456789'), true);
  assert.equal(isSafeJobId('550e8400-e29b-41d4-a716-446655440000'), true);
  for (const badId of [
    '',
    '../etc/passwd',
    '..\\windows\\system32',
    'abcdef01/../../foo',
    'short',
    'abcdef01;rm -rf /',
    ' abcdef0123456789',
    'abcdef0123456789 ',
    'not-a-hex-job-id!',
  ]) {
    assert.equal(isSafeJobId(badId), false, `expected ${badId} to be rejected`);
  }

  assert.equal(clampTailLines(999), MAX_DIAGNOSTICS_TAIL_LINES);
  assert.equal(clampTailLines(-5), 1);
  assert.equal(clampTailLines('abc'), 60);

  // linkAbortSignals preserves WorkerJobAbortedError reason and cleans up cleanly
  const parent = new AbortController();
  const job = new AbortController();
  const linked = linkAbortSignals(parent.signal, job.signal);
  assert.equal(linked.signal.aborted, false);
  const errReason = new WorkerJobAbortedError('cancel', 'User clicked Cancel');
  job.abort(errReason);
  assert.equal(linked.signal.aborted, true);
  assert.equal(parent.signal.aborted, false);
  const extracted = abortErrorFromSignal(linked.signal);
  assert.ok(extracted instanceof WorkerJobAbortedError);
  assert.equal(extracted.action, 'cancel');
  assert.equal(extracted.preserveCheckpoint, false);
  linked.cleanup();
});

test('v1.1.3 per-job abort kills ONLY target job without killing sibling parallel job', async () => {
  const home = makeTmpHome();
  try {
    const jobs = [
      { job_id: 'aaaa1111aaaa1111', lease_token: 'lease-a' },
      { job_id: 'bbbb2222bbbb2222', lease_token: 'lease-b' },
    ];
    let claimIdx = 0;
    let triggerCancelForA = false;
    const jobEvents = [];
    const jobSignals = new Map();

    const client = {
      heartbeat: async (payload) => {
        if (triggerCancelForA && payload.active_job_id === 'aaaa1111aaaa1111') {
          return { ok: true, lease_renewed: false, job_action: 'cancel' };
        }
        return { ok: true, lease_renewed: true };
      },
      claim: async () => {
        if (claimIdx < jobs.length) return { job: jobs[claimIdx++] };
        return { job: null };
      },
      ackCommand: async () => ({ ok: true }),
      releaseJob: async () => ({ ok: true }),
    };

    const runner = new WorkerRunner({
      client,
      runtime: { home, jobsDir: path.join(home, 'jobs') },
      hostInfo: makeHostInfo(),
      pollMs: 25,
      backoffHeartbeatChunkMs: 60,
      leaseTtlS: 30,
      maxConcurrentJobs: 2,
      maxConcurrentRenders: 1,
      autoUpdate: false,
      dryRun: true,
      home,
      readMemoryPressureFn: async () => ({ usedRatio: 0.2 }),
      executeJobFn: async ({ claim, signal }) => {
        jobSignals.set(claim.job_id, signal);
        jobEvents.push(`start:${claim.job_id}`);
        if (claim.job_id === 'aaaa1111aaaa1111') {
          await new Promise((resolve, reject) => {
            const onAbort = () => reject(abortErrorFromSignal(signal));
            if (signal.aborted) return onAbort();
            signal.addEventListener('abort', onAbort, { once: true });
          });
        } else {
          // Sibling job runs longer and must finish cleanly even after job A is aborted!
          await sleep(220);
          assert.equal(signal.aborted, false, 'sibling job signal must NOT be aborted');
          jobEvents.push(`done:${claim.job_id}`);
        }
      },
    });

    const runPromise = runner.run();
    const bothStarted = await waitFor(() => jobSignals.has('aaaa1111aaaa1111') && jobSignals.has('bbbb2222bbbb2222'));
    assert.equal(bothStarted, true, 'both parallel jobs should start');

    // Trigger remote cancel on job A only via heartbeat
    triggerCancelForA = true;
    // Kick a direct lease heartbeat cycle to make the test deterministic and fast
    await runner._sendHeartbeat(jobs[0], { retry: false });

    const doneB = await waitFor(() => jobEvents.includes('done:bbbb2222bbbb2222'));
    assert.equal(doneB, true, 'sibling job B must complete unaffected');
    assert.equal(jobSignals.get('aaaa1111aaaa1111').aborted, true);
    assert.equal(jobSignals.get('bbbb2222bbbb2222').aborted, false);

    runner.stop('SIGTERM');
    await runPromise;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('v1.1.3 executeJob preserves checkpoint on pause/abort and removes checkpoint on cancel', async () => {
  const home = makeTmpHome();
  const jobsDir = path.join(home, 'jobs');
  try {
    // 1) Pause/abort mid-Stage-3 -> checkpoint.json preserved on disk!
    const pauseJobId = 'cccc3333cccc3333';
    const pauseJobRoot = path.join(jobsDir, pauseJobId);
    const pauseAbort = new AbortController();

    const makeMockClient = () => ({
      reportProgress: async () => ({ ok: true }),
      getBundle: async (jid) => ({
        bundle_version: 2,
        job_id: jid,
        brief: { script_text: 'Hello world' },
        assets: [],
        template_assets: [],
        audio_assets: [],
      }),
      downloadFile: async () => 0,
      getUploadUrls: async () => ({ uploads: {} }),
      uploadFile: async () => 0,
      completeJob: async () => ({ status: 'completed' }),
      failJob: async () => ({ requeued: false }),
    });

    await assert.rejects(
      () => executeJob({
        client: makeMockClient(),
        claim: { job_id: pauseJobId, lease_token: 'lease-pause' },
        runtime: { home, jobsDir, ffmpegPath: null },
        hostInfo: makeHostInfo(),
        dryRun: true,
        signal: pauseAbort.signal,
        voiceFn: async ({ workDir }) => {
          const wav = path.join(workDir, 'voice.wav');
          writeFileSync(wav, Buffer.from('RIFF0000WAVE'));
          return { audioPath: wav, engine: 'mock', voiceId: 'v1' };
        },
        transcribeFn: async ({ workDir }) => {
          const wp = path.join(workDir, 'words.json');
          writeFileSync(wp, JSON.stringify({ duration_s: 3.0, words: [] }));
          return { wordsPath: wp, manifest: { duration_s: 3.0, words: [] } };
        },
        authorFn: async ({ signal }) => {
          pauseAbort.abort(new WorkerJobAbortedError('pause', 'User paused reel'));
          assert.equal(signal.aborted, true);
          // Even if lower-level code throws generic Error/WorkerInterruptedError, executeJob preserves pause semantics
          const err = new Error('Child killed on abort');
          err.interrupted = true;
          throw err;
        },
      }),
      (err) => err instanceof WorkerJobAbortedError && err.action === 'pause' && err.preserveCheckpoint === true,
    );
    assert.equal(existsSync(path.join(pauseJobRoot, 'checkpoint.json')), true, 'pause must preserve checkpoint.json');

    // 2) Cancel mid-Stage-3 -> jobRoot & checkpoint.json MUST be removed!
    const cancelJobId = 'dddd4444dddd4444';
    const cancelJobRoot = path.join(jobsDir, cancelJobId);
    const cancelAbort = new AbortController();

    await assert.rejects(
      () => executeJob({
        client: makeMockClient(),
        claim: { job_id: cancelJobId, lease_token: 'lease-cancel' },
        runtime: { home, jobsDir, ffmpegPath: null },
        hostInfo: makeHostInfo(),
        dryRun: true,
        signal: cancelAbort.signal,
        voiceFn: async ({ workDir }) => {
          const wav = path.join(workDir, 'voice.wav');
          writeFileSync(wav, Buffer.from('RIFF0000WAVE'));
          return { audioPath: wav, engine: 'mock', voiceId: 'v1' };
        },
        transcribeFn: async ({ workDir }) => {
          const wp = path.join(workDir, 'words.json');
          writeFileSync(wp, JSON.stringify({ duration_s: 3.0, words: [] }));
          return { wordsPath: wp, manifest: { duration_s: 3.0, words: [] } };
        },
        authorFn: async () => {
          cancelAbort.abort(new WorkerJobAbortedError('cancel', 'User cancelled reel'));
          const err = new Error('Subprocess killed');
          err.interrupted = true;
          throw err;
        },
      }),
      (err) => err instanceof WorkerJobAbortedError && err.action === 'cancel' && err.preserveCheckpoint === false,
    );
    assert.equal(existsSync(cancelJobRoot), false, 'cancel must clean up local job directory & checkpoint');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('v1.1.3 client.downloadFile and client.uploadFile abort immediately on per-job signal', async () => {
  const home = makeTmpHome();
  try {
    const abortCtrl = new AbortController();
    const client = new LocalWorkerClient({
      apiUrl: 'https://panfluence.example',
      token: 'pflw_secret_test_token_123456',
      fetchFn: (_url, init) => new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) return reject(init.signal.reason || new Error('Aborted'));
        init?.signal?.addEventListener('abort', () => {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
        }, { once: true });
      }),
      retry: { maxAttempts: 4, baseDelayMs: 5 },
    });

    setTimeout(() => abortCtrl.abort(new WorkerJobAbortedError('cancel')), 20);
    const t0 = Date.now();
    await assert.rejects(
      () => client.downloadFile('https://storage.example/video.mp4', path.join(home, 'a.mp4'), { signal: abortCtrl.signal }),
      (err) => err instanceof WorkerJobAbortedError && err.action === 'cancel',
    );
    assert.ok(Date.now() - t0 < 500, 'download abort must not retry');

    const uploadSrc = path.join(home, 'reel.mp4');
    writeFileSync(uploadSrc, Buffer.from('mp4bytes'));
    const upCtrl = new AbortController();
    setTimeout(() => upCtrl.abort(new WorkerJobAbortedError('pause')), 20);
    await assert.rejects(
      () => client.uploadFile('https://storage.example/upload', uploadSrc, 'video/mp4', {}, { signal: upCtrl.signal }),
      (err) => err instanceof WorkerJobAbortedError && err.action === 'pause',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('v1.1.3 force_update aborts active job (preserving checkpoint + releasing lease), runs updater, ACKs, and exits with restart flag', async () => {
  const home = makeTmpHome();
  try {
    const stagedEntry = path.join(home, 'worker-app', 'bin', 'panfluence-worker.mjs');
    mkdirSync(path.dirname(stagedEntry), { recursive: true });
    writeFileSync(stagedEntry, '// staged entry');

    const jobsDir = path.join(home, 'jobs');
    const jobId = 'eeee5555eeee5555';
    const jobRoot = path.join(jobsDir, jobId);
    mkdirSync(jobRoot, { recursive: true });
    writeCheckpoint(jobRoot, createEmptyCheckpoint(jobId));

    let claimedOnce = false;
    let sendForceUpdate = false;
    const acks = [];
    const releases = [];
    const updateCalls = [];
    let jobAbortedSignal = null;

    const client = {
      heartbeat: async () => {
        const trigger = sendForceUpdate;
        const cmds = trigger
          ? [{ id: 'cmd-force-1', action: 'force_update', params: {} }]
          : [];
        sendForceUpdate = false;
        return {
          ok: true,
          lease_renewed: true,
          latest_worker_version: trigger ? '1.2.0' : '1.1.3',
          ...(trigger ? {
            worker_update_url: 'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.2.0',
            worker_update_sha256: 'a'.repeat(64),
          } : {}),
          commands: cmds,
        };
      },
      claim: async () => {
        if (!claimedOnce) {
          claimedOnce = true;
          return { job: { job_id: jobId, lease_token: 'lease-fu' } };
        }
        return { job: null };
      },
      releaseJob: async (jid, opts) => {
        releases.push({ jid, ...opts });
        return { ok: true };
      },
      ackCommand: async (payload) => {
        acks.push(payload);
        return { ok: true };
      },
    };

    const runner = new WorkerRunner({
      client,
      runtime: { home, jobsDir },
      hostInfo: makeHostInfo({ worker_version: '1.1.3' }),
      entryPath: stagedEntry,
      pollMs: 25,
      autoUpdate: true,
      dryRun: false,
      home,
      readMemoryPressureFn: async () => ({ usedRatio: 0.2 }),
      performSelfUpdateFn: async (opts) => {
        updateCalls.push(opts);
        return { ok: true, from: '1.1.3', to: opts.targetVersion };
      },
      executeJobFn: async ({ signal }) => {
        jobAbortedSignal = signal;
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(abortErrorFromSignal(signal)), { once: true });
        });
      },
    });

    const runPromise = runner.run();
    const started = await waitFor(() => jobAbortedSignal !== null);
    assert.equal(started, true, 'job should be running');

    sendForceUpdate = true;
    await runner._sendHeartbeat({ job_id: jobId, lease_token: 'lease-fu' }, { retry: false });

    await runPromise;

    assert.equal(jobAbortedSignal.aborted, true, 'active job must be aborted');
    assert.equal(existsSync(path.join(jobRoot, 'checkpoint.json')), true, 'checkpoint.json MUST be preserved on force_update');
    assert.equal(releases.length, 1, 'lease must be released back to server');
    assert.equal(releases[0].jid, jobId);
    assert.equal(updateCalls.length, 1, 'performSelfUpdateFn must run immediately');
    assert.equal(updateCalls[0].targetVersion, '1.2.0');
    assert.equal(updateCalls[0].activeJobCount, 0, 'update swaps only after active job settles');
    assert.equal(acks.length, 1);
    assert.equal(acks[0].command_id, 'cmd-force-1');
    assert.equal(acks[0].status, 'acked');
    assert.equal(acks[0].result.updated, true);
    assert.equal(runner.updateRestartRequested, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('v1.1.3 restart, pause_claims/resume_claims, clear_job_checkpoint, unknown action rejection, and command idempotency dedupe', async () => {
  const home = makeTmpHome();
  try {
    const jobsDir = path.join(home, 'jobs');
    const cpJobId = 'ffff6666ffff6666';
    const keepJobId = '1111777711117777';
    mkdirSync(path.join(jobsDir, cpJobId), { recursive: true });
    writeCheckpoint(path.join(jobsDir, cpJobId), createEmptyCheckpoint(cpJobId));
    mkdirSync(path.join(jobsDir, keepJobId), { recursive: true });
    writeCheckpoint(path.join(jobsDir, keepJobId), createEmptyCheckpoint(keepJobId));

    const acks = [];
    let claimCalls = 0;
    const heartbeatPayloads = [];
    const queuedCommands = [];

    const client = {
      heartbeat: async (payload) => {
        heartbeatPayloads.push(payload);
        const cmds = queuedCommands.splice(0, queuedCommands.length);
        return { ok: true, lease_renewed: true, commands: cmds };
      },
      claim: async () => {
        claimCalls += 1;
        return { job: null };
      },
      ackCommand: async (payload) => {
        acks.push(payload);
        return { ok: true };
      },
      releaseJob: async () => ({ ok: true }),
    };

    const runner = new WorkerRunner({
      client,
      runtime: { home, jobsDir },
      hostInfo: makeHostInfo(),
      pollMs: 25,
      autoUpdate: false,
      dryRun: true,
      home,
      readMemoryPressureFn: async () => ({ usedRatio: 0.2 }),
    });

    // 1) Unknown / arbitrary RCE action MUST be rejected
    await runner._executeRemoteCommand({ id: 'cmd-bad-1', action: 'run_shell', params: { cmd: 'whoami' } });
    assert.equal(acks.at(-1).status, 'failed');
    assert.equal(acks.at(-1).result.error, 'unsupported_action');

    // 2) Path traversal on clear_job_checkpoint MUST be rejected without touching files
    await runner._executeRemoteCommand({ id: 'cmd-trav-1', action: 'clear_job_checkpoint', params: { job_id: '../jobs' } });
    assert.equal(acks.at(-1).status, 'failed');
    assert.equal(acks.at(-1).result.error, 'invalid_job_id');
    assert.equal(existsSync(path.join(jobsDir, keepJobId)), true);

    // 3) Valid clear_job_checkpoint deletes ONLY target job dir
    await runner._executeRemoteCommand({ id: 'cmd-clr-1', action: 'clear_job_checkpoint', params: { job_id: cpJobId } });
    assert.equal(acks.at(-1).status, 'acked');
    assert.equal(acks.at(-1).result.cleared, true);
    assert.equal(existsSync(path.join(jobsDir, cpJobId)), false);
    assert.equal(existsSync(path.join(jobsDir, keepJobId)), true, 'sibling checkpoint must stay intact');

    // 4) pause_claims persists to control-state.json & prevents claiming while heartbeating
    await runner._executeRemoteCommand({ id: 'cmd-pause-1', action: 'pause_claims', params: {} });
    assert.equal(runner.claimsPaused, true);
    assert.equal(existsSync(controlStatePath(home)), true);
    assert.equal(readControlState(home).claims_paused, true);

    // Start daemon loop while claimsPaused=true: must heartbeat (claims_paused: true) and NEVER call claim()
    const runPromise = runner.run();
    await sleep(110);
    assert.equal(claimCalls, 0, 'must not claim any job while claimsPaused=true');
    assert.ok(heartbeatPayloads.some((p) => p.claims_paused === true));

    // 5) Idempotency dedupe: re-sending cmd-pause-1 MUST NOT re-pause after resume_claims!
    queuedCommands.push({ id: 'cmd-resume-1', action: 'resume_claims', params: {} });
    const resumed = await waitFor(() => runner.claimsPaused === false);
    assert.equal(resumed, true);
    assert.equal(readControlState(home).claims_paused, false);

    // Re-deliver already-processed cmd-pause-1 -> must NOT re-execute pause_claims!
    const ackCountBeforeDedupe = acks.length;
    runner._enqueueRemoteCommands([{ id: 'cmd-pause-1', action: 'pause_claims', params: {} }]);
    await sleep(40);
    assert.equal(runner.claimsPaused, false, 'deduped command must NEVER re-execute');
    assert.ok(acks.length >= ackCountBeforeDedupe + 1, 'deduped command may re-send cached ACK cleanly');

    // Wait for at least one claim attempt after resume
    const claimedAfterResume = await waitFor(() => claimCalls >= 1);
    assert.equal(claimedAfterResume, true, 'worker must resume claiming after resume_claims');

    // 6) restart command ACKs and exits cleanly with restartRequested = true
    queuedCommands.push({ id: 'cmd-restart-1', action: 'restart', params: {} });
    await runPromise;
    assert.equal(runner.restartRequested, true);
    const restartAck = acks.find((a) => a.command_id === 'cmd-restart-1');
    assert.ok(restartAck);
    assert.equal(restartAck.status, 'acked');
    assert.equal(restartAck.result.restarting, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('v1.1.3 fetch_diagnostics strictly scrubs all secrets and caps payload <= 16 KB', () => {
  const home = makeTmpHome();
  try {
    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const secrets = [
      'pflw_live_99887766554433221100aabbccdd',
      'sk-ant-api03-SUPERSECRETANTHROPICKEY123456',
      'sk-proj-SUPERSECRETOPENAIKEY9876543210',
      'ghp_1234567890abcdef1234567890abcdef1234',
      'AIzaSyDummyGoogleApiKey123456789012345',
      fakeJwt,
      'SuperSecretBearerToken999999',
      'my_cookie_session_secret_value',
      'hunter2secretpassword',
      'topsecret_signed_url_sig_98765',
    ];

    const logLines = [
      `[2026-12-30] Starting worker with token=${secrets[0]}`,
      `[2026-12-30] Anthropic key ${secrets[1]} and OpenAI ${secrets[2]}`,
      `[2026-12-30] GitHub ${secrets[3]} Google ${secrets[4]}`,
      `[2026-12-30] OAuth JWT: ${secrets[5]}`,
      `[2026-12-30] Authorization: Bearer ${secrets[6]}`,
      `[2026-12-30] Cookie: session=${secrets[7]}; path=/`,
      `[2026-12-30] db password=${secrets[8]}`,
      `[2026-12-30] GET https://storage.googleapis.com/bucket/a.mp4?X-Goog-Signature=${secrets[9]}&foo=bar`,
      `[2026-12-30] Safe diagnostic line: Stage 4 frame 120/600 OK`,
    ];
    writeFileSync(workerLogPath(home), logLines.join('\n') + '\n', 'utf8');

    const diag = collectDiagnostics({
      home,
      hostInfo: makeHostInfo({ claude_auth_issue: true, codex_auth_issue: false }),
      activeJobs: [{
        claim: { job_id: 'abcd1234abcd1234' },
        stage: 'rendering',
        progressPct: 74,
        startedAt: Date.now() - 45_000,
        frame: 222,
        totalFrames: 450,
      }],
      claimsPaused: true,
      wakeLock: { isHeld: true, activeCount: 1 },
      tailLines: 120,
    });

    const serialized = JSON.stringify(diag);
    assert.ok(Buffer.byteLength(serialized, 'utf8') <= MAX_DIAGNOSTICS_BYTES, 'diagnostics payload must be <= 16 KB');
    for (const secret of secrets) {
      assert.equal(serialized.includes(secret), false, `SECRET LEAKED in fetch_diagnostics: ${secret}`);
    }
    assert.equal(diag.worker_version, WORKER_VERSION);
    assert.equal(diag.claims_paused, true);
    assert.equal(diag.wake_lock_active, true);
    assert.equal(diag.ai_health.claude_installed, true);
    assert.equal(diag.ai_health.claude_auth_issue, true);
    assert.equal(diag.active_jobs.length, 1);
    assert.equal(diag.active_jobs[0].frame, 222);
    assert.equal(diag.active_jobs[0].total_frames, 450);
    assert.ok(diag.log_tail.some((l) => l.includes('Stage 4 frame 120/600 OK')));

    // Stress test <= 16 KB cap with a huge 500-line log file
    const bigLines = Array.from({ length: 500 }, (_, i) => `[2026-12-30] line ${i} ${'x'.repeat(350)} pflw_leak_${i}`);
    writeFileSync(workerLogPath(home), bigLines.join('\n') + '\n', 'utf8');
    const bigDiag = collectDiagnostics({ home, hostInfo: makeHostInfo(), tailLines: 999 });
    const bigStr = JSON.stringify(bigDiag);
    assert.ok(Buffer.byteLength(bigStr, 'utf8') <= MAX_DIAGNOSTICS_BYTES, 'oversized log must be trimmed to <= 16 KB');
    assert.equal(bigStr.includes('pflw_leak_'), false, 'all secrets must still be scrubbed under truncation');
    assert.ok(scrubDiagnosticsText('X-RF-App-Key: abcdef123456').includes('[REDACTED]'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('v1.1.3 R2: hardened secret scrubber catches JSON headers, URL basic auth, CLI flags, non-eyJ JWTs, sk_live_, and >128KB single-line', () => {
  const home = makeTmpHome();
  try {
    const nonEyjJwt = 'eyJhbGciOiJIUzI1NiJ9.eyIxMjMiOiJ2YWwifQ.sig123456789abcdef';
    const extraSecrets = [
      'super_secret_cookie_999',
      'super_secret_cookie_888',
      'my_secret_raw_token_999',
      'SuperSecretPass123',
      'my_cli_secret_value_777',
      'cli_pass_secret_888',
      nonEyjJwt,
      'sk_live_1234567890abcdef123456',
      'sk_test_abcdef1234567890abcdef',
    ];
    const lines = [
      `{"Cookie": "session_id=${extraSecrets[0]}"}`,
      `{"Set-Cookie": "sid=${extraSecrets[1]}; HttpOnly"}`,
      `{"Authorization": "Token ${extraSecrets[2]}"}`,
      `Proxy https://admin:${extraSecrets[3]}@proxy.example.com/path`,
      `panfluence-worker --token ${extraSecrets[4]} --password ${extraSecrets[5]}`,
      `JWT=${extraSecrets[6]}`,
      `Stripe ${extraSecrets[7]} and ${extraSecrets[8]}`,
    ];
    for (const line of lines) {
      const scrubbed = scrubDiagnosticsText(line);
      for (const s of extraSecrets) {
        assert.equal(scrubbed.includes(s), false, `R2 scrubber leaked ${s} in: ${scrubbed}`);
      }
    }

    // >128KB single line without newline must not emit a mid-token truncated leak
    const hugeLine = `${'a'.repeat(140_000)}pflw_midtoken_secret_99999`;
    writeFileSync(workerLogPath(home), hugeLine, 'utf8');
    const diag = collectDiagnostics({ home, hostInfo: makeHostInfo() });
    assert.equal(JSON.stringify(diag).includes('midtoken_secret'), false);
    assert.ok(diag.log_tail[0].includes('truncated'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('v1.1.3 R2: cancel during retry sleep cleans checkpoint, symlink clear refused, active clear reports cleared=true, and claim-race releases lease', async () => {
  const { symlinkSync } = await import('node:fs');
  const { withFrameTimeout } = await import('../src/render.mjs');
  const home = makeTmpHome();
  const jobsDir = path.join(home, 'jobs');
  try {
    // 1) withFrameTimeout on already-aborted signal MUST attach .catch() so rejecting inner promise causes zero UnhandledPromiseRejection
    const preAborted = new AbortController();
    preAborted.abort();
    const doomed = new Promise((_r, rej) => setTimeout(() => rej(new Error('Target closed')), 10));
    await assert.rejects(() => withFrameTimeout(doomed, 5000, 'pre-aborted', { signal: preAborted.signal }));
    await sleep(30);

    // 2) Cancel during retry backoff sleep in executeJob MUST clean up jobRoot
    const retryJobId = 'aaaa9999aaaa9999';
    const retryRoot = path.join(jobsDir, retryJobId);
    const retryAbort = new AbortController();
    await assert.rejects(
      () => executeJob({
        client: {
          reportProgress: async () => ({ ok: true }),
          getBundle: async () => {
            throw new Error('transient studio hiccup');
          },
        },
        claim: { job_id: retryJobId, lease_token: 'lease-retry' },
        runtime: { home, jobsDir },
        hostInfo: makeHostInfo(),
        dryRun: true,
        signal: retryAbort.signal,
        transientDelaysMs: [5000],
        sleepFn: (ms, sig) => {
          setTimeout(() => retryAbort.abort(new WorkerJobAbortedError('cancel', 'Cancelled during retry sleep')), 15);
          return new Promise((resolve, reject) => {
            const t = setTimeout(resolve, ms);
            sig?.addEventListener('abort', () => {
              clearTimeout(t);
              reject(abortErrorFromSignal(sig));
            }, { once: true });
          });
        },
      }),
      (err) => err instanceof WorkerJobAbortedError && err.action === 'cancel',
    );
    assert.equal(existsSync(retryRoot), false, 'cancel during retry sleep must delete jobRoot');

    // 3) clear_job_checkpoint refuses symlinked job dir
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'pf-outside-'));
    const symJobId = 'bbbb8888bbbb8888';
    try {
      symlinkSync(outsideDir, path.join(jobsDir, symJobId));
      const acks = [];
      const runner = new WorkerRunner({
        client: { heartbeat: async () => ({ ok: true }), claim: async () => ({ job: null }), ackCommand: async (a) => { acks.push(a); } },
        runtime: { home, jobsDir },
        hostInfo: makeHostInfo(),
        autoUpdate: false,
        dryRun: true,
        home,
      });
      await runner._executeRemoteCommand({ id: 'cmd-sym-1', action: 'clear_job_checkpoint', params: { job_id: symJobId } });
      assert.equal(acks.at(-1).status, 'failed');
      assert.equal(acks.at(-1).result.error, 'symlink_refused');
      assert.equal(existsSync(outsideDir), true, 'outside symlink target must NEVER be deleted');
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }

    // 4) clear_job_checkpoint on an active job whose directory existed reports cleared=true accurately
    const activeClearId = 'cccc7777cccc7777';
    const activeClearRoot = path.join(jobsDir, activeClearId);
    mkdirSync(activeClearRoot, { recursive: true });
    writeCheckpoint(activeClearRoot, createEmptyCheckpoint(activeClearId));
    const acks2 = [];
    const runner2 = new WorkerRunner({
      client: {
        heartbeat: async () => ({ ok: true, lease_renewed: true }),
        claim: async () => ({ job: null }),
        releaseJob: async () => ({ ok: true }),
        ackCommand: async (a) => { acks2.push(a); },
      },
      runtime: { home, jobsDir },
      hostInfo: makeHostInfo(),
      autoUpdate: false,
      dryRun: true,
      home,
      executeJobFn: async ({ signal }) => {
        await new Promise((_r, rej) => signal.addEventListener('abort', () => {
          rmSync(activeClearRoot, { recursive: true, force: true });
          rej(abortErrorFromSignal(signal));
        }, { once: true }));
      },
    });
    const p = runner2._launchClaim({ job_id: activeClearId, lease_token: 'lease-clr' });
    await sleep(15);
    await runner2._executeRemoteCommand({ id: 'cmd-clr-active-1', action: 'clear_job_checkpoint', params: { job_id: activeClearId } });
    await p;
    assert.equal(acks2.at(-1).status, 'acked');
    assert.equal(acks2.at(-1).result.cleared, true, 'must report cleared=true when checkpoint existed before abort');
    assert.equal(acks2.at(-1).result.was_active, true);

    // 5) pause_claims arriving while client.claim() is in flight releases the claimed lease instead of launching
    const released = [];
    let launched = 0;
    const runner3 = new WorkerRunner({
      client: {
        heartbeat: async () => ({ ok: true, lease_renewed: true }),
        claim: async () => {
          runner3.claimsPaused = true;
          return { job: { job_id: 'dddd6666dddd6666', lease_token: 'lease-race' } };
        },
        releaseJob: async (jid, opts) => {
          released.push({ jid, ...opts });
          runner3.stop('SIGTERM');
          return { ok: true };
        },
        ackCommand: async () => ({ ok: true }),
      },
      runtime: { home, jobsDir },
      hostInfo: makeHostInfo(),
      pollMs: 20,
      autoUpdate: false,
      dryRun: true,
      home,
      readMemoryPressureFn: async () => ({ usedRatio: 0.2 }),
      executeJobFn: async () => {
        launched += 1;
      },
    });
    await runner3.run();
    assert.equal(launched, 0, 'must NOT launch a job claimed during pause_claims race');
    assert.equal(released.length, 1);
    assert.equal(released[0].jid, 'dddd6666dddd6666');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('v1.1.3 R3: POSIX spawnTool does not detach stdio:inherit interactive children while non-inherit spawns get own process group', { skip: process.platform === 'win32' }, async () => {
  const { execFileSync } = await import('node:child_process');
  const getPgid = (pid) => Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim());
  const parentPgid = getPgid(process.pid);

  // 1) Interactive stdio:'inherit' child must remain in parent process group (no setsid / ENXIO /dev/tty regression)
  const inheritChild = spawnTool(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
    stdio: 'inherit',
  });
  try {
    const inheritPgid = getPgid(inheritChild.pid);
    assert.equal(inheritPgid, parentPgid, 'stdio:inherit child must stay in parent process group');
  } finally {
    try { inheritChild.kill('SIGKILL'); } catch {}
    await new Promise((r) => inheritChild.once('close', r));
  }

  // 2) Default piped child on POSIX gets its own detached process group (pgid === pid) for clean -pid teardown
  const pipedChild = spawnTool(process.execPath, ['-e', 'setTimeout(() => {}, 5000)']);
  try {
    const pipedPgid = getPgid(pipedChild.pid);
    assert.equal(pipedPgid, pipedChild.pid, 'piped POSIX child must lead its own detached process group');
  } finally {
    try { process.kill(-pipedChild.pid, 'SIGKILL'); } catch {
      try { pipedChild.kill('SIGKILL'); } catch {}
    }
    await new Promise((r) => pipedChild.once('close', r));
  }
});
