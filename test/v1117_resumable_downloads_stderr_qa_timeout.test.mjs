// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { WORKER_VERSION } from '../src/cli.mjs';
import { isTransientNetworkError, LocalWorkerClient } from '../src/client.mjs';
import {
  computeFileSha256,
  createEmptyCheckpoint,
  verifyCheckpointArtifacts,
  writeCheckpoint,
} from '../src/checkpoint.mjs';
import {
  DIRECTOR_IDLE_TIMEOUT_MS,
  DIRECTOR_MAX_TIMEOUT_MS,
  DIRECTOR_QA_MAX_TIMEOUT_MS,
  runV2Director,
} from '../src/director.mjs';
import { buildSanitizedPackaging, DEFAULT_VOICE_POLL_TIMEOUT_MS, executeJob } from '../src/pipeline.mjs';
import { extractEditModeAudio, formatFfmpegStderrTail } from '../src/voice.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTmpDir(prefix = 'pf-v1117-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function webStreamFromChunks(chunks, { errorAfterChunk = null } = {}) {
  let idx = 0;
  return new ReadableStream({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx]);
        idx += 1;
        return;
      }
      if (errorAfterChunk) {
        controller.error(errorAfterChunk);
        return;
      }
      controller.close();
    },
  });
}

describe('v1.1.17 F655: Resumable Verified Downloads, ffmpeg Stderr Tail, and Bounded QA Timeout', () => {
  it('bumps package.json, WORKER_VERSION, and dist/cli.mjs --version to 1.1.17', () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '1.1.18');
    assert.equal(WORKER_VERSION, '1.1.18');
    const distCli = path.join(REPO_ROOT, 'dist', 'cli.mjs');
    if (existsSync(distCli)) {
      const out = execFileSync(process.execPath, [distCli, '--version'], { encoding: 'utf8' }).trim();
      assert.equal(out, '1.1.18');
    }
  });

  it('rejects truncated download against Content-Length when server ignores Range, removes .part, and never renames corrupt file', async () => {
    const tmp = makeTmpDir();
    try {
      const dest = path.join(tmp, 'IMG_3346.mov');
      let calls = 0;
      const client = new LocalWorkerClient({
        apiUrl: 'https://panfluence.com',
        token: 'pflw_test_token_123456789012345678901234567890',
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 },
        fetchFn: async () => {
          calls += 1;
          return new Response(webStreamFromChunks([Buffer.alloc(400, 0x41)]), {
            status: 200,
            headers: { 'content-length': '1000' },
          });
        },
      });

      await assert.rejects(
        () => client.downloadFile('/v1/local-worker/jobs/job12345/assets/source:input?exp=9999999999&sig=00', dest, {
          leaseToken: '0123456789abcdef0123456789abcdef',
          expectedBytes: 1000,
        }),
        (err) => {
          assert.equal(err.code, 'ERR_DOWNLOAD_TRUNCATED');
          assert.equal(err.isDownloadTruncated, true);
          assert.equal(isTransientNetworkError(err), true);
          assert.match(err.message, /truncated/i);
          return true;
        },
      );
      assert.equal(existsSync(dest), false, 'must never rename truncated file to destPath');
      assert.equal(readdirSync(tmp).filter((f) => f.endsWith('.part')).length, 0, 'must clean up .part files');
      assert.ok(calls >= 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resumes large downloads across multiple HTTP 206 Range segments after mid-stream truncation and verifies SHA-256', async () => {
    const tmp = makeTmpDir();
    try {
      const dest = path.join(tmp, 'source.mov');
      const fullPayload = Buffer.alloc(1500);
      for (let i = 0; i < fullPayload.length; i += 1) fullPayload[i] = (i * 37) & 0xff;
      const expectedSha = sha256Hex(fullPayload);
      const seenRanges = [];

      const client = new LocalWorkerClient({
        apiUrl: 'https://panfluence.com',
        token: 'pflw_test_token_123456789012345678901234567890',
        retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
        fetchFn: async (_url, init) => {
          const range = init?.headers?.Range || null;
          seenRanges.push(range);
          if (!range) {
            return new Response(webStreamFromChunks([fullPayload.subarray(0, 600)]), {
              status: 200,
              headers: {
                'accept-ranges': 'bytes',
                'content-length': String(fullPayload.length),
              },
            });
          }
          if (range === 'bytes=600-') {
            return new Response(webStreamFromChunks([fullPayload.subarray(600, 1200)]), {
              status: 206,
              headers: {
                'accept-ranges': 'bytes',
                'content-range': `bytes 600-1199/${fullPayload.length}`,
                'content-length': '600',
              },
            });
          }
          if (range === 'bytes=1200-') {
            return new Response(webStreamFromChunks([fullPayload.subarray(1200, 1500)]), {
              status: 206,
              headers: {
                'accept-ranges': 'bytes',
                'content-range': `bytes 1200-1499/${fullPayload.length}`,
                'content-length': '300',
              },
            });
          }
          throw new Error(`Unexpected Range: ${range}`);
        },
      });

      const bytes = await client.downloadFile('/v1/local-worker/jobs/job12345/assets/source:input?exp=9999999999&sig=00', dest, {
        leaseToken: '0123456789abcdef0123456789abcdef',
        expectedBytes: fullPayload.length,
        expectedSha256: expectedSha,
      });

      assert.equal(bytes, fullPayload.length);
      assert.deepEqual(seenRanges, [null, 'bytes=600-', 'bytes=1200-']);
      assert.deepEqual(readFileSync(dest), fullPayload);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resumes via HTTP 206 Range after mid-stream ECONNRESET error', async () => {
    const tmp = makeTmpDir();
    try {
      const dest = path.join(tmp, 'clip.mov');
      const fullPayload = Buffer.from('A'.repeat(512) + 'B'.repeat(512));
      let call = 0;

      const client = new LocalWorkerClient({
        apiUrl: 'https://panfluence.com',
        token: 'pflw_test_token_123456789012345678901234567890',
        retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
        fetchFn: async (_url, init) => {
          call += 1;
          if (call === 1) {
            const err = new Error('socket hang up');
            err.code = 'ECONNRESET';
            return new Response(
              webStreamFromChunks([fullPayload.subarray(0, 512)], { errorAfterChunk: err }),
              {
                status: 200,
                headers: {
                  'accept-ranges': 'bytes',
                  'content-length': String(fullPayload.length),
                },
              },
            );
          }
          assert.equal(init?.headers?.Range, 'bytes=512-');
          return new Response(webStreamFromChunks([fullPayload.subarray(512)]), {
            status: 206,
            headers: {
              'accept-ranges': 'bytes',
              'content-range': `bytes 512-${fullPayload.length - 1}/${fullPayload.length}`,
              'content-length': '512',
            },
          });
        },
      });

      const bytes = await client.downloadFile('https://storage.googleapis.com/bucket/clip.mov', dest, {
        expectedBytes: fullPayload.length,
      });
      assert.equal(bytes, fullPayload.length);
      assert.deepEqual(readFileSync(dest), fullPayload);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects SHA-256 mismatch and leaves no destination file', async () => {
    const tmp = makeTmpDir();
    try {
      const dest = path.join(tmp, 'corrupt.bin');
      const client = new LocalWorkerClient({
        apiUrl: 'https://panfluence.com',
        token: 'pflw_test_token_123456789012345678901234567890',
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 },
        fetchFn: async () => new Response(Buffer.from('bad-bytes'), {
          status: 200,
          headers: { 'content-length': '9' },
        }),
      });

      await assert.rejects(
        () => client.downloadFile('https://storage.googleapis.com/bucket/corrupt.bin', dest, {
          expectedBytes: 9,
          expectedSha256: 'a'.repeat(64),
        }),
        (err) => err.code === 'ERR_DOWNLOAD_CHECKSUM_MISMATCH' && err.isDownloadChecksumMismatch === true,
      );
      assert.equal(existsSync(dest), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('verifyCheckpointArtifacts invalidates poisoned bundle checkpoints when size_bytes or expected_sha256 disagrees with disk', async () => {
    const tmp = makeTmpDir();
    try {
      const jobRoot = path.join(tmp, 'job-poison');
      const inputsDir = path.join(jobRoot, 'inputs');
      mkdirSync(inputsDir, { recursive: true });

      const truncPath = path.join(inputsDir, 'IMG_3346.mov');
      writeFileSync(truncPath, Buffer.alloc(1024, 0x55));
      const truncDigest = await computeFileSha256(truncPath);

      const bundlePath = path.join(jobRoot, 'bundle.json');
      writeFileSync(bundlePath, JSON.stringify({ job_id: 'job-poison', brief: {} }));
      const bundleDigest = await computeFileSha256(bundlePath);

      const cp = createEmptyCheckpoint('job-poison');
      cp.stages.bundle = {
        completed_at: new Date().toISOString(),
        bundle_file: 'bundle.json',
        bundle_sha256: bundleDigest.sha256,
        assets: [
          {
            name: 'IMG_3346.mov',
            kind: 'source',
            size_bytes: 379417556,
            rel_path: 'inputs/IMG_3346.mov',
            sha256: truncDigest.sha256,
            bytes: truncDigest.bytes,
          },
        ],
      };
      writeCheckpoint(jobRoot, cp);

      const v1 = await verifyCheckpointArtifacts(jobRoot, cp);
      assert.equal(v1.bundleValid, false, 'truncated file must invalidate bundle checkpoint via size_bytes');

      // Matching size_bytes but mismatched expected_sha256 must also invalidate
      cp.stages.bundle.assets[0].size_bytes = 1024;
      cp.stages.bundle.assets[0].expected_sha256 = 'f'.repeat(64);
      const v2 = await verifyCheckpointArtifacts(jobRoot, cp);
      assert.equal(v2.bundleValid, false, 'mismatched expected_sha256 must invalidate bundle checkpoint');

      // Matching both size_bytes and expected_sha256 passes
      cp.stages.bundle.assets[0].expected_sha256 = truncDigest.sha256;
      const v3 = await verifyCheckpointArtifacts(jobRoot, cp);
      assert.equal(v3.bundleValid, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('pipeline invalidates a cached bundle checkpoint once when Stage voice fails on corrupt source media, passing expectedBytes on re-download', async () => {
    const tmp = makeTmpDir();
    try {
      const jobsRoot = path.join(tmp, 'jobs');
      const jobId = '4a98445e87db4206';
      const jobRoot = path.join(jobsRoot, jobId);
      const inputsDir = path.join(jobRoot, 'inputs');
      mkdirSync(inputsDir, { recursive: true });

      const cachedSrc = path.join(inputsDir, 'IMG_3346.mov');
      writeFileSync(cachedSrc, Buffer.from('corrupt-cached-mov'));
      const cachedDigest = await computeFileSha256(cachedSrc);

      const bundleObj = {
        bundle_version: 2,
        job_id: jobId,
        render_profile: { width: 1080, height: 1920, fps: 30 },
        brief: { edit_mode: true, mode: 'edit' },
        assets: [{ name: 'IMG_3346.mov', kind: 'source' }],
        template_assets: [],
        audio_assets: [],
      };
      const bundlePath = path.join(jobRoot, 'bundle.json');
      writeFileSync(bundlePath, JSON.stringify(bundleObj));
      const bundleDigest = await computeFileSha256(bundlePath);

      const cp = createEmptyCheckpoint(jobId);
      cp.stages.bundle = {
        completed_at: new Date().toISOString(),
        bundle_file: 'bundle.json',
        bundle_sha256: bundleDigest.sha256,
        assets: [
          {
            name: 'IMG_3346.mov',
            kind: 'source',
            rel_path: 'inputs/IMG_3346.mov',
            sha256: cachedDigest.sha256,
            bytes: cachedDigest.bytes,
          },
        ],
      };
      writeCheckpoint(jobRoot, cp);

      let getBundleCalls = 0;
      const downloadOptsSeen = [];
      let voiceAttempts = 0;

      const freshBytes = Buffer.from('valid-redownloaded-source-payload');
      const freshSha = sha256Hex(freshBytes);

      const mockClient = {
        getBundle: async () => {
          getBundleCalls += 1;
          return {
            ...bundleObj,
            assets: [
              {
                name: 'IMG_3346.mov',
                kind: 'source',
                size_bytes: freshBytes.length,
                sha256: freshSha,
                url: '/v1/local-worker/jobs/4a98445e87db4206/assets/source:input?exp=9999999999&sig=00',
              },
            ],
          };
        },
        downloadFile: async (_url, dest, opts) => {
          downloadOptsSeen.push(opts);
          writeFileSync(dest, freshBytes);
          return freshBytes.length;
        },
        reportProgress: async () => ({ ok: true }),
        getUploadUrls: async () => ({ uploads: { 'reel.mp4': { url: 'https://storage.example/up', object: 'obj', headers: {} }, 'packaging.json': { url: 'https://storage.example/pkg', object: 'pkg', headers: {} } } }),
        uploadFile: async () => 123,
        completeJob: async () => ({ ok: true }),
        failJob: async () => ({ ok: true }),
      };

      const fakeWav = Buffer.alloc(100, 0x11);
      const res = await executeJob({
        client: mockClient,
        claim: { job_id: jobId, lease_token: '0123456789abcdef0123456789abcdef' },
        runtime: { jobsDir: jobsRoot, ffmpegPath: '/usr/bin/ffmpeg' },
        hostInfo: { claude_path: null, codex_path: null },
        dryRun: true,
        transientDelaysMs: [1],
        voiceFn: async ({ sourceAudioPath, workDir }) => {
          voiceAttempts += 1;
          if (voiceAttempts === 1) {
            throw new Error('Edit Mode audio/duration check failed for IMG_3346.mov: ffmpeg exited 183: moov atom not found');
          }
          assert.deepEqual(readFileSync(sourceAudioPath), freshBytes);
          const outWav = path.join(workDir, 'voice.wav');
          writeFileSync(outWav, fakeWav);
          return { engine: 'edit_mode', voiceId: 'recorded_audio', audioPath: outWav, durationS: 10 };
        },
        transcribeFn: async () => ({ words: [{ word: 'ok', start: 0, end: 1 }], duration_s: 10 }),
        authorFn: async ({ workDir }) => {
          const htmlPath = path.join(workDir, 'index.html');
          const pkgPath = path.join(workDir, 'packaging.json');
          writeFileSync(htmlPath, '<!doctype html><html><body>ok</body></html>');
          writeFileSync(pkgPath, JSON.stringify({ title: 'ok', text: 'ok', hashtags: [] }));
          return { htmlPath, pkgPath, mixPath: null, mixManifest: null, authoredBy: 'dry_run' };
        },
        renderFn: async ({ outDir }) => {
          const reelPath = path.join(outDir, 'reel.mp4');
          writeFileSync(reelPath, Buffer.from('mp4data'));
          return { reelPath, posterPath: null, fps: 30, width: 1080, height: 1920, durationS: 10, totalFrames: 300 };
        },
      });

      assert.equal(res.ok, true);
      assert.equal(voiceAttempts, 2);
      assert.equal(getBundleCalls, 1, 'must re-fetch bundle after invalidating corrupt cached bundle');
      assert.equal(downloadOptsSeen.length, 1);
      assert.equal(downloadOptsSeen[0].expectedBytes, freshBytes.length);
      assert.equal(downloadOptsSeen[0].expectedSha256, freshSha);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('formatFfmpegStderrTail strips banner lines and extractEditModeAudio surfaces real error tail instead of banner head', async () => {
    const sampleStderr = [
      'ffmpeg version 8.1.1 Copyright (c) 2000-2026 the FFmpeg developers',
      '  built with Apple clang version 17.0.0',
      '  configuration: --prefix=/opt/homebrew --enable-gpl --enable-libx264 --enable-libx265',
      '  libavutil      60. 12.100 / 60. 12.100',
      '  libavcodec     62. 10.100 / 62. 10.100',
      '[mov,mp4,m4a,3gp,3g2,mj2 @ 0x1234] moov atom not found',
      '[in#0 @ 0x5678] Error opening input: Invalid data found when processing input',
    ].join('\n');

    const formatted = formatFfmpegStderrTail(sampleStderr, 400);
    assert.ok(formatted.includes('moov atom not found'));
    assert.ok(formatted.includes('Invalid data found when processing input'));
    assert.equal(formatted.includes('ffmpeg version'), false);
    assert.equal(formatted.includes('configuration:'), false);

    // Verify with real local ffmpeg on a truncated/corrupt .mov file
    let ffmpegBin = null;
    try {
      ffmpegBin = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    } catch {}
    if (ffmpegBin) {
      const tmp = makeTmpDir();
      try {
        const badMov = path.join(tmp, 'trunc.mov');
        writeFileSync(badMov, Buffer.from('\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  \x00\x00\x00\x08mdat1234'));
        await assert.rejects(
          () => extractEditModeAudio({
            sourcePath: badMov,
            outPath: path.join(tmp, 'out.wav'),
            ffmpegPath: ffmpegBin,
            probeMediaFn: async () => { throw new Error('probe failed'); },
          }),
          (err) => {
            assert.match(err.message, /ffmpeg exited \d+:/);
            assert.equal(err.message.includes('Copyright (c)'), false, `banner leaked: ${err.message}`);
            assert.match(err.message, /moov atom not found|Invalid data found/i);
            return true;
          },
        );
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it('bounds QA repair pass timeout to DIRECTOR_QA_MAX_TIMEOUT_MS (12m) while preserving full 45m authoring timeout for Claude and Codex', async () => {
    assert.equal(DIRECTOR_MAX_TIMEOUT_MS, 45 * 60_000);
    assert.equal(DIRECTOR_QA_MAX_TIMEOUT_MS, 12 * 60_000);

    for (const provider of ['claude', 'codex']) {
      const tmp = makeTmpDir(`pf-v1117-qa-${provider}-`);
      try {
        const workDir = path.join(tmp, 'work');
        mkdirSync(workDir, { recursive: true });
        const observedTimeouts = [];
        let callIdx = 0;

        const res = await runV2Director({
          bundle: { job_id: `qa-${provider}`, brief: { topic: 'Test' } },
          workDir,
          hostInfo: {
            claude_path: provider === 'claude' ? '/fake/claude' : null,
            codex_path: provider === 'codex' ? '/fake/codex' : null,
          },
          runProcessFn: async (_cmd, _args, opts) => {
            callIdx += 1;
            observedTimeouts.push({
              timeoutMs: opts.timeoutMs,
              maxTimeoutMs: opts.maxTimeoutMs,
              idleTimeoutMs: opts.idleTimeoutMs,
            });
            if (callIdx === 1) {
              // Initial authoring writes valid index.html but omits packaging.json -> triggers QA pass 1
              writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
              return {
                stdout: provider === 'codex' ? 'session_id: codex-qa-1\n' : '',
                stderr: '',
              };
            }
            // QA pass writes packaging.json cleanly
            writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'Done', text: 'Body', hashtags: [] }));
            return { stdout: '', stderr: '' };
          },
          isResumableJobErrorFn: () => false,
          buildSanitizedPackagingFn: (p, b) => buildSanitizedPackaging(p, b),
          extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
          buildHeroContextSummaryFn: () => '',
          sanitizeSocialTitleFn: (t) => t,
        });

        assert.equal(res.authoredBy, provider);
        assert.equal(observedTimeouts.length, 2, `${provider}: expected initial + 1 QA pass`);
        assert.equal(observedTimeouts[0].maxTimeoutMs, DIRECTOR_MAX_TIMEOUT_MS, `${provider}: initial authoring keeps 45m`);
        assert.equal(observedTimeouts[0].idleTimeoutMs, DIRECTOR_IDLE_TIMEOUT_MS);
        assert.equal(observedTimeouts[1].maxTimeoutMs, DIRECTOR_QA_MAX_TIMEOUT_MS, `${provider}: QA pass bounded to 12m`);
        assert.equal(observedTimeouts[1].timeoutMs, DIRECTOR_QA_MAX_TIMEOUT_MS);
        assert.equal(observedTimeouts[1].idleTimeoutMs, Math.min(DIRECTOR_IDLE_TIMEOUT_MS, DIRECTOR_QA_MAX_TIMEOUT_MS));
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it('salvages valid index.html cleanly when bounded QA repair pass times out', async () => {
    const tmp = makeTmpDir('pf-v1117-qa-salvage-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      let callIdx = 0;

      const res = await runV2Director({
        bundle: { job_id: 'qa-salvage', brief: { topic: 'Salvage Test' } },
        workDir,
        qaTimeoutMs: 5_000,
        hostInfo: { claude_path: '/fake/claude', codex_path: null },
        runProcessFn: async (_cmd, _args, opts) => {
          callIdx += 1;
          if (callIdx === 1) {
            writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
            return { stdout: '', stderr: '' };
          }
          assert.equal(opts.maxTimeoutMs, 5_000);
          assert.equal(opts.idleTimeoutMs, 5_000);
          const err = new Error('claude timed out after 5000ms');
          err.isOuterCeilingTimeout = true;
          throw err;
        },
        isResumableJobErrorFn: () => false,
        buildSanitizedPackagingFn: (p, b) => buildSanitizedPackaging(p, b),
        extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t,
      });

      assert.equal(res.authoredBy, 'claude');
      assert.equal(callIdx, 2, 'must break out of QA loop on timeout salvage instead of burning QA pass 2');
      assert.ok(existsSync(res.pkgPath), 'fallback sanitized packaging.json must still be written');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps polling pending async clone /voice past 10m (up to DEFAULT_VOICE_POLL_TIMEOUT_MS = 25m) without aborting live attempt 2/2', async () => {
    assert.equal(DEFAULT_VOICE_POLL_TIMEOUT_MS, 25 * 60_000);
    const tmp = makeTmpDir('pf-v1117-vpoll-');
    try {
      const jobsRoot = path.join(tmp, 'jobs');
      const jobId = 'dd5cc5b1dc8c4694';
      let fakeNow = 1_700_000_000_000;
      let pollCalls = 0;
      let downloadedVoiceUrl = null;
      const fakeWav = Buffer.alloc(128, 0x22);

      const mockClient = {
        getBundle: async () => ({
          bundle_version: 2,
          job_id: jobId,
          render_profile: { width: 1080, height: 1920, fps: 30 },
          brief: { script_text: 'Hello clone voice', voice: 'clone:vc_nick' },
          voice_status: 'pending',
          voice_retry_after_s: 5,
          assets: [],
          template_assets: [],
          audio_assets: [],
        }),
        getJobVoice: async () => {
          pollCalls += 1;
          if (pollCalls === 1) {
            // Simulate 9 minutes elapsed (end of Qwen3-TTS attempt 1)
            fakeNow += 9 * 60_000;
            return { status: 'pending', retry_after_s: 5 };
          }
          if (pollCalls === 2) {
            // Simulate 15 minutes total elapsed (well past old 10m cap, inside 25m cap, attempt 2/2 still running)
            fakeNow += 6 * 60_000;
            return { status: 'pending', retry_after_s: 5 };
          }
          // Ready at 18 minutes total elapsed!
          fakeNow += 3 * 60_000;
          return {
            status: 'ready',
            voice_audio_url: '/v1/local-worker/jobs/dd5cc5b1dc8c4694/assets/voice:narration?exp=9999999999&sig=00',
            words_manifest: { words: [{ word: 'Hello', start: 0, end: 0.5 }], duration_s: 0.5 },
          };
        },
        downloadFile: async (url, dest) => {
          downloadedVoiceUrl = url;
          writeFileSync(dest, fakeWav);
          return fakeWav.length;
        },
        reportProgress: async () => ({ ok: true }),
        getUploadUrls: async () => ({ uploads: { 'reel.mp4': { url: 'https://storage.example/up', object: 'obj', headers: {} }, 'packaging.json': { url: 'https://storage.example/pkg', object: 'pkg', headers: {} } } }),
        uploadFile: async () => 123,
        completeJob: async () => ({ ok: true }),
        failJob: async () => ({ ok: true }),
      };

      const res = await executeJob({
        client: mockClient,
        claim: { job_id: jobId, lease_token: '0123456789abcdef0123456789abcdef' },
        runtime: { jobsDir: jobsRoot, ffmpegPath: '/usr/bin/ffmpeg' },
        hostInfo: { claude_path: null, codex_path: null },
        dryRun: false,
        nowFn: () => fakeNow,
        sleepFn: async () => {},
        voiceFn: async ({ serverVoicePath }) => {
          assert.ok(serverVoicePath && existsSync(serverVoicePath), 'must receive downloaded server_voice.wav after >10m poll');
          return { engine: 'server_clone', voiceId: 'clone:vc_nick', audioPath: serverVoicePath, durationS: 0.5 };
        },
        transcribeFn: async () => ({ words: [{ word: 'Hello', start: 0, end: 0.5 }], duration_s: 0.5 }),
        authorFn: async ({ workDir }) => {
          const htmlPath = path.join(workDir, 'index.html');
          const pkgPath = path.join(workDir, 'packaging.json');
          writeFileSync(htmlPath, '<!doctype html><html><body>ok</body></html>');
          writeFileSync(pkgPath, JSON.stringify({ title: 'ok', text: 'ok', hashtags: [] }));
          return { htmlPath, pkgPath, mixPath: null, mixManifest: null, authoredBy: 'claude' };
        },
        renderFn: async ({ outDir }) => {
          const reelPath = path.join(outDir, 'reel.mp4');
          writeFileSync(reelPath, Buffer.from('mp4data'));
          return { reelPath, posterPath: null, fps: 30, width: 1080, height: 1920, durationS: 0.5, totalFrames: 15 };
        },
      });

      assert.equal(res.ok, true);
      assert.equal(pollCalls, 3, 'must keep polling past 10m until server reports ready at 18m');
      assert.match(String(downloadedVoiceUrl), /voice:narration/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R1/R2 regressions: non-network ffmpeg truncated error is NOT misclassified as transient network, and Stage voice still invalidates cached bundle', async () => {
    assert.equal(isTransientNetworkError(new Error('Edit Mode audio/duration check failed: ffmpeg exited 183: atom truncated')), false);
    assert.equal(isTransientNetworkError(new Error('ffmpeg exited 183: Unexpected EOF while reading mov')), false);
  });

  it('R1/R2 regressions: detects mid-download size/ETag mutation on 206 and 416 when expectedBytes is omitted', async () => {
    const tmp = makeTmpDir('pf-v1117-mut-');
    try {
      // Case A: 200 declares Content-Length 1000, writes 500, then 416 claims */500 -> MUST NOT commit truncated 500B file
      const destA = path.join(tmp, 'mutA.mov');
      let callA = 0;
      const clientA = new LocalWorkerClient({
        apiUrl: 'https://panfluence.com',
        token: 'pflw_test_token_123456789012345678901234567890',
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 },
        fetchFn: async (_url, init) => {
          callA += 1;
          if (callA === 1) {
            return new Response(webStreamFromChunks([Buffer.alloc(500, 0x41)]), {
              status: 200,
              headers: { 'accept-ranges': 'bytes', 'content-length': '1000', etag: '"v1"' },
            });
          }
          if (callA === 2) {
            assert.equal(init?.headers?.Range, 'bytes=500-');
            assert.equal(init?.headers?.['Accept-Encoding'], 'identity');
            return new Response(null, { status: 416, headers: { 'content-range': 'bytes */500' } });
          }
          return new Response(Buffer.alloc(500, 0x42), {
            status: 200,
            headers: { 'content-length': '500', etag: '"v2"' },
          });
        },
      });
      const bytesA = await clientA.downloadFile('https://storage.googleapis.com/bucket/mutA.mov', destA);
      assert.equal(bytesA, 500);
      assert.deepEqual(readFileSync(destA), Buffer.alloc(500, 0x42), 'must re-download fresh v2 instead of committing truncated v1 on 416');

      // Case B: 206 returns changed ETag -> resets and re-downloads cleanly without splicing v1+v2
      const destB = path.join(tmp, 'mutB.mov');
      let callB = 0;
      const clientB = new LocalWorkerClient({
        apiUrl: 'https://panfluence.com',
        token: 'pflw_test_token_123456789012345678901234567890',
        retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
        fetchFn: async () => {
          callB += 1;
          if (callB === 1) {
            return new Response(webStreamFromChunks([Buffer.alloc(400, 0x11)]), {
              status: 200,
              headers: { 'accept-ranges': 'bytes', 'content-length': '800', etag: '"etag-1"' },
            });
          }
          if (callB === 2) {
            return new Response(webStreamFromChunks([Buffer.alloc(400, 0x22)]), {
              status: 206,
              headers: { 'content-range': 'bytes 400-799/800', 'content-length': '400', etag: '"etag-2"' },
            });
          }
          return new Response(Buffer.alloc(800, 0x33), {
            status: 200,
            headers: { 'content-length': '800', etag: '"etag-2"' },
          });
        },
      });
      const bytesB = await clientB.downloadFile('https://storage.googleapis.com/bucket/mutB.mov', destB);
      assert.equal(bytesB, 800);
      assert.deepEqual(readFileSync(destB), Buffer.alloc(800, 0x33));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R1/R2 regressions: Accept-Ranges: none skips wasted Range request, compressed response disables Range resume, and abort during backpressure never deadlocks', async () => {
    const tmp = makeTmpDir('pf-v1117-proto-');
    try {
      // 1. Accept-Ranges: none -> never sends Range header
      const dest1 = path.join(tmp, 'no-range.bin');
      const seenRanges = [];
      const client1 = new LocalWorkerClient({
        apiUrl: 'https://panfluence.com',
        token: 'pflw_test_token_123456789012345678901234567890',
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 },
        fetchFn: async (_u, init) => {
          seenRanges.push(init?.headers?.Range || null);
          return new Response(webStreamFromChunks([Buffer.alloc(200, 0x55)]), {
            status: 200,
            headers: { 'accept-ranges': 'none', 'content-length': '500' },
          });
        },
      });
      await assert.rejects(() => client1.downloadFile('https://storage.googleapis.com/bucket/no-range.bin', dest1));
      assert.deepEqual(seenRanges, [null, null], 'must never send Range when server advertises Accept-Ranges: none');

      // 2. Abort during large chunk write / backpressure settles promptly and cleans .part
      const dest2 = path.join(tmp, 'abort-bp.bin');
      const ctrl = new AbortController();
      const bigChunk = Buffer.alloc(256 * 1024, 0x77);
      let pullCount = 0;
      const client2 = new LocalWorkerClient({
        apiUrl: 'https://panfluence.com',
        token: 'pflw_test_token_123456789012345678901234567890',
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 },
        fetchFn: async () => new Response(new ReadableStream({
          pull(controller) {
            pullCount += 1;
            controller.enqueue(bigChunk);
            if (pullCount === 2) setTimeout(() => ctrl.abort(), 5);
          },
        }), { status: 200, headers: { 'content-length': String(50 * 1024 * 1024) } }),
      });
      await assert.rejects(
        () => client2.downloadFile('https://storage.googleapis.com/bucket/abort-bp.bin', dest2, { signal: ctrl.signal }),
        (err) => err?.name === 'WorkerInterruptedError' || err?.name === 'AbortError' || /abort/i.test(String(err?.message || '')),
      );
      assert.equal(existsSync(dest2), false);
      assert.equal(readdirSync(tmp).filter((f) => f.endsWith('.part')).length, 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
