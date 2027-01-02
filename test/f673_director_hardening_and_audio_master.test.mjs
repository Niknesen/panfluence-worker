// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  computeDirectorTimeBudgets,
  DIRECTOR_IDLE_TIMEOUT_MS,
  DIRECTOR_LONG_FORM_DURATION_S,
  DIRECTOR_LONG_FORM_MAX_TOTAL_BUDGET_MS,
  DIRECTOR_LONG_FORM_TOTAL_BUDGET_MS,
  DIRECTOR_MAX_TIMEOUT_MS,
  DIRECTOR_STANDARD_TOTAL_BUDGET_MS,
  MAX_OUTER_CEILING_CONTINUATIONS,
  runV2Director,
  sanitizeMixManifest,
} from '../src/director.mjs';
import { buildSanitizedPackaging, runProcess } from '../src/pipeline.mjs';
import { mixMasterAudio } from '../src/render.mjs';
import { startDirectorMediaBridge } from '../src/tools.mjs';

function makeTmpDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function probeLoudnormJson(wavPath) {
  const res = spawnSync(
    'ffmpeg',
    [
      '-nostats', '-hide_banner',
      '-i', wavPath,
      '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json',
      '-f', 'null', '-',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(res.status, 0, `ffmpeg loudnorm probe failed: ${res.stderr}`);
  const m = String(res.stderr || '').match(/\{[\s\S]*?"input_i"[\s\S]*?\}/);
  assert.ok(m, `Expected loudnorm JSON in stderr: ${res.stderr}`);
  return JSON.parse(m[0]);
}

describe('F673: Never-Kill-Mid-Fly Director Hardening + Audio Mastering/SFX Telemetry', () => {
  it('computes proportional outer total budgets for standard (<75s) and long-form (>=75s) jobs while keeping idle watchdog at 8m', () => {
    const std = computeDirectorTimeBudgets({ durationS: 30 });
    assert.equal(std.isLongForm, false);
    assert.equal(std.effectiveMaxTimeoutMs, DIRECTOR_MAX_TIMEOUT_MS);
    assert.equal(std.effectiveIdleTimeoutMs, DIRECTOR_IDLE_TIMEOUT_MS);
    assert.equal(std.providerTotalBudgetMs, DIRECTOR_STANDARD_TOTAL_BUDGET_MS);

    const lf75 = computeDirectorTimeBudgets({ durationS: DIRECTOR_LONG_FORM_DURATION_S });
    assert.equal(lf75.isLongForm, true);
    assert.equal(lf75.effectiveMaxTimeoutMs, DIRECTOR_MAX_TIMEOUT_MS);
    assert.equal(lf75.effectiveIdleTimeoutMs, DIRECTOR_IDLE_TIMEOUT_MS);
    assert.equal(lf75.providerTotalBudgetMs, DIRECTOR_LONG_FORM_TOTAL_BUDGET_MS);

    const lf180 = computeDirectorTimeBudgets({ durationS: 180 });
    assert.equal(lf180.isLongForm, true);
    assert.ok(lf180.providerTotalBudgetMs > DIRECTOR_LONG_FORM_TOTAL_BUDGET_MS);
    assert.ok(lf180.providerTotalBudgetMs <= DIRECTOR_LONG_FORM_MAX_TOTAL_BUDGET_MS);

    const lfHuge = computeDirectorTimeBudgets({ durationS: 900 });
    assert.equal(lfHuge.providerTotalBudgetMs, DIRECTOR_LONG_FORM_MAX_TOTAL_BUDGET_MS);
  });

  it('preserves warm Claude session via --resume on outer-ceiling timeout when active progress was made (up to 2 continuations, never cold Codex fallback)', async () => {
    const tmp = makeTmpDir('pf-f673-claude-warm-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });

      let fakeNow = 1_000_000;
      const calls = [];
      let capturedSid = null;

      const res = await runV2Director({
        bundle: { job_id: 'f673-warm-claude', brief: { topic: 'YouTube long-form' } },
        wordsManifest: { duration_s: 120, words: [] },
        workDir,
        nowFn: () => fakeNow,
        hostInfo: { claude_path: '/fake/claude', codex_path: '/fake/codex' },
        runProcessFn: async (cmd, args, opts) => {
          calls.push({ cmd, args: [...args], input: opts.input, maxTimeoutMs: opts.maxTimeoutMs, idleTimeoutMs: opts.idleTimeoutMs });
          const n = calls.length;
          if (n === 1) {
            const sidIdx = args.indexOf('--session-id');
            capturedSid = sidIdx >= 0 ? args[sidIdx + 1] : null;
            mkdirSync(path.join(workDir, 'assets', 'generated'), { recursive: true });
            writeFileSync(path.join(workDir, 'assets', 'generated', 'plate_01.png'), Buffer.from('PNGDATA1'));
            fakeNow += 45 * 60_000;
            const err = new Error('Process timed out after 2700000ms: claude');
            err.isProcessTimeout = true;
            err.isOuterCeilingTimeout = true;
            throw err;
          }
          if (n === 2) {
            writeFileSync(path.join(workDir, 'assets', 'generated', 'plate_02.png'), Buffer.from('PNGDATA2'));
            fakeNow += 10 * 60_000;
            const err = new Error('Process timed out after 600000ms: claude');
            err.isProcessTimeout = true;
            err.isOuterCeilingTimeout = true;
            throw err;
          }
          writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
          writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'Warm Resumed', text: 'Done', hashtags: [] }));
          return { stdout: '', stderr: '' };
        },
        isResumableJobErrorFn: () => false,
        buildSanitizedPackagingFn: (p, b) => buildSanitizedPackaging(p, b),
        extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t,
      });

      assert.equal(res.authoredBy, 'claude', 'Must finish on warm Claude, NOT cold Codex');
      assert.equal(calls.length, 3, 'Expected initial + 2 warm resume turns');
      assert.ok(calls.every((c) => c.cmd === '/fake/claude'), 'Codex must NEVER be invoked');
      assert.ok(capturedSid, 'Claude session_id must be captured');
      assert.ok(calls[1].args.includes('--resume') && calls[1].args.includes(capturedSid), 'Turn 2 must --resume exact Claude session');
      assert.ok(calls[2].args.includes('--resume') && calls[2].args.includes(capturedSid), 'Turn 3 must --resume exact Claude session');
      assert.match(calls[1].input, /DO NOT regenerate existing assets/i);
      assert.equal(calls[0].maxTimeoutMs, DIRECTOR_MAX_TIMEOUT_MS);
      assert.ok(calls[1].maxTimeoutMs > 20 * 60_000, `Long-form 120s job should have >20m remaining budget on pass 1, got ${calls[1].maxTimeoutMs}`);
      assert.ok(existsSync(path.join(workDir, 'assets', 'generated', 'plate_01.png')), 'Generated assets must be preserved on disk');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves warm Codex session via exec resume on outer-ceiling timeout when active progress was made', async () => {
    const tmp = makeTmpDir('pf-f673-codex-warm-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      let fakeNow = 2_000_000;
      const calls = [];

      const res = await runV2Director({
        bundle: { job_id: 'f673-warm-codex', brief: { topic: 'Codex warm' } },
        wordsManifest: { duration_s: 90, words: [] },
        workDir,
        nowFn: () => fakeNow,
        hostInfo: { claude_path: null, codex_path: '/fake/codex' },
        runProcessFn: async (cmd, args, opts) => {
          calls.push({ cmd, args: [...args], input: opts.input, maxTimeoutMs: opts.maxTimeoutMs });
          if (calls.length === 1) {
            opts.onOutput?.('session_id: codex-warm-sid-42\n', 'stdout');
            writeFileSync(path.join(workDir, 'scene_plan.json'), '{"ok":true}');
            fakeNow += 45 * 60_000;
            const err = new Error('Process timed out after 2700000ms: codex');
            err.isProcessTimeout = true;
            err.isOuterCeilingTimeout = true;
            throw err;
          }
          writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
          writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'Codex Warm', text: 'Done', hashtags: [] }));
          return { stdout: '', stderr: '' };
        },
        isResumableJobErrorFn: () => false,
        buildSanitizedPackagingFn: (p, b) => buildSanitizedPackaging(p, b),
        extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t,
      });

      assert.equal(res.authoredBy, 'codex');
      assert.equal(calls.length, 2);
      assert.ok(calls[1].args.includes('resume') && calls[1].args.includes('codex-warm-sid-42'));
      assert.match(calls[1].input, /DO NOT regenerate existing assets/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does NOT grant warm outer-ceiling continuation when a process made zero disk/asset progress (falls back cleanly)', async () => {
    const tmp = makeTmpDir('pf-f673-no-progress-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      const calls = [];

      const res = await runV2Director({
        bundle: { job_id: 'f673-no-prog', brief: { topic: 'Stuck test' } },
        workDir,
        hostInfo: { claude_path: '/fake/claude', codex_path: '/fake/codex' },
        runProcessFn: async (cmd) => {
          calls.push(cmd);
          if (cmd === '/fake/claude') {
            const err = new Error('Process timed out after 2700000ms: claude');
            err.isProcessTimeout = true;
            err.isOuterCeilingTimeout = true;
            throw err;
          }
          writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
          writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'Fallback', text: 'Ok', hashtags: [] }));
          return { stdout: 'session_id: codex-fb-1\n', stderr: '' };
        },
        isResumableJobErrorFn: () => false,
        buildSanitizedPackagingFn: (p, b) => buildSanitizedPackaging(p, b),
        extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t,
      });

      assert.equal(res.authoredBy, 'codex');
      assert.deepEqual(calls, ['/fake/claude', '/fake/codex'], 'Stuck zero-progress Claude must NOT consume continuations');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('caps warm outer-ceiling continuations at MAX_OUTER_CEILING_CONTINUATIONS (2) even if progress continues', async () => {
    assert.equal(MAX_OUTER_CEILING_CONTINUATIONS, 2);
    const tmp = makeTmpDir('pf-f673-cap-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      let claudeCalls = 0;

      const res = await runV2Director({
        bundle: { job_id: 'f673-cap', brief: { topic: 'Cap test' } },
        wordsManifest: { duration_s: 120, words: [] },
        workDir,
        maxContinuations: 5,
        hostInfo: { claude_path: '/fake/claude', codex_path: '/fake/codex' },
        runProcessFn: async (cmd) => {
          if (cmd === '/fake/claude') {
            claudeCalls += 1;
            writeFileSync(path.join(workDir, `step_${claudeCalls}.txt`), `work-${claudeCalls}`);
            const err = new Error('Process timed out: claude');
            err.isProcessTimeout = true;
            err.isOuterCeilingTimeout = true;
            throw err;
          }
          writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
          writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'After cap', text: 'Ok', hashtags: [] }));
          return { stdout: 'session_id: codex-after-cap\n', stderr: '' };
        },
        isResumableJobErrorFn: () => false,
        buildSanitizedPackagingFn: (p, b) => buildSanitizedPackaging(p, b),
        extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t,
      });

      assert.equal(claudeCalls, 3, 'Initial attempt + 2 warm outer-ceiling continuations = 3 total Claude attempts');
      assert.equal(res.authoredBy, 'codex');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('excludes upstream generate-image HTTP wait time from idle watchdog while still killing truly idle processes', async () => {
    const tmp = makeTmpDir('pf-f673-idle-wait-');
    try {
      let releaseGen;
      const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
      const bridge = await startDirectorMediaBridge({
        client: {
          generateImage: () => new Promise((resolve) => {
            releaseGen = () => resolve(fakePng);
          }),
        },
        jobId: 'j-f673',
        leaseToken: 'lt-f673',
      });

      try {
        assert.equal(bridge.isImageGenInflight(), false);
        const reqPromise = fetch(`${bridge.url}/media/generate-image`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Panfluence-Bridge-Token': bridge.token,
          },
          body: JSON.stringify({ prompt: 'studio skyline', aspect: '16:9', size: 'fast', steps: 4 }),
        });

        for (let i = 0; i < 40 && !bridge.isImageGenInflight(); i += 1) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(bridge.isImageGenInflight(), true, 'Bridge must report in-flight generate-image');
        assert.equal(bridge.getActiveImageGenCount(), 1);

        const okRes = await runProcess(
          process.execPath,
          ['-e', 'setTimeout(() => { process.stdout.write("DONE"); }, 450);'],
          {
            cwd: tmp,
            idleTimeoutMs: 200,
            maxTimeoutMs: 4_000,
            activityPollMs: 40,
            isExternalWaitActive: () => bridge.isImageGenInflight(),
          },
        );
        assert.equal(okRes.stdout, 'DONE');

        releaseGen();
        const httpRes = await reqPromise;
        assert.equal(httpRes.status, 200);
        await httpRes.arrayBuffer();
        assert.equal(bridge.isImageGenInflight(), false);
        assert.equal(bridge.getActiveImageGenCount(), 0);
        assert.equal(bridge.getCompletedImageGenCount(), 1);

        await assert.rejects(
          () => runProcess(
            process.execPath,
            ['-e', 'setTimeout(() => {}, 10_000);'],
            {
              cwd: tmp,
              idleTimeoutMs: 200,
              maxTimeoutMs: 4_000,
              activityPollMs: 40,
              isExternalWaitActive: () => bridge.isImageGenInflight(),
            },
          ),
          (err) => Boolean(err?.isIdleTimeout),
          'Truly idle child must still be killed by idle watchdog',
        );
      } finally {
        await bridge.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('masters art/audio.wav with 2-pass EBU R128 true-peak <= -1.5 dBTP, reports accurate sfxCount, and falls back when art/audio.wav is silent or stale/truncated', async () => {
    const tmp = makeTmpDir('pf-f673-audio-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(path.join(workDir, 'art'), { recursive: true });
      mkdirSync(path.join(workDir, 'assets', 'sfx'), { recursive: true });

      const voiceWav = path.join(workDir, 'assets', 'voice.wav');
      const sfx1 = path.join(workDir, 'assets', 'sfx', 'whoosh.wav');
      const sfx2 = path.join(workDir, 'assets', 'sfx', 'hit.wav');
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-ar', '48000', '-ac', '2', voiceWav], { stdio: 'ignore' });
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.4', '-ar', '48000', '-ac', '2', sfx1], { stdio: 'ignore' });
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=0.4', '-ar', '48000', '-ac', '2', sfx2], { stdio: 'ignore' });

      const san = sanitizeMixManifest(
        {
          sfx: [
            { file: 'assets/sfx/whoosh.wav', at_s: 0.5, volume_db: -10 },
            { file: 'assets/sfx/hit.wav', at_s: 2.0, volume_db: -10 },
          ],
        },
        workDir,
        { music: [], sfx: [] },
        4.0,
      );

      // 1. Hot 0 dBFS art/audio.wav -> 2-pass EBU R128 mastering keeps TP <= -1.4 dBTP (not -0.64 dBTP!) AND reports real sfxCount=2 + usedMasterAudio=true
      const masterWav = path.join(workDir, 'art', 'audio.wav');
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=4,volume=0dB', '-ar', '48000', '-ac', '2', masterWav], { stdio: 'ignore' });
      const outMaster = path.join(tmp, 'out_master.wav');
      const resMaster = await mixMasterAudio({ voicePath: voiceWav, mixManifest: san, workDir, durationS: 4.0, outPath: outMaster, ffmpegPath: 'ffmpeg' });
      assert.equal(resMaster.usedMasterAudio, true);
      assert.equal(resMaster.sfxCount, 2, 'art/audio.wav passthrough must report real mix_manifest.json sfx_count, not hardcoded 0');
      const statsMaster = probeLoudnormJson(outMaster);
      const outTp = Number(statsMaster.input_tp);
      const outLufs = Number(statsMaster.input_i);
      assert.ok(outTp <= -1.4, `Expected true peak <= -1.4 dBTP after 2-pass loudnorm + level=disabled limiter, got ${outTp} dBTP`);
      assert.ok(outLufs >= -15.5 && outLufs <= -12.5, `Expected integrated loudness near -14 LUFS, got ${outLufs} LUFS`);

      // 2. Digital-silence art/audio.wav -> rejected when voice + mix_manifest SFX cues exist; falls back to full mix_manifest bus!
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=4', '-ar', '48000', '-ac', '2', masterWav], { stdio: 'ignore' });
      const outSilentFb = path.join(tmp, 'out_silent_fb.wav');
      const resSilentFb = await mixMasterAudio({ voicePath: voiceWav, mixManifest: san, workDir, durationS: 4.0, outPath: outSilentFb, ffmpegPath: 'ffmpeg' });
      assert.equal(resSilentFb.usedMasterAudio, false, 'Silent art/audio.wav must fall back to mix_manifest.json');
      assert.equal(resSilentFb.sfxCount, 2);
      const statsFb = probeLoudnormJson(outSilentFb);
      assert.ok(Number(statsFb.input_i) > -30, `Fallback mix must contain real audio, got ${statsFb.input_i} LUFS`);
      assert.ok(Number(statsFb.input_tp) <= -1.4, `Fallback mix true peak must also stay <= -1.4 dBTP, got ${statsFb.input_tp}`);

      // 3. Truncated/stale implicit art/audio.wav (0.6s on a 4.0s reel) -> rejected; falls back to mix_manifest.json!
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=0.6', '-ar', '48000', '-ac', '2', masterWav], { stdio: 'ignore' });
      const outTruncFb = path.join(tmp, 'out_trunc_fb.wav');
      const resTruncFb = await mixMasterAudio({ voicePath: voiceWav, mixManifest: san, workDir, durationS: 4.0, outPath: outTruncFb, ffmpegPath: 'ffmpeg' });
      assert.equal(resTruncFb.usedMasterAudio, false, 'Severely truncated implicit art/audio.wav must fall back to mix_manifest.json');
      assert.equal(resTruncFb.sfxCount, 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R1: sanitizeMixManifest after art/audio.wav preserves implicit vs explicit + opt-out, and handles hot 4kHz 0dBFS (measured_I > 0) without ffmpeg rc=222', async () => {
    const tmp = makeTmpDir('pf-f673-r1-audio-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(path.join(workDir, 'art'), { recursive: true });
      mkdirSync(path.join(workDir, 'assets', 'sfx'), { recursive: true });

      const voiceWav = path.join(workDir, 'assets', 'voice.wav');
      const sfx1 = path.join(workDir, 'assets', 'sfx', 'whoosh.wav');
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-ar', '48000', '-ac', '2', voiceWav], { stdio: 'ignore' });
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.4', '-ar', '48000', '-ac', '2', sfx1], { stdio: 'ignore' });

      const masterWav = path.join(workDir, 'art', 'audio.wav');

      // 1. Truncated 0.6s implicit art/audio.wav ALREADY on disk BEFORE sanitizeMixManifest (real Stage 3 -> Stage 4 order!)
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=0.6', '-ar', '48000', '-ac', '2', masterWav], { stdio: 'ignore' });
      const sanImplicit = sanitizeMixManifest(
        { sfx: [{ file: 'assets/sfx/whoosh.wav', at_s: 0.5, volume_db: -10 }] },
        workDir,
        { music: [], sfx: [] },
        4.0,
      );
      assert.equal(sanImplicit.master_audio_path, 'art/audio.wav');
      assert.equal(sanImplicit.master_audio_explicit, false);
      const outImplicit = path.join(tmp, 'out_implicit_trunc.wav');
      const resImplicit = await mixMasterAudio({ voicePath: voiceWav, mixManifest: sanImplicit, workDir, durationS: 4.0, outPath: outImplicit, ffmpegPath: 'ffmpeg' });
      assert.equal(resImplicit.usedMasterAudio, false, 'Truncated implicit art/audio.wav must STILL fall back after sanitizeMixManifest');
      assert.equal(resImplicit.sfxCount, 1);

      // 2. Explicit opt-out (use_master_audio: false / master_audio_path: false) survives sanitizeMixManifest even when valid art/audio.wav exists
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=4', '-ar', '48000', '-ac', '2', masterWav], { stdio: 'ignore' });
      for (const optOut of [{ use_master_audio: false }, { master_audio_path: false }]) {
        const sanOptOut = sanitizeMixManifest(
          { ...optOut, sfx: [{ file: 'assets/sfx/whoosh.wav', at_s: 0.5, volume_db: -10 }] },
          workDir,
          { music: [], sfx: [] },
          4.0,
        );
        assert.equal(sanOptOut.use_master_audio, false);
        assert.equal(sanOptOut.master_audio_path, undefined);
        const outOpt = path.join(tmp, `out_optout_${Object.keys(optOut)[0]}.wav`);
        const resOpt = await mixMasterAudio({ voicePath: voiceWav, mixManifest: sanOptOut, workDir, durationS: 4.0, outPath: outOpt, ffmpegPath: 'ffmpeg' });
        assert.equal(resOpt.usedMasterAudio, false);
        assert.equal(resOpt.sfxCount, 1);
      }

      // 3. Hot 4kHz 0 dBFS art/audio.wav (K-weighting produces measured_I > 0, which crashes 2-pass linear loudnorm with rc=222 unless bounded)
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=4000:duration=4,volume=0dB', '-ar', '48000', '-ac', '2', masterWav], { stdio: 'ignore' });
      const sanHot = sanitizeMixManifest(
        { master_audio_path: 'art/audio.wav', sfx: [{ file: 'assets/sfx/whoosh.wav', at_s: 0.5, volume_db: -10 }] },
        workDir,
        { music: [], sfx: [] },
        4.0,
      );
      assert.equal(sanHot.master_audio_explicit, true);
      const outHot = path.join(tmp, 'out_hot_4khz.wav');
      const resHot = await mixMasterAudio({ voicePath: voiceWav, mixManifest: sanHot, workDir, durationS: 4.0, outPath: outHot, ffmpegPath: 'ffmpeg' });
      assert.equal(resHot.usedMasterAudio, true);
      assert.equal(resHot.sfxCount, 1);
      const statsHot = probeLoudnormJson(outHot);
      assert.ok(Number(statsHot.input_tp) <= -1.4, `Hot 4kHz master must stay <= -1.4 dBTP, got ${statsHot.input_tp}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R1: resumed session hitting outer-ceiling timeout with zero progress switches providers instead of launching a fresh 45m attempt', async () => {
    const tmp = makeTmpDir('pf-f673-r1-resume-ceil-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      const calls = [];

      const res = await runV2Director({
        bundle: { job_id: 'f673-r1-resume', brief: { topic: 'Resume ceiling' } },
        workDir,
        resumeSessionId: 'prev-claude-sid-99',
        resumeProvider: 'claude',
        hostInfo: { claude_path: '/fake/claude', codex_path: '/fake/codex' },
        runProcessFn: async (cmd) => {
          calls.push(cmd);
          if (cmd === '/fake/claude') {
            const err = new Error('Process timed out after 2700000ms: claude');
            err.isProcessTimeout = true;
            err.isOuterCeilingTimeout = true;
            throw err;
          }
          writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
          writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'Codex Rescue', text: 'Ok', hashtags: [] }));
          return { stdout: 'session_id: codex-rescue-1\n', stderr: '' };
        },
        isResumableJobErrorFn: () => false,
        buildSanitizedPackagingFn: (p, b) => buildSanitizedPackaging(p, b),
        extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t,
      });

      assert.equal(res.authoredBy, 'codex');
      assert.deepEqual(calls, ['/fake/claude', '/fake/codex'], 'Resumed Claude hitting outer ceiling with zero progress must NOT launch a fresh Claude session');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reports used_master_audio in Stage 5 completeJob metrics in pipeline.mjs', () => {
    const pipelineSrc = readFileSync(path.resolve('src/pipeline.mjs'), 'utf8');
    assert.match(pipelineSrc, /used_master_audio:\s*Boolean\(rendered\.audioMix\?\.usedMasterAudio\)/);
  });
});
