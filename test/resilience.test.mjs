import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  configFilePath,
  getAutoStartStatus,
  installAutoStart,
  LAUNCHD_LABEL,
  LINUX_SERVICE_NAME,
  linuxSystemdUnitPath,
  macPlistPath,
  readWorkerConfig,
  renderLinuxSystemdUnit,
  renderMacPlist,
  renderWindowsLauncherCmd,
  uninstallAutoStart,
  WINDOWS_TASK_NAME,
  windowsStartupVbsPath,
} from '../src/autostart.mjs';
import {
  listResumableJobIds,
  readCheckpoint,
  verifyCheckpointArtifacts,
  writeCheckpoint,
} from '../src/checkpoint.mjs';
import { parseArgs, WORKER_VERSION } from '../src/cli.mjs';
import {
  isJobCancelledError,
  isLeaseExpiredError,
  isTransientNetworkError,
  LocalWorkerClient,
  WorkerApiError,
} from '../src/client.mjs';
import {
  executeJob,
  isResumableJobError,
  runLocalAuthoring,
  WorkerInterruptedError,
} from '../src/pipeline.mjs';
import { WorkerRunner } from '../src/runner.mjs';

const PKG_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeMockClient({
  jobId = 'job_res_001',
  completeStatus = 200,
  putFailuresBeforeOk = 0,
  events = [],
} = {}) {
  let putAttempts = 0;
  let uploadedReelBytes = null;
  return {
    get uploadedReelBytes() { return uploadedReelBytes; },
    reportProgress: async (_jid, p) => {
      events.push(`progress:${p.stage}:${p.percent}:${p.checkpointStage || ''}`);
      return { ok: true };
    },
    getBundle: async (_jid, leaseToken) => {
      events.push(`bundle:${leaseToken}`);
      return {
        job_id: jobId,
        lease_token: leaseToken,
        brief: { title: 'Resilience Test Reel', script_text: 'Built with Panfluence locally.' },
        template: { id: 'tpl_1', name: 'Clean' },
        assets: [{ name: 'source.mp4', kind: 'source', url: 'https://example.invalid/source.mp4' }],
      };
    },
    downloadFile: async (_url, dest) => {
      events.push('download:source.mp4');
      const data = Buffer.from('SOURCE_VIDEO_BYTES_F565');
      writeFileSync(dest, data);
      return data.length;
    },
    getUploadUrls: async (_jid, { leaseToken, files }) => {
      events.push(`upload-url:${leaseToken}`);
      const uploads = {};
      for (const f of files) {
        uploads[f] = {
          url: `https://example.invalid/put/${leaseToken}/${f}`,
          method: 'PUT',
          content_type: f.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream',
          headers: { 'x-goog-if-generation-match': '0' },
        };
      }
      return { job_id: jobId, lease_token: leaseToken, uploads };
    },
    uploadFile: async (url, filePath) => {
      putAttempts += 1;
      events.push(`put:${path.basename(filePath)}:attempt${putAttempts}`);
      if (putAttempts <= putFailuresBeforeOk) {
        const err = new Error('socket hang up');
        err.code = 'ECONNRESET';
        throw err;
      }
      const data = readFileSync(filePath);
      if (filePath.endsWith('reel.mp4')) uploadedReelBytes = data;
      return data.length;
    },
    completeJob: async (_jid, payload) => {
      events.push(`complete:${payload.lease_token}`);
      if (completeStatus !== 200) {
        throw new WorkerApiError(`HTTP ${completeStatus}`, { status: completeStatus });
      }
      return { ok: true, status: 'needs_review', job_id: jobId };
    },
    failJob: async (_jid, payload) => {
      events.push(`fail:${payload.stage}:${payload.error}`);
      return { ok: true, status: 'failed', requeued: false };
    },
  };
}

