import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseArgs, redactToken, WORKER_VERSION } from '../src/cli.mjs';
import { LocalWorkerClient } from '../src/client.mjs';
import { executeJob } from '../src/pipeline.mjs';
import {
  buildSpawnSpec,
  detectCommand,
  panfluenceHome,
  safeJobPath,
  selectWindowsCandidate,
} from '../src/platform.mjs';
import { WorkerRunner } from '../src/runner.mjs';

test('CLI arg parsing and token redaction', () => {
  const parsed = parseArgs(
    ['--token=pflw_12345678_supersecretvalue', '--api=https://api.panfluence.com/', '--poll-ms=1000', '--lease-ttl=120', '--once', '--no-bootstrap', '--dry-run'],
    {},
  );
  assert.equal(parsed.token, 'pflw_12345678_supersecretvalue');
  assert.equal(parsed.apiUrl, 'https://api.panfluence.com');
  assert.equal(parsed.pollMs, 1000);
  assert.equal(parsed.leaseTtlS, 120);
  assert.equal(parsed.once, true);
  assert.equal(parsed.bootstrap, false);
  assert.equal(parsed.dryRun, true);

  // Environment variable fallback
  const fromEnv = parseArgs([], { PANFLUENCE_WORKER_TOKEN: 'pflw_envtoken_abcdef', PANFLUENCE_API_URL: 'http://127.0.0.1:18788' });
  assert.equal(fromEnv.token, 'pflw_envtoken_abcdef');
  assert.equal(fromEnv.apiUrl, 'http://127.0.0.1:18788');

  // Missing token throws
  assert.throws(() => parseArgs([], {}), /Missing required --token/);
  assert.throws(() => parseArgs(['--token=abc', '--lease-ttl=5'], {}), /--lease-ttl/);
  assert.throws(() => parseArgs(['--token=abc', '--api=ftp://bad'], {}), /Unsupported --api protocol/);

  // Redaction hides middle secret
  const redacted = redactToken('pflw_12345678_verysecretpayload9999');
  assert.ok(!redacted.includes('verysecretpayload'));
  assert.ok(redacted.startsWith('pflw_12345678'));
});

