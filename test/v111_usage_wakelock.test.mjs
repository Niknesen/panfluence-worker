import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import {
  CLAUDE_OAUTH_USAGE_URL,
  CODEX_WHAM_USAGE_URL,
  createAiUsageTracker,
  parseClaudeUsageResponse,
  parseCodexUsageResponse,
  probeClaudeUsage,
  probeCodexUsage,
  sanitizeAiUsage,
} from '../src/ai-usage.mjs';
import { WORKER_VERSION } from '../src/cli.mjs';
import { runV2Director, clearProviderDegraded, WorkerPauseError } from '../src/director.mjs';
import { WorkerRunner } from '../src/runner.mjs';
import { createWakeLock, WIN_WAKE_LOCK_PS } from '../src/wake-lock.mjs';

function makeFakeChild(opts = {}) {
  const proc = new EventEmitter();
  proc.stdin = opts.stdio === 'ignore' ? null : new PassThrough();
  proc.stdout = new PassThrough();
  proc.killedWith = [];
  proc.unreffed = false;
  proc.stdinEnded = false;
  proc.stdin?.on('finish', () => {
    proc.stdinEnded = true;
  });
  proc.kill = (sig) => {
    proc.killedWith.push(sig);
    proc.emit('exit', 0, sig);
    return true;
  };
  proc.unref = () => {
    proc.unreffed = true;
  };
  return proc;
}

test('v1.1.1 version matches package.json and WORKER_VERSION', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '1.1.21');
  assert.equal(WORKER_VERSION, '1.1.21');
});

test('ai-usage: probeClaudeUsage reads ~/.claude/.credentials.json with exact Anthropic headers and strips secrets', async () => {
  const secretToken = 'sk-ant-oat01-SUPER-SECRET-TOKEN-999';
  const secretRefresh = 'sk-ant-ort01-REFRESH-SECRET-888';
  const secretEmail = 'partner@private.example';
  const seenRequests = [];
  const nowMs = Date.parse('2026-12-30T13:00:00.000Z');

  const res = await probeClaudeUsage({
    platform: 'linux',
    homeDir: '/home/tester',
    env: {},
    nowMs,
    readFileFn: (p) => {
      assert.equal(p, path.join('/home/tester', '.claude', '.credentials.json'));
      return JSON.stringify({
        claudeAiOauth: {
          accessToken: secretToken,
          refreshToken: secretRefresh,
          expiresAt: nowMs + 3600_000,
          email: secretEmail,
        },
      });
    },
    fetchFn: async (url, opts) => {
      seenRequests.push({ url, opts });
      return {
        ok: true,
        json: async () => ({
          five_hour: { utilization: 12.4, resets_at: '2026-12-30T18:00:00Z' },
          seven_day: { utilization: 55.2, resets_at: '2027-01-03T16:00:00Z' },
          extra_sensitive_email: secretEmail,
          token_echo: secretToken,
        }),
      };
    },
  });

  assert.equal(seenRequests.length, 1);
  assert.equal(seenRequests[0].url, CLAUDE_OAUTH_USAGE_URL);
  assert.equal(seenRequests[0].opts.headers.Authorization, `Bearer ${secretToken}`);
  assert.equal(seenRequests[0].opts.headers['anthropic-beta'], 'oauth-2025-04-20');

  assert.deepEqual(res, {
    session_pct: 12,
    session_resets_at: '2026-12-30T18:00:00.000Z',
    week_pct: 55,
    week_resets_at: '2027-01-03T16:00:00.000Z',
    fetched_at: '2026-12-30T13:00:00.000Z',
  });

  const serialized = JSON.stringify(res);
  assert.ok(!serialized.includes(secretToken));
  assert.ok(!serialized.includes(secretRefresh));
  assert.ok(!serialized.includes(secretEmail));
});

