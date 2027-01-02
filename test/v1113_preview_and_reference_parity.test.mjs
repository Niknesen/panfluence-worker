import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKER_VERSION } from '../src/cli.mjs';
import {
  buildV2DirectorPrompt,
  ensureTemplateReferenceContactSheet,
  stageDirectorWorkspace,
} from '../src/director.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function makeTmpDir(prefix) {
  const dir = path.join(os.tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeMockPlaywright(pwPath, timesLogPath, sampleJpgPath) {
  execFileSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'color=c=0x224466:s=160x284:d=0.04',
    '-frames:v', '1', '-q:v', '5', sampleJpgPath,
  ], { stdio: 'ignore' });
  writeFileSync(pwPath, `
import { readFileSync, writeFileSync } from 'node:fs';
const seen = [];
const TINY_PNG = readFileSync(${JSON.stringify(sampleJpgPath)});
export const chromium = {
  launch: async () => ({
    newPage: async () => ({
      addInitScript: async () => {},
      route: async () => {},
      on: () => {},
      goto: async () => {},
      evaluate: async (_fn, arg) => {
        if (typeof arg === 'number') seen.push(arg);
        return { broken_images: [], broken_videos: [], failed_fonts: [] };
      },
      screenshot: async (opts = {}) => {
        if (opts && opts.path) writeFileSync(opts.path, TINY_PNG);
        return TINY_PNG;
      },
    }),
    close: async () => {
      writeFileSync(${JSON.stringify(timesLogPath)}, JSON.stringify(seen));
    },
  }),
};
`, 'utf8');
}