test('Mid-voice crash preserves bundle checkpoint and resumes without re-downloading bundle; job dir deleted ONLY after /complete 200', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-f565-voice-'));
  const jobsRoot = path.join(tmp, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });
  const events = [];
  const client = makeMockClient({ jobId: 'job_voice_crash', events });
  const jobDir = path.join(jobsRoot, 'job_voice_crash');

  let voiceCalls = 0;
  let authorCalls = 0;
  let renderCalls = 0;

  try {
    // Run 1: Bundle succeeds, then worker crashes mid-voice (SIGTERM/interrupted)
    await assert.rejects(
      () => executeJob({
        client,
        claim: { job_id: 'job_voice_crash', lease_token: 'lease_1' },
        runtime: { jobsDir: jobsRoot },
        hostInfo: {},
        dryRun: true,
        voiceFn: async () => {
          voiceCalls += 1;
          throw new WorkerInterruptedError('Simulated SIGTERM mid-voice');
        },
        authorFn: async () => { authorCalls += 1; throw new Error('must not run'); },
        renderFn: async () => { renderCalls += 1; throw new Error('must not run'); },
      }),
      /Simulated SIGTERM mid-voice/,
    );

    // Job directory & bundle checkpoint MUST survive crash; /fail MUST NOT be called!
    assert.equal(existsSync(jobDir), true);
    assert.equal(events.some((e) => e.startsWith('fail:')), false);
    const cp1 = readCheckpoint(jobDir, 'job_voice_crash');
    assert.equal(cp1?.last_completed_stage, 'bundle');
    assert.equal(voiceCalls, 1);
    assert.equal(authorCalls, 0);
    assert.deepEqual(listResumableJobIds(jobsRoot), ['job_voice_crash']);

    // Run 2: Worker restarts with new lease -> skips bundle download, runs voice -> author -> render -> upload -> complete
    const res = await executeJob({
      client,
      claim: { job_id: 'job_voice_crash', lease_token: 'lease_2' },
      runtime: { jobsDir: jobsRoot },
      hostInfo: {},
      dryRun: true,
      voiceFn: async ({ workDir }) => {
        voiceCalls += 1;
        mkdirSync(workDir, { recursive: true });
        const audioPath = path.join(workDir, 'voice.wav');
        writeFileSync(audioPath, Buffer.from('RIFF_FAKE_VOICE_WAV'));
        return { audioPath, engine: 'kokoro', voiceId: 'af_heart' };
      },
      authorFn: async ({ workDir }) => {
        authorCalls += 1;
        mkdirSync(workDir, { recursive: true });
        const htmlPath = path.join(workDir, 'scene.html');
        const pkgPath = path.join(workDir, 'packaging.json');
        writeFileSync(htmlPath, '<!doctype html><html><body>OK</body></html>');
        writeFileSync(pkgPath, JSON.stringify({ title: 'OK', text: 'Panfluence' }));
        return { htmlPath, pkgPath, authoredBy: 'dry-run' };
      },
      renderFn: async ({ outDir }) => {
        renderCalls += 1;
        mkdirSync(outDir, { recursive: true });
        const reelPath = path.join(outDir, 'reel.mp4');
        writeFileSync(reelPath, Buffer.from('RENDERED_MP4_F565_VOICE'));
        return { reelPath, posterPath: null };
      },
    });

    assert.equal(res.status, 'needs_review');
    // Bundle was fetched ONLY ONCE (never repeated on resume!)
    assert.equal(events.filter((e) => e.startsWith('bundle:')).length, 1);
    assert.equal(events.filter((e) => e === 'download:source.mp4').length, 1);
    assert.equal(voiceCalls, 2);
    assert.equal(authorCalls, 1);
    assert.equal(renderCalls, 1);
    // Job dir is cleaned up AFTER /complete 200!
    assert.equal(existsSync(jobDir), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Real SIGKILL mid-authoring preserves voice.wav + Claude session ID and resumes via `claude --resume <id>`', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-f565-sigkill-'));
  const jobsRoot = path.join(tmp, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });
  const jobId = 'job_sigkill_author';
  const jobDir = path.join(jobsRoot, jobId);
  const readyMarker = path.join(tmp, 'author-started.marker');

  // Spawn a real child Node process that runs executeJob through bundle -> voice -> author(onSessionId) and hangs,
  // then send REAL SIGKILL to simulate sudden power loss / laptop shutdown!
  const childScript = `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    import { executeJob, runLocalAuthoring } from ${JSON.stringify(path.join(PKG_ROOT, 'src', 'pipeline.mjs'))};

    const client = {
      reportProgress: async () => ({ ok: true }),
      getBundle: async () => ({
        job_id: ${JSON.stringify(jobId)},
        lease_token: 'lease_kill_1',
        brief: { title: 'SIGKILL Resume Reel', script_text: 'Panfluence local resilience' },
        assets: [{ name: 'source.mp4', kind: 'source', url: 'https://example.invalid/s.mp4' }],
      }),
      downloadFile: async (_u, dest) => {
        const b = Buffer.from('SIGKILL_SRC_VIDEO');
        writeFileSync(dest, b);
        return b.length;
      },
      failJob: async () => ({ ok: true }),
    };

    await executeJob({
      client,
      claim: { job_id: ${JSON.stringify(jobId)}, lease_token: 'lease_kill_1' },
      runtime: { jobsDir: ${JSON.stringify(jobsRoot)} },
      hostInfo: { claude_path: '/fake/claude' },
      dryRun: false,
      voiceFn: async ({ workDir }) => {
        mkdirSync(workDir, { recursive: true });
        const audioPath = path.join(workDir, 'voice.wav');
        writeFileSync(audioPath, Buffer.from('RIFF_SIGKILL_KOKORO_WAV'));
        return { audioPath, engine: 'kokoro', voiceId: 'af_heart' };
      },
      authorFn: (args) => runLocalAuthoring({
        ...args,
        runProcessFn: async (_cmd, cliArgs) => {
          writeFileSync(${JSON.stringify(readyMarker)}, JSON.stringify(cliArgs));
          await new Promise(() => {}); // wait to be SIGKILLed
        },
      }),
    });
  `;

  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Wait until author stage has persisted session_id and invoked claude
    const deadline = Date.now() + 8000;
    while (!existsSync(readyMarker) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(existsSync(readyMarker), true, 'Child process should reach authoring stage');

    // Kill immediately with SIGKILL (unstoppable sudden power-off simulation)
    const closed = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((resolve) => child.once('close', resolve));
    child.kill('SIGKILL');
    await closed;

    // Verify job dir, bundle, voice.wav, AND persisted claude session_id all survived SIGKILL!
    assert.equal(existsSync(jobDir), true);
    const cpAfterKill = readCheckpoint(jobDir, jobId);
    assert.equal(cpAfterKill?.last_completed_stage, 'voice');
    assert.equal(cpAfterKill?.author_session?.provider, 'claude');
    const savedSessionId = cpAfterKill?.author_session?.session_id;
    assert.ok(savedSessionId && savedSessionId.length >= 16, 'Expected persisted Claude session_id');

    const firstCliArgs = JSON.parse(readFileSync(readyMarker, 'utf8'));
    assert.ok(firstCliArgs.includes('--print') && firstCliArgs.includes('--permission-mode'));
    assert.equal(firstCliArgs[firstCliArgs.indexOf('--session-id') + 1], savedSessionId);

    // Restart after reboot: MUST skip bundle & voice AND invoke `claude --print --resume <savedSessionId>`!
    const events = [];
    const client2 = makeMockClient({ jobId, events });
    let voiceRanAgain = false;
    let resumeCliArgs = null;

    const done = await executeJob({
      client: client2,
      claim: { job_id: jobId, lease_token: 'lease_after_reboot' },
      runtime: { jobsDir: jobsRoot },
      hostInfo: { claude_path: '/fake/claude' },
      dryRun: false,
      voiceFn: async () => {
        voiceRanAgain = true;
        throw new Error('Voice MUST be skipped on resume');
      },
      authorFn: (args) => runLocalAuthoring({
        ...args,
        runProcessFn: async (_cmd, cliArgs) => {
          resumeCliArgs = cliArgs;
          return { stdout: '<!doctype html><html><body>Resumed Claude Scene</body></html>', stderr: '' };
        },
      }),
      renderFn: async ({ outDir, htmlPath, audioPath }) => {
        assert.ok(readFileSync(htmlPath, 'utf8').includes('Resumed Claude Scene'));
        assert.ok(audioPath && existsSync(audioPath));
        mkdirSync(outDir, { recursive: true });
        const reelPath = path.join(outDir, 'reel.mp4');
        writeFileSync(reelPath, Buffer.from('RESUMED_REEL_MP4_DATA'));
        return { reelPath, posterPath: null };
      },
    });

    assert.equal(done.status, 'needs_review');
    assert.equal(voiceRanAgain, false);
    assert.equal(events.filter((e) => e.startsWith('bundle:')).length, 0);
    assert.ok(resumeCliArgs.includes('--print') && resumeCliArgs.includes('--permission-mode'));
    assert.equal(resumeCliArgs[resumeCliArgs.indexOf('--resume') + 1], savedSessionId);
    assert.equal(existsSync(jobDir), false, 'Job dir must be cleaned ONLY after /complete 200');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Post-render crash/network-drop skips bundle, voice, author, AND render on resume — uploads existing reel.mp4 directly; tamper triggers re-run', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-f565-render-'));
  const jobsRoot = path.join(tmp, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });
  const jobId = 'job_post_render_crash';
  const jobDir = path.join(jobsRoot, jobId);

  const events1 = [];
  // Fail /complete with 503 on Run 1 -> job dir MUST NOT be deleted!
  const client1 = makeMockClient({ jobId, completeStatus: 503, events: events1 });
  let renderCount = 0;

  try {
    await assert.rejects(
      () => executeJob({
        client: client1,
        claim: { job_id: jobId, lease_token: 'lease_r1' },
        runtime: { jobsDir: jobsRoot },
        hostInfo: {},
        dryRun: true,
        voiceFn: async ({ workDir }) => {
          mkdirSync(workDir, { recursive: true });
          const p = path.join(workDir, 'voice.wav');
          writeFileSync(p, Buffer.from('WAV_RENDER_TEST'));
          return { audioPath: p, engine: 'kokoro', voiceId: 'af_heart' };
        },
        renderFn: async ({ outDir }) => {
          renderCount += 1;
          mkdirSync(outDir, { recursive: true });
          const reelPath = path.join(outDir, 'reel.mp4');
          writeFileSync(reelPath, Buffer.from('ALREADY_RENDERED_REEL_BYTES_12345'));
          return { reelPath, posterPath: null };
        },
      }),
      /HTTP 503/,
    );

    assert.equal(renderCount, 1);
    assert.equal(existsSync(jobDir), true, 'Job dir MUST survive failed /complete 503');
    assert.equal(readCheckpoint(jobDir, jobId)?.last_completed_stage, 'upload');

    // Run 2 on NEW lease_token: skips bundle, voice, author, AND render — immediately uploads existing reel.mp4!
    const events2 = [];
    const client2 = makeMockClient({ jobId, completeStatus: 200, events: events2 });
    const done = await executeJob({
      client: client2,
      claim: { job_id: jobId, lease_token: 'lease_r2_new' },
      runtime: { jobsDir: jobsRoot },
      hostInfo: {},
      dryRun: true,
      voiceFn: async () => { throw new Error('voice must be skipped'); },
      authorFn: async () => { throw new Error('author must be skipped'); },
      renderFn: async () => { throw new Error('render must be skipped'); },
    });

    assert.equal(done.status, 'needs_review');
    assert.equal(events2.filter((e) => e.startsWith('bundle:')).length, 0);
    assert.ok(events2.includes('upload-url:lease_r2_new'));
    assert.ok(events2.includes('complete:lease_r2_new'));
    assert.deepEqual(client2.uploadedReelBytes, Buffer.from('ALREADY_RENDERED_REEL_BYTES_12345'));
    assert.equal(existsSync(jobDir), false);

    // Checksum tamper test: corrupting voice.wav forces safe re-run from voice onward
    const jobTamper = 'job_tamper_chk';
    const tamperDir = path.join(jobsRoot, jobTamper);
    const evT1 = [];
    await assert.rejects(
      () => executeJob({
        client: makeMockClient({ jobId: jobTamper, completeStatus: 503, events: evT1 }),
        claim: { job_id: jobTamper, lease_token: 'lt_1' },
        runtime: { jobsDir: jobsRoot },
        hostInfo: {},
        dryRun: true,
        voiceFn: async ({ workDir }) => {
          mkdirSync(workDir, { recursive: true });
          const p = path.join(workDir, 'voice.wav');
          writeFileSync(p, Buffer.from('GOOD_WAV'));
          return { audioPath: p, engine: 'kokoro', voiceId: 'af_heart' };
        },
        renderFn: async ({ outDir }) => {
          mkdirSync(outDir, { recursive: true });
          const r = path.join(outDir, 'reel.mp4');
          writeFileSync(r, Buffer.from('OLD_MP4'));
          return { reelPath: r, posterPath: null };
        },
      }),
      /HTTP 503/,
    );
    // Corrupt voice.wav on disk!
    writeFileSync(path.join(tamperDir, 'work', 'voice.wav'), Buffer.from('CORRUPTED_BYTES'));
    let voiceRebuilt = false;
    let renderRebuilt = false;
    await executeJob({
      client: makeMockClient({ jobId: jobTamper, completeStatus: 200 }),
      claim: { job_id: jobTamper, lease_token: 'lt_2' },
      runtime: { jobsDir: jobsRoot },
      hostInfo: {},
      dryRun: true,
      voiceFn: async ({ workDir }) => {
        voiceRebuilt = true;
        const p = path.join(workDir, 'voice.wav');
        writeFileSync(p, Buffer.from('REBUILT_WAV'));
        return { audioPath: p, engine: 'kokoro', voiceId: 'af_heart' };
      },
      renderFn: async ({ outDir }) => {
        renderRebuilt = true;
        const r = path.join(outDir, 'reel.mp4');
        writeFileSync(r, Buffer.from('REBUILT_MP4'));
        return { reelPath: r, posterPath: null };
      },
    });
    assert.equal(voiceRebuilt, true, 'Tampered voice.wav must trigger voice re-run');
    assert.equal(renderRebuilt, true, 'Downstream render must re-run after voice rebuild');
    assert.equal(existsSync(tamperDir), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Transient network drops retry heartbeat + PUT upload cleanly, and WorkerRunner auto-reclaims expired lease via preferred_job_id', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-f565-net-'));
  const jobsRoot = path.join(tmp, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });

  let hbCalls = 0;
  let putCalls = 0;
  let claimCalls = 0;
  const seenPreferredIds = [];
  let completedLease = null;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && url.pathname === '/v1/local-worker/heartbeat') {
        hbCalls += 1;
        if (hbCalls === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'transient gateway drop' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, lease_renewed: true }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/local-worker/claim') {
        claimCalls += 1;
        const parsed = bodyStr ? JSON.parse(bodyStr) : {};
        seenPreferredIds.push(parsed.preferred_job_id || null);
        if (claimCalls <= 2) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            job: {
              job_id: 'job_reclaim_net',
              lease_token: `lease_net_${claimCalls}`,
              lease_ttl_s: 60,
            },
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ job: null }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/local-worker/jobs/job_reclaim_net/bundle') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          job_id: 'job_reclaim_net',
          lease_token: req.headers['x-rf-lease-token'],
          brief: { title: 'Net Drop Reel', script_text: 'Panfluence auto-reclaim' },
          assets: [],
        }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/local-worker/jobs/job_reclaim_net/progress') {
        const parsed = JSON.parse(bodyStr);
        // Simulate laptop lid sleep -> lease expired mid-render on lease_net_1!
        if (parsed.lease_token === 'lease_net_1' && parsed.stage === 'rendering') {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Job lease has expired' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/local-worker/jobs/job_reclaim_net/upload-url') {
        const port = server.address().port;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          job_id: 'job_reclaim_net',
          lease_token: JSON.parse(bodyStr).lease_token,
          uploads: {
            'reel.mp4': { url: `http://127.0.0.1:${port}/put/reel.mp4`, method: 'PUT', content_type: 'video/mp4', headers: {} },
            'packaging.json': { url: `http://127.0.0.1:${port}/put/packaging.json`, method: 'PUT', content_type: 'application/json', headers: {} },
          },
        }));
        return;
      }
      if (req.method === 'PUT' && url.pathname.startsWith('/put/')) {
        putCalls += 1;
        // First PUT drops with 503, second succeeds via exponential backoff retry!
        if (putCalls === 1) {
          res.writeHead(503);
          res.end('temporary storage hiccup');
          return;
        }
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/local-worker/jobs/job_reclaim_net/complete') {
        completedLease = JSON.parse(bodyStr).lease_token;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'needs_review', job_id: 'job_reclaim_net' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const client = new LocalWorkerClient({
      apiUrl,
      token: 'pflw_net_1234567890abcdef',
      retry: { maxAttempts: 4, baseDelayMs: 5, maxDelayMs: 25 },
    });

    let authorCalls = 0;
    const runner = new WorkerRunner({
      client,
      runtime: { jobsDir: jobsRoot },
      hostInfo: {
        machine_id: 'm_net',
        hostname: 'LID-WAKE-MAC',
        os_platform: 'darwin',
        arch: 'arm64',
        worker_version: WORKER_VERSION,
      },
      pollMs: 10,
      maxBackoffMs: 50,
      maxConcurrentJobs: 1,
      maxConcurrentRenders: 1,
      once: false,
      dryRun: true,
      executeJobFn: async (args) => {
        const res = await executeJob({
          ...args,
          voiceFn: async () => ({ audioPath: null, engine: 'none', voiceId: '' }),
          authorFn: async ({ workDir }) => {
            authorCalls += 1;
            mkdirSync(workDir, { recursive: true });
            const htmlPath = path.join(workDir, 'scene.html');
            const pkgPath = path.join(workDir, 'packaging.json');
            writeFileSync(htmlPath, '<!doctype html><html><body>Net</body></html>');
            writeFileSync(pkgPath, JSON.stringify({ title: 'Net', text: 'Panfluence' }));
            return { htmlPath, pkgPath, authoredBy: 'dry-run' };
          },
          renderFn: async ({ outDir }) => {
            mkdirSync(outDir, { recursive: true });
            const reelPath = path.join(outDir, 'reel.mp4');
            writeFileSync(reelPath, Buffer.from('NET_RETRY_REEL_MP4'));
            return { reelPath, posterPath: null };
          },
        });
        runner.stop('done');
        return res;
      },
    });

    await runner.run();

    assert.ok(hbCalls >= 2, 'Initial heartbeat should retry past transient 503');
    assert.ok(putCalls >= 3, 'PUT upload should retry past transient 503');
    assert.equal(claimCalls, 2, 'Runner should automatically re-claim after 409 lease expiry');
    assert.equal(seenPreferredIds[1], 'job_reclaim_net', 'Re-claim must target interrupted job_id via preferred_job_id');
    assert.equal(authorCalls, 1, 'Authoring checkpoint must NOT repeat after lease reclaim');
    assert.equal(completedLease, 'lease_net_2');
    assert.equal(existsSync(path.join(jobsRoot, 'job_reclaim_net')), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Zero-privilege cross-platform auto-start: macOS plist, Windows schtasks + Startup fallback, Linux systemd --user, and 0600 config', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-f565-autostart-'));
  const secretToken = 'pflw_12345678_supersecret_autostart_token_9999';

  try {
    // --- 1. macOS (darwin) LaunchAgent ---
    const macHomeDir = path.join(tmp, 'mac-user');
    const macPfHome = path.join(macHomeDir, '.panfluence');
    const macCmds = [];
    const macExec = async (cmd, args) => {
      macCmds.push([cmd, ...args]);
      return { stdout: '', stderr: '' };
    };

    const macInstall = await installAutoStart({
      token: secretToken,
      apiUrl: 'https://api.panfluence.com',
      machineName: 'Nick-MBP',
      home: macPfHome,
      homedir: macHomeDir,
      platform: 'darwin',
      nodePath: '/opt/homebrew/bin/node',
      entryPath: '/opt/panfluence/bin/panfluence-worker.mjs',
      execFileFn: macExec,
    });
    assert.equal(macInstall.ok, true);
    assert.equal(macInstall.method, 'launchd');
    assert.equal(macInstall.active, true);
    const plistFile = macPlistPath(macHomeDir);
    assert.equal(existsSync(plistFile), true);
    const plistXml = readFileSync(plistFile, 'utf8');
    assert.ok(plistXml.includes(`<string>${LAUNCHD_LABEL}</string>`));
    assert.ok(plistXml.includes('<key>RunAtLoad</key>\n  <true/>'));
    assert.ok(plistXml.includes('<key>KeepAlive</key>\n  <true/>') && !plistXml.includes('<key>NetworkState</key>') && !plistXml.includes('<key>SuccessfulExit</key>') && plistXml.includes('<key>ProcessType</key>\n  <string>Standard</string>'));
    assert.equal(plistXml.includes(secretToken), false, 'SECURITY: raw token MUST NEVER appear in macOS plist');
    assert.ok(macCmds.some((c) => c[0] === 'launchctl' && ((c[1] === 'bootstrap' && c[3] === plistFile) || (c[1] === 'load' && c[2] === '-w' && c[3] === plistFile))));
    assert.equal(macCmds.some((c) => c[0] === 'sudo'), false, 'Zero sudo required');

    // Verify 0600 permissions on ~/.panfluence/config.json on POSIX
    const macCfgFile = configFilePath(macPfHome);
    assert.equal(statSync(macCfgFile).mode & 0o777, 0o600);
    const loadedCfg = readWorkerConfig({ home: macPfHome });
    assert.equal(loadedCfg?.token, secretToken);
    assert.equal(loadedCfg?.machineName, 'Nick-MBP');

    // Verify CLI parseArgs supports --install / --uninstall / --status and config fallback
    const cliInstall = parseArgs(['--install', `--token=${secretToken}`, '--name=Nick-MBP'], {});
    assert.equal(cliInstall.install, true);
    assert.equal(cliInstall.machineName, 'Nick-MBP');
    const cliStatus = parseArgs(['--status'], {});
    assert.equal(cliStatus.status, true);
    const cliUninstall = parseArgs(['--uninstall'], {});
    assert.equal(cliUninstall.uninstall, true);
    const cliFromCfg = parseArgs([], {}, { config: loadedCfg });
    assert.equal(cliFromCfg.token, secretToken);
    assert.equal(cliFromCfg.machineName, 'Nick-MBP');

    const macStatus = await getAutoStartStatus({
      home: macPfHome,
      homedir: macHomeDir,
      platform: 'darwin',
      execFileFn: macExec,
    });
    assert.equal(macStatus.installed, true);
    assert.equal(macStatus.active, true);
    assert.equal(macStatus.configExists, true);
    assert.equal(macStatus.tokenRedacted.includes('supersecret'), false);

    const macUninst = await uninstallAutoStart({
      home: macPfHome,
      homedir: macHomeDir,
      platform: 'darwin',
      execFileFn: macExec,
    });
    assert.equal(macUninst.ok, true);
    assert.equal(existsSync(plistFile), false);
    assert.equal(existsSync(macCfgFile), false);

    // --- 2. Windows (win32) schtasks + zero-UAC Startup folder fallback ---
    const winHomeDir = path.join(tmp, 'win-user');
    const winPfHome = path.join(winHomeDir, '.panfluence');
    const winAppData = path.join(winHomeDir, 'AppData', 'Roaming');
    const winCmds = [];
    const winExecOk = async (cmd, args) => {
      winCmds.push([cmd, ...args]);
      return { stdout: 'SUCCESS', stderr: '' };
    };

    const winInstall = await installAutoStart({
      token: secretToken,
      apiUrl: 'https://api.panfluence.com',
      machineName: 'Partner-PC',
      home: winPfHome,
      homedir: winHomeDir,
      appData: winAppData,
      platform: 'win32', spawnFn: () => ({ unref() {} }),
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      entryPath: 'C:\\Users\\Partner\\panfluence-worker.mjs',
      execFileFn: winExecOk,
    });
    assert.equal(winInstall.ok, true);
    assert.equal(winInstall.method, 'schtasks');
    const schCreate = winCmds.find((c) => c[0] === 'schtasks.exe' && c[1] === '/Create');
    assert.ok(schCreate, 'Must invoke schtasks.exe /Create');
    assert.ok(schCreate.includes('/XML') || (schCreate.includes('/SC') && schCreate.includes('ONLOGON')));
    assert.ok(schCreate.includes(WINDOWS_TASK_NAME));
    assert.equal(schCreate.includes('/RL'), false, 'Zero UAC/Admin (/RL HIGHEST must NOT be used)');

    const cmdLauncher = readFileSync(path.join(winPfHome, 'run-worker.cmd'), 'utf8');
    const vbsLauncher = readFileSync(path.join(winPfHome, 'panfluence-worker-launch.vbs'), 'utf8');
    assert.equal(cmdLauncher.includes(secretToken), false, 'SECURITY: raw token MUST NEVER appear in .cmd launcher');
    assert.equal(vbsLauncher.includes(secretToken), false, 'SECURITY: raw token MUST NEVER appear in .vbs launcher');
    assert.ok(vbsLauncher.includes('WScript.Shell'));

    // Test Startup folder fallback when schtasks fails (e.g. corporate policy)
    const winFallback = await installAutoStart({
      token: secretToken,
      apiUrl: 'https://api.panfluence.com',
      home: winPfHome,
      homedir: winHomeDir,
      appData: winAppData,
      platform: 'win32', spawnFn: () => ({ unref() {} }),
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      entryPath: 'C:\\Users\\Partner\\panfluence-worker.mjs',
      execFileFn: async () => { throw new Error('Access is denied'); },
    });
    assert.equal(winFallback.ok, true);
    assert.equal(winFallback.method, 'startup-folder');
    const startupVbs = windowsStartupVbsPath(winAppData, winHomeDir);
    assert.equal(existsSync(startupVbs), true);

    const winUninst = await uninstallAutoStart({
      home: winPfHome,
      homedir: winHomeDir,
      appData: winAppData,
      platform: 'win32', spawnFn: () => ({ unref() {} }),
      execFileFn: winExecOk,
    });
    assert.equal(winUninst.ok, true);
    assert.equal(existsSync(startupVbs), false);
    assert.equal(existsSync(path.join(winPfHome, 'run-worker.cmd')), false);
    assert.equal(existsSync(configFilePath(winPfHome)), false);

    // --- 3. Linux (linux) systemd --user + graceful fallback ---
    const linHomeDir = path.join(tmp, 'lin-user');
    const linPfHome = path.join(linHomeDir, '.panfluence');
    const linXdg = path.join(linHomeDir, '.config');
    const linCmds = [];
    const linInstall = await installAutoStart({
      token: secretToken,
      apiUrl: 'https://api.panfluence.com',
      home: linPfHome,
      homedir: linHomeDir,
      xdgConfigHome: linXdg,
      platform: 'linux', spawnFn: () => ({ pid: 99999, unref() {} }),
      nodePath: '/usr/bin/node',
      entryPath: '/opt/panfluence/bin/panfluence-worker.mjs',
      execFileFn: async (cmd, args) => {
        linCmds.push([cmd, ...args]);
        return { stdout: 'active\n', stderr: '' };
      },
    });
    assert.equal(linInstall.ok, true);
    assert.equal(linInstall.method, 'systemd-user');
    assert.equal(linInstall.active, true);
    const unitFile = linuxSystemdUnitPath(linXdg, linHomeDir);
    const unitText = readFileSync(unitFile, 'utf8');
    assert.ok(unitText.includes('Restart=always') && unitText.includes('StartLimitIntervalSec=0'));
    assert.equal(unitText.includes(secretToken), false, 'SECURITY: raw token MUST NEVER appear in systemd unit');
    assert.ok(linCmds.some((c) => c[0] === 'systemctl' && c.includes('--user') && c.includes(LINUX_SERVICE_NAME)));

    // Fallback when systemd --user is unavailable (headless container)
    const linFallback = await installAutoStart({
      token: secretToken,
      apiUrl: 'https://api.panfluence.com',
      home: linPfHome,
      homedir: linHomeDir,
      xdgConfigHome: linXdg,
      platform: 'linux', spawnFn: () => ({ pid: 99999, unref() {} }),
      nodePath: '/usr/bin/node',
      entryPath: '/opt/panfluence/bin/panfluence-worker.mjs',
      execFileFn: async () => { throw new Error('Failed to connect to bus'); },
    });
    assert.equal(linFallback.ok, true);
    assert.equal(linFallback.method, 'detached-daemon');
    assert.equal(linFallback.active, true);

    await uninstallAutoStart({
      home: linPfHome,
      homedir: linHomeDir,
      xdgConfigHome: linXdg,
      platform: 'linux', spawnFn: () => ({ pid: 99999, unref() {} }),
      execFileFn: async () => ({ stdout: '', stderr: '' }),
    });
    assert.equal(existsSync(unitFile), false);
    assert.equal(existsSync(configFilePath(linPfHome)), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('Prefix cascade across crashes: tampering voice + crashing mid-author prunes stale author/render so Run 3 never uploads stale reel.mp4', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-f565-cascade-'));
  const jobsRoot = path.join(tmp, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });
  const jobId = 'job_cascade_crash';
  const jobDir = path.join(jobsRoot, jobId);

  try {
    // Run 1: finishes bundle -> voice (V1) -> author (H1/P1) -> render (R1) -> upload, then /complete 503
    await assert.rejects(
      () => executeJob({
        client: makeMockClient({ jobId, completeStatus: 503 }),
        claim: { job_id: jobId, lease_token: 'lt_run1' },
        runtime: { jobsDir: jobsRoot },
        hostInfo: {},
        dryRun: true,
        voiceFn: async ({ workDir }) => {
          mkdirSync(workDir, { recursive: true });
          const p = path.join(workDir, 'voice.wav');
          writeFileSync(p, Buffer.from('VOICE_V1'));
          return { audioPath: p, engine: 'kokoro', voiceId: 'af_heart' };
        },
        authorFn: async ({ workDir, onSessionId }) => {
          onSessionId?.({ provider: 'claude', session_id: 'sess-run1-stale' });
          const htmlPath = path.join(workDir, 'scene.html');
          const pkgPath = path.join(workDir, 'packaging.json');
          writeFileSync(htmlPath, '<!doctype html><html><body>H1</body></html>');
          writeFileSync(pkgPath, JSON.stringify({ title: 'H1' }));
          return { htmlPath, pkgPath, authoredBy: 'claude', sessionId: 'sess-run1-stale' };
        },
        renderFn: async ({ outDir }) => {
          mkdirSync(outDir, { recursive: true });
          const reelPath = path.join(outDir, 'reel.mp4');
          writeFileSync(reelPath, Buffer.from('STALE_REEL_V1'));
          return { reelPath, posterPath: null };
        },
      }),
      /HTTP 503/,
    );

    // Corrupt voice.wav on disk!
    writeFileSync(path.join(jobDir, 'work', 'voice.wav'), Buffer.from('CORRUPT_VOICE'));

    // Run 2: rebuilds voice (V2), then crashes mid-author BEFORE touching scene.html/packaging.json/reel.mp4!
    let run2SeenResumeSession = 'unset';
    await assert.rejects(
      () => executeJob({
        client: makeMockClient({ jobId, completeStatus: 200 }),
        claim: { job_id: jobId, lease_token: 'lt_run2' },
        runtime: { jobsDir: jobsRoot },
        hostInfo: {},
        dryRun: true,
        voiceFn: async ({ workDir }) => {
          const p = path.join(workDir, 'voice.wav');
          writeFileSync(p, Buffer.from('VOICE_V2'));
          return { audioPath: p, engine: 'kokoro', voiceId: 'af_heart' };
        },
        authorFn: async ({ resumeSessionId }) => {
          run2SeenResumeSession = resumeSessionId;
          throw new WorkerInterruptedError('SIGKILL mid-author after voice rebuild');
        },
        renderFn: async () => { throw new Error('render should not run in Run 2'); },
      }),
      /SIGKILL mid-author/,
    );

    assert.equal(run2SeenResumeSession, null, 'Stale author_session must be cleared when voice is invalidated');
    const cpAfterRun2 = readCheckpoint(jobDir, jobId);
    assert.ok(cpAfterRun2?.stages?.bundle, 'bundle stage must remain');
    assert.ok(cpAfterRun2?.stages?.voice, 'rebuilt voice stage must be saved');
    assert.equal(cpAfterRun2?.stages?.author, undefined, 'stale author checkpoint must be pruned');
    assert.equal(cpAfterRun2?.stages?.render, undefined, 'stale render checkpoint must be pruned');
    assert.equal(cpAfterRun2?.stages?.upload, undefined, 'stale upload checkpoint must be pruned');
    assert.equal(cpAfterRun2?.author_session, null, 'stale author_session must be cleared');

    // Run 3: must skip bundle & voice, MUST re-run author and render, and upload FRESH_REEL_V2 (not STALE_REEL_V1)!
    let authorRan3 = false;
    let renderRan3 = false;
    const client3 = makeMockClient({ jobId, completeStatus: 200 });
    const done = await executeJob({
      client: client3,
      claim: { job_id: jobId, lease_token: 'lt_run3' },
      runtime: { jobsDir: jobsRoot },
      hostInfo: {},
      dryRun: true,
      voiceFn: async () => { throw new Error('voice must be skipped on Run 3'); },
      authorFn: async ({ workDir }) => {
        authorRan3 = true;
        const htmlPath = path.join(workDir, 'scene.html');
        const pkgPath = path.join(workDir, 'packaging.json');
        writeFileSync(htmlPath, '<!doctype html><html><body>H2</body></html>');
        writeFileSync(pkgPath, JSON.stringify({ title: 'H2' }));
        return { htmlPath, pkgPath, authoredBy: 'claude', sessionId: 'sess-run3' };
      },
      renderFn: async ({ outDir }) => {
        renderRan3 = true;
        const reelPath = path.join(outDir, 'reel.mp4');
        writeFileSync(reelPath, Buffer.from('FRESH_REEL_V2'));
        return { reelPath, posterPath: null };
      },
    });
    assert.equal(done.status, 'needs_review');
    assert.equal(authorRan3, true, 'Run 3 must re-run author after Run 2 crash');
    assert.equal(renderRan3, true, 'Run 3 must re-run render after Run 2 crash');
    assert.deepEqual(client3.uploadedReelBytes, Buffer.from('FRESH_REEL_V2'));
    assert.equal(existsSync(jobDir), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Storage HTTP 404 is NOT misclassified as job cancellation and cleanly calls /fail', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-f565-storage404-'));
  const jobsRoot = path.join(tmp, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });
  const jobId = 'job_storage_404';
  const jobDir = path.join(jobsRoot, jobId);

  try {
    // Verify LocalWorkerClient tags storage errors from downloadFile/uploadFile
    const client = new LocalWorkerClient({
      apiUrl: 'https://api.example.invalid',
      token: 'tok_test',
      fetchFn: async () => new Response('NoSuchKey', { status: 404 }),
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
    });
    let dlErr = null;
    try {
      await client.downloadFile('https://storage.example.invalid/missing.mp4', path.join(tmp, 'missing.mp4'));
    } catch (e) {
      dlErr = e;
    }
    assert.ok(dlErr instanceof WorkerApiError);
    assert.equal(dlErr.status, 404);
    assert.equal(dlErr.storage, true);
    assert.equal(isJobCancelledError(dlErr), false, 'Storage 404 must NOT be treated as job cancelled');
    assert.equal(isLeaseExpiredError(dlErr), false, 'Storage 404 must NOT be treated as lease expired');

    const tmpUpload = path.join(tmp, 'up.bin');
    writeFileSync(tmpUpload, Buffer.from('abc'));
    let upErr = null;
    try {
      await client.uploadFile('https://storage.example.invalid/put', tmpUpload, 'application/octet-stream');
    } catch (e) {
      upErr = e;
    }
    assert.ok(upErr instanceof WorkerApiError);
    assert.equal(upErr.status, 404);
    assert.equal(upErr.storage, true);
    assert.equal(isJobCancelledError(upErr), false);

    // F592 Zero-Fail: Storage HTTP 404 is NOT misclassified as job cancellation, NEVER calls /fail, and preserves jobDir for self-healing retry
    const events = [];
    const mockClient = makeMockClient({ jobId, events });
    mockClient.downloadFile = async () => {
      throw new WorkerApiError('Asset download failed (HTTP 404)', { status: 404, storage: true });
    };
    await assert.rejects(
      () => executeJob({
        client: mockClient,
        claim: { job_id: jobId, lease_token: 'lt_s404' },
        runtime: { jobsDir: jobsRoot },
        hostInfo: {},
        dryRun: true,
        maxTransientRetries: 1,
        transientDelaysMs: [1],
      }),
      /Asset download failed \(HTTP 404\)/,
    );
    assert.equal(events.some((e) => e.startsWith('fail:')), false, 'F592: Storage 404 MUST NEVER call /fail');
    assert.equal(existsSync(jobDir), true, 'F592: Recoverable storage hiccup preserves jobDir checkpoint');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Subprocess timeouts are NOT misclassified as transient network errors (author falls back; render calls /fail)', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-f565-proctimeout-'));
  const jobsRoot = path.join(tmp, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });

  try {
    const procTimeoutErr = new Error('Process timed out after 120000ms: ffmpeg');
    procTimeoutErr.isProcessTimeout = true;
    assert.equal(isTransientNetworkError(procTimeoutErr), false, 'Process timeout must NOT match transient network error');
    assert.equal(isResumableJobError(procTimeoutErr), false, 'Process timeout must NOT trigger infinite resumable loop');

    // F584 P0: Authoring timeout with no Codex fallback must fail cleanly (never silently upload static black slide)
    const workDir = path.join(tmp, 'author-work');
    await assert.rejects(
      () => runLocalAuthoring({
        bundle: { brief: { title: 'Timeout Fallback', script_text: 'Built with Panfluence' } },
        workDir,
        hostInfo: { claude_path: '/fake/claude' },
        dryRun: false,
        runProcessFn: async () => {
          const e = new Error('Process timed out after 120000ms: claude');
          e.isProcessTimeout = true;
          throw e;
        },
      }),
      /Local AI authoring failed — check your Claude\/Codex plan limits/,
      'Timed-out claude CLI with no codex fallback must fail cleanly instead of generating a static slide',
    );

    // F592 Zero-Fail: Render timeout retries with backoff from checkpoint and NEVER calls /fail or deletes checkpoint
    const jobId = 'job_render_timeout';
    const jobDir = path.join(jobsRoot, jobId);
    const events = [];
    const mockClient = makeMockClient({ jobId, events });
    let renderCalls = 0;
    await assert.rejects(
      () => executeJob({
        client: mockClient,
        claim: { job_id: jobId, lease_token: 'lt_rt' },
        runtime: { jobsDir: jobsRoot },
        hostInfo: {},
        dryRun: true,
        maxTransientRetries: 1,
        transientDelaysMs: [1],
        voiceFn: async () => ({ audioPath: null, engine: 'none', voiceId: '' }),
        renderFn: async () => {
          renderCalls += 1;
          const e = new Error('Process timed out after 180000ms: ffmpeg');
          e.isProcessTimeout = true;
          throw e;
        },
      }),
      /Process timed out/,
    );
    assert.equal(renderCalls, 2, 'Render timeout retries automatically before yielding to WorkerRunner');
    assert.equal(events.some((e) => e.startsWith('fail:')), false, 'F592: ffmpeg timeout MUST NEVER call /fail');
    assert.equal(existsSync(jobDir), true, 'F592: checkpoint preserved across render timeout');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Security & cross-platform hardening: reject flag-like session_id, escape systemd %, enrich macOS PATH, Windows restart loop, custom --config', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-f565-hardening-'));
  try {
    // 1. Reject leading-dash session_id in checkpoint verification
    const jobDir = path.join(tmp, 'job_bad_sess');
    mkdirSync(jobDir, { recursive: true });
    const bundlePath = path.join(jobDir, 'bundle.json');
    writeFileSync(bundlePath, JSON.stringify({ job_id: 'job_bad_sess', brief: {}, assets: [] }));
    const bHash = createHash('sha256').update(readFileSync(bundlePath)).digest('hex');
    const cp = writeCheckpoint(jobDir, {
      job_id: 'job_bad_sess',
      last_completed_stage: 'voice',
      author_session: { provider: 'claude', session_id: '--dangerously-skip-permissions' },
      stages: {
        bundle: { bundle_file: 'bundle.json', bundle_sha256: bHash, assets: [] },
        voice: { engine: 'none', voice_id: '', rel_path: null, sha256: null, bytes: 0 },
      },
    });
    const verified = await verifyCheckpointArtifacts(jobDir, cp);
    assert.equal(verified.bundleValid, true);
    assert.equal(verified.voiceValid, true);
    assert.equal(verified.authorSession, null, 'Leading-dash session_id must be rejected');

    // 2. Linux systemd % specifier escaping
    const unit = renderLinuxSystemdUnit({
      nodePath: '/usr/bin/node',
      entryPath: '/opt/100%real/panfluence-worker.mjs',
      cfgPath: '/home/u%1/.panfluence/config.json',
      logsDir: '/home/u%1/.panfluence/logs',
    });
    assert.ok(unit.includes('/opt/100%%real/panfluence-worker.mjs'));
    assert.ok(unit.includes('StandardOutput=append:/home/u%%1/.panfluence/logs/worker.log'));

    // 3. macOS plist PATH includes nvm/node dir and ~/.local/bin
    const plist = renderMacPlist({
      nodePath: '/Users/nick/.nvm/versions/node/v22.0.0/bin/node',
      entryPath: '/Users/nick/bin/worker.mjs',
      cfgPath: '/Users/nick/.panfluence/config.json',
      logsDir: '/Users/nick/.panfluence/logs',
      homedir: '/Users/nick',
    });
    assert.ok(plist.includes('/Users/nick/.nvm/versions/node/v22.0.0/bin'));
    assert.ok(plist.includes('/Users/nick/.local/bin'));

    // 4. Windows .cmd includes crash-restart loop
    const cmd = renderWindowsLauncherCmd({
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      entryPath: 'C:\\worker\\panfluence-worker.mjs',
      cfgPath: 'C:\\Users\\n\\.panfluence\\config.json',
      logFile: 'C:\\Users\\n\\.panfluence\\logs\\worker.log',
    });
    assert.ok(cmd.includes(':loop') && cmd.includes('goto :loop'));

    // 5. Custom configPath honored by install/status/uninstall
    const customCfg = path.join(tmp, 'custom', 'my-worker.json');
    const linHome = path.join(tmp, 'home');
    const linXdg = path.join(tmp, 'xdg');
    const inst = await installAutoStart({
      token: 'pf_lw_custom_cfg_token',
      apiUrl: 'https://api.panfluence.com',
      home: path.join(linHome, '.panfluence'),
      configPath: customCfg,
      homedir: linHome,
      xdgConfigHome: linXdg,
      platform: 'linux', spawnFn: () => ({ pid: 99999, unref() {} }),
      execFileFn: async () => ({ stdout: 'active\n', stderr: '' }),
    });
    assert.equal(inst.configPath, path.resolve(customCfg));
    assert.equal(existsSync(customCfg), true);
    const st = await getAutoStartStatus({
      home: path.join(linHome, '.panfluence'),
      configPath: customCfg,
      homedir: linHome,
      xdgConfigHome: linXdg,
      platform: 'linux', spawnFn: () => ({ pid: 99999, unref() {} }),
      execFileFn: async () => ({ stdout: 'active\n', stderr: '' }),
    });
    assert.equal(st.configPath, path.resolve(customCfg));
    assert.equal(st.configExists, true);
    await uninstallAutoStart({
      home: path.join(linHome, '.panfluence'),
      configPath: customCfg,
      homedir: linHome,
      xdgConfigHome: linXdg,
      platform: 'linux', spawnFn: () => ({ pid: 99999, unref() {} }),
      execFileFn: async () => ({ stdout: '', stderr: '' }),
    });
    assert.equal(existsSync(customCfg), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