test('ai-usage: probeClaudeUsage falls back to macOS Keychain (including hex output) and skips expired tokens', async () => {
  const nowMs = Date.parse('2026-12-30T13:00:00.000Z');
  const payloadJson = JSON.stringify({
    claudeAiOauth: {
      accessToken: 'sk-ant-keychain-live',
      expiresAt: nowMs + 60_000,
    },
  });
  const hexPayload = Buffer.from(payloadJson, 'utf8').toString('hex');
  let keychainCalls = 0;

  const live = await probeClaudeUsage({
    platform: 'darwin',
    homeDir: '/Users/nick',
    env: {},
    nowMs,
    readFileFn: () => {
      throw new Error('ENOENT');
    },
    execFileFn: (cmd, args, _opts, cb) => {
      keychainCalls += 1;
      assert.equal(cmd, '/usr/bin/security');
      assert.deepEqual(args, ['find-generic-password', '-s', 'Claude Code-credentials', '-w']);
      cb(null, hexPayload);
    },
    fetchFn: async () => ({
      ok: true,
      json: async () => ({
        five_hour: { utilization: null, resets_at: null },
        seven_day: { utilization: 40, resets_at: '2027-01-04T00:00:00Z' },
      }),
    }),
  });

  assert.equal(keychainCalls, 1);
  assert.deepEqual(live, {
    session_pct: 0,
    week_pct: 40,
    week_resets_at: '2027-01-04T00:00:00.000Z',
    fetched_at: '2026-12-30T13:00:00.000Z',
  });

  // Expired token must NEVER trigger an outbound HTTP call
  let fetchCalled = false;
  const expired = await probeClaudeUsage({
    platform: 'linux',
    homeDir: '/home/tester',
    env: {},
    nowMs,
    readFileFn: () => JSON.stringify({
      claudeAiOauth: {
        accessToken: 'sk-ant-expired',
        expiresAt: nowMs - 10_000,
      },
    }),
    fetchFn: async () => {
      fetchCalled = true;
      return { ok: true, json: async () => ({}) };
    },
  });
  assert.equal(expired, null);
  assert.equal(fetchCalled, false);
});

test('ai-usage: probeCodexUsage reads ~/.codex/auth.json via wham/usage, skips API keys, and supports app-server fallback', async () => {
  const nowMs = Date.parse('2026-12-30T13:00:00.000Z');
  const secretCodexToken = 'eyJ-SECRET-CODEX-ACCESS-TOKEN';
  const seen = [];

  const viaHttp = await probeCodexUsage({
    homeDir: '/home/tester',
    env: {},
    nowMs,
    readFileFn: () => JSON.stringify({
      tokens: {
        access_token: secretCodexToken,
        refresh_token: 'rt-secret-never-sent',
        account_id: 'acct_123',
      },
    }),
    fetchFn: async (url, opts) => {
      seen.push({ url, opts });
      return {
        ok: true,
        json: async () => ({
          rate_limit: {
            primary_window: { used_percent: 18, limit_window_seconds: 18000, reset_at: 1798653600 },
            secondary_window: { used_percent: 4, limit_window_seconds: 604800, reset_at: 1799100000 },
          },
          email: 'codex-user@private.example',
        }),
      };
    },
  });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, CODEX_WHAM_USAGE_URL);
  assert.equal(seen[0].opts.headers.Authorization, `Bearer ${secretCodexToken}`);
  assert.equal(seen[0].opts.headers['ChatGPT-Account-Id'], 'acct_123');
  assert.equal(viaHttp.session_pct, 18);
  assert.equal(viaHttp.week_pct, 4);
  assert.ok(!JSON.stringify(viaHttp).includes(secretCodexToken));
  assert.ok(!JSON.stringify(viaHttp).includes('private.example'));

  // API key only (no tokens object) -> null, zero network calls
  let apiFetchCalled = false;
  const apiOnly = await probeCodexUsage({
    homeDir: '/home/tester',
    env: {},
    nowMs,
    readFileFn: () => JSON.stringify({ OPENAI_API_KEY: 'sk-proj-secret' }),
    fetchFn: async () => {
      apiFetchCalled = true;
      return { ok: true, json: async () => ({}) };
    },
  });
  assert.equal(apiOnly, null);
  assert.equal(apiFetchCalled, false);

  // Fallback to codex app-server JSON-RPC when HTTP fails
  const fakeAppServer = makeFakeChild();
  let appServerSpawned = false;
  fakeAppServer.stdin.on('data', (chunk) => {
    const lines = String(chunk).split('\n').filter(Boolean);
    for (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.id === 1) {
        fakeAppServer.stdout.write(`${JSON.stringify({ id: 1, result: { ok: true } })}\n`);
      } else if (msg.id === 2 && msg.method === 'account/rateLimits/read') {
        fakeAppServer.stdout.write(`${JSON.stringify({
          id: 2,
          result: {
            rateLimits: {
              primary: { usedPercent: 27, windowDurationMins: 300, resetsAt: 1798653600 },
              secondary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: 1799100000 },
            },
          },
        })}\n`);
      }
    }
  });

  const viaFallback = await probeCodexUsage({
    codexPath: '/usr/local/bin/codex',
    homeDir: '/home/tester',
    env: { PANFLUENCE_WORKER_TOKEN: 'pfw_secret_must_be_stripped' },
    nowMs,
    readFileFn: () => JSON.stringify({ tokens: { access_token: secretCodexToken } }),
    fetchFn: async () => ({ ok: false, status: 403 }),
    spawnFn: (cmd, args, opts) => {
      appServerSpawned = true;
      assert.equal(cmd, '/usr/local/bin/codex');
      assert.deepEqual(args, ['app-server']);
      assert.equal(opts.env.PANFLUENCE_WORKER_TOKEN, undefined);
      return fakeAppServer;
    },
  });

  assert.equal(appServerSpawned, true);
  assert.equal(viaFallback.session_pct, 27);
  assert.equal(viaFallback.week_pct, 9);
});