test('Cross-platform win32 and darwin command & path resolution', async () => {
  // Home dir uses os.homedir()
  assert.equal(panfluenceHome(() => '/Users/nick'), path.join('/Users/nick', '.panfluence'));

  // Windows candidate preference: .exe > .cmd > .bat > plain > .ps1
  assert.equal(
    selectWindowsCandidate(['C:\\npm\\claude.ps1', 'C:\\npm\\claude.cmd', 'C:\\npm\\claude']),
    'C:\\npm\\claude.cmd',
  );
  assert.equal(
    selectWindowsCandidate(['C:\\bin\\ffmpeg.bat', 'C:\\bin\\ffmpeg.exe']),
    'C:\\bin\\ffmpeg.exe',
  );

  // detectCommand calls where.exe on win32 and which on darwin
  let winLocator = '';
  const winHit = await detectCommand('claude', {
    platform: 'win32',
    execFileFn: async (cmd, args) => {
      winLocator = `${cmd} ${args.join(' ')}`;
      return { stdout: 'C:\\Users\\nick\\AppData\\Roaming\\npm\\claude\r\nC:\\Users\\nick\\AppData\\Roaming\\npm\\claude.cmd\r\n' };
    },
  });
  assert.equal(winLocator, 'where.exe claude');
  assert.equal(winHit, 'C:\\Users\\nick\\AppData\\Roaming\\npm\\claude.cmd');

  let macLocator = '';
  const macHit = await detectCommand('claude', {
    platform: 'darwin',
    execFileFn: async (cmd, args) => {
      macLocator = `${cmd} ${args.join(' ')}`;
      return { stdout: '/opt/homebrew/bin/claude\n' };
    },
  });
  assert.equal(macLocator, 'which claude');
  assert.equal(macHit, '/opt/homebrew/bin/claude');

  // buildSpawnSpec handles Windows .cmd with spaces & cmd.exe metacharacters safely via /d /s /c "..." + windowsVerbatimArguments
  const winSpec = buildSpawnSpec('C:\\Program Files\\nodejs\\npm.cmd', [
    'install',
    '--prefix',
    'C:\\Users\\First Last & Co (1)^|test\\.panfluence\\runtime',
    '100%TMP%',
  ], { platform: 'win32' });
  assert.ok(winSpec.command.toLowerCase().includes('cmd'));
  assert.equal(winSpec.windowsVerbatimArguments, true);
  assert.deepEqual(winSpec.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(
    winSpec.args[3],
    '""C:\\Program Files\\nodejs\\npm.cmd" "install" "--prefix" "C:\\Users\\First Last & Co (1)^|test\\.panfluence\\runtime" "100"^%"TMP"^%"""',
  );
  assert.throws(
    () => buildSpawnSpec('C:\\Program Files\\nodejs\\npm.cmd', ['bad\narg'], { platform: 'win32' }),
    /control character/i,
  );

  const macSpec = buildSpawnSpec('/opt/homebrew/bin/claude', ['--print'], { platform: 'darwin' });
  assert.equal(macSpec.command, '/opt/homebrew/bin/claude');
  assert.deepEqual(macSpec.args, ['--print']);
  assert.equal(macSpec.windowsVerbatimArguments, false);
});

test('safeJobPath blocks POSIX and Windows path-traversal attacks', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-safe-'));
  try {
    const ok1 = safeJobPath(tmp, 'source.mp4');
    assert.equal(ok1, path.resolve(tmp, 'source.mp4'));
    const ok2 = safeJobPath(tmp, 'assets/clip_01.mp4');
    assert.equal(ok2, path.resolve(tmp, 'assets', 'clip_01.mp4'));

    const malicious = [
      '',
      '../escape.mp4',
      'a/../../escape.mp4',
      '..\\win-escape.mp4',
      '/etc/passwd',
      '\\\\server\\share\\file.mp4',
      '//server/share/file.mp4',
      'C:\\Windows\\system32\\cmd.exe',
      'clip.mp4:ads_stream',
      'bad\x00file.mp4',
      'bad\nfile.mp4',
    ];
    for (const bad of malicious) {
      assert.throws(() => safeJobPath(tmp, bad), `Expected safeJobPath to reject ${JSON.stringify(bad)}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Mock server E2E: heartbeat -> claim -> bundle -> progress -> upload -> complete + cleanup', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-e2e-'));
  const jobsRoot = path.join(tmp, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });

  const events = [];
  const uploadedPayloads = new Map();
  let claimCount = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;

      if (pathname.startsWith('/v1/local-worker/')) {
        if (req.headers.authorization !== 'Bearer pflw_test_token_1234567890abcdef') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Unauthorized' }));
          return;
        }
      }

      if (req.method === 'POST' && pathname === '/v1/local-worker/heartbeat') {
        events.push('heartbeat');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, lease_renewed: true }));
        return;
      }
      if (req.method === 'POST' && pathname === '/v1/local-worker/claim') {
        events.push('claim');
        claimCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (claimCount === 1) {
          res.end(JSON.stringify({
            job: {
              job_id: 'job_e2e_001',
              workspace_id: 'ws_alpha',
              lease_token: 'lease_abc12345',
              lease_ttl_s: 60,
            },
          }));
        } else {
          res.end(JSON.stringify({ job: null }));
        }
        return;
      }
      if (req.method === 'GET' && pathname === '/v1/local-worker/jobs/job_e2e_001/bundle') {
        assert.equal(url.searchParams.has('lease_token'), false, 'lease_token must not be sent in query string');
        assert.equal(req.headers['x-rf-lease-token'], 'lease_abc12345');
        events.push('bundle');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          job_id: 'job_e2e_001',
          lease_token: 'lease_abc12345',
          brief: { title: 'Local E2E Reel', script_text: 'Zero cloud compute!' },
          template: { id: 'tpl_1', name: 'Clean' },
          assets: [
            { name: 'source.mp4', kind: 'source', url: `http://127.0.0.1:${server.address().port}/signed/source.mp4` },
          ],
        }));
        return;
      }
      if (req.method === 'GET' && pathname === '/signed/source.mp4') {
        events.push('download:source.mp4');
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(Buffer.from('FAKE_SOURCE_VIDEO_BYTES'));
        return;
      }
      if (req.method === 'POST' && pathname === '/v1/local-worker/jobs/job_e2e_001/progress') {
        const parsed = JSON.parse(bodyBuf.toString('utf8'));
        events.push(`progress:${parsed.stage}:${parsed.percent}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && pathname === '/v1/local-worker/jobs/job_e2e_001/upload-url') {
        events.push('upload-url');
        const port = server.address().port;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          job_id: 'job_e2e_001',
          lease_token: 'lease_abc12345',
          uploads: {
            'reel.mp4': { url: `http://127.0.0.1:${port}/put/reel.mp4`, method: 'PUT', content_type: 'video/mp4', headers: { 'x-goog-if-generation-match': '0' } },
            'poster.jpg': { url: `http://127.0.0.1:${port}/put/poster.jpg`, method: 'PUT', content_type: 'image/jpeg', headers: { 'x-goog-if-generation-match': '0' } },
            'packaging.json': { url: `http://127.0.0.1:${port}/put/packaging.json`, method: 'PUT', content_type: 'application/json', headers: { 'x-goog-if-generation-match': '0' } },
          },
        }));
        return;
      }
      if (req.method === 'PUT' && pathname.startsWith('/put/')) {
        assert.equal(req.headers['x-goog-if-generation-match'], '0');
        const fname = pathname.slice('/put/'.length);
        events.push(`put:${fname}`);
        uploadedPayloads.set(fname, bodyBuf);
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === 'POST' && pathname === '/v1/local-worker/jobs/job_e2e_001/complete') {
        const parsed = JSON.parse(bodyBuf.toString('utf8'));
        events.push(`complete:${parsed.reel_sha256.slice(0, 8)}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'needs_review', job_id: 'job_e2e_001' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const client = new LocalWorkerClient({ apiUrl, token: 'pflw_test_token_1234567890abcdef' });
    const fakeReelBytes = Buffer.from('MOCK_RENDERED_MP4_DATA_1234567890');
    const fakePosterBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

    const runner = new WorkerRunner({
      client,
      runtime: { jobsDir: jobsRoot, ffmpegPath: null, playwrightRef: null },
      hostInfo: {
        machine_id: 'm_test',
        hostname: 'TEST-MAC',
        os_platform: 'darwin',
        arch: 'arm64',
        cpu_count: 10,
        ram_gb: 32,
        gpu_info: 'Apple M4',
        has_claude: true,
        has_codex: false,
        claude_version: '1.0',
        codex_version: '',
        worker_version: WORKER_VERSION,
      },
      once: true,
      dryRun: true,
      executeJobFn: (args) => executeJob({
        ...args,
        renderFn: async ({ outDir }) => {
          mkdirSync(outDir, { recursive: true });
          const reelPath = path.join(outDir, 'reel.mp4');
          const posterPath = path.join(outDir, 'poster.jpg');
          writeFileSync(reelPath, fakeReelBytes);
          writeFileSync(posterPath, fakePosterBytes);
          return { reelPath, posterPath };
        },
      }),
    });

    await runner.run();

    const expectedSha = createHash('sha256').update(fakeReelBytes).digest('hex').slice(0, 8);
    assert.ok(events.includes('heartbeat'));
    assert.ok(events.includes('claim'));
    assert.ok(events.includes('bundle'));
    assert.ok(events.includes('download:source.mp4'));
    assert.ok(events.includes('progress:preparing:10'));
    assert.ok(events.includes('progress:authoring:30'));
    assert.ok(events.includes('progress:rendering:65'));
    assert.ok(events.includes('progress:uploading:90'));
    assert.ok(events.includes('put:reel.mp4'));
    assert.ok(events.includes('put:poster.jpg'));
    assert.ok(events.includes('put:packaging.json'));
    assert.ok(events.includes(`complete:${expectedSha}`));
    assert.deepEqual(uploadedPayloads.get('reel.mp4'), fakeReelBytes);
    assert.deepEqual(uploadedPayloads.get('poster.jpg'), fakePosterBytes);

    // Temp job workspace MUST be cleaned up after completion!
    assert.equal(existsSync(path.join(jobsRoot, 'job_e2e_001')), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Bundle path-traversal asset is rejected and reported via /fail', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-trav-'));
  const jobsRoot = path.join(tmp, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });
  let failedReason = null;

  const mockClient = {
    reportProgress: async () => ({ ok: true }),
    getBundle: async () => ({
      job_id: 'job_bad_001',
      lease_token: 'lease_xyz',
      brief: { title: 'Bad' },
      assets: [{ name: '../../outside.mp4', url: 'https://example.com/a' }],
    }),
    downloadFile: async () => { throw new Error('downloadFile must never be called for traversal path'); },
    failJob: async (_jid, payload) => { failedReason = payload.error; return { ok: true }; },
  };

  try {
    await assert.rejects(
      () => executeJob({
        client: mockClient,
        claim: { job_id: 'job_bad_001', lease_token: 'lease_xyz' },
        runtime: { jobsDir: jobsRoot },
        hostInfo: {},
        dryRun: true,
      }),
      /Path traversal segment refused/,
    );
    assert.match(failedReason || '', /Path traversal segment refused/);
    assert.equal(existsSync(path.join(jobsRoot, 'job_bad_001')), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Graceful SIGINT shutdown wakes idle runner immediately', async () => {
  const mockClient = {
    heartbeat: async () => ({ ok: true }),
    claim: async () => ({ job: null }),
  };
  const runner = new WorkerRunner({
    client: mockClient,
    runtime: { jobsDir: os.tmpdir() },
    hostInfo: {
      machine_id: 'm_sig',
      hostname: 'HOST',
      os_platform: 'linux',
      arch: 'x64',
      cpu_count: 4,
      ram_gb: 8,
      gpu_info: '',
      has_claude: false,
      has_codex: false,
      claude_version: '',
      codex_version: '',
      worker_version: WORKER_VERSION,
    },
    pollMs: 60_000,
    once: false,
  });

  const t0 = Date.now();
  const runPromise = runner.run();
  setTimeout(() => runner.stop('SIGINT'), 40);
  await runPromise;
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `Expected immediate graceful shutdown, took ${elapsed}ms`);
});

test('Windows ensureRuntime passes windowsVerbatimArguments=true for .cmd tools', async () => {
  const { ensureRuntime } = await import('../src/bootstrap.mjs');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-win-boot-'));
  const calls = [];
  try {
    await ensureRuntime({
      home: path.join(tmp, 'First Last & Co'),
      autoInstall: true,
      platform: 'win32',
      execFileFn: async (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        if (cmd === 'where.exe' && args[0] === 'npm') {
          return { stdout: 'C:\\Program Files\\nodejs\\npm.cmd\r\n' };
        }
        if (cmd === 'where.exe') {
          throw new Error('not found');
        }
        return { stdout: '' };
      },
    });
    const npmCall = calls.find((c) => String(c.cmd).toLowerCase().includes('cmd'));
    assert.ok(npmCall, 'Expected cmd.exe invocation for npm.cmd');
    assert.equal(npmCall.opts.windowsVerbatimArguments, true);
    assert.ok(npmCall.args[3].startsWith('""C:\\Program Files\\nodejs\\npm.cmd"'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Graceful stop() keeps lease heartbeat active until in-flight job finishes', async () => {
  let releaseJob;
  const jobStarted = new Promise((r) => { releaseJob = r; });
  let finishJob;
  const jobGate = new Promise((r) => { finishJob = r; });

  const mockClient = {
    heartbeat: async () => ({ ok: true }),
    claim: async () => ({ job: { job_id: 'job_hb_1', lease_token: 'lease_hb_1', lease_ttl_s: 15 } }),
  };

  const runner = new WorkerRunner({
    client: mockClient,
    runtime: { jobsDir: os.tmpdir() },
    hostInfo: { machine_id: 'm_hb', hostname: 'H', os_platform: 'darwin', arch: 'arm64', worker_version: WORKER_VERSION },
    pollMs: 50,
    leaseTtlS: 15,
    executeJobFn: async () => {
      releaseJob();
      await jobGate;
    },
  });

  const runPromise = runner.run();
  await jobStarted;
  // Calling stop() while job is in flight must NOT drop the active heartbeat timer!
  runner.stop('SIGTERM');
  assert.ok(runner._heartbeatTimer !== null, 'Heartbeat timer must stay alive until executeJob finishes');
  finishJob();
  await runPromise;
  assert.equal(runner._heartbeatTimer, null, 'Heartbeat timer must be cleared in finally');
});
