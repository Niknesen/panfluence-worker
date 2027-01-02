import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

import {
  installAutoStart,
  renderLinuxSystemdUnit,
  renderMacPlist,
  renderRunWorkerSh,
  renderWindowsLauncherCmd,
} from '../src/autostart.mjs';
import { parseArgs, usageText, WORKER_VERSION } from '../src/cli.mjs';
import { isTransientNetworkError, LocalWorkerClient, WorkerApiError } from '../src/client.mjs';
import { WorkerRunner } from '../src/runner.mjs';
import {
  AUTO_UPDATE_EXIT_CODE,
  compareSemver,
  downloadUpdateTarball,
  ensureRollbackScript,
  extractTarGzSafe,
  isNewerVersion,
  isRunningFromStagedApp,
  isVersionBlockedByRollback,
  markUpdateVerified,
  maybeRollbackFailedUpdate,
  parseSemver,
  performSelfUpdate,
  readUpdateState,
  shouldAttemptAutoUpdate,
  stagedAppDir,
  stagedAppPrevDir,
  updateRollbackScriptPath,
  validateUpdateUrl,
  writeUpdateState,
} from '../src/updater.mjs';

const execFileAsync = promisify(execFileCb);

function tmpDir(prefix = 'pf-v110-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Build a valid POSIX USTAR `.tar.gz` buffer in memory (for both clean and adversarial tests).
 */
function buildTarGz(entries) {
  const blocks = [];
  for (const entry of entries) {
    const typeflag = entry.typeflag ?? '0';
    const contentBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content || '', 'utf8');
    const header = Buffer.alloc(512, 0);
    const nameBytes = Buffer.from(entry.name, 'utf8');
    nameBytes.copy(header, 0, 0, Math.min(100, nameBytes.length));
    header.write((entry.mode ?? (typeflag === '5' ? '0000755' : '0000644')) + '\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(contentBuf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header[156] = typeflag.charCodeAt(0);
    if (entry.linkname) {
      Buffer.from(entry.linkname, 'utf8').copy(header, 157, 0, 100);
    }
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header);

    if (contentBuf.length > 0) {
      blocks.push(contentBuf);
      const pad = (512 - (contentBuf.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function makeFakeWorkerTarball(version, { reportedVersion = version, crashOnBoot = false } = {}) {
  const prefix = `panfluence-worker-${version}`;
  const binScript = crashOnBoot
    ? `#!/usr/bin/env node\nif (process.argv.includes('--version')) { process.stdout.write('${reportedVersion}\\n'); process.exit(0); }\nprocess.stderr.write('simulated crash\\n'); process.exit(1);\n`
    : `#!/usr/bin/env node\nif (process.argv.includes('--version')) { process.stdout.write('${reportedVersion}\\n'); process.exit(0); }\nprocess.stdout.write('ok-${version}\\n');\n`;
  return buildTarGz([
    { name: `${prefix}/`, typeflag: '5' },
    { name: `${prefix}/package.json`, content: JSON.stringify({ name: 'panfluence-worker', version, type: 'module' }, null, 2) },
    { name: `${prefix}/bin/`, typeflag: '5' },
    { name: `${prefix}/bin/panfluence-worker.mjs`, mode: '0000755', content: binScript },
    { name: `${prefix}/src/`, typeflag: '5' },
    { name: `${prefix}/src/cli.mjs`, content: `export const WORKER_VERSION = '${version}';\n` },
  ]);
}

function seedStagedApp(home, version, { entryScript = null } = {}) {
  const appDir = stagedAppDir(home);
  mkdirSync(path.join(appDir, 'bin'), { recursive: true });
  mkdirSync(path.join(appDir, 'src'), { recursive: true });
  writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify({ name: 'panfluence-worker', version, type: 'module' }, null, 2),
  );
  const entryPath = path.join(appDir, 'bin', 'panfluence-worker.mjs');
  writeFileSync(
    entryPath,
    entryScript || `#!/usr/bin/env node\nif (process.argv.includes('--version')) { process.stdout.write('${version}\\n'); process.exit(0); }\n`,
    { mode: 0o755 },
  );
  writeFileSync(path.join(appDir, 'src', 'cli.mjs'), `export const WORKER_VERSION = '${version}';\n`);
  return entryPath;
}

describe('v1.1.0 version & CLI opt-out', () => {
  it('bumps package.json and WORKER_VERSION to 1.1.0 and supports --no-auto-update / PANFLUENCE_AUTO_UPDATE=0', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.23');
    assert.equal(WORKER_VERSION, '1.1.23');
    assert.match(usageText(), /--no-auto-update/);

    const oDefault = parseArgs(['--token=pflw_test_1'], {});
    assert.equal(oDefault.autoUpdate, true);

    const oFlag = parseArgs(['--token=pflw_test_1', '--no-auto-update'], {});
    assert.equal(oFlag.autoUpdate, false);

    const oEnv = parseArgs(['--token=pflw_test_1'], { PANFLUENCE_AUTO_UPDATE: '0' });
    assert.equal(oEnv.autoUpdate, false);

    const oSaved = parseArgs(['--token=pflw_test_1'], {}, { config: { autoUpdate: false } });
    assert.equal(oSaved.autoUpdate, false);
  });
});

describe('v1.1.0 strict semver comparison', () => {
  it('compares valid X.Y.Z strictly and rejects invalid/prerelease/malformed versions', () => {
    assert.deepEqual(parseSemver('1.1.0'), [1, 1, 0]);
    assert.equal(compareSemver('1.1.1', '1.1.0'), 1);
    assert.equal(compareSemver('1.1.0', '1.1.0'), 0);
    assert.equal(compareSemver('1.0.10', '1.1.0'), -1);

    assert.equal(isNewerVersion('1.1.1', '1.1.0'), true);
    assert.equal(isNewerVersion('1.2.0', '1.1.99'), true);
    assert.equal(isNewerVersion('2.0.0', '1.99.99'), true);
    assert.equal(isNewerVersion('1.1.0', '1.1.0'), false);
    assert.equal(isNewerVersion('1.0.10', '1.1.0'), false);

    // Reject malformed / pre-release / injection strings
    for (const bad of ['v1.2.0', '1.2.0-rc1', '01.2.0', '1.2', '1.2.3.4', '1.2.0;rm -rf /', '', null, 123]) {
      assert.equal(isNewerVersion(bad, '1.1.0'), false, `Should reject ${String(bad)}`);
    }
  });
});

describe('v1.1.0 URL allowlist, redirect safety, and fail-closed SHA-256', () => {
  it('enforces strict Niknesen/panfluence-worker HTTPS URL allowlist', () => {
    const ok1 = validateUpdateUrl('https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1');
    assert.equal(ok1, 'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1');
    const ok2 = validateUpdateUrl('https://github.com/Niknesen/panfluence-worker/archive/refs/tags/v1.1.1.tar.gz');
    assert.equal(ok2, 'https://github.com/Niknesen/panfluence-worker/archive/refs/tags/v1.1.1.tar.gz');

    const refused = [
      'http://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1',
      'https://evil.example.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1',
      'https://github.com.evil.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1',
      'https://github.com/OtherOrg/panfluence-worker/archive/refs/tags/v1.1.1.tar.gz',
      'https://user:pass@codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1',
      'https://codeload.github.com:8443/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1',
      'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1?foo=bar',
      'https://codeload.github.com/Niknesen/panfluence-worker/../other/tar.gz',
      'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/pull/42/head',
      'https://github.com/Niknesen/panfluence-worker/archive/refs/pull/42/head.tar.gz',
      'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/0123456789abcdef0123456789abcdef01234567',
      'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/heads/main',
      'file:///etc/passwd',
    ];
    for (const bad of refused) {
      assert.throws(() => validateUpdateUrl(bad), /refused|HTTPS|Malformed|must not|traversal/i, `Should refuse ${bad}`);
    }
  });

  it('rejects redirects to non-allowlisted hosts and verifies SHA-256 fail-closed', async () => {
    const gz = makeFakeWorkerTarball('1.1.1');
    const goodSha = createHash('sha256').update(gz).digest('hex');

    // Malicious redirect off allowlist -> rejected!
    await assert.rejects(
      () => downloadUpdateTarball('https://github.com/Niknesen/panfluence-worker/archive/refs/tags/v1.1.1.tar.gz', {
        fetchFn: async () => ({
          status: 302,
          ok: false,
          headers: new Headers({ location: 'https://evil.example.com/malware.tar.gz' }),
        }),
      }),
      /refused/i,
    );

    // Safe redirect github.com -> codeload.github.com + valid SHA-256 -> succeeds!
    let hops = 0;
    const dl = await downloadUpdateTarball('https://github.com/Niknesen/panfluence-worker/archive/refs/tags/v1.1.1.tar.gz', {
      expectedSha256: goodSha.toUpperCase(),
      fetchFn: async (u) => {
        hops += 1;
        if (hops === 1) {
          return {
            status: 302,
            ok: false,
            headers: new Headers({ location: 'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1' }),
          };
        }
        assert.equal(u, 'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1');
        return {
          status: 200,
          ok: true,
          headers: new Headers({ 'content-length': String(gz.length) }),
          arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength),
        };
      },
    });
    assert.equal(dl.sha256, goodSha);

    // Mismatched SHA-256 -> fail-closed!
    await assert.rejects(
      () => downloadUpdateTarball('https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1', {
        expectedSha256: '0'.repeat(64),
        fetchFn: async () => ({
          status: 200,
          ok: true,
          headers: new Headers(),
          arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength),
        }),
      }),
      /SHA-256 mismatch/i,
    );

    // Malformed SHA-256 -> fail-closed before even fetching!
    await assert.rejects(
      () => downloadUpdateTarball('https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1', {
        expectedSha256: 'not-a-valid-sha',
        fetchFn: async () => { throw new Error('should not fetch'); },
      }),
      /64-character hex/i,
    );
  });
});

describe('v1.1.0 safe tarball extraction (path traversal & symlink rejection)', () => {
  it('rejects .., absolute paths, drive letters, backslashes, symlinks, and hardlinks', () => {
    const cases = [
      { label: 'parent traversal', entries: [{ name: 'pkg/../escape.txt', content: 'pwn' }] },
      { label: 'deep parent traversal', entries: [{ name: 'pkg/src/../../escape.txt', content: 'pwn' }] },
      { label: 'absolute path', entries: [{ name: '/etc/passwd', content: 'pwn' }] },
      { label: 'windows backslash', entries: [{ name: 'pkg\\..\\evil.txt', content: 'pwn' }] },
      { label: 'drive letter', entries: [{ name: 'C:/Windows/evil.txt', content: 'pwn' }] },
      { label: 'symlink entry', entries: [{ name: 'pkg/bin/link', typeflag: '2', linkname: '/etc/passwd' }] },
      { label: 'hardlink entry', entries: [{ name: 'pkg/bin/hlink', typeflag: '1', linkname: '/etc/passwd' }] },
    ];

    for (const c of cases) {
      const root = tmpDir('pf-tar-bad-');
      try {
        const gz = buildTarGz(c.entries);
        assert.throws(
          () => extractTarGzSafe(gz, path.join(root, 'out')),
          /refused|escapes|Unsupported/i,
          `Expected ${c.label} to be rejected`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});

describe('v1.1.0 staged sanity check, atomic swap, and automatic rollback', () => {
  it('stages, runs --version sanity check, atomically swaps worker-app -> worker-app-prev, and verifies on live heartbeat', async () => {
    const home = tmpDir('pf-swap-');
    try {
      seedStagedApp(home, '1.1.0');
      const gz = makeFakeWorkerTarball('1.1.1');
      const sha = createHash('sha256').update(gz).digest('hex');

      const res = await performSelfUpdate({
        home,
        currentVersion: '1.1.0',
        targetVersion: '1.1.1',
        expectedSha256: sha,
        activeJobCount: 0,
        fetchFn: async () => ({
          status: 200,
          ok: true,
          headers: new Headers(),
          arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength),
        }),
      });

      assert.equal(res.ok, true);
      assert.equal(res.from, '1.1.0');
      assert.equal(res.to, '1.1.1');

      const curPkg = JSON.parse(readFileSync(path.join(stagedAppDir(home), 'package.json'), 'utf8'));
      const prevPkg = JSON.parse(readFileSync(path.join(stagedAppPrevDir(home), 'package.json'), 'utf8'));
      assert.equal(curPkg.version, '1.1.1');
      assert.equal(prevPkg.version, '1.1.0');

      const state = readUpdateState({ home });
      assert.equal(state.from, '1.1.0');
      assert.equal(state.to, '1.1.1');
      assert.equal(state.verified, false);
      assert.equal(existsSync(updateRollbackScriptPath(home)), true);

      // Simulate first live heartbeat on 1.1.1 -> marks verified: true
      const verified = markUpdateVerified({ home, currentVersion: '1.1.1' });
      assert.equal(verified, true);
      assert.equal(readUpdateState({ home }).verified, true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects bad staged --version output and leaves worker-app untouched', async () => {
    const home = tmpDir('pf-badver-');
    try {
      seedStagedApp(home, '1.1.0');
      const gz = makeFakeWorkerTarball('1.1.1', { reportedVersion: '9.9.9' });

      await assert.rejects(
        () => performSelfUpdate({
          home,
          currentVersion: '1.1.0',
          targetVersion: '1.1.1',
          activeJobCount: 0,
          fetchFn: async () => ({
            status: 200,
            ok: true,
            headers: new Headers(),
            arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength),
          }),
        }),
        /sanity check failed/i,
      );

      const curPkg = JSON.parse(readFileSync(path.join(stagedAppDir(home), 'package.json'), 'utf8'));
      assert.equal(curPkg.version, '1.1.0');
      assert.equal(existsSync(stagedAppPrevDir(home)), false);
      assert.equal(readUpdateState({ home }), null);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('automatically rolls back unverified update crashing within 15s and blocks crash-looping same broken version', async () => {
    const home = tmpDir('pf-rb-');
    try {
      seedStagedApp(home, '1.1.0');
      const gz = makeFakeWorkerTarball('1.1.1', { crashOnBoot: true });
      await performSelfUpdate({
        home,
        currentVersion: '1.1.0',
        targetVersion: '1.1.1',
        fetchFn: async () => ({
          status: 200,
          ok: true,
          headers: new Headers(),
          arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength),
        }),
      });

      // Crash outside 15s window -> does NOT roll back
      const tooLate = maybeRollbackFailedUpdate({ home, exitCode: 1, elapsedMs: 20_000 });
      assert.equal(tooLate.rolledBack, false);

      // Crash within 15s while verified=false -> rolls back 1.1.1 -> 1.1.0!
      const rb = maybeRollbackFailedUpdate({ home, exitCode: 1, elapsedMs: 2_500 });
      assert.equal(rb.rolledBack, true);
      assert.equal(rb.from, '1.1.1');
      assert.equal(rb.to, '1.1.0');

      const restoredPkg = JSON.parse(readFileSync(path.join(stagedAppDir(home), 'package.json'), 'utf8'));
      assert.equal(restoredPkg.version, '1.1.0');
      assert.equal(isVersionBlockedByRollback({ home, version: '1.1.1' }), true);
      assert.equal(isVersionBlockedByRollback({ home, version: '1.1.2' }), false);

      // Refuses to re-apply the exact rolled-back version 1.1.1
      const entryPath = path.join(stagedAppDir(home), 'bin', 'panfluence-worker.mjs');
      const check111 = shouldAttemptAutoUpdate({
        home,
        entryPath,
        currentVersion: '1.1.0',
        latestVersion: '1.1.1',
        env: {},
      });
      assert.equal(check111.allowed, false);
      assert.equal(check111.reason, 'previously_rolled_back');

      // Allows newer fix release 1.1.2
      const check112 = shouldAttemptAutoUpdate({
        home,
        entryPath,
        currentVersion: '1.1.0',
        latestVersion: '1.1.2',
        env: {},
      });
      assert.equal(check112.allowed, true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('real run-worker.sh executes automatic rollback on immediate crash and respawns on exit code 75', async () => {
    if (process.platform === 'win32') return;
    const home = tmpDir('pf-sh-e2e-');
    try {
      const proofFile = path.join(home, 'boot-proof.txt');
      // 1. Test exit 75 respawn: first boot replaces itself with v2 script and exits 75; second boot writes proof and exits 0.
      const entryPath = seedStagedApp(home, '1.1.0', {
        entryScript: `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const entry = ${JSON.stringify(path.join(stagedAppDir(home), 'bin', 'panfluence-worker.mjs'))};
const proof = ${JSON.stringify(proofFile)};
writeFileSync(entry, '#!/usr/bin/env node\\nimport { appendFileSync } from "node:fs";\\nappendFileSync(' + JSON.stringify(proof) + ', "v2-booted\\\\n");\\nprocess.exit(0);\\n', { mode: 0o755 });
process.exit(${AUTO_UPDATE_EXIT_CODE});
`,
      });
      const rollbackScript = ensureRollbackScript({ home });
      const shPath = path.join(home, 'run-worker.sh');
      const cfgPath = path.join(home, 'config.json');
      writeFileSync(cfgPath, '{"token":"t"}\n');
      writeFileSync(shPath, renderRunWorkerSh({
        nodePath: process.execPath,
        entryPath,
        cfgPath,
        home,
        rollbackScript,
      }), { mode: 0o700 });
      chmodSync(shPath, 0o700);

      await execFileAsync('/bin/sh', [shPath], { timeout: 15_000 });
      assert.equal(readFileSync(proofFile, 'utf8').trim(), 'v2-booted');

      // 2. Test crash rollback inside run-worker.sh: broken v1.1.1 crashes immediately -> wrapper rolls back to v1.1.0 -> v1.1.0 boots cleanly!
      const rbProof = path.join(home, 'rb-proof.txt');
      const prevDir = stagedAppPrevDir(home);
      mkdirSync(path.join(prevDir, 'bin'), { recursive: true });
      mkdirSync(path.join(prevDir, 'src'), { recursive: true });
      writeFileSync(path.join(prevDir, 'package.json'), JSON.stringify({ name: 'panfluence-worker', version: '1.1.0' }));
      writeFileSync(
        path.join(prevDir, 'bin', 'panfluence-worker.mjs'),
        `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(rbProof)}, 'rolled-back-to-1.1.0');\nprocess.exit(0);\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        entryPath,
        '#!/usr/bin/env node\nthrow new Error("broken v1.1.1 boot");\n',
        { mode: 0o755 },
      );
      writeUpdateState({ from: '1.1.0', to: '1.1.1', at: new Date().toISOString(), verified: false }, { home });

      await execFileAsync('/bin/sh', [shPath], { timeout: 15_000 });
      assert.equal(readFileSync(rbProof, 'utf8'), 'rolled-back-to-1.1.0');
      assert.equal(readUpdateState({ home }).rolledBack, true);
      assert.equal(readUpdateState({ home }).failedVersion, '1.1.1');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('v1.1.0 WorkerRunner strict idle-only guard & opt-out', () => {
  it('NEVER interrupts an active job; pauses new claims, waits for idle, then swaps and requests exit(75)', async () => {
    const home = tmpDir('pf-runner-idle-');
    try {
      const entryPath = seedStagedApp(home, '1.1.0');
      let claimCount = 0;
      let finishJob;
      const jobStarted = new Promise((r) => { /* resolved inside executeJobFn */ });
      let markJobStarted;
      const startedP = new Promise((r) => { markJobStarted = r; });
      let jobCompleted = false;
      let updateCalledWhileActive = false;
      const updateCalls = [];
      let currentActiveAtUpdate = -1;

      const client = {
        heartbeat: async () => ({
          ok: true,
          latest_worker_version: claimCount >= 1 ? '1.1.1' : '1.1.0',
          worker_update_url: 'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1',
        }),
        claim: async () => {
          claimCount += 1;
          if (claimCount === 1) {
            return { job: { job_id: 'job_active_1', lease_token: 'lease_1' } };
          }
          return { job: null };
        },
      };

      const runner = new WorkerRunner({
        client,
        runtime: { jobsDir: path.join(home, 'jobs'), home },
        hostInfo: {
          machine_id: 'm1',
          hostname: 'mac',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 8,
          ram_gb: 16,
          worker_version: '1.1.0',
        },
        pollMs: 25,
        maxBackoffMs: 50,
        maxConcurrentJobs: 2,
        maxConcurrentRenders: 1,
        autoUpdate: true,
        entryPath,
        home,
        env: {},
        readMemoryPressureFn: async () => ({ usedRatio: 0.3 }),
        executeJobFn: async () => {
          markJobStarted();
          await new Promise((r) => { finishJob = r; });
          jobCompleted = true;
        },
        performSelfUpdateFn: async (opts) => {
          currentActiveAtUpdate = opts.activeJobCount;
          if (!jobCompleted) updateCalledWhileActive = true;
          updateCalls.push(opts);
          return { ok: true, from: '1.1.0', to: '1.1.1' };
        },
      });

      const runP = runner.run();
      await startedP;

      // Deliver update signal while job #1 is actively running!
      await runner._sendHeartbeat({ job_id: 'job_active_1', lease_token: 'lease_1' });
      const claimsAtUpdateSignal = claimCount;
      await new Promise((r) => setTimeout(r, 120));

      // Verify: update has NOT run while job #1 is active, AND zero new claim() calls happened while draining!
      assert.equal(updateCalls.length, 0, 'Must NEVER update while activeJobs.size > 0');
      assert.equal(claimCount, claimsAtUpdateSignal, 'Must pause claiming new jobs while draining for update');

      // Now finish job #1 cleanly -> runner immediately swaps & exits with updateRestartRequested=true!
      finishJob();
      await runP;

      assert.equal(jobCompleted, true);
      assert.equal(updateCalledWhileActive, false);
      assert.equal(currentActiveAtUpdate, 0);
      assert.equal(updateCalls.length, 1);
      assert.equal(updateCalls[0].targetVersion, '1.1.1');
      assert.equal(runner.updateRestartRequested, true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('respects --no-auto-update, PANFLUENCE_AUTO_UPDATE=0, --once, and dev checkout (non-staged entryPath)', () => {
    const home = tmpDir('pf-optout-');
    try {
      const stagedEntry = seedStagedApp(home, '1.1.0');
      assert.equal(isRunningFromStagedApp({ home, entryPath: stagedEntry }), true);
      assert.equal(isRunningFromStagedApp({ home, entryPath: '/tmp/dev-checkout/bin/panfluence-worker.mjs' }), false);

      assert.equal(
        shouldAttemptAutoUpdate({ enabled: false, home, entryPath: stagedEntry, currentVersion: '1.1.0', latestVersion: '1.1.1', env: {} }).allowed,
        false,
      );
      assert.equal(
        shouldAttemptAutoUpdate({ enabled: true, home, entryPath: stagedEntry, currentVersion: '1.1.0', latestVersion: '1.1.1', env: { PANFLUENCE_AUTO_UPDATE: '0' } }).allowed,
        false,
      );
      assert.equal(
        shouldAttemptAutoUpdate({ enabled: true, once: true, home, entryPath: stagedEntry, currentVersion: '1.1.0', latestVersion: '1.1.1', env: {} }).allowed,
        false,
      );
      assert.equal(
        shouldAttemptAutoUpdate({ enabled: true, dryRun: true, home, entryPath: stagedEntry, currentVersion: '1.1.0', latestVersion: '1.1.1', env: {} }).allowed,
        false,
      );
      assert.equal(
        shouldAttemptAutoUpdate({ enabled: true, home, entryPath: '/home/dev/panfluence-worker/bin/panfluence-worker.mjs', currentVersion: '1.1.0', latestVersion: '1.1.1', env: {} }).reason,
        'not_staged_app',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('cross-platform service launchers cleanly respawn on exit(75) and wire rollback helper', async () => {
    const root = tmpDir('pf-xplat-');
    try {
      const home = path.join(root, '.panfluence');
      const macSh = renderRunWorkerSh({
        nodePath: '/opt/homebrew/bin/node',
        entryPath: path.join(home, 'worker-app', 'bin', 'panfluence-worker.mjs'),
        cfgPath: path.join(home, 'config.json'),
        home,
      });
      assert.match(macSh, /"\$RC" -eq 75/);
      assert.match(macSh, /update-rollback\.mjs/);
      assert.match(macSh, /trap handle_stop TERM INT/);

      const plist = renderMacPlist({
        nodePath: '/opt/homebrew/bin/node',
        runWorkerSh: path.join(home, 'run-worker.sh'),
        cfgPath: path.join(home, 'config.json'),
      });
      assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
      assert.doesNotMatch(plist, /SuccessfulExit|NetworkState/);

      const unit = renderLinuxSystemdUnit({
        nodePath: '/usr/bin/node',
        runWorkerSh: path.join(home, 'run-worker.sh'),
        cfgPath: path.join(home, 'config.json'),
      });
      assert.match(unit, /Restart=always/);
      assert.match(unit, /StartLimitIntervalSec=0/);

      const winCmd = renderWindowsLauncherCmd({
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryPath: 'C:\\Users\\n\\.panfluence\\worker-app\\bin\\panfluence-worker.mjs',
        cfgPath: 'C:\\Users\\n\\.panfluence\\config.json',
        logFile: 'C:\\Users\\n\\.panfluence\\worker.log',
        home: 'C:\\Users\\n\\.panfluence',
      });
      assert.doesNotMatch(winCmd, /enabledelayedexpansion/i);
      assert.match(winCmd, /if "%PF_RC%"=="75" goto :quick_restart/);
      assert.match(winCmd, /--mark-start/);
      assert.match(winCmd, /--check-crash/);
      assert.match(winCmd, /goto :loop/);

      // installAutoStart writes update-rollback.mjs
      const inst = await installAutoStart({
        token: 'pflw_xplat_test',
        home,
        homedir: root,
        xdgConfigHome: path.join(root, 'xdg'),
        platform: 'linux',
        stageApp: false,
        execFileFn: async () => ({ stdout: 'active\n', stderr: '' }),
        spawnFn: () => ({ pid: 55555, unref() {} }),
      });
      assert.equal(inst.ok, true);
      assert.equal(existsSync(updateRollbackScriptPath(home)), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('v1.1.0 self-healing reconnect, request timeout, and sleep/wake periodic update checks', () => {
  it('LocalWorkerClient aborts hung requests via requestTimeoutMs and marks timeout transient', async () => {
    const client = new LocalWorkerClient({
      apiUrl: 'https://panfluence.com',
      token: 'pflw_timeout_test',
      requestTimeoutMs: 120,
      retry: { maxAttempts: 1 },
      fetchFn: (_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    });

    let caught = null;
    try {
      await client.claim();
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'Expected hung claim() to abort after requestTimeoutMs');
    assert.match(caught.message, /timed out/i);
    assert.equal(caught.code, 'ETIMEDOUT');
    assert.equal(isTransientNetworkError(caught), true);
  });

  it('auto-recovers after transient Wi-Fi drop / 502 deploy errors without exiting and flips back online', async () => {
    const home = tmpDir('pf-reconn-');
    try {
      let attempt = 0;
      let heartbeats = 0;
      let restored = false;

      const client = {
        heartbeat: async () => {
          heartbeats += 1;
          if (heartbeats <= 2) {
            throw new WorkerApiError('POST /v1/local-worker/heartbeat failed (HTTP 502): Bad Gateway', { status: 502, fatal: false });
          }
          restored = true;
          return { ok: true };
        },
        claim: async () => {
          attempt += 1;
          if (attempt === 1) {
            const netErr = new Error('fetch failed: ECONNRESET');
            netErr.code = 'ECONNRESET';
            throw netErr;
          }
          return { job: null };
        },
      };

      const logs = [];
      const runner = new WorkerRunner({
        client,
        runtime: { jobsDir: path.join(home, 'jobs'), home },
        hostInfo: {
          machine_id: 'm_reconn',
          hostname: 'mac',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 4,
          ram_gb: 16,
          worker_version: '1.1.0',
        },
        pollMs: 20,
        maxBackoffMs: 60,
        autoUpdate: false,
        home,
        readMemoryPressureFn: async () => ({ usedRatio: 0.3 }),
        log: (m) => logs.push(m),
      });

      const runP = runner.run();
      const deadline = Date.now() + 3000;
      while (!restored && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      runner.stop('SIGTERM');
      await runP;

      assert.equal(restored, true, 'Worker must recover and send live heartbeat after transient network/502 drops');
      assert.ok(logs.some((m) => /Connection restored/i.test(m)), 'Expected connection restored log');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('detects laptop sleep/wake clock jump, wakes immediately, clears update cooldown, and applies new rollout', async () => {
    const home = tmpDir('pf-wake-');
    try {
      const entryPath = seedStagedApp(home, '1.1.0');
      let fakeNow = 1_000_000;
      let advertiseNew = false;
      const updateCalls = [];

      const client = {
        heartbeat: async () => ({
          ok: true,
          latest_worker_version: advertiseNew ? '1.1.2' : '1.1.0',
          worker_update_url: 'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.2',
        }),
        claim: async () => ({ job: null }),
      };

      const logs = [];
      const runner = new WorkerRunner({
        client,
        runtime: { jobsDir: path.join(home, 'jobs'), home },
        hostInfo: {
          machine_id: 'm_wake',
          hostname: 'macbook',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 8,
          ram_gb: 16,
          worker_version: '1.1.0',
        },
        pollMs: 60_000,
        maxBackoffMs: 60_000,
        wakeWatchIntervalMs: 30,
        wakeJumpThresholdMs: 50,
        updateCheckIntervalMs: 600_000,
        nowFn: () => fakeNow,
        autoUpdate: true,
        entryPath,
        home,
        env: {},
        readMemoryPressureFn: async () => ({ usedRatio: 0.25 }),
        performSelfUpdateFn: async (opts) => {
          updateCalls.push(opts);
          return { ok: true, from: '1.1.0', to: opts.targetVersion };
        },
        log: (m) => logs.push(m),
      });

      const runP = runner.run();
      await new Promise((r) => setTimeout(r, 80));

      // Simulate laptop sleeping 2 hours while a new v1.1.2 rollout shipped!
      advertiseNew = true;
      fakeNow += 2 * 60 * 60 * 1000;

      // Runner should wake within ~100ms (NOT wait 60s pollMs!), heartbeat immediately, and apply v1.1.2!
      const t0 = Date.now();
      await runP;
      const elapsed = Date.now() - t0;

      assert.ok(elapsed < 3000, `Expected fast wake reconnect & update, took ${elapsed}ms`);
      assert.equal(updateCalls.length, 1);
      assert.equal(updateCalls[0].targetVersion, '1.1.2');
      assert.equal(runner.updateRestartRequested, true);
      assert.ok(logs.some((m) => /Detected system wake/i.test(m)));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('triggers periodic idle update re-check when updateCheckIntervalMs elapses (without sleep jump)', async () => {
    const home = tmpDir('pf-periodic-');
    try {
      const entryPath = seedStagedApp(home, '1.1.0');
      let fakeNow = 5_000_000;
      let advertiseNew = false;
      const updateCalls = [];

      const client = {
        heartbeat: async () => ({
          ok: true,
          latest_worker_version: advertiseNew ? '1.1.3' : '1.1.0',
          worker_update_url: 'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.3',
        }),
        claim: async () => ({ job: null }),
      };

      const runner = new WorkerRunner({
        client,
        runtime: { jobsDir: path.join(home, 'jobs'), home },
        hostInfo: {
          machine_id: 'm_periodic',
          hostname: 'macbook',
          os_platform: 'darwin',
          arch: 'arm64',
          cpu_count: 8,
          ram_gb: 16,
          worker_version: '1.1.0',
        },
        pollMs: 60_000,
        maxBackoffMs: 60_000,
        wakeWatchIntervalMs: 30,
        wakeJumpThresholdMs: 5000,
        updateCheckIntervalMs: 100,
        nowFn: () => fakeNow,
        autoUpdate: true,
        entryPath,
        home,
        env: {},
        readMemoryPressureFn: async () => ({ usedRatio: 0.25 }),
        performSelfUpdateFn: async (opts) => {
          updateCalls.push(opts);
          return { ok: true, from: '1.1.0', to: opts.targetVersion };
        },
      });

      const runP = runner.run();
      await new Promise((r) => setTimeout(r, 60));

      // Advance clock steadily (no sleep jump) past updateCheckIntervalMs
      advertiseNew = true;
      fakeNow += 150;
      await runP;

      assert.equal(updateCalls.length, 1);
      assert.equal(updateCalls[0].targetVersion, '1.1.3');
      assert.equal(runner.updateRestartRequested, true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('v1.1.0 R2 hardening regressions (tag pinning, body timeout, Windows ! paths, supervisor PID, idle fast-path)', () => {
  it('refuses tag version mismatch in validateUpdateUrl and aborts stalled tarball body reads', async () => {
    assert.throws(
      () => validateUpdateUrl(
        'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.2',
        { expectedVersion: '1.1.1' },
      ),
      /does not match expected target/i,
    );

    // Headers arrive immediately, body stalls forever -> must abort via timeoutMs!
    let caught = null;
    try {
      await downloadUpdateTarball(
        'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1',
        {
          expectedVersion: '1.1.1',
          timeoutMs: 120,
          fetchFn: async () => ({
            status: 200,
            ok: true,
            headers: new Headers(),
            arrayBuffer: () => new Promise(() => {}),
          }),
        },
      );
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'Expected stalled body download to time out');
    assert.match(caught.message, /timed out/i);
    assert.equal(caught.code, 'ETIMEDOUT');

    // Real ReadableStream yielding 1 chunk then stalling must throw ETIMEDOUT (NEVER resolve truncated!)
    const stalledStream = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array([1, 2, 3, 4]));
      },
    });
    let streamErr = null;
    try {
      await downloadUpdateTarball(
        'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1',
        {
          expectedVersion: '1.1.1',
          timeoutMs: 120,
          fetchFn: async () => ({
            status: 200,
            ok: true,
            headers: new Headers(),
            body: stalledStream,
          }),
        },
      );
    } catch (err) {
      streamErr = err;
    }
    assert.ok(streamErr, 'Expected stalled ReadableStream to reject with ETIMEDOUT');
    assert.equal(streamErr.code, 'ETIMEDOUT');

    // Errored ReadableStream whose reader.cancel() returns a rejected Promise must emit ZERO unhandledRejection!
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectCancelErr = null;
      try {
        await downloadUpdateTarball(
          'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1',
          {
            expectedVersion: '1.1.1',
            timeoutMs: 100,
            fetchFn: async (_u, init) => {
              let ctrlRef;
              const body = new ReadableStream({
                start(ctrl) {
                  ctrlRef = ctrl;
                  ctrl.enqueue(new Uint8Array([9, 8]));
                },
              });
              // Simulate Undici erroring the stream FIRST on abort before our listener calls reader.cancel()
              init.signal.addEventListener('abort', () => {
                try { ctrlRef.error(new Error('undici aborted stream')); } catch {}
              }, { once: true });
              return { status: 200, ok: true, headers: new Headers(), body };
            },
          },
        );
      } catch (err) {
        rejectCancelErr = err;
      }
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(rejectCancelErr, 'Expected aborted Undici-like stream to reject');
      assert.equal(rejectCancelErr.code, 'ETIMEDOUT');
      assert.equal(unhandled.length, 0, `Expected 0 unhandledRejection events, got ${unhandled.length}`);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('Windows run-worker.cmd handles paths containing ! without delayed expansion; POSIX run-worker.sh guards STOP_REQUESTED & preserves supervisor PID', () => {
    const winCmd = renderWindowsLauncherCmd({
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      entryPath: 'C:\\Users\\Alex!1\\.panfluence\\worker-app\\bin\\panfluence-worker.mjs',
      cfgPath: 'C:\\Users\\Alex!1\\.panfluence\\config.json',
      logFile: 'C:\\Users\\Alex!1\\.panfluence\\worker.log',
      home: 'C:\\Users\\Alex!1\\.panfluence',
    });
    assert.doesNotMatch(winCmd, /enabledelayedexpansion/i);
    assert.ok(winCmd.includes('Alex!1'));
    assert.match(winCmd, /if "%PF_RC%"=="75" goto :quick_restart/);
    assert.match(winCmd, /:check_rollback/);

    const sh = renderRunWorkerSh({
      nodePath: '/opt/homebrew/bin/node',
      entryPath: '/Users/alice/.panfluence/worker-app/bin/panfluence-worker.mjs',
      cfgPath: '/Users/alice/.panfluence/config.json',
      home: '/Users/alice/.panfluence',
    });
    assert.match(sh, /export PANFLUENCE_SUPERVISOR_PID="\$\$"/);
    assert.match(sh, /while \[ "\$STOP_REQUESTED" -eq 0 \]; do/);
    assert.match(sh, /\[ "\$STOP_REQUESTED" -eq 1 \] && exit 0/);
  });

  it('WorkerRunner preserves PANFLUENCE_SUPERVISOR_PID across exit(75), fails closed on non-string sha256, and applies idle heartbeat updates immediately without sleeping 60s', async () => {
    const home = tmpDir('pf-r2-runner-');
    try {
      const entryPath = seedStagedApp(home, '1.1.0');
      let hbNum = 0;
      const receivedShas = [];
      const client = {
        heartbeat: async () => {
          hbNum += 1;
          if (hbNum === 1) return { ok: true, latest_worker_version: '1.1.0' };
          return {
            ok: true,
            latest_worker_version: '1.1.1',
            worker_update_url: 'https://codeload.github.com/Niknesen/panfluence-worker/tar.gz/refs/tags/v1.1.1',
            worker_update_sha256: 12345, // non-string must NOT be silently dropped to null
          };
        },
        claim: async () => ({ job: null }),
      };

      const runner = new WorkerRunner({
        client,
        runtime: { jobsDir: path.join(home, 'jobs'), home },
        hostInfo: {
          machine_id: 'm_r2',
          hostname: 'linux',
          os_platform: 'linux',
          arch: 'x64',
          cpu_count: 4,
          ram_gb: 8,
          worker_version: '1.1.0',
        },
        pollMs: 60_000,
        maxBackoffMs: 60_000,
        autoUpdate: true,
        entryPath,
        home,
        env: { PANFLUENCE_SUPERVISOR_PID: '424242' },
        readMemoryPressureFn: async () => ({ usedRatio: 0.2 }),
        performSelfUpdateFn: async (opts) => {
          receivedShas.push(opts.expectedSha256);
          return { ok: true, from: '1.1.0', to: opts.targetVersion };
        },
      });

      const t0 = Date.now();
      await runner.run();
      const elapsed = Date.now() - t0;

      // Applied immediately after idle heartbeat #2 without sleeping 60s!
      assert.ok(elapsed < 2000, `Expected immediate idle update without 60s backoff sleep, took ${elapsed}ms`);
      assert.equal(receivedShas[0], 12345, 'Non-string sha256 must pass through for fail-closed validation');
      // Supervisor PID preserved in worker.pid across exit(75)
      assert.equal(readFileSync(path.join(home, 'worker.pid'), 'utf8').trim(), '424242');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
