import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { WORKER_VERSION } from '../src/cli.mjs';
import {
  computeUploadTimeoutMs,
  DEFAULT_UPLOAD_STALL_TIMEOUT_MS,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  isTransientNetworkError,
  LocalWorkerClient,
  MAX_UPLOAD_TIMEOUT_MS,
  WorkerApiError,
} from '../src/client.mjs';
import { executeJob, shouldRetryStage5UploadError } from '../src/pipeline.mjs';
import { WorkerJobAbortedError } from '../src/platform.mjs';
import {
  buildFastSeekProxyArgs,
  buildH264EncoderArgs,
  buildMjpegEncodeArgs,
  computeProxyTimeoutMs,
  dedupeProxyVideoCandidates,
  DEFAULT_HW_PROBE_TIMEOUT_MS,
  DEFAULT_PROXY_TIMEOUT_MS,
  extractReferencedVideos,
  getCachedHardwareEncoderConfig,
  MAX_PROXY_TIMEOUT_MS,
  prepareFastSeekVideoProxies,
  probeHardwareVideoEncoder,
  resetHardwareEncoderCache,
} from '../src/render.mjs';

function makeTmpDir(prefix = 'pf-v115-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestVideo(outPath, { width = 320, height = 180, durationS = 1.0, fps = 30 } = {}) {
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=${fps}:d=${durationS}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-g', '120', '-bf', '2',
    '-an', outPath,
  ], { stdio: 'pipe' });
}