test('ai-usage: timeout fail-open, TTL caching, single-flight dedupe, and sanitizer strip', async () => {
  // Timeout fail-open: hanging fetch aborts promptly and returns null
  const keepAlive = setTimeout(() => {}, 1000);
  let timedOut;
  try {
  timedOut = await probeClaudeUsage({
    platform: 'linux',
    homeDir: '/home/tester',
    env: {},
    timeoutMs: 250,
    readFileFn: () => JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-ok' } }),
    fetchFn: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Aborted')));
    }),
  });
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(timedOut, null);

  // Sanitizer strips arbitrary keys & clamps bounds
  const sanitized = sanitizeAiUsage({
    claude: { session_pct: 140, week_pct: -5, accessToken: 'LEAK', email: 'a@b.c' },
    codex: { session_pct: 22.6, week_pct: 80.1, cookie: 'LEAK2' },
    evil: { session_pct: 50 },
  });
  assert.deepEqual(Object.keys(sanitized).sort(), ['claude', 'codex']);
  assert.equal(sanitized.claude.session_pct, 100);
  assert.equal(sanitized.claude.week_pct, 0);
  assert.equal(sanitized.codex.session_pct, 23);
  assert.equal(sanitized.codex.week_pct, 80);
  assert.ok(!JSON.stringify(sanitized).includes('LEAK'));
  assert.ok(!JSON.stringify(sanitized).includes('a@b.c'));

  // TTL cache + single-flight + force refresh
  let clock = Date.parse('2026-12-30T13:00:00.000Z');
  let claudeCalls = 0;
  let codexCalls = 0;
  const tracker = createAiUsageTracker({
    hostInfo: { has_claude: true, has_codex: true },
    ttlMs: 180_000,
    nowFn: () => clock,
    probeClaudeFn: async () => {
      claudeCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { session_pct: claudeCalls * 10, week_pct: 50, fetched_at: new Date(clock).toISOString() };
    },
    probeCodexFn: async () => {
      codexCalls += 1;
      return { session_pct: 0, week_pct: 4, fetched_at: new Date(clock).toISOString() };
    },
  });

  // Two concurrent calls deduplicate into a single probe
  const [r1, r2] = await Promise.all([tracker.maybeRefresh(), tracker.maybeRefresh()]);
  assert.equal(claudeCalls, 1);
  assert.equal(codexCalls, 1);
  assert.equal(r1.claude.session_pct, 10);
  assert.equal(r2.claude.session_pct, 10);

  // Within TTL -> returns cached without network calls
  clock += 60_000;
  const r3 = await tracker.maybeRefresh();
  assert.equal(claudeCalls, 1);
  assert.equal(r3.claude.session_pct, 10);

  // Force refresh (e.g., post-job) bypasses TTL
  const r4 = await tracker.maybeRefresh({ force: true });
  assert.equal(claudeCalls, 2);
  assert.equal(r4.claude.session_pct, 20);

  // After TTL expires -> refreshes automatically
  clock += 181_000;
  const r5 = await tracker.maybeRefresh();
  assert.equal(claudeCalls, 3);
  assert.equal(r5.claude.session_pct, 30);

  // Parser sanity checks
  assert.equal(parseClaudeUsageResponse(null), null);
  assert.equal(parseCodexUsageResponse({}), null);
});

