import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './checkpoint.mjs';
import { safeJobPath } from './platform.mjs';

function cleanLine(val) {
  return String(val || '').replace(/[\r\n\x00]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function linkOrCopyAsset(src, dest) {
  mkdirSync(path.dirname(dest), { recursive: true });
  if (existsSync(dest)) {
    try { unlinkSync(dest); } catch {}
  }
  try {
    symlinkSync(path.resolve(src), dest);
  } catch {
    copyFileSync(src, dest);
  }
}

export function buildPreviewHelperScript({
  playwrightRef = 'playwright',
  ffmpegPath = 'ffmpeg',
  width = 1080,
  height = 1920,
  durationS = 10,
} = {}) {
  const pwRefJson = JSON.stringify(playwrightRef || 'playwright');
  const ffPathJson = JSON.stringify(ffmpegPath || 'ffmpeg');
  return `#!/usr/bin/env node
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const WORK_DIR = process.cwd();
const JOB_ROOT = path.dirname(WORK_DIR);
const PLAYWRIGHT_REF = ${pwRefJson};
const FFMPEG_PATH = ${ffPathJson};
const WIDTH = ${Math.round(Number(width) || 1080)};
const HEIGHT = ${Math.round(Number(height) || 1920)};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

let durationS = ${Number(durationS) || 10};
try {
  const wordsDoc = JSON.parse(readFileSync(path.join(WORK_DIR, 'words.json'), 'utf8'));
  if (Number(wordsDoc.duration_s) > 0.5) durationS = Number(wordsDoc.duration_s);
} catch {}

const htmlPath = path.join(WORK_DIR, 'index.html');
if (!existsSync(htmlPath)) {
  console.error('ERROR: index.html not found in workspace');
  process.exit(1);
}

const server = http.createServer((req, res) => {
  try {
    const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\\/+/, '');
    const logical = path.resolve(WORK_DIR, rel);
    const workPrefix = path.resolve(WORK_DIR) + path.sep;
    const jobPrefix = path.resolve(JOB_ROOT) + path.sep;
    if (logical !== path.resolve(WORK_DIR) && !logical.startsWith(workPrefix)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!existsSync(logical) || !statSync(logical).isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const stat = statSync(logical);
    const ext = path.extname(logical).toLowerCase();
    const ct = MIME[ext] || 'application/octet-stream';
    const range = req.headers.range;
    if (range) {
      const m = range.match(/bytes=(\\d*)-(\\d*)/);
      const start = m && m[1] ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
      res.writeHead(206, {
        'Content-Type': ct,
        'Accept-Ranges': 'bytes',
        'Content-Range': \`bytes \${start}-\${end}/\${stat.size}\`,
        'Content-Length': String(end - start + 1),
      });
      createReadStream(logical, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { 'Content-Type': ct, 'Content-Length': String(stat.size), 'Accept-Ranges': 'bytes' });
    createReadStream(logical).pipe(res);
  } catch (err) {
    res.writeHead(500);
    res.end(String(err?.message || err));
  }
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = \`http://127.0.0.1:\${port}\`;

const mod = PLAYWRIGHT_REF === 'playwright'
  ? await import('playwright')
  : await import(pathToFileURL(PLAYWRIGHT_REF).href);
const chromium = mod.chromium || mod.default?.chromium;
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
  args: ['--autoplay-policy=no-user-gesture-required', '--ignore-gpu-blocklist'],
});

const previewDir = path.join(WORK_DIR, 'preview');
mkdirSync(previewDir, { recursive: true });
const errors = [];

try {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => errors.push(\`pageerror: \${e.message}\`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(\`console.error: \${m.text()}\`); });
  await page.goto(\`\${baseUrl}/index.html\`, { waitUntil: 'load', timeout: 30_000 });
  await page.evaluate(async () => {
    try { await document.fonts?.ready; } catch {}
  });

  const times = [
    Math.min(0.5, durationS * 0.1),
    durationS * 0.2,
    durationS * 0.4,
    durationS * 0.6,
    durationS * 0.8,
    Math.max(0, durationS * 0.95),
  ].map((t) => Math.round(Math.max(0, Math.min(durationS, t)) * 1000) / 1000);

  const framePaths = [];
  const sizes = [];
  for (let i = 0; i < times.length; i += 1) {
    const t = times[i];
    await page.evaluate(async (timeSec) => {
      if (typeof window.__panfluenceSeek === 'function') await window.__panfluenceSeek(timeSec);
      else if (typeof window.renderAt === 'function') await window.renderAt(timeSec);
      else if (window.__hf && typeof window.__hf.seek === 'function') await window.__hf.seek(timeSec);
      if (window.gsap?.globalTimeline) {
        try { window.gsap.globalTimeline.pause(timeSec); } catch {}
      }
      if (typeof document.getAnimations === 'function') {
        for (const a of document.getAnimations()) {
          try { a.pause(); a.currentTime = timeSec * 1000; } catch {}
        }
      }
      for (const v of document.querySelectorAll('video')) {
        try {
          v.pause();
          const start = Number(v.dataset.start || 0);
          const trim = Number(v.dataset.trimStart || 0);
          const target = Math.max(0, trim + Math.max(0, timeSec - start));
          if (Math.abs((v.currentTime || 0) - target) > 0.01) {
            await new Promise((res) => {
              const done = () => res();
              v.addEventListener('seeked', done, { once: true });
              setTimeout(done, 400);
              v.currentTime = target;
            });
          }
        } catch {}
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }, t);
    const fp = path.join(previewDir, \`frame_\${i}.jpg\`);
    const buf = await page.screenshot({ type: 'jpeg', quality: 88 });
    writeFileSync(fp, buf);
    framePaths.push(fp);
    sizes.push(buf.length);
  }

  const sheetPath = path.join(WORK_DIR, 'preview_sheet.jpg');
  const inputs = framePaths.flatMap((p) => ['-i', p]);
  const ff = spawnSync(FFMPEG_PATH, [
    '-y',
    ...inputs,
    '-filter_complex', 'xstack=inputs=6:layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0,scale=1080:-2',
    '-frames:v', '1',
    '-q:v', '4',
    sheetPath,
  ], { encoding: 'utf8' });

  console.log(JSON.stringify({
    ok: ff.status === 0 && existsSync(sheetPath),
    duration_s: durationS,
    timestamps: times,
    frame_bytes: sizes,
    preview_sheet: 'preview_sheet.jpg',
    errors,
  }, null, 2));
} finally {
  await browser.close();
  server.close();
}
`;
}

export function stageDirectorWorkspace({
  bundle,
  downloadedAssets = [],
  voiceResult = null,
  wordsManifest = null,
  sourceContactPath = null,
  workDir,
  runtime = null,
}) {
  mkdirSync(workDir, { recursive: true });
  const assetsDir = path.join(workDir, 'assets');
  mkdirSync(assetsDir, { recursive: true });

  const profile = bundle?.render_profile || { width: 1080, height: 1920, fps: 30 };
  const width = Number(profile.width) || 1080;
  const height = Number(profile.height) || 1920;
  const fps = Number(profile.fps) || 30;
  const brief = bundle?.brief || {};

  const stagedAssets = {
    source: null,
    source_contact: null,
    reference_contact: null,
    template_poster: null,
    template_preview: null,
    voice: null,
    music: [],
    sfx: [],
    fonts: [],
    user_assets: [],
  };

  for (const a of (downloadedAssets || [])) {
    if (!a?.localPath || !existsSync(a.localPath)) continue;
    const relName = String(a.name || path.basename(a.localPath)).replace(/\\/g, '/');
    const dest = safeJobPath(assetsDir, relName);
    linkOrCopyAsset(a.localPath, dest);
    const relFromWork = `assets/${relName}`;
    if (a.kind === 'source') {
      stagedAssets.source = {
        file: relFromWork,
        width: a.width || null,
        height: a.height || null,
        duration_s: a.duration || null,
      };
    } else if (a.kind === 'template_contact') {
      stagedAssets.reference_contact = relFromWork;
    } else if (a.kind === 'template_poster') {
      stagedAssets.template_poster = relFromWork;
    } else if (a.kind === 'template_preview') {
      stagedAssets.template_preview = relFromWork;
    } else if (a.kind === 'music') {
      stagedAssets.music.push({
        file: relFromWork,
        title: a.title || path.basename(relName),
        duration_s: a.duration_s || null,
        has_vocals: Boolean(a.has_vocals),
        pack: a.pack || '',
      });
    } else if (a.kind === 'sfx') {
      stagedAssets.sfx.push({
        file: relFromWork,
        category: a.category || 'sfx',
        title: a.title || path.basename(relName),
        duration_s: a.duration_s || null,
      });
    } else if (a.kind === 'template_font') {
      stagedAssets.fonts.push({
        file: relFromWork,
        family: path.basename(relName, path.extname(relName)),
      });
    } else if (a.kind === 'user_asset') {
      stagedAssets.user_assets.push({
        file: relFromWork,
        media_kind: a.media_kind || 'media',
        title: a.title || path.basename(relName),
      });
    }
  }

  if (voiceResult?.audioPath && existsSync(voiceResult.audioPath)) {
    const voiceExt = path.extname(voiceResult.audioPath) || '.wav';
    const voiceDest = path.join(assetsDir, `voice${voiceExt}`);
    linkOrCopyAsset(voiceResult.audioPath, voiceDest);
    stagedAssets.voice = `assets/voice${voiceExt}`;
  }

  if (sourceContactPath && existsSync(sourceContactPath)) {
    const scDest = path.join(assetsDir, 'source_contact.jpg');
    linkOrCopyAsset(sourceContactPath, scDest);
    stagedAssets.source_contact = 'assets/source_contact.jpg';
  }

  const isEditMode = Boolean(stagedAssets.source && brief.narration_input !== 'script_tts');
  const durationS = Number(wordsManifest?.duration_s) || 6.0;

  atomicWriteFile(
    path.join(workDir, 'brief.json'),
    JSON.stringify({
      mode: isEditMode ? 'edit' : 'generate',
      render_profile: { width, height, fps, duration_s: durationS, total_frames: Math.ceil(durationS * fps) },
      brief,
      assets: stagedAssets,
    }, null, 2) + '\n',
  );

  atomicWriteFile(
    path.join(workDir, 'template_spec.json'),
    JSON.stringify(bundle?.template || {}, null, 2) + '\n',
  );

  if (runtime?.playwrightRef && runtime?.ffmpegPath) {
    atomicWriteFile(
      path.join(workDir, 'preview.mjs'),
      buildPreviewHelperScript({
        playwrightRef: runtime.playwrightRef,
        ffmpegPath: runtime.ffmpegPath,
        width,
        height,
        durationS,
      }),
    );
  }

  return {
    width,
    height,
    fps,
    durationS,
    isEditMode,
    stagedAssets,
  };
}

export function buildV2DirectorPrompt({
  bundle,
  staged,
  wordsManifest,
  buildHeroContextSummaryFn,
  sanitizeSocialTitleFn,
}) {
  const brief = bundle?.brief || {};
  const { width, height, fps, durationS, isEditMode, stagedAssets } = staged;
  const totalFrames = Math.max(fps, Math.ceil(durationS * fps));
  const cleanHintTitle = sanitizeSocialTitleFn(brief.title, brief);
  const heroSummary = buildHeroContextSummaryFn(brief);
  const wishes = [brief.reel_wishes, brief.notes, brief.director_notes]
    .map((v) => cleanLine(v))
    .filter(Boolean)
    .join('\n');

  const lines = [
    isEditMode
      ? 'Edit the user recording in `assets/` into a studio-grade animated reel matching the exact visual grammar, typography, palette, lighting, pacing, and sound feel of the selected template.'
      : 'Create a studio-grade animated reel matching the exact visual grammar, typography, palette, lighting, pacing, and sound feel of the selected template. Every frame on screen is yours.',
    '',
    'Workspace files (all relative to current directory):',
    '- `brief.json`: full user brief, Hero/brand identity, wishes, render dimensions, and asset manifest.',
    '- `template_spec.json`: selected template style_table, style_config, palette, accent, and spec.',
    `- \`words.json\`: exact word-level timestamps and caption phrases (${durationS}s, ${totalFrames} frames @ ${fps} fps).`,
  ];

  if (stagedAssets.reference_contact) {
    lines.push(`- \`${stagedAssets.reference_contact}\`: template visual reference contact sheet — INSPECT THIS IMAGE FIRST so your typography, layout, color grade, and motion match the template.`);
  }
  if (stagedAssets.template_poster) {
    lines.push(`- \`${stagedAssets.template_poster}\`: template cover reference.`);
  }
  if (stagedAssets.source) {
    lines.push(`- \`${stagedAssets.source.file}\`: user's source footage (use via <video muted playsinline preload="auto" src="${stagedAssets.source.file}"> synced inside window.__panfluenceSeek(t)).`);
  }
  if (stagedAssets.source_contact) {
    lines.push(`- \`${stagedAssets.source_contact}\`: contact sheet of the user's source footage — inspect it to plan overlays, framing, and cuts.`);
  }
  if (stagedAssets.fonts.length > 0) {
    lines.push(`- Custom template fonts (load via @font-face): ${stagedAssets.fonts.map((f) => `${f.family} (${f.file})`).join(', ')}`);
  }
  if (stagedAssets.music.length > 0) {
    lines.push('- Music tracks in `assets/music/`: ' + stagedAssets.music.map((m) => `${m.file} ("${m.title}"${m.has_vocals ? ', vocals' : ', instrumental'})`).join('; '));
  }
  if (stagedAssets.sfx.length > 0) {
    lines.push('- Motion SFX in `assets/sfx/`: ' + stagedAssets.sfx.map((s) => `${s.file} (${s.category})`).join(', '));
  }
  if (stagedAssets.user_assets.length > 0) {
    lines.push('- User workspace assets: ' + stagedAssets.user_assets.map((u) => `${u.file} (${u.media_kind}: ${u.title})`).join(', '));
  }

  lines.push(
    '',
    'Deliverables to write in this directory:',
    `1. \`index.html\` (${width}x${height} @ ${fps} fps, duration ${durationS}s):`,
    '   - Self-contained animated HTML5/CSS/JS/SVG/Canvas/WebGL composition with ZERO external network calls (use local `assets/fonts/*` or system fonts, local `assets/*` media).',
    '   - Expose `window.__panfluenceSeek(timeSec)` (deterministic pure seek function for any `timeSec` in `[0, duration_s]`) so every frame `0 .. totalFrames-1` animates smoothly in exact lockstep with `words.json` (kinetic scene beats, camera/parallax motion, visual transitions, and word-timed captions when `brief.captions` is true).',
    '   - NEVER use rounded pill bubbles, chip badges, bordered eyebrow pills, or circular number bubbles around text labels or captions; use clean typographic hierarchy.',
    '2. `mix_manifest.json`:',
    '   - Choose one fitting track from `assets/music/` (when available) with ducking + fade settings, plus timestamped SFX hits from `assets/sfx/` aligned to visual cuts/beats:',
    '     `{"music":{"file":"assets/music/...","volume_db":-16,"duck_db":-8,"fade_in_s":0.35,"fade_out_s":0.9,"start_offset_s":0},"sfx":[{"file":"assets/sfx/whoosh.wav","at_s":0.0,"volume_db":-10}]}`',
    '3. `packaging.json`:',
    '   - Platform-adapted social marketing metadata: `{"title":"<=90 chars scroll-stopping hook","text":"punchy caption grounded in reel content, Hero profile, and user wishes","hashtags":["#tag1","#tag2"]}` (NEVER include internal instructions or "// template" suffixes).',
    '',
    'Visual self-check (mandatory when `preview.mjs` is present):',
    '- Run `node preview.mjs` to render 6 timestamped frames and generate `preview_sheet.jpg`.',
    '- Inspect `preview_sheet.jpg` to verify composition, contrast, legibility, safe margins, motion across frames, and zero runtime errors. Iterate on `index.html` if anything looks off before finishing.',
    '',
    `Topic / Hook: ${cleanHintTitle}`,
    ...(brief.script_text ? [`Script:\n${String(brief.script_text).slice(0, 3200)}`] : []),
    ...(heroSummary ? [`Creator Hero Context:\n${heroSummary}`] : []),
    ...(wishes ? [`User Wishes / Notes:\n${wishes.slice(0, 1500)}`] : []),
    ...(brief.promo_only ? ['Promo Mode: Naturally credit or feature Panfluence in the reel and social caption.'] : []),
  );

  return lines.join('\n');
}

export function buildAnimatedDryRunHtml({ bundle, wordsManifest, staged }) {
  const brief = bundle?.brief || {};
  const { width, height, durationS, isEditMode, stagedAssets } = staged;
  const title = escapeHtml(cleanLine(brief.title || 'Panfluence Studio').slice(0, 90));
  const accent = /^#[0-9a-fA-F]{6}$/.test(String(brief.accent || bundle?.template?.accent || ''))
    ? (brief.accent || bundle.template.accent)
    : '#159CFF';
  const words = Array.isArray(wordsManifest?.words) ? wordsManifest.words : [];
  const phrases = Array.isArray(wordsManifest?.phrases) ? wordsManifest.phrases : [];
  const dataJson = JSON.stringify({ durationS, words, phrases, title: brief.title || 'Panfluence Studio', accent });
  const sourceVideoTag = isEditMode && stagedAssets?.source?.file
    ? `<video id="srcVid" src="${escapeHtml(stagedAssets.source.file)}" muted playsinline preload="auto" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0.86;"></video>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    width: ${width}px;
    height: ${height}px;
    overflow: hidden;
    background: #070A10;
    color: #F5F7FA;
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }
  #stage {
    position: relative;
    width: ${width}px;
    height: ${height}px;
    overflow: hidden;
    background: radial-gradient(circle at 50% 30%, #142238 0%, #070A10 72%);
  }
  #orbA, #orbB {
    position: absolute;
    border-radius: 50%;
    filter: blur(80px);
    opacity: 0.6;
    pointer-events: none;
  }
  #orbA { width: 640px; height: 640px; background: ${accent}; left: -120px; top: 180px; }
  #orbB { width: 520px; height: 520px; background: #FF4D6D; right: -100px; bottom: 260px; }
  #gridCanvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0.45;
  }
  .hud {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    padding: 120px 84px 160px;
    z-index: 4;
  }
  .eyebrow {
    font-size: 28px;
    font-weight: 700;
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: ${accent};
    margin-bottom: 24px;
  }
  #headline {
    font-size: 92px;
    line-height: 1.02;
    font-weight: 900;
    letter-spacing: -0.03em;
    margin: 0;
    max-width: 900px;
    text-shadow: 0 12px 40px rgba(0, 0, 0, 0.55);
  }
  .rule {
    width: 180px;
    height: 8px;
    background: ${accent};
    margin-top: 34px;
    transform-origin: left center;
  }
  .caption-stage {
    min-height: 220px;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    gap: 24px;
  }
  #captions {
    font-size: 62px;
    line-height: 1.16;
    font-weight: 800;
    letter-spacing: -0.015em;
    text-shadow: 0 8px 28px rgba(0, 0, 0, 0.78);
  }
  .w { display: inline-block; margin-right: 14px; color: rgba(245, 247, 250, 0.52); }
  .w.past { color: rgba(245, 247, 250, 0.92); }
  .w.active { color: #FFFFFF; border-bottom: 6px solid ${accent}; transform: translateY(-4px); }
  .progress-track {
    width: 100%;
    height: 6px;
    background: rgba(255, 255, 255, 0.16);
    overflow: hidden;
  }
  #progressFill {
    height: 100%;
    width: 0%;
    background: ${accent};
  }
</style>
</head>
<body>
<div id="stage">
  ${sourceVideoTag}
  <div id="orbA"></div>
  <div id="orbB"></div>
  <canvas id="gridCanvas" width="${width}" height="${height}"></canvas>
  <div class="hud">
    <div>
      <div class="eyebrow" id="beatLabel">01 / OPENING BEAT</div>
      <h1 id="headline">${title}</h1>
      <div class="rule" id="rule"></div>
    </div>
    <div class="caption-stage">
      <div id="captions"></div>
      <div class="progress-track"><div id="progressFill"></div></div>
    </div>
  </div>
</div>
<script>
const DATA = ${dataJson};
const canvas = document.getElementById('gridCanvas');
const ctx = canvas.getContext('2d');
const orbA = document.getElementById('orbA');
const orbB = document.getElementById('orbB');
const headline = document.getElementById('headline');
const beatLabel = document.getElementById('beatLabel');
const rule = document.getElementById('rule');
const captionsEl = document.getElementById('captions');
const progressFill = document.getElementById('progressFill');
const srcVid = document.getElementById('srcVid');

function drawKineticField(t, p) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = 'rgba(255,255,255,0.16)';
  ctx.lineWidth = 2;
  const spacing = 96;
  const driftY = (t * 90) % spacing;
  for (let y = -spacing; y < canvas.height + spacing; y += spacing) {
    ctx.beginPath();
    ctx.moveTo(0, y + driftY);
    ctx.lineTo(canvas.width, y + driftY);
    ctx.stroke();
  }
  const barCount = 5;
  for (let i = 0; i < barCount; i++) {
    const phase = ((p * 1.6 + i / barCount) % 1);
    const x = -220 + phase * (canvas.width + 440);
    const grad = ctx.createLinearGradient(x, 0, x + 160, canvas.height);
    grad.addColorStop(0, 'rgba(255,255,255,0.0)');
    grad.addColorStop(0.5, 'rgba(21,156,255,0.32)');
    grad.addColorStop(1, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(x, 0, 140, canvas.height);
  }
}

function renderCaptions(t) {
  const phrases = DATA.phrases || [];
  const words = DATA.words || [];
  if (phrases.length === 0) {
    captionsEl.textContent = '';
    return;
  }
  let activePhrase = phrases[0];
  for (const ph of phrases) {
    if (t >= ph.start - 0.05) activePhrase = ph;
  }
  const slice = words.slice(activePhrase.word_start, activePhrase.word_end + 1);
  captionsEl.innerHTML = slice.map((w) => {
    const cls = (t >= w.start && t <= w.end + 0.08) ? 'w active' : (t > w.end ? 'w past' : 'w');
    const safe = String(w.word).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return '<span class="' + cls + '">' + safe + '</span>';
  }).join('');
}

window.__panfluenceSeek = async function(timeSec) {
  const dur = Math.max(0.5, Number(DATA.durationS) || 3);
  const t = Math.max(0, Math.min(dur, Number(timeSec) || 0));
  const p = t / dur;

  const ox = Math.sin(t * 1.6) * 280;
  const oy = Math.cos(t * 1.2) * 320;
  orbA.style.transform = 'translate3d(' + ox.toFixed(1) + 'px,' + oy.toFixed(1) + 'px,0) scale(' + (0.9 + 0.25 * Math.sin(t * 1.9)).toFixed(3) + ')';
  orbB.style.transform = 'translate3d(' + (-ox * 0.9).toFixed(1) + 'px,' + (-oy * 0.8).toFixed(1) + 'px,0) scale(' + (1.05 + 0.2 * Math.cos(t * 1.5)).toFixed(3) + ')';

  const intro = Math.min(1, t / 0.55);
  const ease = 1 - Math.pow(1 - intro, 3);
  headline.style.opacity = (0.35 + 0.65 * ease).toFixed(3);
  headline.style.transform = 'translate3d(0,' + ((1 - ease) * 60 - p * 40).toFixed(1) + 'px,0)';
  rule.style.transform = 'scaleX(' + (0.2 + 1.4 * Math.min(1, p * 2.0)).toFixed(3) + ')';

  const beatIdx = Math.min(3, Math.floor(p * 3) + 1);
  const beatNames = ['01 / OPENING BEAT', '02 / CORE INSIGHT', '03 / TAKEAWAY'];
  beatLabel.textContent = beatNames[beatIdx - 1] || beatNames[0];
  progressFill.style.width = (p * 100).toFixed(2) + '%';

  drawKineticField(t, p);
  renderCaptions(t);

  if (srcVid && srcVid.readyState >= 1) {
    srcVid.pause();
    const target = Math.min(srcVid.duration || dur, t);
    if (Math.abs((srcVid.currentTime || 0) - target) > 0.015) {
      await new Promise((res) => {
        const done = () => res();
        srcVid.addEventListener('seeked', done, { once: true });
        setTimeout(done, 250);
        srcVid.currentTime = target;
      });
    }
  }
};
window.renderAt = window.__panfluenceSeek;
window.__panfluenceSeek(0);
</script>
</body>
</html>`;
}

export function buildDefaultMixManifest(stagedAssets, durationS = 5) {
  const musicList = Array.isArray(stagedAssets?.music) ? stagedAssets.music : [];
  const sfxList = Array.isArray(stagedAssets?.sfx) ? stagedAssets.sfx : [];
  const preferredMusic = musicList.find((m) => !m.has_vocals) || musicList[0] || null;
  const whoosh = sfxList.find((s) => s.category === 'whoosh') || sfxList[0] || null;
  const pop = sfxList.find((s) => s.category === 'pop' || s.category === 'click') || null;
  const sfx = [];
  if (whoosh) sfx.push({ file: whoosh.file, at_s: 0.05, volume_db: -11 });
  if (pop && durationS > 2.2) sfx.push({ file: pop.file, at_s: Math.round((durationS * 0.45) * 100) / 100, volume_db: -12 });
  return {
    version: 1,
    music: preferredMusic
      ? {
          file: preferredMusic.file,
          volume_db: -16,
          duck_db: -9,
          fade_in_s: 0.35,
          fade_out_s: 0.9,
          start_offset_s: 0,
        }
      : null,
    sfx,
  };
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractSessionId(text) {
  const m = String(text || '').match(/(?:session[_\s-]*id|thread_id)["']?\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9._-]{7,63})/i);
  return m ? m[1] : null;
}

function extractHtmlFromOutput(rawOutput) {
  const text = String(rawOutput || '');
  const m = text.match(/<!doctype\s+html|<html[\s>]/i);
  if (!m) return null;
  const startIdx = m.index;
  let endIdx = -1;
  const closeRe = /<\/html\s*>/gi;
  let cm;
  while ((cm = closeRe.exec(text)) !== null) {
    if (cm.index >= startIdx) endIdx = cm.index + cm[0].length;
  }
  if (endIdx < 0) return null;
  return text.slice(startIdx, endIdx).trim();
}

function isValidHtmlFile(filePath) {
  if (!filePath || !existsSync(filePath)) return false;
  try {
    const raw = readFileSync(filePath, 'utf8');
    return raw.length >= 32 && /<html[\s>]/i.test(raw) && /<\/html\s*>/i.test(raw);
  } catch {
    return false;
  }
}

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function sanitizeMixManifest(rawManifest, workDir, stagedAssets, durationS) {
  const fallback = buildDefaultMixManifest(stagedAssets, durationS);
  const doc = rawManifest && typeof rawManifest === 'object' ? rawManifest : {};
  let music = null;
  if (doc.music && typeof doc.music === 'object' && typeof doc.music.file === 'string' && doc.music.file.trim()) {
    try {
      const resolved = safeJobPath(workDir, doc.music.file.trim());
      if (existsSync(resolved)) {
        music = {
          file: doc.music.file.trim(),
          resolvedPath: resolved,
          volume_db: clampNum(doc.music.volume_db, -36, -6, -16),
          duck_db: clampNum(doc.music.duck_db, -24, 0, -9),
          fade_in_s: clampNum(doc.music.fade_in_s, 0, 3, 0.35),
          fade_out_s: clampNum(doc.music.fade_out_s, 0, 4, 0.9),
          start_offset_s: clampNum(doc.music.start_offset_s, 0, 120, 0),
        };
      }
    } catch {
      music = null;
    }
  } else if (doc.music !== null && fallback.music) {
    try {
      const resolved = safeJobPath(workDir, fallback.music.file);
      if (existsSync(resolved)) {
        music = { ...fallback.music, resolvedPath: resolved };
      }
    } catch {
      music = null;
    }
  }

  const rawSfx = Array.isArray(doc.sfx) ? doc.sfx : fallback.sfx;
  const sfx = [];
  for (const item of rawSfx.slice(0, 24)) {
    if (!item || typeof item !== 'object' || typeof item.file !== 'string' || !item.file.trim()) continue;
    try {
      const resolved = safeJobPath(workDir, item.file.trim());
      if (!existsSync(resolved)) continue;
      const atS = clampNum(item.at_s, 0, Math.max(0, durationS - 0.05), 0);
      sfx.push({
        file: item.file.trim(),
        resolvedPath: resolved,
        at_s: Math.round(atS * 1000) / 1000,
        volume_db: clampNum(item.volume_db, -36, 0, -10),
      });
    } catch {
      // skip invalid or escaping sfx path
    }
  }

  return { version: 1, music, sfx };
}

export async function runV2Director({
  bundle,
  downloadedAssets = [],
  voiceResult = null,
  wordsManifest = null,
  sourceContactPath = null,
  workDir,
  runtime = null,
  hostInfo,
  dryRun = false,
  platform = process.platform,
  resumeSessionId = null,
  resumeProvider = null,
  onSessionId = null,
  runProcessFn,
  isResumableJobErrorFn,
  buildSanitizedPackagingFn,
  extractAndStripPackagingFn,
  buildHeroContextSummaryFn,
  sanitizeSocialTitleFn,
  log = () => {},
}) {
  const staged = stageDirectorWorkspace({
    bundle,
    downloadedAssets,
    voiceResult,
    wordsManifest,
    sourceContactPath,
    workDir,
    runtime,
  });

  const htmlPath = path.join(workDir, 'index.html');
  const pkgPath = path.join(workDir, 'packaging.json');
  const mixPath = path.join(workDir, 'mix_manifest.json');
  const brief = bundle?.brief || {};

  if (dryRun) {
    const html = buildAnimatedDryRunHtml({ bundle, wordsManifest, staged });
    const packaging = buildSanitizedPackagingFn(null, brief);
    const mixManifest = sanitizeMixManifest(null, workDir, staged.stagedAssets, staged.durationS);
    atomicWriteFile(htmlPath, html);
    atomicWriteFile(pkgPath, JSON.stringify(packaging, null, 2) + '\n');
    atomicWriteFile(mixPath, JSON.stringify(mixManifest, null, 2) + '\n');
    return {
      htmlPath,
      pkgPath,
      mixPath,
      mixManifest,
      staged,
      authoredBy: 'dry-run',
      sessionId: null,
    };
  }

  const providers = [];
  if (resumeProvider === 'codex') {
    if (hostInfo?.codex_path) providers.push('codex');
    if (hostInfo?.claude_path) providers.push('claude');
  } else {
    if (hostInfo?.claude_path) providers.push('claude');
    if (hostInfo?.codex_path) providers.push('codex');
  }

  if (providers.length === 0) {
    throw new Error('Local AI authoring failed — install Claude Code or Codex CLI and check your plan limits.');
  }

  const prompt = buildV2DirectorPrompt({
    bundle,
    staged,
    wordsManifest,
    buildHeroContextSummaryFn,
    sanitizeSocialTitleFn,
  });

  const resumePrompt = [
    'Continue from where the interrupted V2 Director session stopped.',
    'Ensure `index.html` (animated 30fps timeline with `window.__panfluenceSeek(timeSec)`), `mix_manifest.json`, and `packaging.json` are complete in the current working directory.',
    'Run `node preview.mjs` and inspect `preview_sheet.jpg` to verify visual craft and motion before finishing.',
  ].join('\n');

  const claudeAllowedTools = 'Read,Write,Edit,Glob,Grep,Bash(node *),Bash(ls *),Bash(cat *),Bash(ffprobe *)';
  const claudeBaseFlags = [
    '--print',
    '--tools', 'Bash,Read,Write,Edit,Glob,Grep',
    '--permission-mode', 'acceptEdits',
    '--allowedTools', claudeAllowedTools,
    '--disable-slash-commands',
  ];

  let authoredBy = null;
  let activeSessionId = resumeSessionId || null;
  const failures = [];

  for (let idx = 0; idx < providers.length; idx += 1) {
    const provider = providers[idx];
    activeSessionId = null;
    let rawOut = '';

    if (provider === 'claude') {
      const canResume = Boolean(resumeSessionId && (!resumeProvider || resumeProvider === 'claude'));
      if (canResume) {
        try {
          const res = await runProcessFn(
            hostInfo.claude_path,
            [...claudeBaseFlags, '--resume', resumeSessionId],
            { cwd: workDir, input: resumePrompt, timeoutMs: 600_000, platform },
          );
          rawOut = res.stdout || '';
          activeSessionId = resumeSessionId;
        } catch (err) {
          if (isResumableJobErrorFn(err)) throw err;
          rawOut = '';
        }
      }
      if (!isValidHtmlFile(htmlPath) && !extractHtmlFromOutput(rawOut)) {
        const freshSessionId = randomUUID();
        activeSessionId = freshSessionId;
        if (typeof onSessionId === 'function') {
          onSessionId({ provider: 'claude', session_id: freshSessionId });
        }
        try {
          const res = await runProcessFn(
            hostInfo.claude_path,
            [...claudeBaseFlags, '--session-id', freshSessionId],
            { cwd: workDir, input: prompt, timeoutMs: 600_000, platform },
          );
          rawOut = res.stdout || '';
        } catch (err) {
          if (isResumableJobErrorFn(err)) throw err;
          failures.push(`claude: ${err?.message || String(err)}`);
          rawOut = '';
        }
      }
    } else if (provider === 'codex') {
      const canResume = Boolean(resumeSessionId && resumeProvider === 'codex');
      let codexTail = '';
      const captureCodexSession = (chunk) => {
        codexTail = (codexTail + String(chunk || '')).slice(-4096);
        const sid = extractSessionId(codexTail);
        if (sid && sid !== activeSessionId) {
          activeSessionId = sid;
          if (typeof onSessionId === 'function') {
            onSessionId({ provider: 'codex', session_id: sid });
          }
        }
      };
      if (canResume) {
        try {
          const res = await runProcessFn(
            hostInfo.codex_path,
            ['exec', 'resume', resumeSessionId, '-'],
            { cwd: workDir, input: resumePrompt, timeoutMs: 600_000, platform, onOutput: captureCodexSession },
          );
          rawOut = res.stdout || '';
          activeSessionId = resumeSessionId;
        } catch (err) {
          if (isResumableJobErrorFn(err)) throw err;
          rawOut = '';
        }
      }
      if (!isValidHtmlFile(htmlPath) && !extractHtmlFromOutput(rawOut)) {
        codexTail = '';
        activeSessionId = null;
        try {
          const res = await runProcessFn(
            hostInfo.codex_path,
            ['exec', '--full-auto', '--skip-git-repo-check', '--cd', workDir, '-'],
            { cwd: workDir, input: prompt, timeoutMs: 600_000, platform, onOutput: captureCodexSession },
          );
          captureCodexSession(`${res.stdout || ''}\n${res.stderr || ''}`);
          rawOut = res.stdout || '';
        } catch (err) {
          if (isResumableJobErrorFn(err)) throw err;
          failures.push(`codex: ${err?.message || String(err)}`);
          rawOut = '';
        }
      }
    }

    if (!isValidHtmlFile(htmlPath)) {
      const stdoutHtml = extractHtmlFromOutput(rawOut);
      if (stdoutHtml) {
        atomicWriteFile(htmlPath, stdoutHtml);
      }
    }

    if (isValidHtmlFile(htmlPath)) {
      authoredBy = provider;
      break;
    }

    if (idx + 1 < providers.length) {
      log(`${provider} Director did not produce a valid index.html; falling back automatically to ${providers[idx + 1]}...`);
    }
  }

  if (!authoredBy || !isValidHtmlFile(htmlPath)) {
    const detail = failures.length ? ` (${failures.join('; ').slice(0, 220)})` : '';
    const authErr = new Error(`Local AI authoring failed — check your Claude/Codex plan limits${detail}`);
    authErr.isAuthoringError = true;
    throw authErr;
  }

  const rawHtml = readFileSync(htmlPath, 'utf8');
  const { html: cleanHtml, packaging: embeddedPkg } = extractAndStripPackagingFn(rawHtml);
  if (cleanHtml !== rawHtml) {
    atomicWriteFile(htmlPath, cleanHtml);
  }
  const diskPkg = readJsonSafe(pkgPath);
  const packaging = buildSanitizedPackagingFn(diskPkg || embeddedPkg, brief);
  atomicWriteFile(pkgPath, JSON.stringify(packaging, null, 2) + '\n');

  const diskMix = readJsonSafe(mixPath);
  const mixManifest = sanitizeMixManifest(diskMix, workDir, staged.stagedAssets, staged.durationS);
  atomicWriteFile(mixPath, JSON.stringify(mixManifest, null, 2) + '\n');

  return {
    htmlPath,
    pkgPath,
    mixPath,
    mixManifest,
    staged,
    authoredBy,
    sessionId: activeSessionId,
  };
}
