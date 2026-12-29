import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LocalWorkerClient } from '../src/client.mjs';
import {
  buildAnimatedDryRunHtml,
  buildV2DirectorPrompt,
  sanitizeMixManifest,
  stageDirectorWorkspace,
} from '../src/director.mjs';
import {
  buildHeroContextSummary,
  buildSanitizedPackaging,
  executeJob,
  runLocalAuthoring,
  sanitizeSocialTitle,
} from '../src/pipeline.mjs';
import {
  mixMasterAudio,
  QualityGateError,
  renderV2Timeline,
  startLocalAssetServer,
  verifyRenderedReel,
} from '../src/render.mjs';
import {
  alignWordsToSpeech,
  buildWordsManifest,
  detectSpeechSegments,
  groupWordsIntoPhrases,
  probeMedia,
} from '../src/transcribe.mjs';
import { synthesizeWithEdgeTts, writePcm16Wav } from '../src/voice.mjs';

function makeTmpDir(prefix = 'pf-v100-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSpeechLikeWav(outPath, durationS = 3.2, sampleRate = 24000) {
  const total = Math.round(durationS * sampleRate);
  const samples = new Float32Array(total);
  // Two spoken bursts separated by a 0.35s pause so silencedetect measures real speech islands!
  for (let i = 0; i < total; i += 1) {
    const t = i / sampleRate;
    const inBurst1 = t >= 0.15 && t <= 1.35;
    const inBurst2 = t >= 1.75 && t <= 3.05;
    if (inBurst1 || inBurst2) {
      const env = 0.28 + 0.15 * Math.sin(2 * Math.PI * 3.5 * t);
      samples[i] = env * (0.65 * Math.sin(2 * Math.PI * 190 * t) + 0.35 * Math.sin(2 * Math.PI * 380 * t));
    }
  }
  return writePcm16Wav(outPath, samples, sampleRate);
}

function makeToneWav(outPath, freqHz = 440, durationS = 2.0, amp = 0.25, sampleRate = 48000) {
  const total = Math.round(durationS * sampleRate);
  const samples = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    const t = i / sampleRate;
    samples[i] = amp * Math.sin(2 * Math.PI * freqHz * t);
  }
  return writePcm16Wav(outPath, samples, sampleRate);
}