test('wake-lock: macOS caffeinate, Windows PowerShell SetThreadExecutionState, Linux systemd-inhibit, refcount, and fail-open', () => {
  // 1. macOS
  const macSpawns = [];
  const macLock = createWakeLock({
    platform: 'darwin',
    pid: 4242,
    spawnFn: (cmd, args, opts) => {
      const child = makeFakeChild(opts);
      macSpawns.push({ cmd, args, opts, child });
      return child;
    },
  });

  assert.equal(macLock.activeCount, 0);
  assert.equal(macLock.isHeld, false);

  assert.equal(macLock.acquire(), 1);
  assert.equal(macSpawns.length, 1);
  assert.equal(macSpawns[0].cmd, '/usr/bin/caffeinate');
  assert.deepEqual(macSpawns[0].args, ['-i', '-m', '-s', '-w', '4242']);
  assert.equal(macSpawns[0].child.unreffed, true);
  assert.equal(macLock.isHeld, true);

  // Second concurrent job increments refcount without spawning duplicate caffeinate
  assert.equal(macLock.acquire(), 2);
  assert.equal(macSpawns.length, 1);

  // First job ends -> still held
  assert.equal(macLock.release(), 1);
  assert.equal(macSpawns[0].child.killedWith.length, 0);
  assert.equal(macLock.isHeld, true);

  // Second job ends -> released cleanly
  assert.equal(macLock.release(), 0);
  assert.deepEqual(macSpawns[0].child.killedWith, ['SIGTERM']);
  assert.equal(macLock.isHeld, false);

  // Extra release clamps cleanly at 0
  assert.equal(macLock.release(), 0);

  // 2. Windows PowerShell
  const winSpawns = [];
  const winLock = createWakeLock({
    platform: 'win32',
    pid: 9999,
    spawnFn: (cmd, args, opts) => {
      const child = makeFakeChild(opts);
      winSpawns.push({ cmd, args, opts, child });
      return child;
    },
  });
  winLock.acquire();
  assert.equal(winSpawns.length, 1);
  assert.equal(winSpawns[0].cmd, 'powershell.exe');
  assert.ok(winSpawns[0].args.includes('-WindowStyle'));
  assert.ok(winSpawns[0].args.includes(WIN_WAKE_LOCK_PS));
  assert.ok(WIN_WAKE_LOCK_PS.includes('SetThreadExecutionState'));
  assert.ok(WIN_WAKE_LOCK_PS.includes('[uint32]2147483649'));
  assert.ok(WIN_WAKE_LOCK_PS.includes('[uint32]2147483648'));
  assert.ok(!WIN_WAKE_LOCK_PS.includes('0x80000001'), 'Must avoid PowerShell 5.1 signed Int32 hex overflow');
  winLock.release();
  assert.equal(winSpawns[0].child.stdin.writableEnded, true);
  assert.equal(winLock.isHeld, false);

  // 3. Linux systemd-inhibit
  const linSpawns = [];
  const linLock = createWakeLock({
    platform: 'linux',
    spawnFn: (cmd, args, opts) => {
      const child = makeFakeChild(opts);
      linSpawns.push({ cmd, args, child });
      return child;
    },
  });
  linLock.acquire();
  assert.equal(linSpawns[0].cmd, 'systemd-inhibit');
  assert.ok(linSpawns[0].args.includes('--what=idle:sleep'));
  assert.ok(linSpawns[0].args.includes('cat'));
  linLock.releaseAll();
  assert.equal(linLock.activeCount, 0);
  assert.equal(linSpawns[0].child.stdin.writableEnded, true);

  // 4. Fail-open when binary is missing (sync throw or async ENOENT)
  const failLock1 = createWakeLock({
    platform: 'darwin',
    spawnFn: () => {
      throw new Error('ENOENT');
    },
  });
  assert.equal(failLock1.acquire(), 1);
  assert.equal(failLock1.isHeld, false);
  assert.equal(failLock1.release(), 0);

  let enoentChild = null;
  const failLock2 = createWakeLock({
    platform: 'linux',
    spawnFn: () => {
      enoentChild = makeFakeChild();
      return enoentChild;
    },
  });
  failLock2.acquire();
  enoentChild.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  assert.equal(failLock2.isHeld, false);
  assert.equal(failLock2.release(), 0);
});

