import assert from 'node:assert/strict';
import { execFile as execFileCb, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFileCb);
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import https from 'node:https';
import { WORKER_VERSION } from '../src/cli.mjs';
import { collectHostInfo } from '../src/platform.mjs';
import {
  buildPreviewHelperScript,
  buildV2DirectorPrompt,
  runV2Director,
  sanitizeMixManifest,
  stageDirectorWorkspace,
} from '../src/director.mjs';
import { QualityGateError, renderV2Timeline, startLocalAssetServer } from '../src/render.mjs';
import {
  assertNoStyleRefLeak,
  findStyleRefLeak,
  resolveVendorThreeRequest,
  startDirectorMediaBridge,
} from '../src/tools.mjs';

function makeTmpDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTinyWavBuffer(durationSec = 0.25) {
  const sampleRate = 48000;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataBytes = numSamples * 2 * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 10000);
    buf.writeInt16LE(val, 44 + i * 4);
    buf.writeInt16LE(val, 46 + i * 4);
  }
  return buf;
}

describe('F614 v1.0.8 FULL ULTRA Capabilities & P0 Style-Ref Isolation', () => {
  it('bumps WORKER_VERSION to 1.0.8', () => {
    assert.equal(WORKER_VERSION, '1.1.13');
  });

  it('P0 Mechanical Fix: stages template references strictly in _style_ref/ (NEVER assets/), blocks HTTP 403 including symlinks, and rejects leaked HTML pre-render', async () => {
    const tmp = makeTmpDir('pf-f614-p0-');
    try {
      const inputsDir = path.join(tmp, 'inputs');
      const workDir = path.join(tmp, 'work');
      const outDir = path.join(tmp, 'out');
      mkdirSync(path.join(inputsDir, 'template'), { recursive: true });
      mkdirSync(path.join(inputsDir, 'user'), { recursive: true });

      const tplPrev = path.join(inputsDir, 'template', 'template_preview.mp4');
      const tplContact = path.join(inputsDir, 'template', 'reference_contact.jpg');
      const tplPoster = path.join(inputsDir, 'template', 'template_poster.jpg');
      const userCard = path.join(inputsDir, 'user', 'tarot_card.jpg');
      writeFileSync(tplPrev, Buffer.from('FAKE_TEMPLATE_VIDEO'));
      writeFileSync(tplContact, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
      writeFileSync(tplPoster, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
      writeFileSync(userCard, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));

      const downloadedAssets = [
        { kind: 'template_preview', name: 'template/template_preview.mp4', localPath: tplPrev },
        { kind: 'template_contact', name: 'template/reference_contact.jpg', localPath: tplContact },
        { kind: 'template_poster', name: 'template/template_poster.jpg', localPath: tplPoster },
        { kind: 'user_asset', name: 'user/tarot_card.jpg', localPath: userCard, media_kind: 'image', title: 'Tarot Card' },
      ];

      const staged = stageDirectorWorkspace({
        bundle: { brief: { title: 'Tarot Film' }, render_profile: { width: 1080, height: 1920, fps: 30 } },
        downloadedAssets,
        workDir,
        inputsDir,
        runtime: { ffmpegPath: 'ffmpeg', playwrightRef: 'playwright' },
      });

      // Strictly in _style_ref/, ZERO copies in assets/; Cloud V2 parity skips redundant reference_contact when reference.mp4 is present
      assert.equal(staged.stagedAssets.template_preview, '_style_ref/reference.mp4');
      assert.equal(staged.stagedAssets.reference_contact, null);
      assert.equal(staged.stagedAssets.template_poster, '_style_ref/template_poster.jpg');
      assert.equal(existsSync(path.join(workDir, '_style_ref', 'reference.mp4')), true);
      assert.equal(existsSync(path.join(workDir, '_style_ref', 'reference_contact.jpg')), false);
      assert.equal(existsSync(path.join(workDir, 'assets', 'template', 'template_preview.mp4')), false);
      assert.equal(existsSync(path.join(workDir, 'assets', 'user', 'tarot_card.jpg')), true);

      // Sneaky symlink from assets/sneaky.mp4 -> inputs/template/template_preview.mp4 MUST also be 403 blocked!
      symlinkSync(tplPrev, path.join(workDir, 'assets', 'sneaky_leak.mp4'));

      const srv = await startLocalAssetServer(workDir, {
        allowedRoots: [workDir, inputsDir],
        blockedPaths: staged.blockedStyleRefPaths,
      });
      try {
        for (const badUrl of [
          '/_style_ref/template_preview.mp4',
          '/_style_ref/reference_contact.jpg',
          '/_style_ref/template_poster.jpg',
          '/assets/sneaky_leak.mp4',
        ]) {
          const r = await fetch(`${srv.baseUrl}${badUrl}`);
          assert.equal(r.status, 403, `Expected 403 for ${badUrl}, got ${r.status}`);
        }
        // Legitimate user asset serves 200
        const okUser = await fetch(`${srv.baseUrl}/assets/user/tarot_card.jpg`);
        assert.equal(okUser.status, 200);
      } finally {
        await srv.close();
      }

      // Deterministic static leak gate catches direct, filename, and percent-encoded leaks
      assert.ok(findStyleRefLeak('<video src="assets/template/template_preview.mp4"></video>'));
      assert.ok(findStyleRefLeak('<img src="_style_ref/reference_contact.jpg">'));
      assert.ok(findStyleRefLeak('<img src="%5fstyle_ref/template_poster.jpg">'));
      assert.equal(findStyleRefLeak('<video src="assets/fetched/ocean_waves.mp4"></video>'), null);
      assert.throws(() => assertNoStyleRefLeak('<video src="_style_ref/template_preview.mp4">'), /Style reference leak blocked/);

      // renderV2Timeline rejects leaked HTML BEFORE launching Chromium
      const badHtmlPath = path.join(workDir, 'index.html');
      writeFileSync(badHtmlPath, '<!doctype html><html><body><video src="assets/template/template_preview.mp4"></video></body></html>');
      await assert.rejects(
        () => renderV2Timeline({
          htmlPath: badHtmlPath,
          workDir,
          inputsDir,
          downloadedAssets,
          outDir,
          runtime: { ffmpegPath: 'ffmpeg', playwrightRef: 'nonexistent-playwright' },
        }),
        (err) => err instanceof QualityGateError && err.details?.code === 'STYLE_REF_LEAK',
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Loopback media bridge + fetch_media.mjs searches & downloads SFX via bridge (never leaking pflw_ token), blocks traversal & SSRF', async () => {
    const tmp = makeTmpDir('pf-f614-media-');
    let bridge = null;
    try {
      const workDir = path.join(tmp, 'work');
      const wavBuf = makeTinyWavBuffer(0.3);
      const fakeClient = {
        token: 'pflw_SUPER_SECRET_TOKEN_DO_NOT_LEAK',
        async searchMedia({ kind, query, limit }) {
          return {
            kind,
            query,
            count: 1,
            results: [{
              id: '0123456789abcdef',
              source: 'panfluence_sfx',
              kind: 'sfx',
              title: 'Cinematic Whoosh',
              duration_s: 0.3,
              url: '/v1/local-worker/media/sfx/0123456789abcdef',
            }].slice(0, limit),
          };
        },
        async fetchSfxBytes(itemId) {
          assert.equal(itemId, '0123456789abcdef');
          return { buffer: wavBuf, contentType: 'audio/wav' };
        },
        async generateImage({ prompt }) {
          assert.ok(prompt.includes('marble'));
          // Minimal valid PNG header
          const png = Buffer.alloc(64);
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
          return png;
        },
      };

      bridge = await startDirectorMediaBridge({ client: fakeClient, jobId: 'job_f614', leaseToken: 'a'.repeat(32) });
      stageDirectorWorkspace({
        bundle: {
          brief: { title: 'Test' },
          capabilities: { media_search: true, sfx_library: true, generate_image: true },
        },
        workDir,
        runtime: { ffmpegPath: 'ffmpeg', playwrightRef: 'playwright' },
        bridge,
      });

      // Verify pflw_ token is NEVER written to fetch_media.mjs or generate_image.mjs
      const fetchSrc = readFileSync(path.join(workDir, 'fetch_media.mjs'), 'utf8');
      const genSrc = readFileSync(path.join(workDir, 'generate_image.mjs'), 'utf8');
      assert.equal(fetchSrc.includes('pflw_SUPER_SECRET_TOKEN'), false);
      assert.equal(genSrc.includes('pflw_SUPER_SECRET_TOKEN'), false);

      // 1. Search SFX through loopback bridge (async so event loop serves loopback bridge)
      const sRes = await execFileAsync(process.execPath, ['fetch_media.mjs', '--search', '--type=sfx', '--query=whoosh'], {
        cwd: workDir, encoding: 'utf8',
      });
      const sJson = JSON.parse(sRes.stdout);
      assert.equal(sJson.ok, true);
      assert.equal(sJson.results[0].id, '0123456789abcdef');

      // 2. Download & normalize SFX into assets/fetched/whoosh.wav
      const dRes = await execFileAsync(process.execPath, ['fetch_media.mjs', '--type=sfx', '--sfx-id=0123456789abcdef', '--out=assets/fetched/whoosh.wav'], {
        cwd: workDir, encoding: 'utf8',
      });
      const dJson = JSON.parse(dRes.stdout);
      assert.equal(dJson.ok, true);
      assert.equal(existsSync(path.join(workDir, 'assets', 'fetched', 'whoosh.wav')), true);

      // 3. Path traversal & SSRF blocked
      await assert.rejects(() => execFileAsync(process.execPath, ['fetch_media.mjs', '--type=sfx', '--sfx-id=0123456789abcdef', '--out=../escape.wav'], { cwd: workDir }));
      await assert.rejects(() => execFileAsync(process.execPath, ['fetch_media.mjs', '--type=image', '--url=https://127.0.0.1/secret.jpg', '--out=assets/fetched/x.jpg'], { cwd: workDir }));
      await assert.rejects(() => execFileAsync(process.execPath, ['fetch_media.mjs', '--type=sfx', '--sfx-id=0123456789abcdef', '--out=_style_ref/hack.wav'], { cwd: workDir }));

      // 4. Operator generate_image.mjs writes valid PNG through bridge
      const gRes = await execFileAsync(process.execPath, ['generate_image.mjs', '--prompt=classical marble bust', '--out=assets/generated/bust.png'], {
        cwd: workDir, encoding: 'utf8',
      });
      const gJson = JSON.parse(gRes.stdout);
      assert.equal(gJson.ok, true);
      assert.equal(existsSync(path.join(workDir, 'assets', 'generated', 'bust.png')), true);
    } finally {
      if (bridge) await bridge.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('cutout.mjs produces a real transparent RGBA PNG cutout and blocks _style_ref/ and path traversal', () => {
    const tmp = makeTmpDir('pf-f614-cutout-');
    try {
      const workDir = path.join(tmp, 'work');
      stageDirectorWorkspace({
        bundle: { brief: { title: 'Cutout Test' } },
        workDir,
        runtime: { ffmpegPath: 'ffmpeg', playwrightRef: 'playwright' },
        hostInfo: { python3_path: 'python3', has_python3: true },
      });

      // Synthesize a 240x360 white-background image with a solid royal-blue tarot card in the center
      const cardSrc = path.join(workDir, 'assets', 'user', 'card.png');
      mkdirSync(path.dirname(cardSrc), { recursive: true });
      const gen = spawnSync('ffmpeg', [
        '-y', '-f', 'lavfi', '-i', 'color=c=white:s=240x360:d=0.04',
        '-vf', 'drawbox=x=60:y=80:w=120:h=200:color=0x1144CC:t=fill',
        '-frames:v', '1', cardSrc,
      ], { encoding: 'utf8' });
      assert.equal(gen.status, 0, gen.stderr);

      const res = spawnSync(process.execPath, ['cutout.mjs', '--in=assets/user/card.png', '--out=assets/cutouts/card.png', '--mode=auto'], {
        cwd: workDir, encoding: 'utf8',
      });
      assert.equal(res.status, 0, res.stderr);
      const outJson = JSON.parse(res.stdout);
      assert.equal(outJson.ok, true);
      const outPng = path.join(workDir, 'assets', 'cutouts', 'card.png');
      assert.equal(existsSync(outPng), true);
      const pngBytes = readFileSync(outPng);
      assert.equal(pngBytes[25], 6, 'Expected RGBA PNG (colorType=6)');
      if (typeof outJson.transparent_pct === 'number') {
        assert.ok(outJson.transparent_pct > 25 && outJson.transparent_pct < 90, `Unexpected transparent_pct=${outJson.transparent_pct}`);
      }

      // Blocks path traversal and _style_ref input
      const bad1 = spawnSync(process.execPath, ['cutout.mjs', '--in=assets/user/card.png', '--out=../escape.png'], { cwd: workDir, encoding: 'utf8' });
      assert.notEqual(bad1.status, 0);
      const bad2 = spawnSync(process.execPath, ['cutout.mjs', '--in=_style_ref/reference_contact.jpg', '--out=assets/cutouts/leak.png'], { cwd: workDir, encoding: 'utf8' });
      assert.notEqual(bad2.status, 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Offline Three.js r170 vendor server serves /vendor/three/* and blocks traversal, decoys, and symlink escapes', async () => {
    const tmp = makeTmpDir('pf-f614-three-');
    try {
      const workDir = path.join(tmp, 'work');
      const threeDir = path.join(tmp, 'three');
      const outside = path.join(tmp, 'outside');
      mkdirSync(path.join(workDir, 'vendor', 'three'), { recursive: true });
      mkdirSync(path.join(threeDir, 'build'), { recursive: true });
      mkdirSync(path.join(threeDir, 'examples', 'jsm', 'postprocessing'), { recursive: true });
      mkdirSync(outside, { recursive: true });

      writeFileSync(path.join(workDir, 'vendor', 'three', 'decoy.js'), 'export const evil = 1;');
      writeFileSync(path.join(threeDir, 'build', 'three.module.js'), 'export const REVISION = "170";');
      writeFileSync(path.join(threeDir, 'examples', 'jsm', 'postprocessing', 'EffectComposer.js'), 'export class EffectComposer {}');
      writeFileSync(path.join(threeDir, 'LICENSE'), 'MIT');
      writeFileSync(path.join(outside, 'secret.js'), 'export const secret = 1;');
      symlinkSync(path.join(outside, 'secret.js'), path.join(threeDir, 'examples', 'jsm', 'escape.js'));

      const srv = await startLocalAssetServer(workDir, { threeVendorDir: threeDir });
      try {
        const r1 = await fetch(`${srv.baseUrl}/vendor/three/three.module.js`);
        assert.equal(r1.status, 200);
        assert.match(r1.headers.get('content-type') || '', /javascript/);
        assert.match(await r1.text(), /REVISION/);

        const r2 = await fetch(`${srv.baseUrl}/vendor/three/addons/postprocessing/EffectComposer.js`);
        assert.equal(r2.status, 200);
        assert.match(await r2.text(), /EffectComposer/);

        for (const bad of [
          '/vendor/three/decoy.js',
          '/vendor/three/LICENSE',
          '/vendor/three/addons/escape.js',
          '/vendor/three/../../etc/passwd',
          '/vendor/three/',
          '/vendor/three',
        ]) {
          const rb = await fetch(`${srv.baseUrl}${bad}`);
          assert.ok(rb.status === 403 || rb.status === 404, `Expected 403/404 for ${bad}, got ${rb.status}`);
        }
      } finally {
        await srv.close();
      }
      assert.equal(resolveVendorThreeRequest('/vendor/three/addons/../escape.js', threeDir).status, 403);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Director unlocks full creative --allowedTools, stages tools for Partners without generate_image, and keeps neutral first-principles prompt', async () => {
    const tmp = makeTmpDir('pf-f614-dir-');
    try {
      const workDir = path.join(tmp, 'work');
      const threeDir = path.join(tmp, 'three');
      mkdirSync(path.join(threeDir, 'build'), { recursive: true });
      writeFileSync(path.join(threeDir, 'build', 'three.module.js'), 'export const REVISION = "170";');

      const calls = [];
      const res = await runV2Director({
        bundle: {
          brief: { title: 'Partner Reel' },
          capabilities: { media_search: true, sfx_library: true, generate_image: false },
        },
        workDir,
        runtime: { ffmpegPath: 'ffmpeg', playwrightRef: 'playwright', threeVendorDir: threeDir },
        hostInfo: {
          claude_path: 'claude',
          codex_path: null,
          has_claude: true,
          has_python3: true,
          python3_path: '/usr/bin/python3',
          has_blender: true,
          blender_path: '/usr/bin/blender',
        },
        runProcessFn: async (cmd, args, opts) => {
          calls.push({ cmd, args, input: opts.input });
          writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
          writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'Clean', text: 'Hook', hashtags: [] }));
          return { stdout: '', stderr: '' };
        },
        isResumableJobErrorFn: () => false,
        buildSanitizedPackagingFn: (p) => p || { title: 'Clean', text: 'Hook', hashtags: [] },
        extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (t) => t || 'Clean',
      });

      assert.equal(res.authoredBy, 'claude');
      // Partner workspace gets fetch_media, cutout, render_blender (if installed), preview — NOT operator-only generate_image
      assert.equal(existsSync(path.join(workDir, 'fetch_media.mjs')), true);
      assert.equal(existsSync(path.join(workDir, 'cutout.mjs')), true);
      assert.equal(existsSync(path.join(workDir, 'render_blender.mjs')), true);
      assert.equal(existsSync(path.join(workDir, 'generate_image.mjs')), false);

      const allowedIdx = calls[0].args.indexOf('--allowedTools');
      const allowed = calls[0].args[allowedIdx + 1];
      for (const expected of [
        'Bash(node preview.mjs)',
        'Bash(node preview.mjs *)',
        'Bash(node fetch_media.mjs *)',
        'Bash(node cutout.mjs *)',
        'Bash(node render_blender.mjs *)',
        'Bash(node art/*)',
        'Bash(python3 art/*)',
        'Bash(ffmpeg *)',
        'Bash(ffprobe *)',
      ]) {
        assert.ok(allowed.includes(expected), `Missing allowedTool: ${expected}`);
      }
      assert.equal(allowed.includes('generate_image.mjs'), false);

      // Prompt neutrally lists unlocked capabilities without topic bias
      const prompt = calls[0].input;
      assert.ok(prompt.includes('node fetch_media.mjs'));
      assert.ok(prompt.includes('node cutout.mjs'));
      assert.ok(prompt.includes('/vendor/three/three.module.js'));
      assert.ok(prompt.includes('node render_blender.mjs'));
      assert.equal(prompt.includes('generate_image.mjs'), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2 regressions: three.core.js serving, normalized/case vendor decoy blocking, dangling/parent symlink rejection, _style_ref cutout+audio blocking, comment non-FP, and PANFLUENCE_WORKER_TOKEN env stripping', async () => {
    const tmp = makeTmpDir('pf-f614-r2-');
    try {
      const inputsDir = path.join(tmp, 'inputs');
      const workDir = path.join(tmp, 'work');
      const threeDir = path.join(tmp, 'three');
      const outside = path.join(tmp, 'outside');
      mkdirSync(path.join(inputsDir, 'template'), { recursive: true });
      mkdirSync(path.join(workDir, 'vendor', 'three'), { recursive: true });
      mkdirSync(path.join(threeDir, 'build'), { recursive: true });
      mkdirSync(outside, { recursive: true });

      writeFileSync(path.join(threeDir, 'build', 'three.module.js'), 'export * from "./three.core.js";');
      writeFileSync(path.join(threeDir, 'build', 'three.core.js'), 'export const REVISION = "170";');
      writeFileSync(path.join(workDir, 'vendor', 'three', 'decoy.js'), 'export const evil = 1;');

      const tplPrev = path.join(inputsDir, 'template', 'template_preview.mp4');
      const tplPoster = path.join(inputsDir, 'template', 'template_poster.jpg');
      writeFileSync(tplPrev, makeTinyWavBuffer(0.2));
      writeFileSync(tplPoster, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));

      const staged = stageDirectorWorkspace({
        bundle: { brief: { title: 'R2 Test' } },
        downloadedAssets: [
          { kind: 'template_preview', name: 'template/template_preview.mp4', localPath: tplPrev },
          { kind: 'template_poster', name: 'template/template_poster.jpg', localPath: tplPoster },
        ],
        workDir,
        inputsDir,
        runtime: { ffmpegPath: 'ffmpeg', playwrightRef: 'playwright', threeVendorDir: threeDir },
        hostInfo: { python3_path: 'python3', has_python3: true },
      });

      // 1. three.core.js returns 200; normalized & case-variant decoys return 404/403
      const srv = await startLocalAssetServer(workDir, {
        allowedRoots: [workDir, inputsDir],
        threeVendorDir: threeDir,
        blockedPaths: staged.blockedStyleRefPaths,
      });
      try {
        const rCore = await fetch(`${srv.baseUrl}/vendor/three/three.core.js`);
        assert.equal(rCore.status, 200);
        assert.match(await rCore.text(), /REVISION/);

        for (const bad of [
          '//vendor/three/decoy.js',
          '/./vendor/three/decoy.js',
          '/VENDOR/three/decoy.js',
          '/vendor/THREE/decoy.js',
        ]) {
          const rb = await fetch(`${srv.baseUrl}${bad}`);
          assert.ok(rb.status === 403 || rb.status === 404, `Expected 403/404 for ${bad}, got ${rb.status}`);
        }
      } finally {
        await srv.close();
      }

      // 2. cutout.mjs blocks _style_ref symlink bypass, dangling symlink output, and symlinked parent dir escape
      const sneakyIn = path.join(workDir, 'assets', 'sneaky_poster.jpg');
      symlinkSync(tplPoster, sneakyIn);
      const rBypass = spawnSync(process.execPath, ['cutout.mjs', '--in=assets/sneaky_poster.jpg', '--out=assets/cutouts/bypass.png'], { cwd: workDir, encoding: 'utf8' });
      assert.notEqual(rBypass.status, 0);

      const goodCard = path.join(workDir, 'assets', 'user', 'good.png');
      mkdirSync(path.dirname(goodCard), { recursive: true });
      spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=white:s=64x64:d=0.04', '-frames:v', '1', goodCard]);

      // Dangling symlink output MUST be rejected
      symlinkSync(path.join(outside, 'dangling_out.png'), path.join(workDir, 'assets', 'cutouts', 'dangling.png'));
      const rDang = spawnSync(process.execPath, ['cutout.mjs', '--in=assets/user/good.png', '--out=assets/cutouts/dangling.png'], { cwd: workDir, encoding: 'utf8' });
      assert.notEqual(rDang.status, 0);
      assert.equal(existsSync(path.join(outside, 'dangling_out.png')), false);

      // Symlinked parent dir MUST be rejected
      symlinkSync(outside, path.join(workDir, 'assets', 'escape_dir'));
      const rParent = spawnSync(process.execPath, ['cutout.mjs', '--in=assets/user/good.png', '--out=assets/escape_dir/out.png'], { cwd: workDir, encoding: 'utf8' });
      assert.notEqual(rParent.status, 0);
      assert.equal(existsSync(path.join(outside, 'out.png')), false);

      // 3. sanitizeMixManifest blocks _style_ref/template_preview.mp4 as audio
      const sanitized = sanitizeMixManifest(
        {
          music: { file: '_style_ref/template_preview.mp4', volume_db: -12 },
          sfx: [{ file: '_style_ref/template_preview.mp4', at_s: 0.5 }],
        },
        workDir,
        staged.stagedAssets,
        6.0,
        { inputsDir, blockedPaths: staged.blockedStyleRefPaths },
      );
      assert.equal(sanitized.music, null);
      assert.equal(sanitized.sfx.length, 0);

      // 4. Benign HTML comment mentioning _style_ref does NOT false-positive, while actual embed DOES fail
      assert.equal(findStyleRefLeak('<!-- pacing matched to _style_ref/reference_contact.jpg --><div>ok</div>'), null);
      assert.ok(findStyleRefLeak('<video src="_style_ref/template_preview.mp4"></video>'));

      // 5. Director strips PANFLUENCE_WORKER_TOKEN from child env, enables Codex network_access, and surfaces leak hint on continuation
      const prevTok = process.env.PANFLUENCE_WORKER_TOKEN;
      process.env.PANFLUENCE_WORKER_TOKEN = 'pflw_SECRET_ENV_TOKEN_MUST_BE_STRIPPED';
      try {
        const seenOpts = [];
        let pass = 0;
        const dirRes = await runV2Director({
          bundle: { brief: { title: 'Env & Leak Test' } },
          workDir,
          inputsDir,
          runtime: { ffmpegPath: 'ffmpeg', playwrightRef: 'playwright', threeVendorDir: threeDir },
          hostInfo: { claude_path: null, codex_path: 'codex', has_codex: true },
          runProcessFn: async (cmd, args, opts) => {
            pass += 1;
            seenOpts.push({ cmd, args, env: opts.env, input: opts.input });
            if (pass === 1) {
              writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><video src="_style_ref/template_preview.mp4"></video></body></html>');
              return { stdout: 'session_id: codex_sess_123456', stderr: '' };
            }
            writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
            return { stdout: 'session_id: codex_sess_123456', stderr: '' };
          },
          isResumableJobErrorFn: () => false,
          buildSanitizedPackagingFn: (p) => p || { title: 'Ok', text: 'Ok', hashtags: [] },
          extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
          buildHeroContextSummaryFn: () => '',
          sanitizeSocialTitleFn: (t) => t || 'Ok',
        });
        assert.equal(dirRes.authoredBy, 'codex');
        assert.equal(seenOpts.length, 2);
        assert.equal(seenOpts[0].env.PANFLUENCE_WORKER_TOKEN, undefined);
        assert.ok(seenOpts[0].args.includes('sandbox_workspace_write.network_access=true'));
        assert.ok(seenOpts[1].input.includes('template_preview'), 'Continuation prompt MUST explain STYLE_REF_LEAK');
      } finally {
        if (prevTok === undefined) delete process.env.PANFLUENCE_WORKER_TOKEN;
        else process.env.PANFLUENCE_WORKER_TOKEN = prevTok;
      }

      // 6. preview.mjs dynamic xstack layout compiles cleanly in generated script (no hardcoded inputs=6)
      const prevScript = buildPreviewHelperScript({ threeVendorDir: threeDir, blockedPaths: staged.blockedStyleRefPaths });
      assert.equal(prevScript.includes('xstack=inputs=6:'), false);
      assert.ok(prevScript.includes('three.core.js'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R3 regressions: Node 22 pinned https.request lookup handles {all:true}, IPv6 allowlist blocks ::127.0.0.1/2002::/2001::, and Windows skips WindowsApps python stub', async () => {
    const tmp = makeTmpDir('pf-f614-r3-');
    try {
      const workDir = path.join(tmp, 'work');
      stageDirectorWorkspace({
        bundle: { brief: { title: 'R3' } },
        workDir,
        runtime: { ffmpegPath: 'ffmpeg', playwrightRef: 'playwright' },
      });
      const fetchSrc = readFileSync(path.join(workDir, 'fetch_media.mjs'), 'utf8');
      assert.ok(fetchSrc.includes('opts && opts.all'));
      assert.ok(fetchSrc.includes('net.isIP(host) ? {} : { servername: host }'));

      // Exercise the exact Node 22 https.request + custom lookup({ all: true }) contract on real Node 22 runtime
      const seenOpts = [];
      await new Promise((resolve) => {
        const req = https.request({
          hostname: 'example.test',
          port: 443,
          path: '/',
          method: 'GET',
          servername: 'example.test',
          lookup: (_h, opts, cb) => {
            seenOpts.push(opts);
            return opts && opts.all
              ? cb(null, [{ address: '127.0.0.1', family: 4 }])
              : cb(null, '127.0.0.1', 4);
          },
          timeout: 500,
        }, () => resolve());
        req.on('error', (err) => {
          // Must fail at TCP connect (ECONNREFUSED), NEVER ERR_INVALID_IP_ADDRESS!
          assert.notEqual(err.code, 'ERR_INVALID_IP_ADDRESS', `lookup broke Node 22 autoSelectFamily: ${err.message}`);
          resolve();
        });
        req.end();
      });
      assert.ok(seenOpts.length >= 1);

      // Verify IPv6 private/reserved blocking in fetch_media.mjs (::127.0.0.1, 2002::1, 2001::1)
      for (const badUrl of [
        'https://[::127.0.0.1]/a.jpg',
        'https://[2002:c000:0204::1]/a.jpg',
        'https://[2001::1]/a.jpg',
        'https://[64:ff9b::127.0.0.1]/a.jpg',
      ]) {
        const r = spawnSync(process.execPath, ['fetch_media.mjs', '--type=image', `--url=${badUrl}`, '--out=assets/fetched/x.jpg'], { cwd: workDir, encoding: 'utf8' });
        assert.notEqual(r.status, 0, `Expected ${badUrl} to be blocked`);
      }

      // WindowsApps stub on line 1, real C:\Python312\python.exe on line 2 -> selects line 2!
      const info = await collectHostInfo({
        home: path.join(tmp, 'home'),
        platform: 'win32',
        execFileFn: async (cmd, args) => {
          if (cmd === 'where.exe' && args[0] === 'python') {
            return {
              stdout: 'C:\\Users\\Nick\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe\r\nC:\\Python312\\python.exe\r\n',
              stderr: '',
            };
          }
          if (cmd === 'where.exe' && args[0] === 'python3') {
            return {
              stdout: 'C:\\Users\\Nick\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe\r\n',
              stderr: '',
            };
          }
          throw new Error('not found');
        },
      });
      assert.equal(info.python3_path, 'C:\\Python312\\python.exe');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