test('v1.0.0 Edge-TTS captures native WordBoundary millisecond timestamps cleanly', async () => {
  const tmp = makeTmpDir('pf-edge-wb-');
  try {
    const outPath = path.join(tmp, 'edge.mp3');
    let sentConfig = '';
    class MockWordBoundaryWs {
      constructor() {
        this._listeners = new Map();
        setImmediate(() => {
          this._emit('open', {});
          const metaPayload = JSON.stringify({
            Metadata: [
              { Type: 'WordBoundary', Data: { Offset: 1_200_000, Duration: 2_800_000, text: { Text: 'Stop' } } },
              { Type: 'WordBoundary', Data: { Offset: 4_200_000, Duration: 3_500_000, text: { Text: 'scrolling' } } },
              { Type: 'WordBoundary', Data: { Offset: 8_000_000, Duration: 2_500_000, text: { Text: 'now.' } } },
            ],
          });
          this._emit('message', {
            data: `X-RequestId:abc\r\nContent-Type:application/json; charset=utf-8\r\nPath:audio.metadata\r\n\r\n${metaPayload}`,
          });
          const hdr = Buffer.from('Path:audio\r\nContent-Type:audio/mpeg\r\n', 'utf8');
          const frame = Buffer.alloc(2 + hdr.length + 16);
          frame.writeUInt16BE(hdr.length, 0);
          hdr.copy(frame, 2);
          Buffer.from('ID3_FAKE_MP3DATA').copy(frame, 2 + hdr.length);
          this._emit('message', { data: frame });
          this._emit('message', { data: 'Path:turn.end\r\n\r\n' });
        });
      }
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
      }
      _emit(type, ev) {
        for (const fn of (this._listeners.get(type) || [])) fn(ev);
      }
      send(msg) {
        if (String(msg).includes('Path:speech.config')) sentConfig = String(msg);
      }
      close() {}
    }

    const res = await synthesizeWithEdgeTts({
      text: 'Stop scrolling now.',
      outPath,
      language: 'en',
      WebSocketCtor: MockWordBoundaryWs,
    });
    assert.ok(sentConfig.includes('"wordBoundaryEnabled":"true"'));
    assert.equal(res.wordTimings.length, 3);
    assert.deepEqual(res.wordTimings[0], { word: 'Stop', start: 0.12, end: 0.4 });
    assert.deepEqual(res.wordTimings[1], { word: 'scrolling', start: 0.42, end: 0.77 });
    assert.deepEqual(res.wordTimings[2], { word: 'now.', start: 0.8, end: 1.05 });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.0.0 transcribe: acoustic speech-island detection, exact word alignment, phrases, and probeMedia', async () => {
  const tmp = makeTmpDir('pf-transcribe-');
  try {
    const wavPath = path.join(tmp, 'speech.wav');
    makeSpeechLikeWav(wavPath, 3.2, 24000);

    const probed = await probeMedia(wavPath, { ffmpegPath: 'ffmpeg' });
    assert.equal(probed.hasAudio, true);
    assert.ok(Math.abs(probed.durationS - 3.2) < 0.15, `expected ~3.2s, got ${probed.durationS}`);

    // Test ffmpeg -i fallback when ffprobePath is null and forced fallback
    const segs = await detectSpeechSegments(wavPath, { ffmpegPath: 'ffmpeg', durationS: probed.durationS });
    assert.ok(segs.length >= 2, `expected >=2 speech islands separated by silence, got ${JSON.stringify(segs)}`);

    const { wordsPath, manifest } = await buildWordsManifest({
      audioPath: wavPath,
      scriptText: 'Stop wasting hours editing. Ship 30fps studio reels locally.',
      language: 'en',
      fps: 30,
      workDir: tmp,
      runtime: { ffmpegPath: 'ffmpeg' },
      tryWhisperFn: async () => null,
    });
    assert.equal(existsSync(wordsPath), true);
    assert.equal(manifest.method, 'acoustic_forced_align');
    assert.equal(manifest.words.length, 9);
    assert.ok(manifest.phrases.length >= 2);
    assert.equal(manifest.fps, 30);
    assert.ok(manifest.total_frames >= 90);
    for (let i = 1; i < manifest.words.length; i += 1) {
      assert.ok(manifest.words[i].start >= manifest.words[i - 1].end - 0.001, 'word timestamps must be monotonic');
      assert.ok(manifest.words[i].end > manifest.words[i].start);
    }

    const grouped = groupWordsIntoPhrases(manifest.words);
    assert.ok(grouped.every((p) => p.text.length > 0 && p.end > p.start));

    // Native Edge-TTS timings take priority over forced alignment
    const nativeAligned = alignWordsToSpeech({
      text: 'Hello world',
      durationS: 2.0,
      nativeWordTimings: [
        { word: 'Hello', start: 0.1, end: 0.5 },
        { word: 'world', start: 0.55, end: 1.1 },
      ],
    });
    assert.equal(nativeAligned.method, 'edge_word_boundary');
    assert.equal(nativeAligned.words.length, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.0.0 client.downloadFile sends Bearer + X-RF-Lease-Token ONLY to same-origin /v1/local-worker/ URLs (never GCS)', async () => {
  const tmp = makeTmpDir('pf-client-auth-');
  try {
    const seen = [];
    const client = new LocalWorkerClient({
      apiUrl: 'https://panfluence.com',
      token: 'pflw_secret_token_123456',
      fetchFn: async (url, init) => {
        seen.push({ url, headers: init?.headers || {} });
        return new Response(Buffer.from('ASSET_BYTES'), { status: 200 });
      },
      retry: { maxAttempts: 1 },
    });

    // Relative /v1/local-worker/ signed asset -> MUST attach Bearer + X-RF-Lease-Token
    await client.downloadFile('/v1/local-worker/jobs/j1/assets/sound:abcdef0123456789?exp=9999999999&sig=00', path.join(tmp, 'a.wav'), {
      leaseToken: 'lease_xyz',
    });
    assert.equal(seen[0].url, 'https://panfluence.com/v1/local-worker/jobs/j1/assets/sound:abcdef0123456789?exp=9999999999&sig=00');
    assert.equal(seen[0].headers.Authorization, 'Bearer pflw_secret_token_123456');
    assert.equal(seen[0].headers['X-RF-Lease-Token'], 'lease_xyz');

    // External GCS signed URL -> MUST NOT leak Bearer token or lease token!
    await client.downloadFile('https://storage.googleapis.com/bucket/ws/a/source.mp4?X-Goog-Signature=abc', path.join(tmp, 'b.mp4'), {
      leaseToken: 'lease_xyz',
    });
    assert.equal(seen[1].headers.Authorization, undefined);
    assert.equal(seen[1].headers['X-RF-Lease-Token'], undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.0.0 Director workspace staging, agentic Claude<->Codex fallback, mix_manifest confinement, and preview.mjs', async () => {
  const tmp = makeTmpDir('pf-director-');
  try {
    const inputsDir = path.join(tmp, 'inputs');
    const workDir = path.join(tmp, 'work');
    mkdirSync(path.join(inputsDir, 'music'), { recursive: true });
    mkdirSync(path.join(inputsDir, 'sfx'), { recursive: true });
    const contactFile = path.join(inputsDir, 'reference_contact.jpg');
    const musicFile = path.join(inputsDir, 'music', '01_pulse.mp3');
    const sfxFile = path.join(inputsDir, 'sfx', 'whoosh.wav');
    writeFileSync(contactFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    writeFileSync(musicFile, Buffer.from('ID3_MUSIC'));
    writeFileSync(sfxFile, Buffer.from('RIFF_SFX'));

    const bundle = {
      bundle_version: 2,
      job_id: 'job_dir_1',
      render_profile: { width: 1080, height: 1920, fps: 30 },
      brief: {
        title: 'Ship Real 30fps Reels // @tpl_dark · 20s test',
        script_text: 'Local rendering is now 30fps animated video.',
        reel_wishes: 'Keep captions bold and crisp.',
        hero: { brand: 'Panfluence', cta: 'Try it free' },
      },
      template: { id: 'tpl_dark', name: 'Dark Editorial', accent: '#159CFF', style_table: { pacing: 'fast' } },
    };

    const downloadedAssets = [
      { name: 'reference_contact.jpg', kind: 'template_contact', localPath: contactFile },
      { name: 'music/01_pulse.mp3', kind: 'music', title: 'Pulse', has_vocals: false, localPath: musicFile },
      { name: 'sfx/whoosh.wav', kind: 'sfx', category: 'whoosh', title: 'Whoosh', localPath: sfxFile },
    ];
    const wordsManifest = {
      version: 1,
      duration_s: 4.0,
      fps: 30,
      total_frames: 120,
      words: [{ index: 0, word: 'Local', start: 0.1, end: 0.5 }],
      phrases: [{ index: 0, text: 'Local', start: 0.1, end: 0.5, word_start: 0, word_end: 0 }],
    };

    // Claude fails with quota -> automatic Codex fallback writes index.html + mix_manifest.json + packaging.json directly to workDir!
    const cliCalls = [];
    const res = await runLocalAuthoring({
      bundle,
      downloadedAssets,
      wordsManifest,
      workDir,
      runtime: { playwrightRef: 'playwright', ffmpegPath: 'ffmpeg' },
      hostInfo: { claude_path: '/fake/claude', codex_path: '/fake/codex' },
      runProcessFn: async (cmd, args, opts) => {
        cliCalls.push({ cmd, args, cwd: opts.cwd, input: opts.input });
        if (cmd === '/fake/claude') {
          throw new Error('Claude 5h usage limit reached');
        }
        // Codex agentic turn writes deliverables directly inside workDir
        writeFileSync(
          path.join(opts.cwd, 'index.html'),
          '<!doctype html><html><body><script>window.__panfluenceSeek=function(t){};</script><div>Animated V2</div></body></html>',
          'utf8',
        );
        writeFileSync(
          path.join(opts.cwd, 'mix_manifest.json'),
          JSON.stringify({
            music: { file: 'assets/music/01_pulse.mp3', volume_db: -15, duck_db: -8 },
            sfx: [
              { file: 'assets/sfx/whoosh.wav', at_s: 0.2, volume_db: -9 },
              { file: '../../../etc/passwd', at_s: 0.5, volume_db: -5 }, // traversal MUST be stripped!
            ],
          }),
          'utf8',
        );
        writeFileSync(
          path.join(opts.cwd, 'packaging.json'),
          JSON.stringify({
            title: '30fps Local Reels Without Cloud Bills',
            text: 'Render studio-grade reels right on your laptop.\n\nTry it free.',
            hashtags: ['#VideoCreation', '#LocalAI'],
          }),
          'utf8',
        );
        return { stdout: 'session_id: codex-sess-99887766\nDone.', stderr: '' };
      },
    });

    assert.equal(cliCalls.length, 2);
    assert.ok(cliCalls[0].args.includes('--permission-mode'));
    assert.ok(cliCalls[1].args.includes('--full-auto'));
    assert.ok(cliCalls[0].input.includes('assets/reference_contact.jpg'));
    assert.ok(cliCalls[0].input.includes('window.__panfluenceSeek'));
    assert.ok(cliCalls[0].input.includes('node preview.mjs'));
    assert.equal(existsSync(path.join(workDir, 'preview.mjs')), true);
    assert.equal(existsSync(path.join(workDir, 'brief.json')), true);
    assert.equal(existsSync(path.join(workDir, 'template_spec.json')), true);

    assert.equal(res.authoredBy, 'codex');
    assert.equal(res.sessionId, 'codex-sess-99887766');
    assert.equal(res.mixManifest.music.file, 'assets/music/01_pulse.mp3');
    assert.equal(res.mixManifest.sfx.length, 1, 'traversal SFX entry MUST be rejected by sanitizeMixManifest');
    assert.equal(res.mixManifest.sfx[0].file, 'assets/sfx/whoosh.wav');

    const pkg = JSON.parse(readFileSync(res.pkgPath, 'utf8'));
    assert.equal(pkg.title, '30fps Local Reels Without Cloud Bills');
    assert.ok(!pkg.title.includes('//'));

    // Also verify sanitizeMixManifest blocks escaping paths cleanly
    const safeMix = sanitizeMixManifest(
      { music: { file: '../../etc/passwd' }, sfx: [{ file: '/etc/shadow', at_s: 1 }] },
      workDir,
      { music: [], sfx: [] },
      4.0,
    );
    assert.equal(safeMix.music, null);
    assert.deepEqual(safeMix.sfx, []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.0.0 local HTTP asset server supports Range (206) for <video> and blocks traversal / symlink escape', async () => {
  const tmp = makeTmpDir('pf-http-');
  const jobRoot = path.join(tmp, 'job1');
  const workDir = path.join(jobRoot, 'work');
  const outsideFile = path.join(tmp, 'outside_secret.txt');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(outsideFile, 'TOP_SECRET');
  writeFileSync(path.join(workDir, 'index.html'), '0123456789ABCDEF');
  symlinkSync(outsideFile, path.join(workDir, 'escape.txt'));

  const srv = await startLocalAssetServer(workDir, { allowedRoot: jobRoot });
  try {
    const r200 = await fetch(`${srv.baseUrl}/index.html`);
    assert.equal(r200.status, 200);
    assert.equal(await r200.text(), '0123456789ABCDEF');

    const r206 = await fetch(`${srv.baseUrl}/index.html`, { headers: { Range: 'bytes=4-9' } });
    assert.equal(r206.status, 206);
    assert.equal(r206.headers.get('content-range'), 'bytes 4-9/16');
    assert.equal(await r206.text(), '456789');

    const rEsc = await fetch(`${srv.baseUrl}/escape.txt`);
    assert.equal(rEsc.status, 403);

    const rTrav = await fetch(`${srv.baseUrl}/..%2Foutside_secret.txt`);
    assert.equal(rTrav.status, 403);
  } finally {
    await srv.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.0.0 Hard Animated-Video Quality Gate REJECTS static 1-frame slideshow AND solid black video', async () => {
  const tmp = makeTmpDir('pf-qgate-');
  try {
    // 1. Create a static 1-frame JPEG slideshow (the exact F561 bug we ripped out!)
    const posterPath = path.join(tmp, 'poster.jpg');
    const staticMp4 = path.join(tmp, 'static.mp4');
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1080x1920:d=1', '-frames:v', '1', '-q:v', '4', posterPath,
    ], { stdio: 'ignore' });
    execFileSync('ffmpeg', [
      '-y', '-loop', '1', '-i', posterPath,
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
      '-t', '2.5', '-r', '30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', staticMp4,
    ], { stdio: 'ignore' });

    await assert.rejects(
      () => verifyRenderedReel({
        reelPath: staticMp4,
        posterPath,
        expectedWidth: 1080,
        expectedHeight: 1920,
        expectedFps: 30,
        expectedDurationS: 2.5,
        ffmpegPath: 'ffmpeg',
      }),
      (err) => err instanceof QualityGateError && /static\/frozen/i.test(err.message),
      'Quality gate MUST reject static 1-frame slideshow MP4!',
    );

    // 2. Create a solid black video -> MUST be rejected
    const blackMp4 = path.join(tmp, 'black.mp4');
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=black:s=1080x1920:r=30:d=2.5',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=2.5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', blackMp4,
    ], { stdio: 'ignore' });

    await assert.rejects(
      () => verifyRenderedReel({
        reelPath: blackMp4,
        posterPath,
        expectedWidth: 1080,
        expectedHeight: 1920,
        expectedFps: 30,
        expectedDurationS: 2.5,
        ffmpegPath: 'ffmpeg',
      }),
      (err) => err instanceof QualityGateError && /solid black/i.test(err.message),
      'Quality gate MUST reject solid black video!',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.0.0 pro audio mix (voice + sidechain ducked music + timestamped SFX -> EBU R128 48kHz stereo WAV)', async () => {
  const tmp = makeTmpDir('pf-audiomix-');
  try {
    const voicePath = path.join(tmp, 'voice.wav');
    const musicPath = path.join(tmp, 'music.wav');
    const sfxPath = path.join(tmp, 'whoosh.wav');
    const outPath = path.join(tmp, 'master.wav');
    makeSpeechLikeWav(voicePath, 3.0, 24000);
    makeToneWav(musicPath, 220, 4.0, 0.25, 48000);
    makeToneWav(sfxPath, 880, 0.3, 0.4, 48000);

    const res = await mixMasterAudio({
      voicePath,
      mixManifest: {
        music: { file: 'assets/music/bed.wav', resolvedPath: musicPath, volume_db: -16, duck_db: -9, fade_in_s: 0.25, fade_out_s: 0.5, start_offset_s: 0 },
        sfx: [{ file: 'assets/sfx/whoosh.wav', resolvedPath: sfxPath, at_s: 0.2, volume_db: -10 }],
      },
      durationS: 3.0,
      outPath,
      ffmpegPath: 'ffmpeg',
    });

    assert.equal(res.hasVoice, true);
    assert.equal(res.hasMusic, true);
    assert.equal(res.sfxCount, 1);
    const probed = await probeMedia(outPath, { ffmpegPath: 'ffmpeg' });
    assert.equal(probed.hasAudio, true);
    assert.equal(probed.sampleRate, 48000);
    assert.ok(Math.abs(probed.durationS - 3.0) < 0.2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.0.0 REAL 30fps Chromium seek-walk compositor + pro audio mix + quality gate (smoke E2E)', async (t) => {
  const pwCandidates = [
    process.env.PANFLUENCE_TEST_PLAYWRIGHT || '',
    '/opt/openclaw/app/node_modules/playwright-core/index.js',
    '/usr/lib/node_modules/adspower-browser/node_modules/playwright-core/index.js',
  ].filter(Boolean);
  let pwRef = pwCandidates.find((p) => existsSync(p)) || null;
  if (!pwRef) {
    try { await import('playwright'); pwRef = 'playwright'; } catch {}
  }
  const chromeCandidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '',
    '/home/ubuntu/.cache/ms-playwright/chromium-1228/chrome-linux/chrome',
    '/home/cloudroom-agent/.cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell',
  ].filter(Boolean);
  const chromeBin = chromeCandidates.find((p) => existsSync(p)) || undefined;
  if (!pwRef) {
    t.skip('Playwright package not available in this test environment');
    return;
  }

  const tmp = makeTmpDir('pf-e2e-v2-');
  try {
    const jobRoot = path.join(tmp, 'job_real_v2');
    const workDir = path.join(jobRoot, 'work');
    const outDir = path.join(jobRoot, 'out');
    mkdirSync(path.join(workDir, 'assets', 'music'), { recursive: true });
    mkdirSync(path.join(workDir, 'assets', 'sfx'), { recursive: true });

    const voicePath = path.join(workDir, 'voice.wav');
    const musicPath = path.join(workDir, 'assets', 'music', 'bed.wav');
    const sfxPath = path.join(workDir, 'assets', 'sfx', 'whoosh.wav');
    makeSpeechLikeWav(voicePath, 2.0, 24000);
    makeToneWav(musicPath, 220, 3.0, 0.2, 48000);
    makeToneWav(sfxPath, 660, 0.25, 0.35, 48000);

    const { manifest: wordsManifest } = await buildWordsManifest({
      audioPath: voicePath,
      scriptText: 'True 30fps local V2 rendering.',
      fps: 30,
      workDir,
      runtime: { ffmpegPath: 'ffmpeg' },
      tryWhisperFn: async () => null,
    });

    const bundle = {
      job_id: 'job_real_v2',
      render_profile: { width: 1080, height: 1920, fps: 30 },
      brief: {
        title: 'True 30fps Local V2 Engine',
        script_text: 'True 30fps local V2 rendering built with Panfluence.',
        accent: '#159CFF',
        captions: true,
        promo_only: true,
      },
      template: { id: 'tpl_editorial', accent: '#159CFF' },
    };

    const staged = stageDirectorWorkspace({
      bundle,
      voiceResult: { audioPath: voicePath },
      wordsManifest,
      workDir,
      runtime: { playwrightRef: pwRef, ffmpegPath: 'ffmpeg' },
    });
    const html = buildAnimatedDryRunHtml({ bundle, wordsManifest, staged });
    const htmlPath = path.join(workDir, 'index.html');
    writeFileSync(htmlPath, html, 'utf8');

    let rendered;
    try {
      rendered = await renderV2Timeline({
        bundle,
        htmlPath,
        workDir,
        outDir,
        runtime: { playwrightRef: pwRef, ffmpegPath: 'ffmpeg', chromiumExecutablePath: chromeBin },
        audioPath: voicePath,
        wordsManifest,
        mixManifest: {
          music: { file: 'assets/music/bed.wav', resolvedPath: musicPath, volume_db: -16, duck_db: -9, fade_in_s: 0.2, fade_out_s: 0.4, start_offset_s: 0 },
          sfx: [{ file: 'assets/sfx/whoosh.wav', resolvedPath: sfxPath, at_s: 0.1, volume_db: -10 }],
        },
        ffmpegThreads: 2,
      });
    } catch (err) {
      if (/REFUSED on the VM/i.test(String(err?.message || ''))) {
        t.skip('VM ops guard blocks pipe:0 ffmpeg encodes (verified in local dev sandbox)');
        return;
      }
      throw err;
    }

    assert.equal(existsSync(rendered.reelPath), true);
    assert.equal(existsSync(rendered.posterPath), true);
    assert.equal(rendered.width, 1080);
    assert.equal(rendered.height, 1920);
    assert.equal(rendered.fps, 30);
    assert.equal(rendered.qualityGate.passed, true);
    assert.ok(rendered.qualityGate.maxMotionMad >= 1.0, `Expected real motion MAD >= 1.0, got ${rendered.qualityGate.maxMotionMad}`);
    assert.ok(rendered.qualityGate.posterLuma >= 5.0);
    assert.equal(rendered.audioMix.hasVoice, true);
    assert.equal(rendered.audioMix.hasMusic, true);
    assert.equal(rendered.audioMix.sfxCount, 1);

    // Verify faststart + metadata via ffprobe
    const probeJson = JSON.parse(execFileSync('ffprobe', [
      '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', rendered.reelPath,
    ], { encoding: 'utf8' }));
    const vStream = probeJson.streams.find((s) => s.codec_type === 'video');
    const aStream = probeJson.streams.find((s) => s.codec_type === 'audio');
    assert.equal(vStream.width, 1080);
    assert.equal(vStream.height, 1920);
    assert.equal(vStream.pix_fmt, 'yuv420p');
    assert.equal(aStream.codec_name, 'aac');
    assert.equal(Number(aStream.sample_rate), 48000);
    assert.match(String(probeJson.format?.tags?.comment || ''), /Panfluence/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
