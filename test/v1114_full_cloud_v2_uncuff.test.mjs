// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKER_VERSION } from '../src/cli.mjs';
import { LocalWorkerClient } from '../src/client.mjs';
import {
  buildDefaultMixManifest,
  buildV2DirectorPrompt,
  inspectPreRenderQaFailures,
  isModelUnavailableError,
  runV2Director,
  sanitizeMixManifest,
  sanitizePinnedModelId,
  stageDirectorWorkspace,
  supportsCodexIgnoreUserConfig,
} from '../src/director.mjs';
import {
  buildHeroContextSummary,
  buildPromoPreservingExcerpt,
  buildSanitizedPackaging,
  executeJob,
} from '../src/pipeline.mjs';
import {
  buildPngEncodeArgs,
  captureFrameWithRetry,
  extractReferencedVideos,
  mixMasterAudio,
  QualityGateError,
  renderV2Timeline,
  resolveCoverTimeFromPackaging,
  resolveEditedVoiceFromMixManifest,
  verifyRenderedReel,
} from '../src/render.mjs';
import {
  buildFetchMediaHelperScript,
  buildGenerateImageHelperScript,
  buildListenAudioHelperScript,
  buildRenderBlenderHelperScript,
  startDirectorMediaBridge,
} from '../src/tools.mjs';
import {
  DEFAULT_CLI_WHISPER_MODEL,
  resolveLocalWhisperCliModel,
  tryLocalWhisper,
} from '../src/transcribe.mjs';
import {
  computeKokoroTimeoutMs,
  EDGE_VOICE_FALLBACKS,
  prepareVoiceTrack,
  synthesizeWithEdgeTts,
} from '../src/voice.mjs';

const REPO_ROOT = path.resolve(new URL('..', import.meta.url).pathname);