test('WorkerRunner integrates ai_usage in heartbeats (zero token leaks) and holds wakeLock ONLY during active jobs', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pf-v111-runner-'));
  try {
    const heartbeats = [];
    const wakeEvents = [];
    const fakeWakeLock = {
      acquire() { wakeEvents.push('acquire'); return 1; },
      release() { wakeEvents.push('release'); return 0; },
      releaseAll() { wakeEvents.push('releaseAll'); return 0; },
    };

    let refreshForceCalls = 0;
    const fakeUsageTracker = {
      getCached: () => ({
        claude: { session_pct: 12, week_pct: 55, fetched_at: '2026-12-30T13:00:00.000Z' },
      }),
      maybeRefresh: async ({ force = false } = {}) => {
        if (force) refreshForceCalls += 1;
        return fakeUsageTracker.getCached();
      },
    };

    let claimCount = 0;
    const client = {
      heartbeat: async (payload) => {
        heartbeats.push(payload);
        return { ok: true };
      },
      claim: async () => {
        claimCount += 1;
        if (claimCount === 1) {
          return { job: { job_id: 'job_v111_1', lease_token: 'lt_1' } };
        }
        return { job: null };
      },
    };

    const runner = new WorkerRunner({
      client,
      runtime: { home, jobsDir: path.join(home, 'jobs') },
      hostInfo: {
        machine_id: 'm_v111',
        hostname: 'partner-mac',
        os_platform: 'darwin',
        arch: 'arm64',
        cpu_count: 8,
        ram_gb: 16,
        gpu_info: 'Apple M3',
        has_claude: true,
        has_codex: false,
        claude_version: '2.0.0',
        codex_version: '',
        worker_version: WORKER_VERSION,
      },
      once: true,
      dryRun: false,
      buildHeroContextSummaryFn: () => '',
      sanitizeSocialTitleFn: (t) => String(t || ''),
      buildSanitizedPackagingFn: (x) => x || { title: 'Test' },
      extractAndStripPackagingFn: (html) => ({ html, packaging: null }),
      isResumableJobErrorFn: () => false,
      maxContinuations: 0,
      home,
      autoUpdate: false,
      usageTracker: fakeUsageTracker,
      wakeLock: fakeWakeLock,
      readMemoryPressureFn: async () => ({ usedRatio: 0.35 }),
      executeJobFn: async () => {
        assert.deepEqual(wakeEvents, ['acquire']);
      },
    });

    await runner.run();

    // Wake lock acquired for job, released on job end, and releaseAll called in shutdown finally
    assert.deepEqual(wakeEvents, ['acquire', 'release', 'releaseAll']);
    // Forced refresh ran on startup and after job completion
    assert.ok(refreshForceCalls >= 2, `Expected >=2 forced usage refreshes, got ${refreshForceCalls}`);
    // Heartbeat carried sanitized ai_usage
    assert.ok(heartbeats.length >= 2);
    assert.deepEqual(heartbeats[0].ai_usage, {
      claude: { session_pct: 12, week_pct: 55, fetched_at: '2026-12-30T13:00:00.000Z' },
    });
    // Zero tokens in heartbeat.json
    const hbFileRaw = readFileSync(path.join(home, 'heartbeat.json'), 'utf8');
    assert.ok(!hbFileRaw.includes('Bearer'));
    assert.ok(!hbFileRaw.includes('accessToken'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('director: honors bundle.ai_preferences primary_provider and when_out pause vs backup policy', async () => {
  const workBase = mkdtempSync(path.join(os.tmpdir(), 'pf-v111-dir-'));
  try {
    clearProviderDegraded('claude'); clearProviderDegraded('codex');
    const validHtml = '<!doctype html><html><head></head><body><script>window.__panfluenceSeek=function(){};</script></body></html>';

    // 1. primary_provider='codex' starts on codex first
    const work1 = path.join(workBase, 'run1');
    const in1 = path.join(workBase, 'in1');
    mkdirSync(work1, { recursive: true });
    mkdirSync(in1, { recursive: true });
    const called1 = [];
    const res1 = await runV2Director({
      bundle: {
        job_id: 'j_pref_codex',
        brief: { script: 'Hello world' },
        ai_preferences: { primary_provider: 'codex', when_out: 'backup' },
      },
      downloadedAssets: [],
      voiceResult: { durationS: 5 },
      wordsManifest: { words: [], duration_s: 5 },
      workDir: work1,
      inputsDir: in1,
      runtime: {},
      hostInfo: { claude_path: '/bin/claude', codex_path: '/bin/codex', has_claude: true, has_codex: true },
      dryRun: false,
      buildHeroContextSummaryFn: () => '',
      sanitizeSocialTitleFn: (t) => String(t || ''),
      buildSanitizedPackagingFn: (x) => x || { title: 'Test' },
      extractAndStripPackagingFn: (html) => ({ html, packaging: null }),
      isResumableJobErrorFn: () => false,
      maxContinuations: 0,
      runProcessFn: async (bin) => {
        called1.push(bin);
        writeFileSync(path.join(work1, 'index.html'), validHtml, 'utf8');
        return { stdout: '', stderr: '' };
      },
    });
    assert.deepEqual(called1, ['/bin/codex']);
    assert.equal(res1.authoredBy, 'codex');

    // 2. when_out='pause' does NOT silently fall back to backup when primary hits rate limit
    clearProviderDegraded('claude'); clearProviderDegraded('codex');
    const work2 = path.join(workBase, 'run2');
    const in2 = path.join(workBase, 'in2');
    mkdirSync(work2, { recursive: true });
    mkdirSync(in2, { recursive: true });
    const called2 = [];
    await assert.rejects(
      () => runV2Director({
        bundle: {
          job_id: 'j_pref_pause',
          brief: { script: 'Hello world' },
          ai_preferences: { primary_provider: 'claude', when_out: 'pause' },
        },
        downloadedAssets: [],
        voiceResult: { durationS: 5 },
        wordsManifest: { words: [], duration_s: 5 },
        workDir: work2,
        inputsDir: in2,
        runtime: {},
        hostInfo: { claude_path: '/bin/claude', codex_path: '/bin/codex', has_claude: true, has_codex: true },
        dryRun: false,
      buildHeroContextSummaryFn: () => '',
      sanitizeSocialTitleFn: (t) => String(t || ''),
      buildSanitizedPackagingFn: (x) => x || { title: 'Test' },
      extractAndStripPackagingFn: (html) => ({ html, packaging: null }),
      isResumableJobErrorFn: () => false,
      maxContinuations: 0,
        runProcessFn: async (bin) => {
          called2.push(bin);
          throw new Error('rate limit exceeded: 5-hour usage limit reached');
        },
      }),
      (err) => err instanceof WorkerPauseError && err.pausedReason === 'ai_limit',
    );
    assert.deepEqual(called2, ['/bin/claude']);

    // 3. when_out='backup' seamlessly switches to backup when primary hits rate limit
    clearProviderDegraded('claude'); clearProviderDegraded('codex');
    const work3 = path.join(workBase, 'run3');
    const in3 = path.join(workBase, 'in3');
    mkdirSync(work3, { recursive: true });
    mkdirSync(in3, { recursive: true });
    const called3 = [];
    const res3 = await runV2Director({
      bundle: {
        job_id: 'j_pref_backup',
        brief: { script: 'Hello world' },
        ai_preferences: { primary_provider: 'claude', when_out: 'backup' },
      },
      downloadedAssets: [],
      voiceResult: { durationS: 5 },
      wordsManifest: { words: [], duration_s: 5 },
      workDir: work3,
      inputsDir: in3,
      runtime: {},
      hostInfo: { claude_path: '/bin/claude', codex_path: '/bin/codex', has_claude: true, has_codex: true },
      dryRun: false,
      buildHeroContextSummaryFn: () => '',
      sanitizeSocialTitleFn: (t) => String(t || ''),
      buildSanitizedPackagingFn: (x) => x || { title: 'Test' },
      extractAndStripPackagingFn: (html) => ({ html, packaging: null }),
      isResumableJobErrorFn: () => false,
      maxContinuations: 0,
      runProcessFn: async (bin) => {
        called3.push(bin);
        if (bin === '/bin/claude') {
          throw new Error('rate limit exceeded: 5-hour usage limit reached');
        }
        writeFileSync(path.join(work3, 'index.html'), validHtml, 'utf8');
        return { stdout: '', stderr: '' };
      },
    });
    assert.deepEqual(called3, ['/bin/claude', '/bin/codex']);
    assert.equal(res3.authoredBy, 'codex');
  } finally {
    clearProviderDegraded('claude'); clearProviderDegraded('codex');
    rmSync(workBase, { recursive: true, force: true });
  }
});

test('v1.1.1 R2 regressions: null windowDurationMins fallback, bool clampPct rejection, Windows .cmd spawn spec, and resumeProvider unblock on Make main', async () => {
  // 1. windowDurationMins: null must fall back to limit_window_seconds instead of Number(null) === 0
  const parsedNullMins = parseCodexUsageResponse({
    rate_limit: {
      primary_window: { used_percent: 33, window_minutes: null, limit_window_seconds: 18000, reset_at: 1798653600 },
      secondary_window: { used_percent: 12, window_minutes: '', limit_window_seconds: 604800, reset_at: 1799100000 },
    },
  });
  assert.equal(parsedNullMins.session_pct, 33);
  assert.equal(parsedNullMins.week_pct, 12);

  // 2. Booleans rejected by clampPct / sanitizeAiUsage
  assert.equal(sanitizeAiUsage({ claude: { session_pct: true, week_pct: false } }), null);

  // 3. Windows .cmd codex_path wrapped via buildSpawnSpec (cmd.exe /d /s /c)
  let winCmdCall = null;
  const fakeWinChild = makeFakeChild();
  fakeWinChild.stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const msg = JSON.parse(line);
      if (msg.id === 1) fakeWinChild.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\n');
      if (msg.id === 2) {
        fakeWinChild.stdout.write(JSON.stringify({
          id: 2,
          result: { rateLimits: { primary: { usedPercent: 15, windowDurationMins: 300 } } },
        }) + '\n');
      }
    }
  });
  const winRes = await probeCodexUsage({
    codexPath: 'C:\\Users\\nick\\AppData\\Roaming\\npm\\codex.cmd',
    platform: 'win32',
    homeDir: '/home/tester',
    env: {},
    readFileFn: () => JSON.stringify({ tokens: { access_token: 'tok_win' } }),
    fetchFn: async () => ({ ok: false, status: 500 }),
    spawnFn: (cmd, args, opts) => {
      winCmdCall = { cmd, args, opts };
      return fakeWinChild;
    },
  });
  assert.equal(winRes.session_pct, 15);
  assert.match(winCmdCall.cmd, /cmd\.exe$/i);
  assert.equal(winCmdCall.opts.windowsVerbatimArguments, true);

  // 4. Stale resumeProvider='claude' does NOT trap a paused job after user switches primary_provider='codex'
  const workBase = mkdtempSync(path.join(os.tmpdir(), 'pf-v111-r2-dir-'));
  try {
    clearProviderDegraded('claude');
    clearProviderDegraded('codex');
    const validHtml = '<!doctype html><html><head></head><body><script>window.__panfluenceSeek=function(){};</script></body></html>';
    const called = [];
    const res = await runV2Director({
      bundle: {
        job_id: 'j_r2_unblock',
        brief: { script: 'Unblock test' },
        ai_preferences: { primary_provider: 'codex', when_out: 'pause' },
      },
      downloadedAssets: [],
      voiceResult: { durationS: 5 },
      wordsManifest: { words: [], duration_s: 5 },
      workDir: workBase,
      inputsDir: workBase,
      runtime: {},
      hostInfo: { claude_path: '/bin/claude', codex_path: '/bin/codex', has_claude: true, has_codex: true },
      resumeSessionId: 'stale-claude-sess-1',
      resumeProvider: 'claude',
      dryRun: false,
      buildHeroContextSummaryFn: () => '',
      sanitizeSocialTitleFn: (t) => String(t || ''),
      buildSanitizedPackagingFn: (x) => x || { title: 'Test' },
      extractAndStripPackagingFn: (html) => ({ html, packaging: null }),
      isResumableJobErrorFn: () => false,
      maxContinuations: 0,
      runProcessFn: async (bin) => {
        called.push(bin);
        writeFileSync(path.join(workBase, 'index.html'), validHtml, 'utf8');
        return { stdout: '', stderr: '' };
      },
    });
    assert.deepEqual(called, ['/bin/codex']);
    assert.equal(res.authoredBy, 'codex');
  } finally {
    rmSync(workBase, { recursive: true, force: true });
  }
});
