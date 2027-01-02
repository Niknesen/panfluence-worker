import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { WORKER_VERSION } from '../src/cli.mjs';
import {
  MAX_SINGLE_CLIP_PROXY_MS,
  MIN_PROXY_RESERVE_PER_CLIP_MS,
  computePerClipProxyCapMs,
  computeProxyTimeoutMs,
  prepareFastSeekVideoProxies,
  resetHardwareEncoderCache,
  sortProxyCandidatesShortestFirst,
} from '../src/render.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTmpDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function hasFfmpeg() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5000 });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function makeLongGopVideo(outPath, { durationS = 2.0 } = {}) {
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=160x120:rate=30:duration=${durationS}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-g', '120', '-bf', '2',
    '-an',
    outPath,
  ], { stdio: 'ignore', timeout: 30_000 });
}

describe('v1.1.15 Stage 4 shortest-first proxy ordering and per-clip budget cap', () => {
  it('bumps package.json, WORKER_VERSION, and dist/cli.mjs --version to 1.1.15', () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '1.1.22');
    assert.equal(WORKER_VERSION, '1.1.22');
    const distCli = path.join(REPO_ROOT, 'dist', 'cli.mjs');
    if (existsSync(distCli)) {
      const out = execFileSync(process.execPath, [distCli, '--version'], { encoding: 'utf8', timeout: 10_000 }).trim();
      assert.equal(out, '1.1.22');
    }
  });

  it('sortProxyCandidatesShortestFirst puts short B-roll clips first and unknown/zero durations last deterministically', () => {
    const input = [
      { cand: { rel: 'assets/IMG_3335.mov' }, probe: { durationS: 193.9 } },
      { cand: { rel: 'assets/unknown_b.mov' }, probe: { durationS: null } },
      { cand: { rel: 'assets/walkret.mp4' }, probe: { durationS: 6.2 } },
      { cand: { rel: 'assets/zero.mp4' }, probe: { durationS: 0 } },
      { cand: { rel: 'assets/walkaway.mp4' }, probe: { durationS: 4.1 } },
      { cand: { rel: 'assets/same_b.mp4' }, probe: { durationS: 6.2 } },
      { cand: { rel: 'assets/unknown_a.mov' }, probe: { durationS: Number.NaN } },
    ];
    const snapshot = input.map((x) => x.cand.rel);
    const sorted = sortProxyCandidatesShortestFirst(input);

    // Non-mutating
    assert.deepEqual(input.map((x) => x.cand.rel), snapshot);

    // Shortest known durations first, alphabetical tie-break, unknown/zero last
    assert.deepEqual(
      sorted.map((x) => x.cand.rel),
      [
        'assets/walkaway.mp4',
        'assets/same_b.mp4',
        'assets/walkret.mp4',
        'assets/IMG_3335.mov',
        'assets/unknown_a.mov',
        'assets/unknown_b.mov',
        'assets/zero.mp4',
      ],
    );
  });

  it('computePerClipProxyCapMs prevents a 193.9s clip from starving queued clips while giving the last clip full headroom', () => {
    assert.equal(MAX_SINGLE_CLIP_PROXY_MS, 240_000);
    assert.equal(MIN_PROXY_RESERVE_PER_CLIP_MS, 30_000);

    const hw194 = computeProxyTimeoutMs(193.9, { hardware: true }); // 174_510ms
    const sw194 = computeProxyTimeoutMs(193.9);                     // 290_850ms

    // 1. Two long clips sharing 480s total budget: clip 1 capped at <=240s combined (HW <=108s so SW fallback still runs)
    const capMulti = computePerClipProxyCapMs({
      remainingBudgetMs: 480_000,
      remainingClipsCount: 2,
      clipHwTimeoutMs: hw194,
      clipSwTimeoutMs: sw194,
      usesHwPath: true,
    });
    assert.equal(capMulti.combinedCapMs, 240_000);
    assert.equal(capMulti.hwCapMs, 108_000);
    assert.ok(capMulti.combinedCapMs - capMulti.hwCapMs >= 132_000, 'SW fallback keeps >=132s after HW cap');
    assert.ok(480_000 - capMulti.combinedCapMs >= 240_000, 'remaining clip keeps >=240s untouched');

    // 2. Tight budget (4000ms) across 3 clips: clip 1 reserves 50% (2000ms) for the other 2 clips
    const capTight = computePerClipProxyCapMs({
      remainingBudgetMs: 4_000,
      remainingClipsCount: 3,
      clipHwTimeoutMs: 10_000,
      clipSwTimeoutMs: 10_000,
      usesHwPath: true,
    });
    assert.equal(capTight.reservedForOthersMs, 2_000);
    assert.equal(capTight.combinedCapMs, 2_000);
    assert.equal(capTight.hwCapMs, 1_000);

    // 3. Last/only clip (remainingClipsCount=1): keeps full remaining budget (no artificial starvation)
    const capLast = computePerClipProxyCapMs({
      remainingBudgetMs: 472_000,
      remainingClipsCount: 1,
      clipHwTimeoutMs: hw194,
      clipSwTimeoutMs: sw194,
      usesHwPath: true,
    });
    assert.equal(capLast.reservedForOthersMs, 0);
    assert.equal(capLast.combinedCapMs, 472_000);
    assert.equal(capLast.hwCapMs, hw194);
    assert.equal(capLast.swCapMs, sw194);
  });

  it('prepareFastSeekVideoProxies proxies short B-roll clips FIRST even when a long raw take sorts alphabetically first and times out', async (t) => {
    if (!hasFfmpeg()) {
      t.skip('ffmpeg/ffprobe not installed');
      return;
    }
    const tmp = makeTmpDir('pf-v1115-order-');
    try {
      resetHardwareEncoderCache();
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const outDir = path.join(tmp, 'out');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      // IMG_3335.mov sorts alphabetically BEFORE walkaway.mp4 and walkret.mp4, just like canary c1217d31
      const longClip = path.join(assetsDir, 'IMG_3335.mov');
      const shortA = path.join(assetsDir, 'walkaway.mp4');
      const shortB = path.join(assetsDir, 'walkret.mp4');
      makeLongGopVideo(longClip, { durationS: 4.0 });
      makeLongGopVideo(shortA, { durationS: 1.0 });
      makeLongGopVideo(shortB, { durationS: 2.0 });

      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(
        htmlPath,
        '<!doctype html><html><body><video src="assets/IMG_3335.mov"></video><video src="assets/walkaway.mp4"></video><video src="assets/walkret.mp4"></video></body></html>',
        'utf8',
      );

      const orderLog = path.join(tmp, 'order.log');
      const fakeFfmpeg = path.join(tmp, 'fake-ffmpeg.mjs');
      writeFileSync(fakeFfmpeg, `#!/usr/bin/env node
import { appendFileSync, copyFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const iIdx = args.indexOf('-i');
const inPath = iIdx >= 0 ? (args[iIdx + 1] || '') : '';
const inFile = inPath ? path.basename(inPath) : '';
const outPath = args[args.length - 1] || '';
if (inFile) appendFileSync(${JSON.stringify(orderLog)}, inFile + '\\n');
if (inFile === 'IMG_3335.mov') {
  // Simulate slow 193.9s raw take hanging past timeout
  setTimeout(() => process.exit(0), 60_000);
} else if (inPath && outPath) {
  copyFileSync(inPath, outPath);
  process.exit(0);
} else {
  process.exit(1);
}
`, { mode: 0o755 });

      const prep = await prepareFastSeekVideoProxies({
        workDir,
        htmlPath,
        outDir,
        ffmpegPath: fakeFfmpeg,
        ffprobePath: 'ffprobe',
        videoEncoder: 'libx264',
        concurrency: 1,
        proxyTimeoutMs: 1_500,
        maxTotalProxyMs: 15_000,
      });

      const order = readFileSync(orderLog, 'utf8').trim().split('\n').filter(Boolean);
      assert.deepEqual(
        order,
        ['walkaway.mp4', 'walkret.mp4', 'IMG_3335.mov'],
        'short B-roll clips must proxy in shortest-duration-first order before the long raw take',
      );
      assert.equal(prep.transcodedCount, 2, 'both short B-roll clips must succeed despite long take timeout');
      assert.ok(prep.proxyMap.has(realpathSync(shortA)), 'walkaway.mp4 must have a fast-seek proxy');
      assert.ok(prep.proxyMap.has(realpathSync(shortB)), 'walkret.mp4 must have a fast-seek proxy');
      assert.ok(!prep.proxyMap.has(realpathSync(longClip)), 'hung long clip timed out cleanly');

      if (prep.proxyDir) rmSync(prep.proxyDir, { recursive: true, force: true });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prepareFastSeekVideoProxies caps a hanging first clip so the remaining queued clip still proxies inside budget', async (t) => {
    if (!hasFfmpeg()) {
      t.skip('ffmpeg/ffprobe not installed');
      return;
    }
    const tmp = makeTmpDir('pf-v1115-cap-');
    try {
      resetHardwareEncoderCache();
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const outDir = path.join(tmp, 'out');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const firstClip = path.join(assetsDir, 'clip_a.mp4');
      const secondClip = path.join(assetsDir, 'clip_b.mp4');
      makeLongGopVideo(firstClip, { durationS: 1.0 });
      makeLongGopVideo(secondClip, { durationS: 1.5 });

      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(
        htmlPath,
        '<!doctype html><html><body><video src="assets/clip_a.mp4"></video><video src="assets/clip_b.mp4"></video></body></html>',
        'utf8',
      );

      const fakeFfmpeg = path.join(tmp, 'fake-ffmpeg-cap.mjs');
      writeFileSync(fakeFfmpeg, `#!/usr/bin/env node
import { copyFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const iIdx = args.indexOf('-i');
const inPath = iIdx >= 0 ? (args[iIdx + 1] || '') : '';
const inFile = inPath ? path.basename(inPath) : '';
const outPath = args[args.length - 1] || '';
if (inFile === 'clip_a.mp4') {
  // Hang clip_a past any per-clip timeout — per-clip budget cap must cut it off at <=50% of maxTotalProxyMs!
  setTimeout(() => process.exit(0), 60_000);
} else if (inPath && outPath) {
  copyFileSync(inPath, outPath);
  process.exit(0);
} else {
  process.exit(1);
}
`, { mode: 0o755 });

      const prep = await prepareFastSeekVideoProxies({
        workDir,
        htmlPath,
        outDir,
        ffmpegPath: fakeFfmpeg,
        ffprobePath: 'ffprobe',
        videoEncoder: 'libx264',
        concurrency: 1,
        proxyTimeoutMs: 120_000, // huge per-clip timeout; total budget reserve MUST cap clip_a at <=50%
        maxTotalProxyMs: 5_000,
      });

      assert.equal(prep.transcodedCount, 1, 'clip_b must still proxy cleanly after clip_a hits its per-clip budget cap');
      assert.ok(prep.proxyMap.has(realpathSync(secondClip)), 'clip_b must be present in proxyMap');
      assert.ok(!prep.proxyMap.has(realpathSync(firstClip)), 'hung clip_a must be skipped');

      if (prep.proxyDir) rmSync(prep.proxyDir, { recursive: true, force: true });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
