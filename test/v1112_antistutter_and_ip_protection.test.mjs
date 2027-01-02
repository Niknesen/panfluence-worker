import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_BUNDLE_TIMEOUT_MS, LocalWorkerClient } from '../src/client.mjs';
import {
  runV2Director,
  buildPreviewHelperScript,
  buildV2DirectorPrompt,
  sanitizeMixManifest,
  stageDirectorWorkspace,
} from '../src/director.mjs';
import {
  buildHeroContextSummary,
  classifyWorkerError,
  executeJob,
  runLocalAuthoring,
  sanitizeSocialDescription,
  sweepStaleJobDirs,
  wipeSensitiveJobFiles,
} from '../src/pipeline.mjs';
import {
  buildMjpegEncodeArgs,
  DEFAULT_VIDEO_SEEK_TIMEOUT_MS,
  mixMasterAudio,
  seekPageToTime,
  setupAndPreloadRenderPage,
  shouldTranscodeForFastSeek,
  startLocalAssetServer,
  WEBGL_PRESERVE_DRAWING_BUFFER_INIT_SCRIPT,
} from '../src/render.mjs';
import {
  buildFetchMediaHelperScript,
  buildListenAudioHelperScript,
  buildRenderBlenderHelperScript,
  findStyleRefLeak,
  startDirectorMediaBridge,
} from '../src/tools.mjs';
import { applyPostWhisperVocabulary } from '../src/transcribe.mjs';