function makeTmpDir(prefix = 'pf-v1114-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeToneWav(outPath, { freq = 440, durationS = 2.0, volume = 0.25 } = {}) {
  const res = spawnSync('ffmpeg', [
    '-nostdin', '-y', '-f', 'lavfi',
    '-i', `sine=frequency=${freq}:sample_rate=48000:duration=${durationS}`,
    '-af', `volume=${volume}`,
    '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', outPath,
  ], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(res.status, 0, `makeToneWav failed: ${res.stderr}`);
}

function findPlaywrightRef() {
  const candidates = [
    path.join(REPO_ROOT, 'node_modules', 'playwright'),
    '/home/ubuntu/REELFACTORY/node_modules/playwright',
    path.join(os.homedir(), '.panfluence', 'runtime', 'node_modules', 'playwright'),
  ];
  for (const c of candidates) {
    const idx = path.join(c, 'index.js');
    if (existsSync(idx)) return idx;
  }
  return null;
}

describe('v1.1.14 Full Cloud V2 Uncuff (13 Worker Parity Fixes)', () => {
  it('bumps package.json, WORKER_VERSION, and dist/cli.mjs --version to 1.1.14', () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '1.1.22');
    assert.equal(WORKER_VERSION, '1.1.22');
    const distCli = path.join(REPO_ROOT, 'dist', 'cli.mjs');
    if (existsSync(distCli)) {
      const out = execFileSync(process.execPath, [distCli, '--version'], { encoding: 'utf8' }).trim();
      assert.equal(out, '1.1.22');
    }
  });

  // ---- ITEM 1: Director CLI Parity ----
  it('Item 1: Claude unlocks WebSearch/WebFetch, drops --allowedTools and auto-compact clamp, supports model pin + single clean fallback', async () => {
    const tmp = makeTmpDir('pf-v1114-cli-');
    const prevCompact = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '300000';
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      const calls = [];
      const res = await runV2Director({
        bundle: {
          job_id: 'job-item1-claude',
          render_profile: { width: 1080, height: 1920, fps: 30 },
          brief: { title: 'CLI Parity', script_text: 'Hello world.' },
          ai_preferences: { primary_provider: 'claude', claude_model: 'claude-opus-future-999' },
        },
        workDir,
        hostInfo: { claude_path: '/fake/claude', codex_path: '/fake/codex' },
        runProcessFn: async (cmd, args, opts) => {
          calls.push({ cmd, args, env: opts.env });
          if (args.includes('--model')) {
            const err = new Error('claude exited 1: Error: model not found: claude-opus-future-999');
            err.stderr = 'model not found: claude-opus-future-999';
            throw err;
          }
          writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
          writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'CLI Parity', text: 'Done', hashtags: [] }));
          return { stdout: '', stderr: '' };
        },
        isResumableJobErrorFn: () => false,
        buildSanitizedPackagingFn: (p, b) => buildSanitizedPackaging(p, b),
        extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t || 'CLI Parity',
      });

      assert.equal(res.authoredBy, 'claude');
      assert.equal(calls.length, 2, 'Should fail once on invalid pinned model and cleanly fall back once to CLI default');
      assert.ok(calls[0].args.includes('--model') && calls[0].args.includes('claude-opus-future-999'));
      assert.equal(calls[1].args.includes('--model'), false, 'Fallback call must omit --model');
      assert.equal(calls[0].args.includes('--allowedTools'), false, 'Must NOT pass narrow --allowedTools under bypassPermissions');
      const toolsIdx = calls[0].args.indexOf('--tools');
      assert.ok(toolsIdx >= 0);
      assert.equal(calls[0].args[toolsIdx + 1], 'Bash,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,Agent');
      assert.equal(calls[0].env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined, 'Must remove CLAUDE_CODE_AUTO_COMPACT_WINDOW clamp');

      // Sanitizer & classifier checks
      assert.equal(sanitizePinnedModelId('--bad-flag'), null);
      assert.equal(sanitizePinnedModelId('claude-opus-4-6'), 'claude-opus-4-6');
      assert.equal(isModelUnavailableError(new Error('Unknown model: foo')), true);
      assert.equal(isModelUnavailableError(new Error('429 rate limit exceeded')), false);
    } finally {
      if (prevCompact === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
      else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = prevCompact;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Item 1: Codex passes default_exec_yield_time_ms=1200000, supports model pin + fallback, and probes --ignore-user-config', async () => {
    const tmp = makeTmpDir('pf-v1114-codex-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      // Create a tiny fake codex binary whose --help advertises --ignore-user-config
      const fakeCodexWithFlag = path.join(tmp, 'codex-new');
      writeFileSync(fakeCodexWithFlag, '#!/bin/sh\necho "Usage: codex exec --ignore-user-config"\n', { mode: 0o755 });
      const fakeCodexOld = path.join(tmp, 'codex-old');
      writeFileSync(fakeCodexOld, '#!/bin/sh\necho "Usage: codex exec --skip-git-repo-check"\n', { mode: 0o755 });

      assert.equal(supportsCodexIgnoreUserConfig(fakeCodexWithFlag), true);
      assert.equal(supportsCodexIgnoreUserConfig(fakeCodexOld), false);
      assert.equal(supportsCodexIgnoreUserConfig('/nonexistent/codex'), false);

      const calls = [];
      const res = await runV2Director({
        bundle: {
          job_id: 'job-item1-codex',
          render_profile: { width: 1080, height: 1920, fps: 30 },
          brief: { title: 'Codex Parity', script_text: 'Hello codex.' },
          ai_preferences: { primary_provider: 'codex', codex_model: 'gpt-99-missing' },
        },
        workDir,
        hostInfo: { claude_path: null, codex_path: fakeCodexWithFlag },
        runProcessFn: async (cmd, args) => {
          calls.push({ cmd, args });
          if (args.includes('--model')) {
            throw new Error('codex exited 1: unsupported model gpt-99-missing');
          }
          writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
          writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'Codex Parity', text: 'Done', hashtags: [] }));
          return { stdout: 'session_id: codex-item1\n', stderr: '' };
        },
        isResumableJobErrorFn: () => false,
        buildSanitizedPackagingFn: (p, b) => buildSanitizedPackaging(p, b),
        extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t || 'Codex Parity',
      });

      assert.equal(res.authoredBy, 'codex');
      assert.equal(calls.length, 2);
      assert.ok(calls[0].args.includes('default_exec_yield_time_ms=1200000'));
      assert.ok(calls[0].args.includes('model_reasoning_effort="high"'));
      assert.ok(calls[0].args.includes('--ignore-user-config'));
      assert.ok(calls[0].args.includes('--model') && calls[0].args.includes('gpt-99-missing'));
      assert.equal(calls[1].args.includes('--model'), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- ITEM 2: Fix listen_audio.mjs ----
  it('Item 2: listen_audio.mjs allows inputsDir symlinks, blocks _style_ref/ and external escapes, and auto-renders mix_manifest.json preview when art/audio.wav is absent', () => {
    const tmp = makeTmpDir('pf-v1114-listen-');
    try {
      const workDir = path.join(tmp, 'work');
      const inputsDir = path.join(tmp, 'inputs');
      const outsideDir = path.join(tmp, 'outside');
      mkdirSync(path.join(workDir, 'assets'), { recursive: true });
      mkdirSync(path.join(workDir, '_style_ref'), { recursive: true });
      mkdirSync(inputsDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const inputsVoice = path.join(inputsDir, 'voice.wav');
      const outsideWav = path.join(outsideDir, 'secret.wav');
      const styleRefWav = path.join(workDir, '_style_ref', 'ref.wav');
      makeToneWav(inputsVoice, { freq: 440, durationS: 1.5, volume: 0.2 });
      makeToneWav(outsideWav, { freq: 330, durationS: 1.0, volume: 0.2 });
      makeToneWav(styleRefWav, { freq: 220, durationS: 1.0, volume: 0.2 });

      symlinkSync(inputsVoice, path.join(workDir, 'assets', 'voice.wav'));
      symlinkSync(outsideWav, path.join(workDir, 'assets', 'escape.wav'));

      const listenPath = path.join(workDir, 'listen_audio.mjs');
      writeFileSync(listenPath, buildListenAudioHelperScript({ ffmpegPath: 'ffmpeg', inputsDir }));

      // 1. Symlinked assets/voice.wav -> inputsDir succeeds
      const r1 = spawnSync(process.execPath, [listenPath, 'assets/voice.wav'], { cwd: workDir, encoding: 'utf8' });
      assert.equal(r1.status, 0, `listen_audio on inputsDir symlink failed: ${r1.stderr}`);
      const j1 = JSON.parse(r1.stdout);
      assert.equal(j1.ok, true);
      assert.equal(j1.file, 'assets/voice.wav');
      assert.ok(j1.duration_s >= 1.4 && j1.duration_s <= 1.6);

      // 2. _style_ref/ is strictly blocked
      const r2 = spawnSync(process.execPath, [listenPath, '_style_ref/ref.wav'], { cwd: workDir, encoding: 'utf8' });
      assert.notEqual(r2.status, 0, '_style_ref/ must be blocked');

      // 3. External symlink escaping workspace+inputsDir is strictly blocked
      const r3 = spawnSync(process.execPath, [listenPath, 'assets/escape.wav'], { cwd: workDir, encoding: 'utf8' });
      assert.notEqual(r3.status, 0, 'External escape symlink must be blocked');

      // 4. When art/audio.wav does not exist and mix_manifest.json exists, bare `node listen_audio.mjs` renders preview mix cleanly
      writeFileSync(path.join(workDir, 'mix_manifest.json'), JSON.stringify({
        version: 1,
        duration_s: 1.5,
        voice_path: 'assets/voice.wav',
        music: null,
        sfx: [],
      }));
      const r4 = spawnSync(process.execPath, [listenPath], { cwd: workDir, encoding: 'utf8' });
      assert.equal(r4.status, 0, `listen_audio mix_manifest fallback failed: ${r4.stderr}`);
      const j4 = JSON.parse(r4.stdout);
      assert.equal(j4.ok, true);
      assert.equal(j4.source, 'mix_manifest.json');
      assert.ok(Number.isFinite(j4.integrated_lufs));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- ITEM 3: Uncuff Local Audio DSP & mix_manifest.json ----
  it('Item 3: mix_manifest widens clamps & caps (1024 SFX/segments), defaults duck_db=0, allows inputsDir voice_path symlink, and DSP removes 6.8kHz dulling & uses 90Hz music HPF', async () => {
    const tmp = makeTmpDir('pf-v1114-audio-');
    try {
      const workDir = path.join(tmp, 'work');
      const inputsDir = path.join(tmp, 'inputs');
      const outsideDir = path.join(tmp, 'outside');
      mkdirSync(path.join(workDir, 'assets', 'music'), { recursive: true });
      mkdirSync(path.join(workDir, 'assets', 'sfx'), { recursive: true });
      mkdirSync(inputsDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const inputsVoice = path.join(inputsDir, 'voice.wav');
      const musicWav = path.join(inputsDir, 'bed.wav');
      const sfxWav = path.join(inputsDir, 'pop.wav');
      const outsideWav = path.join(outsideDir, 'bad.wav');
      makeToneWav(inputsVoice, { freq: 500, durationS: 2.0, volume: 0.2 });
      makeToneWav(musicWav, { freq: 110, durationS: 2.0, volume: 0.15 });
      makeToneWav(sfxWav, { freq: 880, durationS: 0.2, volume: 0.2 });
      makeToneWav(outsideWav, { freq: 200, durationS: 1.0, volume: 0.2 });

      symlinkSync(inputsVoice, path.join(workDir, 'assets', 'voice.wav'));
      symlinkSync(musicWav, path.join(workDir, 'assets', 'music', 'bed.wav'));
      symlinkSync(sfxWav, path.join(workDir, 'assets', 'sfx', 'pop.wav'));
      symlinkSync(outsideWav, path.join(workDir, 'assets', 'outside.wav'));

      // Default mix manifest has duck_db: 0
      const def = buildDefaultMixManifest({ music: [{ file: 'assets/music/bed.wav', has_vocals: false }], sfx: [] }, 5);
      assert.equal(def.music.duck_db, 0);

      // Widened clamps + >24 SFX + inputsDir symlink voice_path
      const manySfx = Array.from({ length: 40 }, (_, i) => ({
        file: 'assets/sfx/pop.wav',
        at_s: Number((i * 0.1).toFixed(2)),
        volume_db: i === 0 ? 10 : -44,
        fade_in_s: 12,
        fade_out_s: 14,
      }));
      const san = sanitizeMixManifest({
        voice_path: 'assets/voice.wav',
        music: {
          file: 'assets/music/bed.wav',
          volume_db: 4,
          start_offset_s: 1200,
          fade_in_s: 12,
          fade_out_s: 14,
        },
        sfx: manySfx,
      }, workDir, {}, 10, { inputsDir });

      assert.equal(san.voice_path, 'assets/voice.wav', 'inputsDir symlink voice_path MUST resolve');
      assert.ok(san.voice_resolved_path);
      assert.equal(san.music.duck_db, 0, 'omitted duck_db MUST default to 0');
      assert.equal(san.music.volume_db, 4);
      assert.equal(san.music.start_offset_s, 1200);
      assert.equal(san.music.fade_in_s, 12);
      assert.equal(san.music.fade_out_s, 14);
      assert.equal(san.sfx.length, 40, 'SFX cue cap must exceed 24 (up to 1024)');
      assert.equal(san.sfx[0].volume_db, 10);
      assert.equal(san.sfx[1].volume_db, -44);

      // External symlink voice_path still rejected
      const badSan = sanitizeMixManifest({ voice_path: 'assets/outside.wav', music: null, sfx: [] }, workDir, {}, 10, { inputsDir });
      assert.equal(badSan.voice_path, undefined);

      // >64 voice_segments preserved
      const manySegs = Array.from({ length: 80 }, (_, i) => ({ start: i * 0.5, end: i * 0.5 + 0.4 }));
      const sanSegs = sanitizeMixManifest({ voice_segments: manySegs, music: null, sfx: [] }, workDir, {}, 60, { inputsDir });
      assert.equal(sanSegs.voice_segments.length, 80);

      // resolveEditedVoiceFromMixManifest honors inputsDir symlink & >64 voice_segments
      const ev1 = resolveEditedVoiceFromMixManifest({ voice_path: 'assets/voice.wav' }, { workDir, inputsDir });
      assert.ok(ev1.voicePath);
      const ev2 = resolveEditedVoiceFromMixManifest({ voice_segments: manySegs }, { workDir, inputsDir });
      assert.equal(ev2.voiceSegments.length, 80);

      // Verify render.mjs DSP source has no 6.8kHz dulling EQ, uses 90Hz music HPF, and defaults duck_db to 0
      const renderSrc = readFileSync(path.join(REPO_ROOT, 'src', 'render.mjs'), 'utf8');
      assert.equal(renderSrc.includes('equalizer=f=6800'), false, 'Static 6.8kHz voice dulling EQ must be removed');
      assert.equal(renderSrc.includes('highpass=f=120'), false, 'Music HPF must be lowered from 120Hz to 90Hz');
      assert.ok(renderSrc.includes('highpass=f=90'));

      // Real E2E mixMasterAudio runs cleanly with default duck_db=0 and opt-in duck_db=6
      const outNoDuck = path.join(tmp, 'mix_noduck.wav');
      const rNoDuck = await mixMasterAudio({
        voicePath: inputsVoice,
        mixManifest: { music: { file: 'assets/music/bed.wav', resolvedPath: musicWav, volume_db: -16, duck_db: 0, fade_in_s: 0.2, fade_out_s: 0.2, start_offset_s: 0 }, sfx: [] },
        workDir,
        inputsDir,
        durationS: 2.0,
        outPath: outNoDuck,
        ffmpegPath: 'ffmpeg',
      });
      assert.equal(existsSync(rNoDuck.audioPath), true);
      const outOptDuck = path.join(tmp, 'mix_duck.wav');
      const rOptDuck = await mixMasterAudio({
        voicePath: inputsVoice,
        mixManifest: { music: { file: 'assets/music/bed.wav', resolvedPath: musicWav, volume_db: -16, duck_db: 6, fade_in_s: 0.2, fade_out_s: 0.2, start_offset_s: 0 }, sfx: [] },
        workDir,
        inputsDir,
        durationS: 2.0,
        outPath: outOptDuck,
        ffmpegPath: 'ffmpeg',
      });
      assert.equal(existsSync(rOptDuck.audioPath), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- ITEM 4: Kill Whisper --model tiny ----
  it('Item 4: tryLocalWhisper defaults to --model small (never tiny), supports env override, and scales timeout >= 180s', async () => {
    const tmp = makeTmpDir('pf-v1114-whisper-');
    try {
      assert.equal(DEFAULT_CLI_WHISPER_MODEL, 'small');
      assert.equal(resolveLocalWhisperCliModel(null, {}), 'small');
      assert.equal(resolveLocalWhisperCliModel(null, { PANFLUENCE_WHISPER_CLI_MODEL: 'medium' }), 'medium');
      assert.equal(resolveLocalWhisperCliModel(null, { PANFLUENCE_WHISPER_MODEL: 'onnx-community/whisper-small' }), 'small');
      assert.equal(resolveLocalWhisperCliModel(null, { PANFLUENCE_WHISPER_MODEL: 'base' }), 'base');

      const wav = path.join(tmp, 'voice.wav');
      writeFileSync(wav, Buffer.alloc(128, 1));
      let capturedArgs = null;
      let capturedOpts = null;
      const res = await tryLocalWhisper({
        audioPath: wav,
        audioDurationS: 240,
        workDir: tmp,
        detectCommandFn: async () => '/usr/bin/whisper',
        runToolCaptureFn: async (_cmd, args, opts) => {
          capturedArgs = args;
          capturedOpts = opts;
          const outDir = args[args.indexOf('--output_dir') + 1];
          writeFileSync(path.join(outDir, 'voice.json'), JSON.stringify({
            text: 'hello world',
            segments: [{ words: [{ word: 'hello', start: 0.1, end: 0.4 }, { word: 'world', start: 0.5, end: 0.9 }] }],
          }));
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      assert.ok(res);
      assert.equal(capturedArgs[capturedArgs.indexOf('--model') + 1], 'small');
      assert.ok(capturedOpts.timeoutMs >= 180_000, `Expected timeout >= 180000, got ${capturedOpts.timeoutMs}`);
      assert.ok(capturedOpts.timeoutMs > 300_000, `Expected duration-scaled timeout for 240s clip, got ${capturedOpts.timeoutMs}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- ITEM 5: Kill 6-Frame source_contact.jpg Shortcut ----
  it('Item 5: stageDirectorWorkspace and buildV2DirectorPrompt never stage or reference source_contact.jpg', () => {
    const tmp = makeTmpDir('pf-v1114-nosc-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      const fakeContact = path.join(tmp, 'source_contact.jpg');
      writeFileSync(fakeContact, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      const staged = stageDirectorWorkspace({
        bundle: {
          job_id: 'job-nosc',
          render_profile: { width: 1080, height: 1920, fps: 30 },
          brief: { title: 'Edit Mode' },
        },
        sourceContactPath: fakeContact,
        workDir,
        runtime: { ffmpegPath: 'ffmpeg' },
        hostInfo: {},
      });
      assert.equal('source_contact' in staged.stagedAssets, false);
      assert.equal(existsSync(path.join(workDir, 'assets', 'source_contact.jpg')), false);
      const briefDoc = JSON.parse(readFileSync(path.join(workDir, 'brief.json'), 'utf8'));
      assert.equal('source_contact' in briefDoc.assets, false);
      const prompt = buildV2DirectorPrompt({
        bundle: { brief: { title: 'Edit Mode' } },
        staged,
        wordsManifest: { duration_s: 5 },
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t,
      });
      assert.equal(prompt.includes('source_contact.jpg'), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- ITEM 6: Fix fetch_media.mjs & client.mjs ----
  it('Item 6: fetch_media & client support limit up to 64/32, --offset pagination, dotted assetId, uncuffed --trim, GOP=1, --keep-audio, no Openverse photograph filter, and generate_image --width/--height/--steps 1..30', async () => {
    const tmp = makeTmpDir('pf-v1114-media-');
    const seen = [];
    const mockClient = {
      searchLibrary: async (_jid, _lt, opts) => {
        seen.push({ op: 'library_search', ...opts });
        return { results: [{ id: 'clip.v2.mp4', title: 'Clip 2' }], total: 90, offset: opts.offset, has_more: true };
      },
      fetchLibraryAssetBytes: async (_jid, _lt, assetId) => {
        seen.push({ op: 'library_dl', assetId });
        return { buffer: Buffer.from('DATA'), contentType: 'application/octet-stream' };
      },
      searchMusic: async (opts) => {
        seen.push({ op: 'music_search', ...opts });
        return { results: [{ id: '0123456789abcdef', title: 'Track' }], total: 100, offset: opts.offset, has_more: true };
      },
      searchMedia: async (opts) => {
        seen.push({ op: 'media_search', ...opts });
        return { results: [{ id: 'p1', url: 'https://example.com/a.jpg' }], total: 50, offset: opts.offset, has_more: true };
      },
      generateImage: async (opts) => {
        seen.push({ op: 'generate_image', ...opts });
        // Minimal valid PNG signature + payload > 24 bytes
        return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 0)]);
      },
    };
    const bridge = await startDirectorMediaBridge({ client: mockClient, jobId: 'job-1', leaseToken: 'lease-1' });
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      const fetchPath = path.join(workDir, 'fetch_media.mjs');
      const genPath = path.join(workDir, 'generate_image.mjs');
      const fetchSrc = buildFetchMediaHelperScript({ bridgeUrl: bridge.url, bridgeToken: bridge.token, ffmpegPath: 'ffmpeg' });
      writeFileSync(fetchPath, fetchSrc);
      writeFileSync(genPath, buildGenerateImageHelperScript({ bridgeUrl: bridge.url, bridgeToken: bridge.token }));

      // Check Openverse photograph filter removed, trim caps removed, GOP=1
      assert.equal(fetchSrc.includes("category: 'photograph'"), false);
      assert.equal(fetchSrc.includes('Math.min(30, args.trim)'), false);
      assert.equal(fetchSrc.includes('Math.min(20, args.trim)'), false);
      assert.ok(fetchSrc.includes("'-g', '1', '-keyint_min', '1'"));

      // 1. Library search with --limit=48 --offset=10
      const libRes = await execFileAsync(process.execPath, [fetchPath, '--kind=library', '--query=demo', '--limit=48', '--offset=10'], { cwd: workDir, encoding: 'utf8' });
      const libJson = JSON.parse(libRes.stdout);
      assert.equal(libJson.total, 90);
      assert.equal(libJson.offset, 10);
      assert.equal(libJson.has_more, true);
      assert.equal(seen.find((x) => x.op === 'library_search').limit, 48);
      assert.equal(seen.find((x) => x.op === 'library_search').offset, 10);

      // 2. Dotted assetId (clip.v2.mp4) allowed on bridge
      await execFileAsync(process.execPath, [fetchPath, '--kind=library', '--id=clip.v2.mp4', '--out=assets/user/clip.bin'], { cwd: workDir, encoding: 'utf8' });
      assert.equal(seen.find((x) => x.op === 'library_dl').assetId, 'clip.v2.mp4');

      // 3. Music search with --limit=50 --offset=20
      const musRes = await execFileAsync(process.execPath, [fetchPath, '--type=music', '--query=cinematic', '--limit=50', '--offset=20'], { cwd: workDir, encoding: 'utf8' });
      const musJson = JSON.parse(musRes.stdout);
      assert.equal(musJson.total, 100);
      assert.equal(musJson.offset, 20);
      assert.equal(musJson.has_more, true);
      assert.equal(seen.find((x) => x.op === 'music_search').limit, 50);

      // 4. Stock search with --limit=28 --offset=5
      const stkRes = await execFileAsync(process.execPath, [fetchPath, '--search', '--kind=image', '--query=ocean', '--limit=28', '--offset=5'], { cwd: workDir, encoding: 'utf8' });
      const stkJson = JSON.parse(stkRes.stdout);
      assert.equal(stkJson.total, 50);
      assert.equal(stkJson.offset, 5);
      assert.equal(stkJson.has_more, true);
      assert.equal(seen.find((x) => x.op === 'media_search').limit, 28);

      // 5. generate_image --width=768 --height=1344 --steps=26
      await execFileAsync(process.execPath, [genPath, '--prompt=neon city', '--out=assets/generated/img.png', '--width=768', '--height=1344', '--steps=26'], { cwd: workDir, encoding: 'utf8' });
      const genSeen = seen.find((x) => x.op === 'generate_image');
      assert.equal(genSeen.width, 768);
      assert.equal(genSeen.height, 1344);
      assert.equal(genSeen.steps, 26);

      // 6. Verify LocalWorkerClient directly forwards limit 64/32, offset, width/height/steps 1..30
      const reqUrls = [];
      const reqBodies = [];
      const wc = new LocalWorkerClient({
        apiUrl: 'https://api.example.com',
        token: 'tok',
        fetchFn: async (u, init) => {
          reqUrls.push(u);
          if (init?.body) reqBodies.push(JSON.parse(init.body));
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            text: async () => JSON.stringify({ results: [], total: 0 }),
            arrayBuffer: async () => new Uint8Array(32).buffer,
          };
        },
      });
      await wc.searchLibrary('j1', 'l1', { query: 'x', limit: 64, offset: 16 });
      await wc.searchMusic({ query: 'y', limit: 64, offset: 32 });
      await wc.searchMedia({ kind: 'video', query: 'z', limit: 32, offset: 8 });
      await wc.generateImage({ jobId: 'j1', leaseToken: 'l1', prompt: 'hi', width: 1024, height: 1024, steps: 28 });
      assert.ok(reqUrls[0].includes('limit=64') && reqUrls[0].includes('offset=16'));
      assert.ok(reqUrls[1].includes('limit=64') && reqUrls[1].includes('offset=32'));
      assert.ok(reqUrls[2].includes('limit=32') && reqUrls[2].includes('offset=8'));
      assert.equal(reqBodies[0].width, 1024);
      assert.equal(reqBodies[0].height, 1024);
      assert.equal(reqBodies[0].steps, 28);
    } finally {
      await bridge.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- ITEM 7: preview.mjs Seek & Timeout Parity ----
  it('Item 7: preview.mjs uses 120s goto timeout, 1500ms video seek timeout, requestVideoFrameCallback, and double-rAF', () => {
    const tmp = makeTmpDir('pf-v1114-prev-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      stageDirectorWorkspace({
        bundle: { render_profile: { width: 1080, height: 1920, fps: 30 }, brief: {} },
        workDir,
        runtime: { ffmpegPath: 'ffmpeg', playwrightRef: '/fake/playwright' },
        hostInfo: {},
      });
      const prevSrc = readFileSync(path.join(workDir, 'preview.mjs'), 'utf8');
      assert.ok(prevSrc.includes('timeout: 120_000'), 'page.goto timeout must be 120_000');
      assert.equal(prevSrc.includes('timeout: 30_000'), false);
      assert.ok(prevSrc.includes('setTimeout(finish, 1500)'), 'video seek timeout must be 1500ms');
      assert.ok(prevSrc.includes('requestVideoFrameCallback'), 'preview.mjs must await requestVideoFrameCallback');
      assert.ok(prevSrc.includes('requestAnimationFrame(() => requestAnimationFrame(r))'), 'preview.mjs must await double-rAF');
      execFileSync(process.execPath, ['--check', path.join(workDir, 'preview.mjs')]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- ITEM 8: Stage 4 Lossless PNG + 32 MiB HTML Proxy-Scan Cap ----
  it('Item 8: Stage 4 uses lossless PNG capture & PNG image2pipe BT.709 encode, and extractReferencedVideos scans HTML > 2 MiB (up to 32 MiB)', async () => {
    const tmp = makeTmpDir('pf-v1114-png-');
    try {
      // 1. captureFrameWithRetry defaults to high-quality fast JPEG q=95 (F667) and supports explicit PNG mode
      const cdpCalls = [];
      const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const capDefault = await captureFrameWithRetry({
        cdp: {
          send: async (method, params) => {
            cdpCalls.push({ method, params });
            return { data: fakeJpg.toString('base64') };
          },
        },
        page: null,
        stepTimeoutMs: 5000,
        frameIndex: 0,
        totalFrames: 10,
        cdpUseOptimizeForSpeed: true,
      });
      assert.equal(cdpCalls[0].params.format, 'jpeg');
      assert.equal(cdpCalls[0].params.quality, 95);
      assert.equal(cdpCalls[0].params.optimizeForSpeed, true);
      assert.deepEqual(capDefault.frameBuf, fakeJpg);

      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const capPng = await captureFrameWithRetry({
        cdp: {
          send: async (method, params) => {
            cdpCalls.push({ method, params });
            return { data: fakePng.toString('base64') };
          },
        },
        page: null,
        stepTimeoutMs: 5000,
        frameIndex: 0,
        totalFrames: 10,
        captureFormat: 'png',
        cdpUseOptimizeForSpeed: true,
      });
      assert.equal(cdpCalls[1].params.format, 'png');
      assert.equal(cdpCalls[1].params.quality, undefined);
      assert.equal(cdpCalls[1].params.optimizeForSpeed, true);
      assert.deepEqual(capPng.frameBuf, fakePng);

      // 2. buildPngEncodeArgs emits image2pipe -vcodec png + clean BT.709 TV-range yuv420p E2E
      const outMp4 = path.join(tmp, 'png_pipe.mp4');
      const encArgs = buildPngEncodeArgs({
        targetWidth: 320,
        targetHeight: 180,
        targetFps: 30,
        threads: 2,
        videoOnlyPath: outMp4,
        videoEncoder: 'libx264',
      });
      assert.equal(encArgs[encArgs.indexOf('-f') + 1], 'image2pipe');
      assert.equal(encArgs[encArgs.indexOf('-vcodec') + 1], 'png');

      const genFrame = (color) => spawnSync('ffmpeg', [
        '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:d=0.04`,
        '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
      ]).stdout;
      const frames = Buffer.concat([genFrame('#159cff'), genFrame('#ff5500'), genFrame('#22cc88')]);
      const enc = spawnSync('ffmpeg', encArgs, { input: frames });
      assert.equal(enc.status, 0, `PNG pipe encode failed: ${enc.stderr?.toString()?.slice(-300)}`);
      const pr = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-print_format', 'json', outMp4], { encoding: 'utf8' });
      const vs = JSON.parse(pr.stdout).streams[0];
      assert.equal(vs.pix_fmt, 'yuv420p');
      assert.equal(vs.color_range, 'tv');
      assert.equal(vs.color_space, 'bt709');
      assert.equal(vs.color_primaries, 'bt709');
      assert.equal(vs.color_transfer, 'bt709');

      // 3. extractReferencedVideos scans HTML > 2 MiB (e.g. 3 MiB embedded SVG/data)
      const workDir = path.join(tmp, 'bigwork');
      mkdirSync(path.join(workDir, 'assets'), { recursive: true });
      const pad = 'A'.repeat(3 * 1024 * 1024);
      const htmlPath = path.join(workDir, 'index.html');
      writeFileSync(htmlPath, `<!doctype html><html><body><!-- ${pad} --><video src="assets/big_ref.mp4"></video></body></html>`);
      const extracted = extractReferencedVideos(workDir, { htmlPath });
      assert.equal(extracted.mode, 'referenced');
      assert.equal(extracted.basenames.has('big_ref.mp4'), true, 'HTML > 2 MiB must still be scanned under 32 MiB cap');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- ITEM 9: Uncuff render_blender.mjs ----
  it('Item 9: render_blender.mjs raises --frames to 900, --samples to 512, timeout >= 900s, and encodes MP4 with GOP=1', () => {
    const src = buildRenderBlenderHelperScript({ blenderPath: '/usr/bin/blender', ffmpegPath: 'ffmpeg' });
    assert.ok(src.includes('Math.min(900,'), '--frames cap must be 900');
    assert.ok(src.includes('Math.min(512,'), '--samples cap must be 512');
    assert.ok(src.includes('900_000'), 'Blender timeout must be >= 900s');
    assert.ok(src.includes("'-g', '1', '-keyint_min', '1'"), 'Blender MP4 must encode with GOP=1');
    assert.equal(src.includes("'-g', '15'"), false);
  });

  // ---- ITEM 10: Pre-Render Verification Gate + 6000-char Diagnostic + 2 Quality-Gate Retries ----
  it('Item 10: runV2Director auto-continues SAME session on preview_qa.json errors or missing packaging.json, preserves 6000-char extraDiagnostic, and pipeline allows 2 QualityGate re-author retries', async () => {
    const tmp = makeTmpDir('pf-v1114-gate-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });

      // 1. Direct inspectPreRenderQaFailures checks
      writeFileSync(path.join(workDir, 'preview_qa.json'), JSON.stringify({
        ok: true,
        errors: ['pageerror: ReferenceError: foo is not defined'],
        broken_images: ['assets/missing.png'],
        broken_videos: ['assets/bad.mp4'],
        missing_mix_files: ['assets/sfx/nope.wav'],
      }));
      const f1 = inspectPreRenderQaFailures(workDir);
      assert.equal(f1.length, 5, 'Should report runtime errors, broken_images, broken_videos, missing_mix_files, and missing packaging.json');

      // 2. runV2Director auto-continues SAME session and succeeds once fixed
      const promptsSeen = [];
      const argsSeen = [];
      let pass = 0;
      const res = await runV2Director({
        bundle: {
          job_id: 'job-qa-gate',
          render_profile: { width: 1080, height: 1920, fps: 30 },
          brief: { title: 'QA Gate' },
        },
        workDir,
        hostInfo: { claude_path: '/fake/claude', codex_path: null },
        runProcessFn: async (_cmd, args, opts) => {
          pass += 1;
          argsSeen.push(args);
          promptsSeen.push(opts.input);
          if (pass === 1) {
            writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
            writeFileSync(path.join(workDir, 'preview_qa.json'), JSON.stringify({
              ok: true,
              errors: ['pageerror: broken'],
              broken_images: ['assets/gone.png'],
              broken_videos: [],
              missing_mix_files: [],
            }));
            // Deliberately omit packaging.json on pass 1
            return { stdout: '', stderr: '' };
          }
          // Pass 2 fixes preview_qa.json and writes valid packaging.json
          writeFileSync(path.join(workDir, 'preview_qa.json'), JSON.stringify({
            ok: true, errors: [], broken_images: [], broken_videos: [], missing_mix_files: [],
          }));
          writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'Fixed', text: 'Clean', hashtags: [], cover_time_s: 1.25 }));
          return { stdout: '', stderr: '' };
        },
        isResumableJobErrorFn: () => false,
        buildSanitizedPackagingFn: (p, b) => buildSanitizedPackaging(p, b),
        extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t || 'Fixed',
      });

      assert.equal(res.authoredBy, 'claude');
      assert.equal(pass, 2, 'Director must auto-continue SAME session on QA failure');
      assert.ok(argsSeen[1].includes('--resume'), 'Pass 2 must resume the exact same session');
      assert.ok(promptsSeen[1].includes('pageerror: broken'));
      assert.ok(promptsSeen[1].includes('assets/gone.png'));
      assert.ok(promptsSeen[1].includes('packaging.json is missing'));

      // 3. extraDiagnostic preserved up to 6000 chars (not 1200)
      const longDiag = 'D'.repeat(4500) + '_TAIL_MARKER';
      const promptWithDiag = buildV2DirectorPrompt({
        bundle: { brief: { title: 'Diag' }, director_brief: 'Server brief' },
        staged: { width: 1080, height: 1920, fps: 30, durationS: 5, isEditMode: false, stagedAssets: { music: [], sfx: [], fonts: [], user_assets: [], template_html_graphics: [] }, tools: {} },
        wordsManifest: { duration_s: 5 },
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t,
        extraDiagnostic: longDiag,
      });
      assert.ok(promptWithDiag.includes('_TAIL_MARKER'), 'extraDiagnostic must not truncate at 1200 chars');

      // 4. executeJob allows up to 2 QualityGate re-author retries (3 total author passes)
      let authorAttempts = 0;
      let renderAttempts = 0;
      const jobDir = path.join(tmp, 'job-qg2');
      mkdirSync(jobDir, { recursive: true });
      const fakeReel = path.join(tmp, 'reel.mp4');
      const fakePoster = path.join(tmp, 'poster.jpg');
      writeFileSync(fakeReel, Buffer.alloc(1024, 1));
      writeFileSync(fakePoster, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      const fakeClient = {
        getBundle: async () => ({
          job_id: 'job-qg2',
          render_profile: { width: 1080, height: 1920, fps: 30 },
          brief: { title: 'QG2', script_text: 'Hi' },
          assets: [],
        }),
        reportProgress: async () => ({}),
        getUploadUrls: async () => ({
          uploads: {
            'reel.mp4': { url: 'https://upload/reel' },
            'poster.jpg': { url: 'https://upload/poster' },
            'packaging.json': { url: 'https://upload/pkg' },
          },
        }),
        uploadFile: async () => ({}),
        completeJob: async () => ({ ok: true }),
      };
      await executeJob({
        client: fakeClient,
        claim: { job_id: 'job-qg2', lease_token: 'lt-1', upload_targets: {} },
        runtime: { ffmpegPath: 'ffmpeg', jobsDir: jobDir },
        hostInfo: {},
        dryRun: true,
        sleepFn: async () => {},
        voiceFn: async () => ({ engine: 'none', audioPath: null }),
        transcribeFn: async ({ workDir: wd }) => {
          const wp = path.join(wd, 'words.json');
          writeFileSync(wp, JSON.stringify({ duration_s: 3, words: [], phrases: [] }));
          return { wordsPath: wp, manifest: { duration_s: 3, words: [], phrases: [] } };
        },
        authorFn: async ({ workDir: wd }) => {
          authorAttempts += 1;
          const hp = path.join(wd, 'index.html');
          const pp = path.join(wd, 'packaging.json');
          writeFileSync(hp, '<!doctype html><html><body>OK</body></html>');
          writeFileSync(pp, JSON.stringify({ title: 'QG2', text: 'Ok', hashtags: [] }));
          return { htmlPath: hp, pkgPath: pp, mixPath: null, mixManifest: null, authoredBy: 'claude' };
        },
        renderFn: async ({ outDir }) => {
          renderAttempts += 1;
          if (renderAttempts <= 2) {
            throw new QualityGateError(`Quality gate failure attempt ${renderAttempts}`);
          }
          mkdirSync(outDir, { recursive: true });
          const rp = path.join(outDir, 'reel.mp4');
          const pp = path.join(outDir, 'poster.jpg');
          writeFileSync(rp, readFileSync(fakeReel));
          writeFileSync(pp, readFileSync(fakePoster));
          return { reelPath: rp, posterPath: pp, fps: 30, width: 1080, height: 1920, durationS: 3, totalFrames: 90 };
        },
      });
      assert.equal(authorAttempts, 3, 'Must allow 2 quality-gate re-author retries (1 initial + 2 retries = 3)');
      assert.equal(renderAttempts, 3);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- ITEM 11: Voice Synthesis Quality & No Gender Flip ----
  it('Item 11: Edge-TTS uses 96kbitrate, ZERO cross-gender fallbacks, and Kokoro timeout scales dynamically with script length', async () => {
    const tmp = makeTmpDir('pf-v1114-voice-');
    try {
      // 1. Kokoro dynamic timeout: max(180000, chars * 180)
      assert.equal(computeKokoroTimeoutMs('short text'), 180_000);
      assert.equal(computeKokoroTimeoutMs('a'.repeat(2000)), 360_000);

      // 2. No cross-gender swaps in EDGE_VOICE_FALLBACKS
      assert.equal(EDGE_VOICE_FALLBACKS['ru-RU-DmitryNeural'], undefined, 'DmitryNeural must NOT flip to SvetlanaNeural');
      assert.notEqual(EDGE_VOICE_FALLBACKS['ru-RU-SvetlanaNeural'], 'ru-RU-DmitryNeural', 'SvetlanaNeural must NOT flip to DmitryNeural');

      // 3. Edge-TTS requests audio-24khz-96kbitrate-mono-mp3 and never flips DmitryNeural to female
      const sent = [];
      const voicesTried = [];
      class FakeEdgeWs {
        constructor() {
          this._l = {};
          queueMicrotask(() => this._emit('open', {}));
        }
        addEventListener(ev, fn) { (this._l[ev] ||= []).push(fn); }
        _emit(ev, payload) { for (const fn of (this._l[ev] || [])) fn(payload); }
        send(msg) {
          sent.push(msg);
          const m = String(msg).match(/name='([^']+)'/);
          if (m) voicesTried.push(m[1]);
          if (String(msg).includes('Path:ssml')) {
            const header = 'Path:audio\r\nContent-Type:audio/mpeg\r\n\r\n';
            const frame = Buffer.concat([Buffer.from([0, header.length]), Buffer.from(header), Buffer.from('FAKE_MP3_BYTES')]);
            queueMicrotask(() => {
              this._emit('message', { data: frame });
              this._emit('message', { data: 'Path:turn.end\r\n\r\n' });
            });
          }
        }
        close() {}
      }
      const outMp3 = path.join(tmp, 'edge.mp3');
      const res = await synthesizeWithEdgeTts({
        text: 'Привет мир',
        outPath: outMp3,
        voice: 'ru-RU-DmitryNeural',
        language: 'ru',
        WebSocketCtor: FakeEdgeWs,
      });
      assert.equal(res.voiceId, 'ru-RU-DmitryNeural');
      assert.ok(sent[0].includes('audio-24khz-96kbitrate-mono-mp3'), 'Edge-TTS must use 96kbitrate format');
      assert.equal(sent[0].includes('48kbitrate'), false);

      // Verify prepareVoiceTrack forwards dynamic timeoutMs to kokoroFn
      let seenKokoroTimeout = null;
      await prepareVoiceTrack({
        brief: { script_text: 'x'.repeat(1500), language: 'en' },
        workDir: tmp,
        runtime: { ffmpegPath: 'ffmpeg' },
        kokoroFn: async (opts) => {
          seenKokoroTimeout = opts.timeoutMs;
          return { engine: 'kokoro', voiceId: opts.voice, audioPath: path.join(tmp, 'voice.wav') };
        },
      });
      assert.equal(seenKokoroTimeout, 270_000);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- ITEM 12: Honor packaging.json.cover_time_s for poster.jpg ----
  it('Item 12: buildSanitizedPackaging preserves cover_time_s and renderV2Timeline extracts poster.jpg at cover_time_s (E2E)', async (t) => {
    const tmp = makeTmpDir('pf-v1114-cover-');
    try {
      const sanitized = buildSanitizedPackaging({ title: 'Cover Test', text: 'Desc', hashtags: ['#test'], cover_time_s: 1.5 }, {});
      assert.equal(sanitized.cover_time_s, 1.5);
      const badSan = buildSanitizedPackaging({ title: 'Cover Test', text: 'Desc', hashtags: [], cover_time_s: -1 }, {});
      assert.equal(badSan.cover_time_s, undefined);

      const wd = path.join(tmp, 'work');
      mkdirSync(wd, { recursive: true });
      writeFileSync(path.join(wd, 'packaging.json'), JSON.stringify({ title: 'T', cover_time_s: 1.5 }));
      assert.equal(resolveCoverTimeFromPackaging(wd, 3.0), 1.5);
      assert.equal(resolveCoverTimeFromPackaging(wd, 1.0), null, 'cover_time_s > durationS must fall back to null');

      const pwRef = findPlaywrightRef();
      if (!pwRef) {
        t.skip('Playwright not installed in test env');
        return;
      }

      // E2E renderV2Timeline: red for t < 0.7s, bright green around t = 1.0s (cover_time_s), blue for t > 1.3s
      const htmlPath = path.join(wd, 'index.html');
      writeFileSync(htmlPath, `<!doctype html><html><body style="margin:0;overflow:hidden;">
        <canvas id="c" width="320" height="180"></canvas>
        <script>
          const ctx = document.getElementById('c').getContext('2d');
          window.__panfluenceSeek = (t) => {
            if (t < 0.7) ctx.fillStyle = '#e61919';
            else if (t < 1.3) ctx.fillStyle = '#19e619';
            else ctx.fillStyle = '#1919e6';
            ctx.fillRect(0, 0, 320, 180);
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(Math.round(t * 100), 40, 40, 40);
          };
          window.__panfluenceSeek(0);
        </script>
      </body></html>`);
      writeFileSync(path.join(wd, 'packaging.json'), JSON.stringify({ title: 'Green Cover', text: 'Test', hashtags: [], cover_time_s: 1.0 }));
      const outDir = path.join(tmp, 'out');
      mkdirSync(outDir, { recursive: true });
      const rendered = await renderV2Timeline({
        htmlPath,
        workDir: wd,
        outDir,
        runtime: { ffmpegPath: 'ffmpeg', playwrightRef: pwRef },
        durationSeconds: 2.0,
        width: 320,
        height: 180,
        fps: 10,
        lanes: 1,
        enableFastSeekProxies: false,
      });
      // poster.jpg must be a valid JPEG and dominantly GREEN (from t=1.0s)!
      const posterHead = readFileSync(rendered.posterPath).subarray(0, 3);
      assert.deepEqual([...posterHead], [0xff, 0xd8, 0xff], 'poster.jpg must be valid JPEG even with lossless PNG Stage 4 pipe');
      const rgb = spawnSync('ffmpeg', ['-v', 'error', '-i', rendered.posterPath, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']).stdout;
      const [r, g, b] = [rgb[0], rgb[1], rgb[2]];
      assert.ok(g > r + 80 && g > b + 80, `Expected GREEN poster from cover_time_s=1.0s, got rgb(${r},${g},${b})`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- ITEM 13: Remove Fallback Prompt & Packaging Caps ----
  it('Item 13: removes sfx.slice(0,24), instructions 6000, script 3200, wishes 1500, Hero 1400, and _flattenBriefValue 32-item truncations', () => {
    const manySfx = Array.from({ length: 30 }, (_, i) => ({ file: `assets/sfx/s_${i}.wav`, category: 'hit' }));
    const longInst = 'I'.repeat(7000) + '_INST_END';
    const longScript = 'S'.repeat(4000) + '_SCRIPT_END';
    const longWishes = 'W'.repeat(2000) + '_WISHES_END';
    const longHero = { bio: 'H'.repeat(2000) + '_HERO_END' };

    const heroSummary = buildHeroContextSummary({ brand_name: 'Acme', hero: longHero });
    assert.ok(heroSummary.includes('_HERO_END'), 'Hero summary must not truncate at 1400 chars');

    const prompt = buildV2DirectorPrompt({
      bundle: {
        template: { instructions: longInst },
        brief: { title: 'Uncapped', script_text: longScript, wishes: longWishes, hero: longHero },
      },
      staged: {
        width: 1080,
        height: 1920,
        fps: 30,
        durationS: 10,
        isEditMode: false,
        stagedAssets: { music: [], sfx: manySfx, fonts: [], user_assets: [], template_html_graphics: [] },
        tools: {},
      },
      wordsManifest: { duration_s: 10 },
      buildHeroContextSummaryFn: buildHeroContextSummary,
      sanitizeSocialTitleFn: (t) => t,
    });
    assert.ok(prompt.includes('assets/sfx/s_29.wav'), 'All 30 SFX must be listed (no slice(0,24))');
    assert.ok(prompt.includes('_INST_END'), 'Template instructions must not truncate at 6000');
    assert.ok(prompt.includes('_SCRIPT_END'), 'Script must not truncate at 3200');
    assert.ok(prompt.includes('_WISHES_END'), 'Wishes must not truncate at 1500');
    assert.ok(prompt.includes('_HERO_END'), 'Hero must not truncate at 1400');

    // _flattenBriefValue traverses beyond 32 array items
    const manyItems = Array.from({ length: 45 }, (_, i) => (i === 44 ? 'panfluence_item_45' : `k${i}`));
    const excerpt = buildPromoPreservingExcerpt({ notes: manyItems }, { maxChars: 1200 });
    assert.ok(excerpt.includes('panfluence_item_45'), '_flattenBriefValue must not truncate arrays at 32 items');
  });

  it('R1/R2 review regressions: clampNum null/bool fallback, Whisper leading-dash guard, Codex exec-vs-resume --ignore-user-config probe, QA gate ok=false + dedicated budget, listen_audio reference.mp4 block & no tmp leak', async () => {
    const tmp = makeTmpDir('pf-v1114-r1r2-');
    try {
      // 1. resolveLocalWhisperCliModel rejects leading-dash flag injection
      assert.equal(resolveLocalWhisperCliModel('--evil-flag', {}), 'small');
      assert.equal(resolveLocalWhisperCliModel(null, { PANFLUENCE_WHISPER_CLI_MODEL: '-o' }), 'small');
      assert.equal(resolveLocalWhisperCliModel(null, { PANFLUENCE_WHISPER_MODEL: '--device' }), 'small');

      // 2. clampNum in sanitizeMixManifest rejects null / '' / boolean (does NOT coerce to 0 dB)
      const workDir = path.join(tmp, 'work');
      mkdirSync(path.join(workDir, 'assets', 'music'), { recursive: true });
      mkdirSync(path.join(workDir, 'assets', 'sfx'), { recursive: true });
      makeToneWav(path.join(workDir, 'assets', 'music', 'm.wav'), { freq: 220, durationS: 1.0, volume: 0.2 });
      makeToneWav(path.join(workDir, 'assets', 'sfx', 's.wav'), { freq: 660, durationS: 0.2, volume: 0.2 });
      const sanNull = sanitizeMixManifest({
        music: { file: 'assets/music/m.wav', volume_db: null, duck_db: '', fade_in_s: false, fade_out_s: null, start_offset_s: null },
        sfx: [{ file: 'assets/sfx/s.wav', at_s: 0.5, volume_db: null }],
      }, workDir, {}, 5);
      assert.equal(sanNull.music.volume_db, -16);
      assert.equal(sanNull.music.duck_db, 0);
      assert.equal(sanNull.music.fade_in_s, 0.35);
      assert.equal(sanNull.music.fade_out_s, 0.9);
      assert.equal(sanNull.sfx[0].volume_db, -10);

      // 3. Codex --ignore-user-config probed per subcommand (exec vs exec resume)
      const fakeCodexSplit = path.join(tmp, 'codex-split');
      writeFileSync(
        fakeCodexSplit,
        '#!/bin/sh\nif [ "$1" = "exec" ] && [ "$2" = "resume" ]; then echo "Usage: codex exec resume --skip-git-repo-check"; else echo "Usage: codex exec --ignore-user-config"; fi\n',
        { mode: 0o755 },
      );
      assert.equal(supportsCodexIgnoreUserConfig(fakeCodexSplit, { subcommand: 'exec' }), true);
      assert.equal(supportsCodexIgnoreUserConfig(fakeCodexSplit, { subcommand: 'resume' }), false);

      // 4. inspectPreRenderQaFailures flags qa.ok === false even when errors is empty
      writeFileSync(path.join(workDir, 'preview_qa.json'), JSON.stringify({ ok: false, errors: [], broken_images: [], broken_videos: [], missing_mix_files: [] }));
      writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'Ok', text: 'Ok', hashtags: [] }));
      const qaFails = inspectPreRenderQaFailures(workDir);
      assert.ok(qaFails.some((m) => m.includes('ok=false')));

      // 5. listen_audio.mjs blocks reference.mp4 (logical & symlink realpath basename) and uses process.exitCode (no process.exit inside try/catch)
      const listenSrc = buildListenAudioHelperScript({ ffmpegPath: 'ffmpeg', inputsDir: tmp });
      assert.equal(listenSrc.includes('process.exit(1)'), false, 'listen_audio must use process.exitCode = 1 so finally cleans up tmpDir');
      const listenPath = path.join(workDir, 'listen_audio.mjs');
      writeFileSync(listenPath, listenSrc);
      const refMp4 = path.join(tmp, 'reference.mp4');
      writeFileSync(refMp4, 'fake');
      symlinkSync(refMp4, path.join(workDir, 'assets', 'innocent.mp4'));
      const blockedRes = spawnSync(process.execPath, [listenPath, 'assets/innocent.mp4'], { cwd: workDir, encoding: 'utf8' });
      assert.notEqual(blockedRes.status, 0, 'Symlink targeting reference.mp4 basename must be blocked');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