describe('v1.1.13 preview frame limits and reference_contact Cloud V2 parity', () => {
  it('bumps package.json and WORKER_VERSION to 1.1.13', () => {
    assert.equal(pkg.version, '1.1.23');
    assert.equal(WORKER_VERSION, '1.1.23');
  });

  it('Bug 1: when reference.mp4 is present, never stages or generates _style_ref/reference_contact.jpg and omits reference_contact from brief.json', async () => {
    const tmp = makeTmpDir('pf-v1113-ref-parity-');
    try {
      const inputsDir = path.join(tmp, 'inputs');
      const workDir = path.join(tmp, 'work');
      mkdirSync(path.join(inputsDir, 'template'), { recursive: true });
      mkdirSync(path.join(workDir, '_style_ref'), { recursive: true });

      const previewMp4 = path.join(inputsDir, 'template', 'template_preview.mp4');
      const contactJpg = path.join(inputsDir, 'template', 'reference_contact.jpg');
      writeFileSync(previewMp4, Buffer.from('FAKE_MP4_BYTES'));
      writeFileSync(contactJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
      // Pre-seed a stale _style_ref/reference_contact.jpg from an older version to verify cleanup
      writeFileSync(path.join(workDir, '_style_ref', 'reference_contact.jpg'), Buffer.from('STALE'));

      const staged = stageDirectorWorkspace({
        bundle: {
          brief: { title: 'Ref Video Parity' },
          template: { id: 'tpl_ref_video', name: 'Ref Video Template' },
          render_profile: { width: 1080, height: 1920, fps: 30 },
        },
        downloadedAssets: [
          { kind: 'template_preview', name: 'template/template_preview.mp4', localPath: previewMp4 },
          { kind: 'template_contact', name: 'template/reference_contact.jpg', localPath: contactJpg },
        ],
        wordsManifest: { duration_s: 20, duration_probed: true, words: [] },
        workDir,
        inputsDir,
      });

      assert.equal(staged.stagedAssets.template_preview, '_style_ref/reference.mp4');
      assert.equal(staged.stagedAssets.reference_contact, null);
      assert.equal(existsSync(path.join(workDir, '_style_ref', 'reference.mp4')), true);
      assert.equal(existsSync(path.join(workDir, '_style_ref', 'reference_contact.jpg')), false);
      assert.ok(staged.blockedStyleRefPaths.includes(contactJpg), 'template_contact source path must remain blocked from HTTP');

      const briefDoc = JSON.parse(readFileSync(path.join(workDir, 'brief.json'), 'utf8'));
      assert.equal(briefDoc.assets.template_preview, '_style_ref/reference.mp4');
      assert.equal(Object.prototype.hasOwnProperty.call(briefDoc.assets, 'reference_contact'), false);

      // Even if someone injects a stale reference_contact back into brief.json and calls ensureTemplateReferenceContactSheet,
      // it MUST NOT call extractContactSheetFn, MUST NOT create _style_ref/reference_contact.jpg, and MUST strip reference_contact from brief.json.
      writeFileSync(path.join(workDir, '_style_ref', 'reference_contact.jpg'), Buffer.from('STALE_2'));
      briefDoc.assets.reference_contact = '_style_ref/reference_contact.jpg';
      writeFileSync(path.join(workDir, 'brief.json'), JSON.stringify(briefDoc, null, 2) + '\n');
      let extractorCalled = false;
      const res = await ensureTemplateReferenceContactSheet({
        staged,
        workDir,
        ffmpegPath: 'ffmpeg',
        extractContactSheetFn: async () => {
          extractorCalled = true;
          return '_style_ref/reference_contact.jpg';
        },
      });
      assert.equal(res, null);
      assert.equal(extractorCalled, false);
      assert.equal(staged.stagedAssets.reference_contact, null);
      assert.equal(existsSync(path.join(workDir, '_style_ref', 'reference_contact.jpg')), false);
      const briefAfter = JSON.parse(readFileSync(path.join(workDir, 'brief.json'), 'utf8'));
      assert.equal(Object.prototype.hasOwnProperty.call(briefAfter.assets, 'reference_contact'), false);

      // Symlink security: if _style_ref/ is a symlink pointing outside workDir, cleanup MUST NOT delete files outside workDir
      const outsideRefDir = path.join(tmp, 'outside-style-ref');
      mkdirSync(outsideRefDir, { recursive: true });
      const outsideRefMp4 = path.join(outsideRefDir, 'reference.mp4');
      const outsideContact = path.join(outsideRefDir, 'reference_contact.jpg');
      writeFileSync(outsideRefMp4, Buffer.from('EXT_MP4'));
      writeFileSync(outsideContact, Buffer.from('KEEP_EXT_CONTACT'));
      const symWork = path.join(tmp, 'work-sym');
      mkdirSync(symWork, { recursive: true });
      symlinkSync(outsideRefDir, path.join(symWork, '_style_ref'));
      await ensureTemplateReferenceContactSheet({
        staged: { stagedAssets: { template_preview: '_style_ref/reference.mp4', reference_contact: '_style_ref/reference_contact.jpg' } },
        workDir: symWork,
      });
      assert.equal(existsSync(outsideContact), true, 'ensureTemplateReferenceContactSheet must never unlink files outside workDir via symlinked _style_ref/');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Bug 1 fallback: when a template has NO reference.mp4 at all, stages reference_contact.jpg and surfaces it in brief.json and prompt', async () => {
    const tmp = makeTmpDir('pf-v1113-ref-fallback-');
    try {
      const inputsDir = path.join(tmp, 'inputs');
      const workDir = path.join(tmp, 'work');
      mkdirSync(path.join(inputsDir, 'template'), { recursive: true });

      const contactJpg = path.join(inputsDir, 'template', 'reference_contact.jpg');
      writeFileSync(contactJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));

      const bundle = {
        brief: { title: 'Legacy Contact Fallback' },
        template: { id: 'tpl_legacy', name: 'Legacy Contact Template' },
        render_profile: { width: 1080, height: 1920, fps: 30 },
      };

      const staged = stageDirectorWorkspace({
        bundle,
        downloadedAssets: [
          { kind: 'template_contact', name: 'template/reference_contact.jpg', localPath: contactJpg },
        ],
        wordsManifest: { duration_s: 12, duration_probed: true, words: [] },
        workDir,
        inputsDir,
      });

      assert.equal(staged.stagedAssets.template_preview, null);
      assert.equal(staged.stagedAssets.reference_contact, '_style_ref/reference_contact.jpg');
      assert.equal(existsSync(path.join(workDir, '_style_ref', 'reference_contact.jpg')), true);

      const briefDoc = JSON.parse(readFileSync(path.join(workDir, 'brief.json'), 'utf8'));
      assert.equal(briefDoc.assets.reference_contact, '_style_ref/reference_contact.jpg');

      const ensured = await ensureTemplateReferenceContactSheet({ staged, workDir, ffmpegPath: 'ffmpeg' });
      assert.equal(ensured, '_style_ref/reference_contact.jpg');

      const prompt = buildV2DirectorPrompt({
        bundle,
        staged,
        wordsManifest: { duration_s: 12, words: [] },
        buildHeroContextSummaryFn: () => '',
        sanitizeSocialTitleFn: (s) => s,
      });
      assert.match(prompt, /_style_ref\/reference_contact\.jpg/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Bug 2: preview.mjs accepts >12 timestamps (--at with 26 frames), paginates sheets >16 frames, supports --fps/--from/--to, cleans stale files, and enforces 240-frame safety ceiling with explicit warning', () => {
    const tmp = makeTmpDir('pf-v1113-preview-');
    try {
      const workDir = path.join(tmp, 'work');
      const pwPath = path.join(tmp, 'pw-mock.mjs');
      const timesLog = path.join(tmp, 'seen-times.json');
      writeMockPlaywright(pwPath, timesLog, path.join(tmp, 'sample.jpg'));

      stageDirectorWorkspace({
        workDir,
        bundle: {
          render_profile: { width: 160, height: 284, fps: 30 },
          brief: { title: 'Preview Pagination Test', language: 'en' },
          template: { id: 't1' },
        },
        downloadedAssets: [],
        wordsManifest: { duration_s: 30.0, words: [], phrases: [] },
        runtime: { playwrightRef: pwPath, ffmpegPath: 'ffmpeg' },
      });
      writeFileSync(path.join(workDir, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8');

      // 1. 26 timestamps via --at (exceeds old 12-frame silent cap AND >16 pagination threshold -> 2 sheets: 16 + 10)
      const list26 = Array.from({ length: 26 }, (_, i) => i).join(',');
      const run26 = spawnSync(process.execPath, [path.join(workDir, 'preview.mjs'), '--at', list26], {
        cwd: workDir,
        encoding: 'utf8',
      });
      assert.equal(run26.status, 0, run26.stderr);
      const out26 = JSON.parse(run26.stdout);
      const qa26 = JSON.parse(readFileSync(path.join(workDir, 'preview_qa.json'), 'utf8'));
      assert.equal(out26.ok, true);
      assert.equal(out26.frame_count, 26);
      assert.equal(out26.timestamps.length, 26);
      assert.equal(out26.timestamps[25], 25);
      assert.equal(out26.frames.length, 26);
      assert.equal(out26.frames[0], 'preview/frame_0.jpg');
      assert.equal(out26.frames[25], 'preview/frame_25.jpg');
      assert.deepEqual(out26.preview_sheets, ['preview_sheet_1.jpg', 'preview_sheet_2.jpg']);
      assert.equal(out26.preview_sheet, 'preview_sheet.jpg');
      assert.equal(out26.sheets.length, 2);
      assert.equal(out26.sheets[0].frame_count, 16);
      assert.equal(out26.sheets[1].frame_count, 10);
      assert.equal(out26.truncated, undefined);
      assert.deepEqual(qa26.preview_sheets, out26.preview_sheets);
      assert.equal(existsSync(path.join(workDir, 'preview_sheet.jpg')), true);
      assert.equal(existsSync(path.join(workDir, 'preview_sheet_1.jpg')), true);
      assert.equal(existsSync(path.join(workDir, 'preview_sheet_2.jpg')), true);
      assert.equal(existsSync(path.join(workDir, 'preview', 'frame_25.jpg')), true);

      // 2. --fps 2 --from 4 --to 12 -> 17 frames (4, 4.5, ..., 12) -> 2 sheets (16 + 1 single-frame sheet)
      const runFps = spawnSync(process.execPath, [
        path.join(workDir, 'preview.mjs'), '--fps', '2', '--from', '4', '--to', '12',
      ], { cwd: workDir, encoding: 'utf8' });
      assert.equal(runFps.status, 0, runFps.stderr);
      const outFps = JSON.parse(runFps.stdout);
      assert.equal(outFps.ok, true);
      assert.equal(outFps.frame_count, 17);
      assert.equal(outFps.timestamps[0], 4);
      assert.equal(outFps.timestamps[1], 4.5);
      assert.equal(outFps.timestamps[16], 12);
      assert.deepEqual(outFps.preview_sheets, ['preview_sheet_1.jpg', 'preview_sheet_2.jpg']);
      assert.equal(outFps.sheets[0].frame_count, 16);
      assert.equal(outFps.sheets[1].frame_count, 1);
      assert.equal(existsSync(path.join(workDir, 'preview_sheet_2.jpg')), true);
      assert.equal(existsSync(path.join(workDir, 'preview', 'frame_25.jpg')), false, 'stale frames from earlier run must be cleaned');

      // 2b. --fps 1 without --from/--to spans full 0..durationS (30s -> 31 frames -> 2 paginated sheets: 16 + 15)
      const runFullFps = spawnSync(process.execPath, [
        path.join(workDir, 'preview.mjs'), '--fps=1',
      ], { cwd: workDir, encoding: 'utf8' });
      assert.equal(runFullFps.status, 0, runFullFps.stderr);
      const outFullFps = JSON.parse(runFullFps.stdout);
      assert.equal(outFullFps.ok, true);
      assert.equal(outFullFps.frame_count, 31);
      assert.equal(outFullFps.timestamps[0], 0);
      assert.equal(outFullFps.timestamps[30], 30);
      assert.deepEqual(outFullFps.preview_sheets, ['preview_sheet_1.jpg', 'preview_sheet_2.jpg']);
      assert.equal(outFullFps.sheets[0].frame_count, 16);
      assert.equal(outFullFps.sheets[1].frame_count, 15);

      // 3. Default run (6 frames) cleans stale paginated sheets preview_sheet_1.jpg / preview_sheet_2.jpg
      const runDef = spawnSync(process.execPath, [path.join(workDir, 'preview.mjs')], {
        cwd: workDir,
        encoding: 'utf8',
      });
      assert.equal(runDef.status, 0, runDef.stderr);
      const outDef = JSON.parse(runDef.stdout);
      assert.equal(outDef.ok, true);
      assert.equal(outDef.frame_count, 6);
      assert.deepEqual(outDef.preview_sheets, ['preview_sheet.jpg']);
      assert.equal(existsSync(path.join(workDir, 'preview_sheet.jpg')), true);
      assert.equal(existsSync(path.join(workDir, 'preview_sheet_1.jpg')), false);
      assert.equal(existsSync(path.join(workDir, 'preview_sheet_2.jpg')), false);

      // 4. Safety ceiling (240 frames) warns explicitly instead of OOM or silent 12-frame drop
      const list250 = Array.from({ length: 250 }, (_, i) => (i * 0.1).toFixed(2)).join(',');
      const runCap = spawnSync(process.execPath, [path.join(workDir, 'preview.mjs'), `--at=${list250}`], {
        cwd: workDir,
        encoding: 'utf8',
      });
      assert.equal(runCap.status, 0, runCap.stderr);
      const outCap = JSON.parse(runCap.stdout);
      assert.equal(outCap.ok, true);
      assert.equal(outCap.frame_count, 240);
      assert.equal(outCap.truncated, true);
      assert.equal(outCap.requested_frame_count, 250);
      assert.equal(outCap.max_frames, 240);
      assert.equal(outCap.preview_sheets.length, 15);
      assert.ok(Array.isArray(outCap.warnings) && outCap.warnings.length > 0);
      assert.match(runCap.stderr, /240/);

      // 4b. Exact 1-frame (--at 0) and 16-frame (--at 0..15) boundaries -> single preview_sheet.jpg (no pagination)
      const run1 = spawnSync(process.execPath, [path.join(workDir, 'preview.mjs'), '--at', '0'], {
        cwd: workDir,
        encoding: 'utf8',
      });
      assert.equal(run1.status, 0, run1.stderr);
      const out1 = JSON.parse(run1.stdout);
      assert.equal(out1.ok, true);
      assert.equal(out1.frame_count, 1);
      assert.deepEqual(out1.preview_sheets, ['preview_sheet.jpg']);
      assert.equal(existsSync(path.join(workDir, 'preview_sheet_1.jpg')), false);

      const list16 = Array.from({ length: 16 }, (_, i) => i).join(',');
      const run16 = spawnSync(process.execPath, [path.join(workDir, 'preview.mjs'), '--at', list16], {
        cwd: workDir,
        encoding: 'utf8',
      });
      assert.equal(run16.status, 0, run16.stderr);
      const out16 = JSON.parse(run16.stdout);
      assert.equal(out16.ok, true);
      assert.equal(out16.frame_count, 16);
      assert.deepEqual(out16.preview_sheets, ['preview_sheet.jpg']);
      assert.equal(existsSync(path.join(workDir, 'preview_sheet_1.jpg')), false);

      // 4c. --fps safety ceiling (20 fps over 0..20s = 401 requested -> capped at 240 with finite requested_frame_count & warning)
      const runFpsCap = spawnSync(process.execPath, [
        path.join(workDir, 'preview.mjs'), '--fps', '20', '--from', '0', '--to', '20',
      ], { cwd: workDir, encoding: 'utf8' });
      assert.equal(runFpsCap.status, 0, runFpsCap.stderr);
      const outFpsCap = JSON.parse(runFpsCap.stdout);
      assert.equal(outFpsCap.ok, true);
      assert.equal(outFpsCap.frame_count, 240);
      assert.equal(outFpsCap.truncated, true);
      assert.equal(outFpsCap.requested_frame_count, 401);
      assert.equal(outFpsCap.max_frames, 240);
      assert.match(runFpsCap.stderr, /401/);

      // 5. Invalid flags, extreme --fps overflow, and unknown/stray positional args fail fast with clear error
      for (const badArgs of [
        ['--fps', '0'],
        ['--fps', '1001'],
        ['--fps', '1e308'],
        ['--from', '10', '--to', '5'],
        ['--at=notanumber'],
        ['--fps'],
        ['--from='],
        ['--to='],
        ['--start', '2', '--end', '8'],
        ['--bogus'],
        ['--at', '1', '2', '3'],
      ]) {
        const bad = spawnSync(process.execPath, [path.join(workDir, 'preview.mjs'), ...badArgs], {
          cwd: workDir,
          encoding: 'utf8',
        });
        assert.notEqual(bad.status, 0, `Expected non-zero exit for ${badArgs.join(' ')}`);
        assert.match(bad.stderr, /ERROR:/);
      }

      // 6. Symlink security: symlinked workDir/preview -> outsideDir MUST be rejected without deleting files outside workDir
      const outsidePreview = path.join(tmp, 'outside-preview');
      mkdirSync(outsidePreview, { recursive: true });
      const sentinelFrame = path.join(outsidePreview, 'frame_0.jpg');
      writeFileSync(sentinelFrame, Buffer.from('KEEP_ME'));
      rmSync(path.join(workDir, 'preview'), { recursive: true, force: true });
      symlinkSync(outsidePreview, path.join(workDir, 'preview'));
      const badSym = spawnSync(process.execPath, [path.join(workDir, 'preview.mjs'), '--at', '0'], {
        cwd: workDir,
        encoding: 'utf8',
      });
      assert.notEqual(badSym.status, 0, 'preview.mjs must reject symlinked preview/ directory');
      assert.match(badSym.stderr, /ERROR:/);
      assert.equal(existsSync(sentinelFrame), true, 'preview.mjs must never delete files outside workspace via symlinked preview/');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
