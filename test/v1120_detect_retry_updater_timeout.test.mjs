// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WORKER_VERSION } from '../src/cli.mjs';
import {
  collectHostInfo,
  DEFAULT_DETECT_RETRY_TIMEOUT_MS,
  DEFAULT_DETECT_TIMEOUT_MS,
  detectCommand,
  isTransientExecTimeoutError,
  probeCommandVersion,
  refreshMissingAiTools,
} from '../src/platform.mjs';
import { DEFAULT_AI_TOOL_REDETECT_INTERVAL_MS, WorkerRunner } from '../src/runner.mjs';
import { performSelfUpdate, stagedAppDir, UPDATE_SANITY_TIMEOUT_MS } from '../src/updater.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeTarGz(entries) {
  const blocks = [];
  for (const entry of entries) {
    const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(String(entry.content || ''), 'utf8');
    const header = Buffer.alloc(512, 0);
    const nameBytes = Buffer.from(entry.name, 'utf8');
    nameBytes.copy(header, 0, 0, Math.min(100, nameBytes.length));
    header.write('0000755\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(content.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header);
    if (content.length > 0) {
      blocks.push(content);
      const pad = (512 - (content.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function buildReleaseTarball(version) {
  const prefix = `panfluence-worker-${version}`;
  const tarGz = makeTarGz([
    {
      name: `${prefix}/package.json`,
      content: JSON.stringify({ name: 'panfluence-worker', version, type: 'module', dependencies: {} }, null, 2),
    },
    {
      name: `${prefix}/bin/panfluence-worker.mjs`,
      content: `#!/usr/bin/env node\nif (process.argv.includes('--version')) { process.stdout.write('${version}\\n'); process.exit(0); }\n`,
    },
    {
      name: `${prefix}/src/cli.mjs`,
      content: `export const WORKER_VERSION = '${version}';\n`,
    },
  ]);
  const sha256 = createHash('sha256').update(tarGz).digest('hex');
  return { tarGz, sha256 };
}

function makeTimeoutError(signal = 'SIGTERM') {
  const err = new Error('Command failed: timed out');
  err.killed = true;
  err.signal = signal;
  err.code = null;
  return err;
}

describe('v1.1.20 F660: Resilient CLI Detection, Lazy Re-Detection & Updater Smoke Timeout/Retry', () => {
  it('bumps package.json, WORKER_VERSION, and dist/cli.mjs --version to 1.1.20', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '1.1.23');
    assert.equal(WORKER_VERSION, '1.1.23');
    const distCli = path.join(ROOT, 'dist', 'cli.mjs');
    if (existsSync(distCli)) {
      const out = execFileSync(process.execPath, [distCli, '--version'], { encoding: 'utf8' }).trim();
      assert.equal(out, '1.1.23');
    }
  });

  it('distinguishes transient subprocess timeout/signal from genuine not-found (ENOENT / exit 1)', () => {
    assert.equal(isTransientExecTimeoutError(makeTimeoutError('SIGTERM')), true);
    assert.equal(isTransientExecTimeoutError(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })), true);
    assert.equal(isTransientExecTimeoutError(Object.assign(new Error('killed'), { killed: false, signal: 'SIGKILL' })), true);
    assert.equal(isTransientExecTimeoutError(Object.assign(new Error('not found'), { code: 'ENOENT' })), false);
    assert.equal(isTransientExecTimeoutError(Object.assign(new Error('perm denied'), { code: 'EACCES' })), false);
    assert.equal(isTransientExecTimeoutError(Object.assign(new Error('Command failed: which claude'), { code: 1, killed: false, signal: null })), false);
    assert.equal(isTransientExecTimeoutError(null), false);
  });

  it('detectCommand retries once with safer timeout (>=15s) on DarkWake timeout and recovers valid CLI path', async () => {
    const calls = [];
    const hit = await detectCommand('claude', {
      platform: 'darwin',
      execFileFn: async (cmd, args, opts) => {
        calls.push({ cmd, args, timeout: opts.timeout });
        if (calls.length === 1) {
          throw makeTimeoutError('SIGTERM');
        }
        return { stdout: '/Users/nick/.local/bin/claude\n' };
      },
    });
    assert.equal(hit, '/Users/nick/.local/bin/claude');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].timeout, DEFAULT_DETECT_TIMEOUT_MS);
    assert.ok(calls[1].timeout >= DEFAULT_DETECT_RETRY_TIMEOUT_MS, `Expected retry timeout >= 15000, got ${calls[1].timeout}`);
  });

  it('detectCommand does NOT retry on genuine command-not-found (exit 1 or ENOENT)', async () => {
    let notFoundCalls = 0;
    const miss1 = await detectCommand('missing-cli', {
      platform: 'darwin',
      execFileFn: async () => {
        notFoundCalls += 1;
        const err = new Error('Command failed: which missing-cli');
        err.code = 1;
        err.killed = false;
        err.signal = null;
        throw err;
      },
    });
    assert.equal(miss1, null);
    assert.equal(notFoundCalls, 1);

    let enoentCalls = 0;
    const miss2 = await detectCommand('missing-cli', {
      platform: 'linux',
      execFileFn: async () => {
        enoentCalls += 1;
        const err = new Error('spawn which ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
    });
    assert.equal(miss2, null);
    assert.equal(enoentCalls, 1);
  });

  it('probeCommandVersion retries once on timeout, and collectHostInfo preserves valid binary path even if --version times out', async () => {
    let versionAttempts = 0;
    const recoveredVer = await probeCommandVersion('/usr/local/bin/claude', {
      platform: 'darwin',
      execFileFn: async (_cmd, args, opts) => {
        versionAttempts += 1;
        assert.deepEqual(args, ['--version']);
        if (versionAttempts === 1) {
          assert.equal(opts.timeout, DEFAULT_DETECT_TIMEOUT_MS);
          throw makeTimeoutError('SIGTERM');
        }
        assert.ok(opts.timeout >= DEFAULT_DETECT_RETRY_TIMEOUT_MS);
        return { stdout: '2.1.42 (Claude Code)\n', stderr: '' };
      },
    });
    assert.equal(recoveredVer, '2.1.42 (Claude Code)');
    assert.equal(versionAttempts, 2);

    // Even if --version times out on BOTH attempts during sleep, collectHostInfo MUST keep has_claude=true and claude_path!
    const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'pf-f660-host-'));
    try {
      const hostInfo = await collectHostInfo({
        home: tmpHome,
        platform: 'darwin',
        arch: 'arm64',
        hostnameFn: () => 'Nicks-Mac',
        cpusFn: () => new Array(8).fill({ model: 'Apple M2' }),
        totalmemFn: () => 16 * 1024 ** 3,
        execFileFn: async (cmd, args) => {
          if (cmd === 'which' && args[0] === 'claude') {
            return { stdout: '/Users/nick/.local/bin/claude\n' };
          }
          if (cmd === 'which' && args[0] === 'codex') {
            return { stdout: '/opt/homebrew/bin/codex\n' };
          }
          if (cmd === '/Users/nick/.local/bin/claude' && args[0] === '--version') {
            throw makeTimeoutError('SIGTERM');
          }
          if (cmd === '/opt/homebrew/bin/codex' && args[0] === '--version') {
            return { stdout: 'codex-cli 0.172.0\n' };
          }
          const err = new Error('not found');
          err.code = 1;
          err.killed = false;
          throw err;
        },
      });
      assert.equal(hostInfo.has_claude, true);
      assert.equal(hostInfo.claude_path, '/Users/nick/.local/bin/claude');
      assert.equal(hostInfo.claude_version, '');
      assert.equal(hostInfo.has_codex, true);
      assert.equal(hostInfo.codex_path, '/opt/homebrew/bin/codex');
      assert.equal(hostInfo.codex_version, 'codex-cli 0.172.0');
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('WorkerRunner lazily re-detects missing AI CLIs (throttled every 2m on heartbeat, immediate on wake and job authoring start)', async () => {
    const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'pf-f660-runner-'));
    try {
      let nowMs = 1_000_000;
      let detectClaudeAvailable = false;
      const detectCalls = [];
      const heartbeats = [];
      let executedHostInfo = null;
      let beforeAuthoringInvoked = false;
      let claimsSent = 0;

      // Exact forensic boot-time state from Nick Mac v1.1.19 (claude missed across DarkWake, codex found)
      const hostInfo = {
        machine_id: 'm_f660',
        hostname: 'Nicks-Mac',
        os_platform: 'darwin',
        arch: 'arm64',
        cpu_count: 8,
        ram_gb: 16,
        gpu_info: 'Apple M2',
        has_claude: false,
        has_codex: true,
        claude_path: null,
        codex_path: '/opt/homebrew/bin/codex',
        claude_version: '',
        codex_version: 'codex-cli 0.172.0',
        worker_version: WORKER_VERSION,
      };

      const refreshFn = (hi, opts) => refreshMissingAiTools(hi, {
        ...opts,
        platform: 'darwin',
        detectCommandFn: async (name) => {
          detectCalls.push(name);
          if (name === 'claude' && detectClaudeAvailable) return '/Users/nick/.local/bin/claude';
          return null;
        },
        probeCommandVersionFn: async (bin) => (bin.includes('claude') ? '2.1.42 (Claude Code)' : ''),
      });

      const runner = new WorkerRunner({
        client: {
          heartbeat: async (payload) => {
            heartbeats.push(payload);
            return { ok: true };
          },
          claim: async () => (claimsSent++ === 0 ? { job: { job_id: 'job_f660', lease_token: 'lt_1' } } : { job: null }),
        },
        runtime: { home: tmpHome, jobsDir: path.join(tmpHome, 'jobs') },
        hostInfo,
        home: tmpHome,
        nowFn: () => nowMs,
        pollMs: 10,
        once: true,
        refreshMissingAiToolsFn: refreshFn,
        readMemoryPressureFn: async () => ({
          totalBytes: 16 * 1024 ** 3,
          availableBytes: 10 * 1024 ** 3,
          usedBytes: 6 * 1024 ** 3,
          usedRatio: 0.375,
          freeRatio: 0.625,
          source: 'vm_stat',
        }),
        executeJobFn: async ({ hostInfo: hi, beforeAuthoring }) => {
          if (typeof beforeAuthoring === 'function') {
            beforeAuthoringInvoked = true;
            await beforeAuthoring();
          }
          executedHostInfo = { ...hi };
        },
      });

      assert.equal(DEFAULT_AI_TOOL_REDETECT_INTERVAL_MS, 120_000);

      // 1. Heartbeat immediately after startup (elapsed < 2 min) must be throttled (no redundant probe)
      await runner._sendHeartbeat(null, { retry: false });
      assert.equal(detectCalls.length, 0);
      assert.equal(heartbeats[0].has_claude, false);

      // 2. Advance clock by 2 min while claude is still transiently unavailable -> probes ONLY claude (not codex)
      nowMs += DEFAULT_AI_TOOL_REDETECT_INTERVAL_MS;
      await runner._sendHeartbeat(null, { retry: false });
      if (runner._aiToolRedetectPromise) await runner._aiToolRedetectPromise;
      assert.deepEqual(detectCalls, ['claude']);
      assert.equal(heartbeats[1].has_claude, false);

      // 3. Within the next 2 min cooldown, heartbeat does not re-probe
      nowMs += 30_000;
      await runner._sendHeartbeat(null, { retry: false });
      assert.equal(detectCalls.length, 1);

      // 4. Now claude is healthy again; launching a job (even inside the 2-min cooldown!) immediately recovers has_claude=true
      detectClaudeAvailable = true;
      await runner.run();
      assert.equal(hostInfo.has_claude, true);
      assert.equal(hostInfo.claude_path, '/Users/nick/.local/bin/claude');
      assert.equal(hostInfo.claude_version, '2.1.42 (Claude Code)');
      assert.equal(executedHostInfo.has_claude, true);
      assert.equal(executedHostInfo.claude_path, '/Users/nick/.local/bin/claude');
      assert.equal(beforeAuthoringInvoked, true);
      // Only probed missing claude, never probed already-present codex
      assert.deepEqual(detectCalls, ['claude', 'claude']);

      // 5. Once BOTH claude and codex are present, subsequent heartbeats do zero re-detection
      nowMs += DEFAULT_AI_TOOL_REDETECT_INTERVAL_MS * 5;
      await runner._sendHeartbeat(null, { retry: false });
      assert.equal(detectCalls.length, 2);
      assert.equal(heartbeats[heartbeats.length - 1].has_claude, true);
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('updater smoke check uses raised timeout (45s), retries once on DarkWake timeout/SIGTERM, and swaps cleanly on attempt 2', async () => {
    assert.ok(UPDATE_SANITY_TIMEOUT_MS >= 30_000, `Expected UPDATE_SANITY_TIMEOUT_MS >= 30000, got ${UPDATE_SANITY_TIMEOUT_MS}`);
    assert.equal(UPDATE_SANITY_TIMEOUT_MS, 45_000);

    const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'pf-f660-upd-'));
    try {
      const appDir = stagedAppDir(tmpHome);
      mkdirSync(path.join(appDir, 'bin'), { recursive: true });
      mkdirSync(path.join(appDir, 'src'), { recursive: true });
      writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'panfluence-worker', version: '1.1.19', dependencies: {} }));
      writeFileSync(path.join(appDir, 'bin', 'panfluence-worker.mjs'), '#!/usr/bin/env node\nconsole.log("1.1.19");\n');

      const { tarGz, sha256 } = buildReleaseTarball('1.1.20');
      const sanityCalls = [];
      const logs = [];

      const res = await performSelfUpdate({
        home: tmpHome,
        currentVersion: '1.1.19',
        targetVersion: '1.1.20',
        expectedSha256: sha256,
        fetchFn: async () => new Response(tarGz, { status: 200 }),
        execFileFn: async (cmd, args, opts) => {
          sanityCalls.push({ cmd, args, timeout: opts.timeout });
          if (sanityCalls.length === 1) {
            throw makeTimeoutError('SIGTERM');
          }
          return { stdout: '1.1.20\n', stderr: '' };
        },
        log: (m) => logs.push(m),
      });

      assert.equal(res.ok, true);
      assert.equal(res.to, '1.1.20');
      assert.equal(sanityCalls.length, 2);
      assert.equal(sanityCalls[0].timeout, UPDATE_SANITY_TIMEOUT_MS);
      assert.equal(sanityCalls[1].timeout, UPDATE_SANITY_TIMEOUT_MS);
      assert.ok(logs.some((l) => /retrying once/i.test(l)));
      const swappedPkg = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8'));
      assert.equal(swappedPkg.version, '1.1.20');
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('updater smoke check does NOT retry on genuine non-timeout failure and leaves worker-app untouched', async () => {
    const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'pf-f660-upd-fail-'));
    try {
      const appDir = stagedAppDir(tmpHome);
      mkdirSync(path.join(appDir, 'bin'), { recursive: true });
      mkdirSync(path.join(appDir, 'src'), { recursive: true });
      writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'panfluence-worker', version: '1.1.19', dependencies: {} }));
      writeFileSync(path.join(appDir, 'bin', 'panfluence-worker.mjs'), '#!/usr/bin/env node\nconsole.log("1.1.19");\n');

      const { tarGz, sha256 } = buildReleaseTarball('1.1.20');
      let sanityAttempts = 0;

      await assert.rejects(
        () => performSelfUpdate({
          home: tmpHome,
          currentVersion: '1.1.19',
          targetVersion: '1.1.20',
          expectedSha256: sha256,
          fetchFn: async () => new Response(tarGz, { status: 200 }),
          execFileFn: async () => {
            sanityAttempts += 1;
            const err = new Error('SyntaxError: Unexpected token');
            err.code = 1;
            err.killed = false;
            err.signal = null;
            throw err;
          },
        }),
        /SyntaxError/,
      );

      assert.equal(sanityAttempts, 1);
      const pkg = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8'));
      assert.equal(pkg.version, '1.1.19');
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('refreshMissingAiTools preserves valid binary path when --version times out, and wake reconnect recovers immediately', async () => {
    const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'pf-f660-wake-'));
    try {
      const hostInfo = {
        machine_id: 'm_wake',
        hostname: 'Nicks-Mac',
        os_platform: 'darwin',
        arch: 'arm64',
        cpu_count: 8,
        ram_gb: 16,
        gpu_info: 'Apple M2',
        has_claude: false,
        has_codex: true,
        claude_path: null,
        codex_path: '/opt/homebrew/bin/codex',
        claude_version: '',
        codex_version: 'codex-cli 0.172.0',
        claude_auth_status: 'missing',
        worker_version: WORKER_VERSION,
      };
      const heartbeats = [];
      let wakeSent = false;
      const runner = new WorkerRunner({
        client: {
          heartbeat: async (payload) => {
            heartbeats.push(payload);
            return { ok: true };
          },
          claim: async () => {
            if (!wakeSent) {
              wakeSent = true;
              runner._wakeReconnectNeeded = true;
              return { job: null };
            }
            runner.stop('test-done');
            return { job: null };
          },
        },
        runtime: { home: tmpHome, jobsDir: path.join(tmpHome, 'jobs') },
        hostInfo,
        home: tmpHome,
        pollMs: 5,
        nowFn: () => 5_000_000,
        refreshMissingAiToolsFn: (hi, opts) => refreshMissingAiTools(hi, {
          ...opts,
          platform: 'darwin',
          execFileFn: async (cmd, args) => {
            if (cmd === 'which' && args[0] === 'claude') {
              return { stdout: '/Users/nick/.local/bin/claude\n' };
            }
            // Simulate --version timing out during DarkWake recovery
            throw makeTimeoutError('SIGTERM');
          },
        }),
        readMemoryPressureFn: async () => ({
          totalBytes: 16 * 1024 ** 3,
          availableBytes: 10 * 1024 ** 3,
          usedBytes: 6 * 1024 ** 3,
          usedRatio: 0.375,
          freeRatio: 0.625,
          source: 'vm_stat',
        }),
      });

      await runner.run();
      assert.equal(hostInfo.has_claude, true);
      assert.equal(hostInfo.claude_path, '/Users/nick/.local/bin/claude');
      assert.equal(hostInfo.claude_version, '');
      assert.equal(hostInfo.claude_auth_status, 'unknown');
      assert.ok(heartbeats.some((h) => h.has_claude === true), 'Expected wake reconnect heartbeat to report recovered has_claude=true');
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('updater smoke check fails cleanly after 2 consecutive timeouts and leaves worker-app untouched', async () => {
    const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'pf-f660-upd-2to-'));
    try {
      const appDir = stagedAppDir(tmpHome);
      mkdirSync(path.join(appDir, 'bin'), { recursive: true });
      mkdirSync(path.join(appDir, 'src'), { recursive: true });
      writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'panfluence-worker', version: '1.1.19', dependencies: {} }));
      writeFileSync(path.join(appDir, 'bin', 'panfluence-worker.mjs'), '#!/usr/bin/env node\nconsole.log("1.1.19");\n');

      const { tarGz, sha256 } = buildReleaseTarball('1.1.20');
      let sanityAttempts = 0;

      await assert.rejects(
        () => performSelfUpdate({
          home: tmpHome,
          currentVersion: '1.1.19',
          targetVersion: '1.1.20',
          expectedSha256: sha256,
          fetchFn: async () => new Response(tarGz, { status: 200 }),
          execFileFn: async () => {
            sanityAttempts += 1;
            throw makeTimeoutError('SIGTERM');
          },
        }),
        /timed out/,
      );

      assert.equal(sanityAttempts, 2);
      const pkg = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8'));
      assert.equal(pkg.version, '1.1.19');
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