describe('F628 v1.1.5: Bounded GCS Upload Timeout + Dynamic Long-4K Proxy Budget + VideoToolbox RateControl Probe', () => {
  it('bumps package.json and WORKER_VERSION to 1.1.5', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.15');
    assert.equal(WORKER_VERSION, '1.1.15');
  });

  it('computeUploadTimeoutMs scales gently with file size within [120s, 600s]', () => {
    assert.equal(DEFAULT_UPLOAD_TIMEOUT_MS, 120_000);
    assert.equal(DEFAULT_UPLOAD_STALL_TIMEOUT_MS, 45_000);
    assert.equal(MAX_UPLOAD_TIMEOUT_MS, 600_000);
    assert.equal(computeUploadTimeoutMs(5 * 1024 * 1024), 120_000);
    assert.equal(computeUploadTimeoutMs(20 * 1024 * 1024), 120_000);
    assert.equal(computeUploadTimeoutMs(64 * 1024 * 1024), 256_000);
    assert.equal(computeUploadTimeoutMs(500 * 1024 * 1024), 600_000);
  });

  it('client.uploadFile aborts hung real TCP PUT socket on bounded timeout and retries cleanly', async () => {
    const tmp = makeTmpDir('pf-v115-up-hang-');
    const openSockets = new Set();
    let putAttempts = 0;
    let firstAbortedOnServer = false;

    const server = http.createServer((req, res) => {
      if (req.method === 'PUT' && req.url === '/gcs/reel.mp4') {
        putAttempts += 1;
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        if (putAttempts === 1) {
          // Simulate dropped GCS packet: read body and NEVER respond!
          req.on('close', () => {
            if (!res.writableEnded) firstAbortedOnServer = true;
          });
          return;
        }
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('ok');
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on('connection', (sock) => {
      openSockets.add(sock);
      sock.on('close', () => openSockets.delete(sock));
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const reelPath = path.join(tmp, 'reel.mp4');
      writeFileSync(reelPath, Buffer.alloc(64 * 1024, 0x42));

      const client = new LocalWorkerClient({
        apiUrl: `http://127.0.0.1:${port}`,
        token: 'pflw_test_upload_timeout_123456',
        retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 50 },
      });

      const t0 = Date.now();
      const uploadedBytes = await client.uploadFile(
        `http://127.0.0.1:${port}/gcs/reel.mp4`,
        reelPath,
        'video/mp4',
        {},
        { timeoutMs: 250, stallTimeoutMs: 150 },
      );
      const elapsed = Date.now() - t0;

      assert.equal(uploadedBytes, 64 * 1024);
      assert.equal(putAttempts, 2, 'hung first PUT must abort on timeout and succeed on attempt 2');
      assert.ok(elapsed < 4_000, `bounded timeout retry must complete quickly (took ${elapsed}ms)`);
      // Give TCP FIN a moment to land on server
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(firstAbortedOnServer, true, 'hung TCP socket must be closed cleanly on timeout');
    } finally {
      for (const s of openSockets) { try { s.destroy(); } catch {} }
      await new Promise((resolve) => server.close(resolve));
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('client.uploadFile throws transient ETIMEDOUT on stall and still honors parent job abort immediately', async () => {
    const tmp = makeTmpDir('pf-v115-up-stall-');
    try {
      const filePath = path.join(tmp, 'reel.mp4');
      writeFileSync(filePath, Buffer.from('mock-mp4-data'));

      let seenSignals = [];
      const client = new LocalWorkerClient({
        apiUrl: 'https://api.example.invalid',
        token: 'pflw_test_stall_123456',
        retry: { maxAttempts: 1, baseDelayMs: 5 },
        fetchFn: (_url, init) => new Promise((_resolve, reject) => {
          seenSignals.push(init.signal);
          init.signal.addEventListener('abort', () => {
            const e = new Error('The operation was aborted');
            e.name = 'AbortError';
            reject(e);
          }, { once: true });
        }),
      });

      // 1. Stall timeout fires -> throws ETIMEDOUT (transient, retryable)
      let caught = null;
      try {
        await client.uploadFile('https://storage.example.invalid/put', filePath, 'video/mp4', {}, {
          timeoutMs: 1_000,
          stallTimeoutMs: 80,
          maxAttempts: 1,
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, 'must reject when upload stalls');
      assert.equal(caught.code, 'ETIMEDOUT');
      assert.equal(caught.isUploadTimeout, true);
      assert.equal(isTransientNetworkError(caught), true);
      assert.equal(seenSignals[0].aborted, true);

      // 2. Parent job abort takes precedence over timeout and is NOT retryable
      const jobCtrl = new AbortController();
      setTimeout(() => jobCtrl.abort(new WorkerJobAbortedError('cancel')), 30);
      await assert.rejects(
        () => client.uploadFile('https://storage.example.invalid/put', filePath, 'video/mp4', {}, {
          signal: jobCtrl.signal,
          timeoutMs: 5_000,
          stallTimeoutMs: 5_000,
          maxAttempts: 3,
        }),
        (err) => err instanceof WorkerJobAbortedError && err.action === 'cancel',
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Stage 5 executeJob retries via FRESH POST /upload-url when GCS PUT hangs/times out, never deadlocking', async () => {
    const tmp = makeTmpDir('pf-v115-stage5-');
    const openSockets = new Set();
    let uploadUrlCalls = 0;
    const putUrlsHit = [];

    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      let body = '';
      req.on('data', (d) => { body += d.toString(); });
      if (req.method === 'PUT' && url.pathname.startsWith('/put/')) {
        putUrlsHit.push(url.pathname + url.search);
        if (url.searchParams.get('gen') === '1') {
          // Hang forever on gen=1 signed URL!
          return;
        }
        req.on('end', () => {
          res.writeHead(200);
          res.end();
        });
        return;
      }
      req.on('end', () => {
        const port = server.address().port;
        if (req.method === 'GET' && url.pathname === '/v1/local-worker/jobs/job_s5_hang/bundle') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            job_id: 'job_s5_hang',
            lease_token: 'lease_s5',
            brief: { topic: 'Stage 5 upload retry test' },
            assets: [],
          }));
          return;
        }
        if (req.method === 'POST' && url.pathname.endsWith('/progress')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/v1/local-worker/jobs/job_s5_hang/upload-url') {
          uploadUrlCalls += 1;
          const gen = uploadUrlCalls;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            job_id: 'job_s5_hang',
            lease_token: 'lease_s5',
            uploads: {
              'reel.mp4': {
                url: `http://127.0.0.1:${port}/put/reel.mp4?gen=${gen}`,
                content_type: 'video/mp4',
                headers: {},
              },
              'packaging.json': {
                url: `http://127.0.0.1:${port}/put/packaging.json?gen=${gen}`,
                content_type: 'application/json',
                headers: {},
              },
            },
          }));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/v1/local-worker/jobs/job_s5_hang/complete') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, status: 'needs_review', job_id: 'job_s5_hang' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    server.on('connection', (sock) => {
      openSockets.add(sock);
      sock.on('close', () => openSockets.delete(sock));
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const client = new LocalWorkerClient({
        apiUrl: `http://127.0.0.1:${port}`,
        token: 'pflw_s5_retry_test_123456',
        uploadTimeoutMs: 220,
        uploadStallTimeoutMs: 120,
        retry: { maxAttempts: 4, baseDelayMs: 10, maxDelayMs: 30 },
      });

      const logs = [];
      const done = await executeJob({
        client,
        claim: { job_id: 'job_s5_hang', lease_token: 'lease_s5' },
        runtime: { jobsDir: path.join(tmp, 'jobs') },
        dryRun: true,
        log: (m) => logs.push(m),
        voiceFn: async () => ({ audioPath: null, engine: 'none', voiceId: '' }),
        authorFn: async ({ workDir }) => {
          mkdirSync(workDir, { recursive: true });
          const htmlPath = path.join(workDir, 'index.html');
          const pkgPath = path.join(workDir, 'packaging.json');
          writeFileSync(htmlPath, '<!doctype html><html><body>OK</body></html>');
          writeFileSync(pkgPath, JSON.stringify({ title: 'OK' }));
          return { htmlPath, pkgPath, authoredBy: 'dry-run' };
        },
        renderFn: async ({ outDir }) => {
          mkdirSync(outDir, { recursive: true });
          const reelPath = path.join(outDir, 'reel.mp4');
          writeFileSync(reelPath, Buffer.alloc(32 * 1024, 0x55));
          return { reelPath, posterPath: null };
        },
      });

      assert.equal(done.status, 'needs_review');
      assert.equal(uploadUrlCalls, 2, 'Stage 5 must request a FRESH POST /upload-url after upload timeout');
      assert.ok(putUrlsHit.includes('/put/reel.mp4?gen=1'), 'attempt 1 hit gen=1 and timed out');
      assert.ok(putUrlsHit.includes('/put/reel.mp4?gen=2'), 'attempt 2 used fresh signed URL gen=2');
      assert.ok(putUrlsHit.includes('/put/packaging.json?gen=2'));
      assert.ok(logs.some((l) => /requesting fresh signed upload URLs/i.test(l)));

      // Verify shouldRetryStage5UploadError policy
      assert.equal(shouldRetryStage5UploadError(new WorkerApiError('precond', { status: 412, storage: true })), true);
      assert.equal(shouldRetryStage5UploadError(new WorkerApiError('expired', { status: 403, storage: true })), true);
      assert.equal(shouldRetryStage5UploadError(new WorkerApiError('missing', { status: 404, storage: true })), false);
      assert.equal(shouldRetryStage5UploadError(new WorkerApiError('cancelled', { status: 404, storage: false })), false);
      assert.equal(shouldRetryStage5UploadError(new WorkerApiError('lease', { status: 409, storage: false })), false);
      assert.equal(shouldRetryStage5UploadError(new WorkerJobAbortedError('cancel')), false);
    } finally {
      for (const s of openSockets) { try { s.destroy(); } catch {} }
      await new Promise((resolve) => server.close(resolve));
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('computeProxyTimeoutMs scales dynamically with source duration (30s -> 120s, 111.6s -> 167.4s, 300s -> 420s cap)', () => {
    assert.equal(DEFAULT_PROXY_TIMEOUT_MS, 120_000);
    assert.equal(MAX_PROXY_TIMEOUT_MS, 420_000);
    assert.equal(computeProxyTimeoutMs(0), 120_000);
    assert.equal(computeProxyTimeoutMs(null), 120_000);
    assert.equal(computeProxyTimeoutMs(30), 120_000);
    assert.equal(computeProxyTimeoutMs(60), 120_000);
    assert.equal(computeProxyTimeoutMs(100), 150_000);
    assert.equal(computeProxyTimeoutMs(111.6), 167_400);
    assert.equal(computeProxyTimeoutMs(300), 420_000);
    assert.equal(computeProxyTimeoutMs(600), 420_000);
  });

  it('extractReferencedVideos & dedupeProxyVideoCandidates never transcode BOTH IMG_3345.mov and IMG_3345_proxy.mp4', async () => {
    const tmp = makeTmpDir('pf-v115-proxy-dedupe-');
    try {
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const outDir = path.join(tmp, 'out');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const rawMov = path.join(assetsDir, 'IMG_3345.mov');
      const proxyMp4 = path.join(assetsDir, 'IMG_3345_proxy.mp4');
      makeTestVideo(rawMov, { durationS: 1.0 });
      makeTestVideo(proxyMp4, { durationS: 1.0 });

      // Case 1: index.html ONLY plays IMG_3345_proxy.mp4, while a sidecar script & HTML/JS comments mention IMG_3345.mov
      writeFileSync(path.join(workDir, 'make_proxy.mjs'), 'const src = "assets/IMG_3345.mov";', 'utf8');
      writeFileSync(path.join(workDir, 'director_notes.json'), JSON.stringify({ original: 'assets/IMG_3345.mov' }), 'utf8');
      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(
        htmlPath,
        `<!doctype html><html><body>
          <!-- transcoded from assets/IMG_3345.mov -->
          <video id="bg" src="assets/IMG_3345_proxy.mp4"></video>
          <script>
            // original raw 4K: assets/IMG_3345.mov
            /* fallback note: "assets/IMG_3345.mov" */
            const active = "assets/IMG_3345_proxy.mp4";
          </script>
        </body></html>`,
        'utf8',
      );

      const refs1 = extractReferencedVideos(workDir, { htmlPath });
      assert.equal(refs1.mode, 'referenced');
      assert.equal(refs1.refs.has('assets/IMG_3345_proxy.mp4'), true);
      assert.equal(refs1.refs.has('assets/IMG_3345.mov'), false, 'must ignore comments and unreferenced sidecar scripts');

      // Case 2: Even if index.html has a <source> fallback referencing BOTH IMG_3345_proxy.mp4 AND IMG_3345.mov,
      // prepareFastSeekVideoProxies MUST NOT transcode both in parallel — only the proxy sibling!
      writeFileSync(
        htmlPath,
        `<!doctype html><html><body>
          <video id="bg">
            <source src="assets/IMG_3345_proxy.mp4" type="video/mp4">
            <source src="assets/IMG_3345.mov" type="video/quicktime">
          </video>
        </body></html>`,
        'utf8',
      );
      const deduped = dedupeProxyVideoCandidates([
        { rel: 'assets/IMG_3345.mov', real: rawMov, ext: '.mov' },
        { rel: 'assets/IMG_3345_proxy.mp4', real: proxyMp4, ext: '.mp4' },
      ]);
      assert.deepEqual(deduped.map((c) => c.rel), ['assets/IMG_3345_proxy.mp4']);

      const prep = await prepareFastSeekVideoProxies({
        workDir,
        htmlPath,
        outDir,
        ffmpegPath: 'ffmpeg',
        videoEncoder: 'libx264',
      });
      // v1.1.7: dedupe keeps only IMG_3345_proxy.mp4 (never transcoding raw IMG_3345.mov alongside it),
      // AND probes GOP/B-frames so a legacy long-GOP *_proxy.mp4 is fast-seek transcoded (1 transcode, never 2)
      assert.equal(prep.transcodedCount, 1, 'must transcode ONLY 1 file (the legacy long-GOP proxy), never both IMG_3345.mov and IMG_3345_proxy.mp4');
      assert.equal(prep.skippedCount, 0);
      assert.equal(prep.candidateVideoCount, 1);
      assert.equal(prep.proxyMap.has(proxyMp4), true);
      assert.equal(prep.proxyMap.has(rawMov), false);
      if (prep.proxyDir) rmSync(prep.proxyDir, { recursive: true, force: true });

      // Case 3: If index.html ONLY plays IMG_3345.mov (not IMG_3345_proxy.mp4), IMG_3345.mov IS selected!
      writeFileSync(htmlPath, '<!doctype html><html><body><video src="assets/IMG_3345.mov"></video></body></html>', 'utf8');
      const refs3 = extractReferencedVideos(workDir, { htmlPath });
      assert.equal(refs3.refs.has('assets/IMG_3345.mov'), true);
      assert.equal(refs3.refs.has('assets/IMG_3345_proxy.mp4'), false);

      // Case 4: Script loaded via <script src="scene.js"> IS scanned!
      writeFileSync(path.join(workDir, 'scene.js'), 'export const clip = "assets/IMG_3345_proxy.mp4";', 'utf8');
      writeFileSync(htmlPath, '<!doctype html><html><body><video id="v"></video><script src="scene.js"></script></body></html>', 'utf8');
      const refs4 = extractReferencedVideos(workDir, { htmlPath });
      assert.equal(refs4.refs.has('assets/IMG_3345_proxy.mp4'), true);
      assert.equal(refs4.refs.has('assets/IMG_3345.mov'), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('probeHardwareVideoEncoder falls back from VideoToolbox -q:v to universal -b:v bitrate mode and preserves libx264 fallback', async () => {
    assert.equal(DEFAULT_HW_PROBE_TIMEOUT_MS, 10_000);
    resetHardwareEncoderCache();

    // 1. Simulate macOS FFmpeg build where -q:v fails ("qscale not available") but -b:v succeeds!
    const smokeCalls = [];
    const mockVtBitrateExec = async (_bin, args) => {
      if (args.includes('-encoders')) {
        return { stdout: Buffer.from(' V..... h264_videotoolbox\n'), stderr: '' };
      }
      smokeCalls.push(args);
      if (args.includes('-q:v')) {
        throw new Error('ffmpeg exited 1: Error: -q:v qscale not available for encoder. Use -b:v bitrate instead.');
      }
      if (args.includes('-b:v')) {
        return { stdout: Buffer.alloc(0), stderr: '' };
      }
      throw new Error('unexpected args');
    };

    const logs = [];
    const res = await probeHardwareVideoEncoder('/mock/darwin-ffmpeg', {
      platform: 'darwin',
      execFn: mockVtBitrateExec,
      log: (m) => logs.push(m),
    });
    assert.deepEqual(res, { encoder: 'h264_videotoolbox', hardware: true, cached: false });
    assert.equal(smokeCalls.length, 2, 'must try -q:v first then auto-fallback to -b:v');
    assert.deepEqual(getCachedHardwareEncoderConfig('/mock/darwin-ffmpeg', 'darwin'), { vtRateControl: 'bitrate' });
    assert.ok(logs.some((l) => /rateControl=bitrate/.test(l)));

    // Verify buildH264EncoderArgs / buildFastSeekProxyArgs / buildMjpegEncodeArgs emit -b:v in bitrate mode
    const vtBitrateProxy = buildH264EncoderArgs({ encoder: 'h264_videotoolbox', mode: 'proxy', gop: 1, vtRateControl: 'bitrate' });
    assert.equal(vtBitrateProxy[vtBitrateProxy.indexOf('-b:v') + 1], '8M');
    assert.equal(vtBitrateProxy.includes('-q:v'), false);
    assert.equal(Number(vtBitrateProxy[vtBitrateProxy.indexOf('-g') + 1]), 15);
    assert.equal(vtBitrateProxy[vtBitrateProxy.indexOf('-color_range') + 1], 'tv');

    const mjpegBitrate = buildMjpegEncodeArgs({
      targetWidth: 1080,
      targetHeight: 1920,
      targetFps: 30,
      threads: 4,
      videoOnlyPath: '/tmp/out.mp4',
      videoEncoder: 'h264_videotoolbox',
      vtRateControl: 'bitrate',
    });
    assert.equal(mjpegBitrate[mjpegBitrate.indexOf('-b:v') + 1], '10M');
    assert.equal(mjpegBitrate.includes('-q:v'), false);

    const proxyBitrate = buildFastSeekProxyArgs({
      inputPath: '/tmp/in.mov',
      outputPath: '/tmp/out.mp4',
      videoEncoder: 'h264_videotoolbox',
      vtRateControl: 'bitrate',
    });
    assert.equal(proxyBitrate[proxyBitrate.indexOf('-b:v') + 1], '8M');

    // 2. Simulate ffmpeg-static build lacking h264_videotoolbox entirely -> clean libx264 fallback + diagnostic log
    const logsNoVt = [];
    const noVtRes = await probeHardwareVideoEncoder('/mock/no-vt-ffmpeg', {
      platform: 'darwin',
      execFn: async (_bin, args) => {
        if (args.includes('-encoders')) {
          return { stdout: Buffer.from(' V..... libx264\n'), stderr: '' };
        }
        throw new Error('should not invoke smoke test');
      },
      log: (m) => logsNoVt.push(m),
    });
    assert.deepEqual(noVtRes, { encoder: 'libx264', hardware: false, cached: false });
    assert.ok(logsNoVt.some((l) => /not compiled into/.test(l)));
    resetHardwareEncoderCache();
  });

  it('prepareFastSeekVideoProxies does NOT poison HW encoder cache on a slow-clip HW timeout', async () => {
    const tmp = makeTmpDir('pf-v115-hw-timeout-');
    try {
      resetHardwareEncoderCache();
      const workDir = path.join(tmp, 'work');
      const assetsDir = path.join(workDir, 'assets');
      const outDir = path.join(tmp, 'out');
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const clipPath = path.join(assetsDir, 'clip.mov');
      makeTestVideo(clipPath, { durationS: 1.0 });
      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(htmlPath, '<!doctype html><html><body><video src="assets/clip.mov"></video></body></html>', 'utf8');

      // Fake ffmpeg wrapper: succeeds on -encoders and 2-frame smoke probe, sleeps past hwProxyTimeoutMs on h264_videotoolbox proxy,
      // and delegates libx264 proxy to real ffmpeg!
      const fakeFfmpeg = path.join(tmp, 'fake-ffmpeg.mjs');
      writeFileSync(fakeFfmpeg, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args.includes('-encoders')) {
  process.stdout.write(' V..... h264_videotoolbox\\n V..... libx264\\n');
  process.exit(0);
}
if (args.includes('-f') && args.includes('null')) {
  process.exit(0);
}
if (args.includes('h264_videotoolbox')) {
  setTimeout(() => process.exit(0), 60_000);
} else {
  const child = spawn('ffmpeg', args, { stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 1));
}
`, { mode: 0o755 });

      // First warm the HW encoder cache to h264_videotoolbox
      const p1 = await probeHardwareVideoEncoder(fakeFfmpeg, { platform: 'darwin' });
      assert.deepEqual(p1, { encoder: 'h264_videotoolbox', hardware: true, cached: false });

      const prep = await prepareFastSeekVideoProxies({
        workDir,
        htmlPath,
        outDir,
        ffmpegPath: fakeFfmpeg,
        ffprobePath: 'ffprobe',
        videoEncoder: 'h264_videotoolbox',
        hwProxyTimeoutMs: 1_000,
        proxyTimeoutMs: 15_000,
        maxTotalProxyMs: 25_000,
        platform: 'darwin',
      });
      assert.equal(prep.transcodedCount, 1, 'should fall back to libx264 for the timed-out clip');
      assert.equal(prep.hwEncoderFailed, false, 'timeout on slow clip must NOT mark HW encoder permanently broken');
      const cachedAfter = await probeHardwareVideoEncoder(fakeFfmpeg, { platform: 'darwin' });
      assert.deepEqual(cachedAfter, { encoder: 'h264_videotoolbox', hardware: true, cached: true });

      if (prep.proxyDir) rmSync(prep.proxyDir, { recursive: true, force: true });
      resetHardwareEncoderCache();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