function makeTmpDir(prefix = 'pf-v1112-') {
  const dir = path.join(os.tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('v1.1.12 F640 anti-stutter, Cloud V2 parity, and full IP protection', () => {
  it('short clips <=45s require GOP=1 all-intra while long clips >45s allow GOP<=15; BT.709 setparams in Stage 4 encode', () => {
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 1080, height: 1920, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 15, fps: 30, durationS: 12 },
        { ext: '.mp4', targetFps: 30 },
      ),
      { needed: true, reason: 'long_gop' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 1080, height: 1920, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 1, fps: 30, durationS: 12 },
        { ext: '.mp4', targetFps: 30 },
      ),
      { needed: false, reason: 'already_fast_seek' },
    );
    assert.deepEqual(
      shouldTranscodeForFastSeek(
        { hasVideo: true, width: 1080, height: 1920, videoCodec: 'h264', pixFmt: 'yuv420p', hasBFrames: 0, gopFrames: 15, fps: 30, durationS: 90 },
        { ext: '.mp4', targetFps: 30 },
      ),
      { needed: false, reason: 'already_fast_seek' },
    );

    const encArgs = buildMjpegEncodeArgs({
      input: 'pipe:0',
      targetWidth: 1080,
      targetHeight: 1920,
      targetFps: 30,
      threads: 2,
      videoOnlyPath: '/tmp/out.mp4',
      videoEncoder: 'h264_videotoolbox',
    });
    const vf = encArgs[encArgs.indexOf('-vf') + 1];
    assert.match(vf, /setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv/);
  });

  it('seekPageToTime defaults to 1500ms, never permanently quarantines visible readyState>=2 videos, awaits rVFC + double-rAF, and setupAndPreloadRenderPage injects preserveDrawingBuffer', async () => {
    assert.equal(DEFAULT_VIDEO_SEEK_TIMEOUT_MS, 1500);
    let visibleSeeks = 0;
    let brokenSeeks = 0;
    let vfcCalls = 0;
    let rafCalls = 0;

    const makeMockVideo = (id, { readyState = 4, neverResolves = false, withVfc = false } = {}) => {
      let ct = 0;
      const listeners = new Map();
      return {
        id,
        src: `assets/${id}.mp4`,
        currentSrc: `assets/${id}.mp4`,
        readyState,
        networkState: 1,
        duration: 20,
        error: null,
        seeking: false,
        dataset: {},
        pause() {},
        getBoundingClientRect() { return { width: 1080, height: 1920 }; },
        addEventListener(ev, cb) {
          if (!listeners.has(ev)) listeners.set(ev, new Set());
          listeners.get(ev).add(cb);
        },
        removeEventListener(ev, cb) { listeners.get(ev)?.delete(cb); },
        ...(withVfc ? {
          requestVideoFrameCallback(cb) {
            vfcCalls += 1;
            setTimeout(cb, 1);
          },
        } : {}),
        get currentTime() { return ct; },
        set currentTime(val) {
          ct = val;
          if (id === 'visibleSlow') visibleSeeks += 1;
          if (id === 'broken') brokenSeeks += 1;
          if (!neverResolves) {
            setTimeout(() => {
              for (const cb of [...(listeners.get('seeked') || [])]) cb();
            }, 1);
          }
        },
      };
    };

    const sharedWindow = {
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    };
    const vids = [
      makeMockVideo('visibleSlow', { readyState: 4, neverResolves: true }),
      makeMockVideo('broken', { readyState: 1, neverResolves: true }),
      makeMockVideo('fastVfc', { readyState: 4, neverResolves: false, withVfc: true }),
    ];

    const fakePage = {
      evaluate: async (fn, arg) => {
        const prevW = globalThis.window;
        const prevD = globalThis.document;
        const prevR = globalThis.requestAnimationFrame;
        globalThis.window = sharedWindow;
        globalThis.document = {
          querySelectorAll: (sel) => (sel === 'video' ? vids : []),
          querySelector: () => null,
          getAnimations: () => [],
        };
        globalThis.requestAnimationFrame = (cb) => { rafCalls += 1; setTimeout(cb, 1); };
        try {
          return await fn(arg);
        } finally {
          globalThis.window = prevW;
          globalThis.document = prevD;
          globalThis.requestAnimationFrame = prevR;
        }
      },
    };

    for (let i = 1; i <= 5; i += 1) {
      await seekPageToTime(fakePage, i * 0.5, { videoSeekTimeoutMs: 25, maxConsecutiveTimeouts: 3 });
    }
    assert.equal(visibleSeeks, 5, 'Visible readyState>=2 video must NEVER be permanently quarantined');
    assert.equal(brokenSeeks, 3, 'Broken readyState<2 video should still be quarantined after 3 timeouts');
    assert.ok(vfcCalls >= 5, 'Expected requestVideoFrameCallback to be awaited on seeked videos');
    assert.equal(rafCalls, 10, 'Expected double requestAnimationFrame per seekPageToTime call');

    let injectedScript = '';
    const preloadPage = {
      addInitScript: async (scr) => { injectedScript = String(scr || ''); },
      route: async () => {},
      on: () => {},
      goto: async () => {},
      evaluate: async () => {},
    };
    await setupAndPreloadRenderPage(preloadPage, { serverBaseUrl: 'http://127.0.0.1:9999', relHtml: 'index.html' });
    assert.equal(injectedScript, WEBGL_PRESERVE_DRAWING_BUFFER_INIT_SCRIPT);
    assert.match(injectedScript, /preserveDrawingBuffer:\s*true/);
  });

  it('DEFAULT_BUNDLE_TIMEOUT_MS is 180s and packaging promo_only guard NEVER auto-appends Made with Panfluence without promo_only===true', () => {
    assert.equal(DEFAULT_BUNDLE_TIMEOUT_MS, 180_000);

    const nonPromo = sanitizeSocialDescription('Three design habits that compound.', {
      promo_only: false,
      notes: 'Zero brand leaks, strictly no Panfluence mention anywhere.',
      wishes: ['No Panfluence credit'],
    });
    assert.equal(nonPromo.includes('Made with Panfluence'), false);

    const explicitPromo = sanitizeSocialDescription('Three design habits that compound.', {
      promo_only: true,
    });
    assert.equal(explicitPromo.includes('Made with Panfluence.'), true);
  });

  it('stageDirectorWorkspace stages template_sfx into assets/sfx/, stages reference.mp4 (403 blocked), writes full hero.json & listen_audio.mjs, and consumes server director_brief + Claude Agent/high/bypassPermissions flags', async () => {
    const tmp = makeTmpDir('pf-v1112-dir-');
    try {
      const inputsDir = path.join(tmp, 'inputs');
      const workDir = path.join(tmp, 'work');
      mkdirSync(path.join(inputsDir, 'template', 'sfx'), { recursive: true });
      const refMp4 = path.join(inputsDir, 'template', 'reference.mp4');
      writeFileSync(refMp4, Buffer.from('\x00\x00\x00\x18ftypmp42'));
      const sfxA = path.join(inputsDir, 'template', 'sfx', 'film_click.wav');
      const sfxB = path.join(inputsDir, 'template', 'sfx', 'tape_hiss.wav');
      writeFileSync(sfxA, Buffer.from('RIFF0000WAVE'));
      writeFileSync(sfxB, Buffer.from('RIFF0000WAVE'));

      const heroObj = {
        creator_name: 'Nadia Vance',
        brand: 'Northstar Studio',
        long_story: 'A'.repeat(2200),
      };
      const bundle = {
        job_id: 'job_v1112_dir',
        render_profile: { width: 1080, height: 1920, fps: 30 },
        director_brief: 'SERVER BRIEF: Craft a world-class film diary reel.',
        brief: {
          title: 'Film Diary',
          hero: heroObj,
          asks: ['Keep frame 1 warm', 'Line-by-line captions'],
          wishes: ['Intimate piano bed'],
        },
        template: {
          id: 'tpl_film_diary',
          instructions: ['Rule A from array', 'Rule B from array'],
        },
        capabilities: { user_library: true, media_search: true, sfx_library: true },
      };

      const staged = stageDirectorWorkspace({
        bundle,
        downloadedAssets: [
          { kind: 'template_preview', name: 'template/reference.mp4', localPath: refMp4 },
          { kind: 'template_sfx', name: 'template/sfx/film_click.wav', title: 'Film Click', localPath: sfxA },
          { kind: 'template_sfx', name: 'template/sfx/tape_hiss.wav', title: 'Tape Hiss', localPath: sfxB },
        ],
        wordsManifest: { duration_s: 12.0, duration_probed: true, words: [] },
        workDir,
        inputsDir,
        runtime: { playwrightRef: 'playwright', ffmpegPath: 'ffmpeg' },
        hostInfo: { blender_path: '/usr/bin/blender', python3_path: '/usr/bin/python3', has_pillow: true },
      });

      // 1. template_sfx staged into assets/sfx/ & stagedAssets.sfx
      assert.equal(staged.stagedAssets.sfx.length, 2);
      assert.equal(staged.stagedAssets.sfx[0].file, 'assets/sfx/film_click.wav');
      assert.equal(existsSync(path.join(workDir, 'assets', 'sfx', 'film_click.wav')), true);
      assert.equal(existsSync(path.join(workDir, 'assets', 'sfx', 'tape_hiss.wav')), true);

      // 2. Full reference.mp4 staged under _style_ref/reference.mp4 and blocked 403
      assert.equal(staged.stagedAssets.template_preview, '_style_ref/reference.mp4');
      assert.equal(existsSync(path.join(workDir, '_style_ref', 'reference.mp4')), true);
      assert.ok(findStyleRefLeak('<video src="_style_ref/reference.mp4"></video>'));
      const srv = await startLocalAssetServer(workDir, { allowedRoots: [workDir, inputsDir], blockedPaths: staged.blockedStyleRefPaths });
      try {
        const res = await fetch(`${srv.baseUrl}/_style_ref/reference.mp4`);
        assert.equal(res.status, 403);
      } finally {
        await srv.close();
      }

      // 3. Full untruncated hero.json & listen_audio.mjs staged
      const heroOnDisk = JSON.parse(readFileSync(path.join(workDir, 'hero.json'), 'utf8'));
      assert.equal(heroOnDisk.long_story.length, 2200);
      assert.equal(existsSync(path.join(workDir, 'listen_audio.mjs')), true);

      // 4. Server-provided director_brief consumed + factual Local Runtime Status appended
      const promptWithServer = buildV2DirectorPrompt({ bundle, staged, wordsManifest: { duration_s: 12.0 } });
      assert.ok(promptWithServer.startsWith('SERVER BRIEF: Craft a world-class film diary reel.'));
      assert.match(promptWithServer, /Local Runtime Status:/);
      assert.match(promptWithServer, /render_blender\.mjs/);
      assert.match(promptWithServer, /listen_audio\.mjs/);

      // 5. Fallback without server director_brief has zero hardcoded craft prose, lists reference.mp4 first, never says "inspect via ffprobe"
      const promptFallback = buildV2DirectorPrompt({
        bundle: { ...bundle, director_brief: undefined },
        staged,
        wordsManifest: { duration_s: 12.0 },
      });
      assert.match(promptFallback, /- Reference: `_style_ref\/reference\.mp4`/);
      assert.doesNotMatch(promptFallback, /inspect.*ffprobe/i);
      assert.match(promptFallback, /Rule A from array\nRule B from array/);
      assert.match(promptFallback, /Keep frame 1 warm\nLine-by-line captions/);

      // 6. Claude CLI invocation parity (Agent, --effort high, --strict-mcp-config, --setting-sources user, --permission-mode bypassPermissions, full env)
      const calls = [];
      await runV2Director({
        bundle,
        inputsDir,
        downloadedAssets: [],
        voiceResult: null,
        wordsManifest: { duration_s: 10.0, duration_probed: true, words: [] },
        workDir,
        runtime: { playwrightRef: 'playwright', ffmpegPath: 'ffmpeg' },
        hostInfo: { claude_path: '/usr/bin/claude', codex_path: '/usr/bin/codex', python3_path: '/usr/bin/python3' },
        runProcessFn: async (bin, args, opts) => {
          calls.push({ bin, args, env: opts.env });
          writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><div id="ok">hi</div></body></html>');
          writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'T', text: 'B', hashtags: [] }));
          return { stdout: '', stderr: '' };
        },
        isResumableJobErrorFn: () => false,
        buildSanitizedPackagingFn: (p) => p || { title: 'T', text: 'B', hashtags: [] },
        extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t || 'T',
      });
      assert.equal(calls.length, 1);
      const cArgs = calls[0].args;
      assert.equal(cArgs[cArgs.indexOf('--tools') + 1], 'Bash,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,Agent');
      assert.equal(cArgs[cArgs.indexOf('--permission-mode') + 1], 'bypassPermissions');
      assert.equal(cArgs[cArgs.indexOf('--effort') + 1], 'high');
      assert.ok(cArgs.includes('--strict-mcp-config'));
      assert.equal(cArgs[cArgs.indexOf('--setting-sources') + 1], 'user');
      assert.equal(calls[0].env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '64000');
      assert.equal(calls[0].env.BASH_DEFAULT_TIMEOUT_MS, '1200000');
      assert.equal(calls[0].env.ENABLE_PROMPT_CACHING_1H, '1');
      assert.equal(calls[0].env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
      assert.equal(calls[0].env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');

      // 7. preview.mjs & render_blender.mjs parity checks
      const prevSrc = buildPreviewHelperScript({ playwrightRef: 'playwright', ffmpegPath: 'ffmpeg' });
      assert.match(prevSrc, /preserveDrawingBuffer:\s*true/);
      assert.match(prevSrc, /preview_qa\.json/);
      assert.match(prevSrc, /'\.wasm': 'application\/wasm'/);
      assert.match(prevSrc, /vext === '\.wasm' \|\| vext === '\.json'/);
      const blenderSrc = buildRenderBlenderHelperScript({ blenderPath: '/usr/bin/blender', ffmpegPath: 'ffmpeg' });
      assert.match(blenderSrc, /CYCLES/);
      assert.match(blenderSrc, /METAL/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('mixMasterAudio supports confined art/audio.wav passthrough, 25ms voice_segments acrossfade, SFX trim/fade/loop, 2-pass linear loudnorm, and listen_audio.mjs QA', async () => {
    const tmp = makeTmpDir('pf-v1112-audio-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(path.join(workDir, 'art'), { recursive: true });
      mkdirSync(path.join(workDir, 'assets', 'sfx'), { recursive: true });

      const voiceWav = path.join(workDir, 'assets', 'voice.wav');
      const sfxWav = path.join(workDir, 'assets', 'sfx', 'click.wav');
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-ar', '48000', '-ac', '2', voiceWav], { stdio: 'ignore' });
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1', '-ar', '48000', '-ac', '2', sfxWav], { stdio: 'ignore' });

      // 1. Multi-segment voice_segments (acrossfade) + SFX trim/duration/fade + 2-pass loudnorm
      const san = sanitizeMixManifest(
        {
          voice_segments: [{ start: 0.0, end: 0.8 }, { start: 1.0, end: 1.8 }],
          sfx: [{ file: 'assets/sfx/click.wav', at_s: 0.2, volume_db: -12, trim_start_s: 0.1, duration_s: 0.4, fade_in_s: 0.05, fade_out_s: 0.1, loop: false }],
        },
        workDir,
        { music: [], sfx: [] },
        2.0,
      );
      assert.equal(san.sfx[0].trim_start_s, 0.1);
      assert.equal(san.sfx[0].duration_s, 0.4);
      assert.equal(san.sfx[0].fade_in_s, 0.05);
      assert.equal(san.sfx[0].fade_out_s, 0.1);

      const out1 = path.join(tmp, 'mix1.wav');
      const res1 = await mixMasterAudio({ voicePath: voiceWav, mixManifest: san, workDir, durationS: 1.8, outPath: out1, ffmpegPath: 'ffmpeg' });
      assert.equal(res1.hasVoice, true);
      assert.equal(existsSync(out1), true);

      // 2. listen_audio.mjs runs cleanly on mix1.wav and returns LUFS/LRA/TPK JSON
      const listenScript = path.join(workDir, 'listen_audio.mjs');
      writeFileSync(listenScript, buildListenAudioHelperScript({ ffmpegPath: 'ffmpeg' }), 'utf8');
      const qaRun = spawnSync(process.execPath, [listenScript, '--in=assets/voice.wav'], { cwd: workDir, encoding: 'utf8' });
      assert.equal(qaRun.status, 0, qaRun.stderr);
      const qaDoc = JSON.parse(qaRun.stdout);
      assert.equal(qaDoc.ok, true);
      assert.equal(typeof qaDoc.integrated_lufs, 'number');
      assert.ok(typeof qaDoc.duration_s === 'number' && qaDoc.duration_s >= 1.8, `Expected numeric duration_s, got ${qaDoc.duration_s}`);

      // 3. Confined art/audio.wav passthrough
      const masterWav = path.join(workDir, 'art', 'audio.wav');
      execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=1.5', '-ar', '48000', '-ac', '2', masterWav], { stdio: 'ignore' });
      const out2 = path.join(tmp, 'mix2.wav');
      const res2 = await mixMasterAudio({ voicePath: voiceWav, mixManifest: {}, workDir, durationS: 1.5, outPath: out2, ffmpegPath: 'ffmpeg' });
      assert.equal(res2.usedMasterAudio, true);
      assert.equal(existsSync(out2), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('media bridge exposes /library/* and /media/music/*, applyPostWhisperVocabulary autocorrects brand terms, and pipeline handles async /voice poll + terminal-fail wipe + stale sweep + QualityGate re-author', async () => {
    // 1. Post-Whisper vocabulary autocorrect
    const corrected = applyPostWhisperVocabulary(
      [
        { word: 'Welcome', start: 0.0, end: 0.3 },
        { word: 'to', start: 0.3, end: 0.4 },
        { word: 'Panfluens', start: 0.4, end: 0.9 },
        { word: 'Studio', start: 0.9, end: 1.2 },
      ],
      { primary: ['Panfluence'], declared: [{ term: 'Rubertum' }] },
    );
    assert.equal(corrected[2].word, 'Panfluence');
    assert.equal(corrected[0].word, 'Welcome');

    // 2. Director media bridge routes /library/search, /library/:id, /media/music/search, /media/music/:id
    const fakeBridgeClient = {
      searchLibrary: async (jid, lt, opts) => ({ results: [{ asset_id: 'clip_1', title: `Match ${opts.query}` }] }),
      fetchLibraryAssetBytes: async () => ({ buffer: Buffer.from('VIDBYTES'), contentType: 'video/mp4' }),
      searchMusic: async (opts) => ({ results: [{ id: 'a'.repeat(16), title: `Song ${opts.query}`, energy: opts.energy || 'low' }] }),
      fetchMusicBytes: async () => ({ buffer: Buffer.from('MP3BYTES'), contentType: 'audio/mpeg' }),
    };
    const bridge = await startDirectorMediaBridge({ client: fakeBridgeClient, jobId: 'j1', leaseToken: 'lt1' });
    try {
      const h = { 'x-panfluence-bridge-token': bridge.token };
      const rLib = await fetch(`${bridge.url}/library/search?q=yacht`, { headers: h });
      assert.equal(rLib.status, 200);
      assert.equal((await rLib.json()).results[0].asset_id, 'clip_1');

      const rLibBytes = await fetch(`${bridge.url}/library/clip_1`, { headers: h });
      assert.equal(rLibBytes.status, 200);
      assert.equal(Buffer.from(await rLibBytes.arrayBuffer()).toString(), 'VIDBYTES');

      const rMus = await fetch(`${bridge.url}/media/music/search?q=piano&energy=low`, { headers: h });
      assert.equal(rMus.status, 200);
      assert.equal((await rMus.json()).results[0].id, 'a'.repeat(16));

      const rMusBytes = await fetch(`${bridge.url}/media/music/${'a'.repeat(16)}`, { headers: h });
      assert.equal(rMusBytes.status, 200);
      assert.equal(Buffer.from(await rMusBytes.arrayBuffer()).toString(), 'MP3BYTES');
    } finally {
      await bridge.close();
    }

    // 3. wipeSensitiveJobFiles + sweepStaleJobDirs preserve active/fresh checkpoints and scrub orphaned/stale dirs
    const jobsRoot = makeTmpDir('pf-v1112-sweep-');
    try {
      const activeDir = path.join(jobsRoot, 'job_active');
      const staleDir = path.join(jobsRoot, 'job_stale');
      const orphanDir = path.join(jobsRoot, 'job_orphan');
      for (const d of [activeDir, staleDir, orphanDir]) {
        mkdirSync(path.join(d, 'work', '_style_ref'), { recursive: true });
        mkdirSync(path.join(d, 'inputs', 'template'), { recursive: true });
        writeFileSync(path.join(d, 'work', '_style_ref', 'reference.mp4'), 'secret');
        writeFileSync(path.join(d, 'work', 'template_spec.json'), '{}');
        writeFileSync(path.join(d, 'work', 'brief.json'), '{}');
        writeFileSync(path.join(d, 'work', 'hero.json'), '{}');
        writeFileSync(path.join(d, 'bundle.json'), '{}');
        writeFileSync(path.join(d, 'inputs', 'template', 'ref.mp4'), 'secret');
      }
      writeFileSync(path.join(activeDir, 'checkpoint.json'), JSON.stringify({ job_id: 'job_active' }));
      writeFileSync(path.join(staleDir, 'checkpoint.json'), JSON.stringify({ job_id: 'job_stale' }));
      const oldDate = new Date(Date.now() - 48 * 3600 * 1000);
      utimesSync(path.join(staleDir, 'checkpoint.json'), oldDate, oldDate);

      const swept = sweepStaleJobDirs(jobsRoot, { activeJobIds: new Set(['job_active']) });
      assert.deepEqual(swept.sort(), ['job_orphan', 'job_stale']);
      assert.equal(existsSync(activeDir), true);
      assert.equal(existsSync(path.join(activeDir, 'bundle.json')), true);
      assert.equal(existsSync(staleDir), false);
      assert.equal(existsSync(orphanDir), false);

      wipeSensitiveJobFiles(activeDir);
      assert.equal(existsSync(path.join(activeDir, 'work', '_style_ref')), false);
      assert.equal(existsSync(path.join(activeDir, 'work', 'template_spec.json')), false);
      assert.equal(existsSync(path.join(activeDir, 'work', 'brief.json')), false);
      assert.equal(existsSync(path.join(activeDir, 'work', 'hero.json')), false);
      assert.equal(existsSync(path.join(activeDir, 'bundle.json')), false);
      assert.equal(existsSync(path.join(activeDir, 'inputs', 'template')), false);
    } finally {
      rmSync(jobsRoot, { recursive: true, force: true });
    }

    // 4. executeJob: QualityGateError in Stage 4 prunes author checkpoint & re-invokes Director once with diagnostic
    const qgJobsDir = makeTmpDir('pf-v1112-qg-');
    try {
      const authorCalls = [];
      let renderAttempts = 0;
      const fakeClient = {
        getBundle: async () => ({
          bundle_version: 2,
          job_id: 'job_qg_1',
          render_profile: { width: 1080, height: 1920, fps: 30 },
          ai_preferences: { primary_provider: 'claude', when_out: 'backup' },
          capabilities: { generate_image: true, user_library: true },
          brief: { title: 'QG Test', script_text: 'Hello world' },
          assets: [],
          template_assets: [],
          audio_assets: [],
        }),
        heartbeat: async () => ({ ok: true }),
        reportProgress: async () => ({ ok: true }),
        getUploadUrls: async () => ({ uploads: { 'reel.mp4': { url: 'https://example.invalid/put', object: 'o', headers: {} } } }),
        uploadFile: async () => ({ ok: true }),
        completeJob: async () => ({ ok: true, status: 'completed' }),
        failJob: async () => ({ ok: true }),
      };

      const res = await executeJob({
        client: fakeClient,
        claim: { job_id: 'job_qg_1', lease_token: 'lt_qg' },
        runtime: { jobsDir: qgJobsDir, ffmpegPath: 'ffmpeg' },
        hostInfo: { claude_path: '/usr/bin/claude' },
        dryRun: true,
        voiceFn: async ({ workDir }) => {
          const vp = path.join(workDir, 'voice.wav');
          writeFileSync(vp, Buffer.alloc(128, 1));
          return { audioPath: vp, engine: 'mock', voiceId: 'v', durationS: 4.0 };
        },
        transcribeFn: async ({ workDir }) => {
          const wp = path.join(workDir, 'words.json');
          const manifest = { duration_s: 4.0, duration_probed: true, words: [], phrases: [] };
          writeFileSync(wp, JSON.stringify(manifest));
          return { wordsPath: wp, manifest };
        },
        authorFn: async ({ workDir, extraDiagnostic }) => {
          authorCalls.push(extraDiagnostic || '');
          const htmlPath = path.join(workDir, 'index.html');
          const pkgPath = path.join(workDir, 'packaging.json');
          writeFileSync(htmlPath, '<!doctype html><html><body>ok</body></html>');
          writeFileSync(pkgPath, JSON.stringify({ title: 'T', text: 'B', hashtags: [] }));
          return { htmlPath, pkgPath, mixPath: null, mixManifest: { music: null, sfx: [] }, authoredBy: 'claude' };
        },
        renderFn: async ({ outDir }) => {
          renderAttempts += 1;
          if (renderAttempts === 1) {
            const qErr = new Error('QualityGateError: rendered frames are blank (mean luma 0.4)');
            qErr.name = 'QualityGateError';
            qErr.isQualityGateError = true;
            throw qErr;
          }
          const rp = path.join(outDir, 'reel.mp4');
          writeFileSync(rp, Buffer.alloc(1024, 2));
          return { reelPath: rp, posterPath: null, fps: 30, width: 1080, height: 1920, durationS: 4.0 };
        },
        sleepFn: async () => {},
      });
      assert.equal(res.status, 'completed');
      assert.equal(authorCalls.length, 2, 'Director must be re-invoked once after Stage 4 QualityGateError');
      assert.equal(authorCalls[0], '');
      assert.match(authorCalls[1], /blank \(mean luma 0\.4\)/);
    } finally {
      rmSync(qgJobsDir, { recursive: true, force: true });
    }
  });

  it('proprietary LICENSE, UNLICENSED package.json, build:dist script, and clean SPDX headers on all source files', () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const licenseTxt = readFileSync(path.join(repoRoot, 'LICENSE'), 'utf8');
    assert.match(licenseTxt, /All Rights Reserved/i);
    assert.match(licenseTxt, /PROPRIETARY/i);

    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '1.1.21');
    assert.equal(pkg.license, 'UNLICENSED');
    assert.equal(pkg.scripts['build:dist'], 'node scripts/build-dist.mjs');

    const srcFiles = readdirSync(path.join(repoRoot, 'src'))
      .filter((f) => f.endsWith('.mjs'))
      .map((f) => path.join(repoRoot, 'src', f));
    srcFiles.push(path.join(repoRoot, 'bin', 'panfluence-worker.mjs'));
    for (const f of srcFiles) {
      const head = readFileSync(f, 'utf8').split('\n').slice(0, 3).join('\n');
      assert.match(head, /SPDX-License-Identifier:\s*LicenseRef-Panfluence-Proprietary/, `Missing SPDX header in ${f}`);
    }
    // Verify minified dist/cli.mjs exits 0 cleanly without triggering bundled whisper-worker stdin hang
    const distCli = path.join(repoRoot, 'dist', 'cli.mjs');
    const distVoice = path.join(repoRoot, 'dist', 'voice-worker.mjs');
    if (existsSync(distCli)) {
      const verRun = spawnSync(process.execPath, [distCli, '--version'], { input: '', encoding: 'utf8', timeout: 5000 });
      assert.equal(verRun.status, 0, `dist/cli.mjs --version failed: ${verRun.stderr}`);
      assert.equal(verRun.stdout.trim(), '1.1.21');
      assert.equal(verRun.stdout.includes('__PF_WHISPER_ERROR__'), false);
    }
    if (existsSync(distVoice)) {
      const vwRun = spawnSync(process.execPath, [distVoice], { input: '{}', encoding: 'utf8', timeout: 5000 });
      assert.equal(vwRun.stdout.includes('__PF_WHISPER_ERROR__'), false, 'dist/voice-worker.mjs must never trigger whisper-worker');
    }
  });

  it('sweepStaleJobDirs refuses os.tmpdir() and unrelated folders; executeJob polls pending /voice and refuses silent downgrade of failed clone:* voice', async () => {
    assert.deepEqual(sweepStaleJobDirs(os.tmpdir()), []);
    const tmp = makeTmpDir('pf-v1112-voice-');
    try {
      const unrelated = path.join(tmp, 'random_folder');
      mkdirSync(unrelated, { recursive: true });
      writeFileSync(path.join(unrelated, 'notes.txt'), 'keep me');
      assert.deepEqual(sweepStaleJobDirs(tmp), []);
      assert.equal(existsSync(unrelated), true);

      // 1. Async /voice polling: pending -> ready downloads voice & forwards to voiceFn
      let voicePolls = 0;
      let sawServerVoicePath = null;
      const jobsDir = path.join(tmp, 'jobs');
      const clientReady = {
        getBundle: async () => ({
          bundle_version: 2,
          job_id: 'job_vpoll_ok',
          render_profile: { width: 1080, height: 1920, fps: 30 },
          voice_status: 'pending',
          voice_retry_after_s: 2,
          brief: { title: 'Clone Poll', voice: 'clone:vc264f5c41799450', script_text: 'Hello clone.' },
          assets: [],
          template_assets: [],
          audio_assets: [],
        }),
        getJobVoice: async () => {
          voicePolls += 1;
          if (voicePolls === 1) return { status: 'pending', retry_after_s: 2 };
          return {
            status: 'ready',
            voice_audio_url: '/v1/local-worker/jobs/job_vpoll_ok/assets/voice',
            words_manifest: { duration_s: 3.0, words: [{ word: 'Hello', start: 0, end: 0.4 }] },
          };
        },
        downloadFile: async (_url, dest) => {
          writeFileSync(dest, Buffer.alloc(128, 7));
          return 128;
        },
        heartbeat: async () => ({ ok: true }),
        reportProgress: async () => ({ ok: true }),
        getUploadUrls: async () => ({ uploads: { 'reel.mp4': { url: 'https://example.invalid/put', object: 'o', headers: {} } } }),
        uploadFile: async () => ({ ok: true }),
        completeJob: async () => ({ ok: true, status: 'completed' }),
        failJob: async () => ({ ok: true }),
      };

      const resOk = await executeJob({
        client: clientReady,
        claim: { job_id: 'job_vpoll_ok', lease_token: 'lt_vp' },
        runtime: { jobsDir, ffmpegPath: 'ffmpeg' },
        hostInfo: { claude_path: '/usr/bin/claude' },
        dryRun: false,
        voiceFn: async ({ serverVoicePath, workDir }) => {
          sawServerVoicePath = serverVoicePath;
          const vp = path.join(workDir, 'voice.wav');
          writeFileSync(vp, Buffer.alloc(128, 7));
          return { audioPath: vp, engine: 'server', voiceId: 'clone:vc264f5c41799450', durationS: 3.0 };
        },
        transcribeFn: async ({ workDir }) => {
          const wp = path.join(workDir, 'words.json');
          const manifest = { duration_s: 3.0, duration_probed: true, words: [], phrases: [] };
          writeFileSync(wp, JSON.stringify(manifest));
          return { wordsPath: wp, manifest };
        },
        authorFn: async ({ workDir }) => {
          const htmlPath = path.join(workDir, 'index.html');
          const pkgPath = path.join(workDir, 'packaging.json');
          writeFileSync(htmlPath, '<!doctype html><html><body>ok</body></html>');
          writeFileSync(pkgPath, JSON.stringify({ title: 'T', text: 'B', hashtags: [] }));
          return { htmlPath, pkgPath, mixPath: null, mixManifest: { music: null, sfx: [] }, authoredBy: 'claude' };
        },
        renderFn: async ({ outDir }) => {
          const rp = path.join(outDir, 'reel.mp4');
          writeFileSync(rp, Buffer.alloc(512, 2));
          return { reelPath: rp, posterPath: null, fps: 30, width: 1080, height: 1920, durationS: 3.0 };
        },
        sleepFn: async () => {},
      });
      assert.equal(resOk.status, 'completed');
      assert.equal(voicePolls, 2);
      assert.ok(sawServerVoicePath && sawServerVoicePath.endsWith('server_voice.wav'));

      // 2. Explicit clone:* voice failure MUST NOT silently downgrade to Edge-TTS/Kokoro
      let voiceFnCalled = false;
      const clientFail = {
        ...clientReady,
        getBundle: async () => ({
          bundle_version: 2,
          job_id: 'job_vpoll_fail',
          render_profile: { width: 1080, height: 1920, fps: 30 },
          voice_status: 'failed',
          voice_error: 'Your own voice did not come out clear on this script.',
          brief: { title: 'Clone Fail', voice: 'clone:vc264f5c41799450', script_text: 'Hello clone.' },
          assets: [],
          template_assets: [],
          audio_assets: [],
        }),
      };
      await assert.rejects(
        () => executeJob({
          client: clientFail,
          claim: { job_id: 'job_vpoll_fail', lease_token: 'lt_vpf' },
          runtime: { jobsDir, ffmpegPath: 'ffmpeg' },
          hostInfo: { claude_path: '/usr/bin/claude' },
          dryRun: false,
          maxTransientRetries: 0,
          voiceFn: async () => {
            voiceFnCalled = true;
            return { audioPath: null, engine: 'edge-tts' };
          },
          sleepFn: async () => {},
        }),
        /did not come out clear/i,
      );
      assert.equal(voiceFnCalled, false, 'Must NEVER silently fall back to local TTS when explicit clone:* voice failed');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R1 fixes: runLocalAuthoring forwards extraDiagnostic, colliding template_sfx preserves existing SFX, isCloneVoiceFailed -> policy_rejected, Blender --scene/--mode flags, and bare --instrumental flag', async () => {
    const tmp = makeTmpDir('pf-v1112-r1-');
    try {
      const inputsDir = path.join(tmp, 'inputs');
      const workDir = path.join(tmp, 'work');
      mkdirSync(path.join(inputsDir, 'sfx'), { recursive: true });
      mkdirSync(path.join(inputsDir, 'template', 'sfx'), { recursive: true });

      const houseWhoosh = path.join(inputsDir, 'sfx', 'whoosh.wav');
      const tplWhoosh = path.join(inputsDir, 'template', 'sfx', 'whoosh.wav');
      writeFileSync(houseWhoosh, Buffer.from('HOUSE_WHOOSH_BYTES'));
      writeFileSync(tplWhoosh, Buffer.from('TEMPLATE_WHOOSH_BYTES'));

      // 1. Colliding template_sfx preserves original assets/sfx/whoosh.wav AND stages whoosh_2.wav
      const staged = stageDirectorWorkspace({
        bundle: {
          brief: { title: 'Collision Test', brand_name: 'Solstice', hero: { creator_name: 'Alex', niche: 'Design' } },
          render_profile: { width: 1080, height: 1920, fps: 30 },
        },
        downloadedAssets: [
          { kind: 'sfx', name: 'sfx/whoosh.wav', category: 'whoosh', localPath: houseWhoosh },
          { kind: 'template_sfx', name: 'sfx/whoosh.wav', category: 'template_sfx', localPath: tplWhoosh },
        ],
        wordsManifest: { duration_s: 8.0, duration_probed: true, words: [] },
        workDir,
        inputsDir,
        hostInfo: { blender_path: '/usr/bin/blender' },
      });
      assert.equal(staged.stagedAssets.sfx.length, 2);
      assert.equal(staged.stagedAssets.sfx[0].file, 'assets/sfx/whoosh.wav');
      assert.equal(staged.stagedAssets.sfx[1].file, 'assets/sfx/whoosh_2.wav');
      assert.equal(readFileSync(path.join(workDir, 'assets', 'sfx', 'whoosh.wav'), 'utf8'), 'HOUSE_WHOOSH_BYTES');
      assert.equal(readFileSync(path.join(workDir, 'assets', 'sfx', 'whoosh_2.wav'), 'utf8'), 'TEMPLATE_WHOOSH_BYTES');

      // 2. Fallback buildV2DirectorPrompt passes full brief to buildHeroContextSummary & uses valid Blender --scene/--mode flags
      const fallbackPrompt = buildV2DirectorPrompt({
        bundle: {
          brief: { title: 'Collision Test', brand_name: 'Solstice', hero: { creator_name: 'Alex', niche: 'Design' } },
          render_profile: { width: 1080, height: 1920, fps: 30 },
        },
        staged,
        wordsManifest: { duration_s: 8.0, words: [] },
        buildHeroContextSummaryFn: buildHeroContextSummary,
        sanitizeSocialTitleFn: (raw, b) => raw || b?.brand_name || '',
      });
      assert.match(fallbackPrompt, /Solstice/);
      assert.match(fallbackPrompt, /--scene=art\/scene\.py/);
      assert.match(fallbackPrompt, /--mode=clip/);

      // 3. runLocalAuthoring forwards extraDiagnostic all the way to Claude prompt
      let capturedPrompt = '';
      await runLocalAuthoring({
        bundle: {
          job_id: 'j_r1_diag',
          director_brief: 'SERVER BRIEF',
          brief: { title: 'Diag' },
          render_profile: { width: 1080, height: 1920, fps: 30 },
        },
        downloadedAssets: [],
        wordsManifest: { duration_s: 5.0, duration_probed: true, words: [] },
        workDir,
        inputsDir,
        hostInfo: { claude_path: '/usr/bin/claude' },
        extraDiagnostic: 'QualityGateError: mean luma 0.2',
        runProcessFn: async (_bin, _args, opts) => {
          capturedPrompt = opts.input || '';
          writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body>fixed</body></html>');
          writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'T', text: 'B', hashtags: [] }));
          return { stdout: '', stderr: '' };
        },
      });
      assert.match(capturedPrompt, /QualityGateError: mean luma 0\.2/);

      // 4. classifyWorkerError classifies isCloneVoiceFailed as policy_rejected (clean terminal /fail)
      const cErr = new Error('Your own voice did not come out clear on this script.');
      cErr.isCloneVoiceFailed = true;
      const cls = classifyWorkerError(cErr);
      assert.equal(cls.kind, 'policy_rejected');
      assert.match(cls.message, /did not come out clear/i);

      // 5. Bare --instrumental flag in fetch_media.mjs does not swallow following --limit=5
      const fmSrc = buildFetchMediaHelperScript({ bridgeUrl: 'http://127.0.0.1:1', bridgeToken: 't' });
      assert.match(fmSrc, /if \(a === '--instrumental'\) \{ out\.instrumental = true; continue; \}/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
