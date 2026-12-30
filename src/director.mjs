import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './checkpoint.mjs';
import { isPathInsideRoot, safeJobPath } from './platform.mjs';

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
  // Always unlink first so dangling symlinks (where existsSync returns false) do not cause EEXIST or copy-through
  try { unlinkSync(dest); } catch {}
  try {
    symlinkSync(path.resolve(src), dest);
  } catch {
    try { unlinkSync(dest); } catch {}
    copyFileSync(src, dest);
  }
}

export function buildPreviewHelperScript({
  playwrightRef = 'playwright',
  ffmpegPath = 'ffmpeg',
  chromiumExecutablePath = null,
  inputsDir = null,
  width = 1080,
  height = 1920,
  durationS = 10,
} = {}) {
  const pwRefJson = JSON.stringify(playwrightRef || 'playwright');
  const ffPathJson = JSON.stringify(ffmpegPath || 'ffmpeg');
  const execPathJson = JSON.stringify(chromiumExecutablePath || '');
  const inputsDirJson = JSON.stringify(inputsDir ? path.resolve(inputsDir) : '');
  return `#!/usr/bin/env node
import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const WORK_DIR = process.cwd();
const WORK_REAL = realpathSync(WORK_DIR);
const INPUTS_CANDIDATE = ${inputsDirJson} || path.join(path.dirname(WORK_REAL), 'inputs');
const ALLOWED_REALS = [WORK_REAL];
if (INPUTS_CANDIDATE && existsSync(INPUTS_CANDIDATE)) {
  try {
    const r = realpathSync(INPUTS_CANDIDATE);
    if (!ALLOWED_REALS.includes(r)) ALLOWED_REALS.push(r);
  } catch {}
}
const PLAYWRIGHT_REF = ${pwRefJson};
const FFMPEG_PATH = ${ffPathJson};
const CHROMIUM_EXEC = ${execPathJson};
const WIDTH = ${Math.round(Number(width) || 1080)};
const HEIGHT = ${Math.round(Number(height) || 1920)};
const IS_WIN = process.platform === 'win32';

function isInsideRoot(targetPath, rootPath) {
  const norm = (v) => (IS_WIN ? String(v).toLowerCase() : String(v));
  const t = norm(path.resolve(targetPath));
  const r = norm(path.resolve(rootPath));
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return t === r || t.startsWith(prefix);
}

function quoteWinArg(val) {
  const s = String(val ?? '');
  let out = '"';
  let bs = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\\\') { bs += 1; continue; }
    if (ch === '"') { out += '\\\\'.repeat(bs * 2 + 1) + '"'; bs = 0; continue; }
    if (bs > 0) { out += '\\\\'.repeat(bs); bs = 0; }
    out += ch;
  }
  if (bs > 0) out += '\\\\'.repeat(bs * 2);
  return out + '"';
}

function runFfmpegSync(bin, args) {
  if (IS_WIN && /\\.(cmd|bat)$/i.test(bin)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const cmdLine = [bin, ...args].map(quoteWinArg).join(' ');
    return spawnSync(comspec, ['/d', '/s', '/c', \`"\${cmdLine}"\`], {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(bin, args, { encoding: 'utf8', windowsHide: true });
}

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
  const wordsDoc = JSON.parse(readFileSync(path.join(WORK_REAL, 'words.json'), 'utf8'));
  if (Number(wordsDoc.duration_s) > 0.5) durationS = Number(wordsDoc.duration_s);
} catch {}

const htmlPath = path.join(WORK_REAL, 'index.html');
if (!existsSync(htmlPath)) {
  console.error('ERROR: index.html not found in workspace');
  process.exit(1);
}

const server = http.createServer((req, res) => {
  try {
    const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\\/+/, '');
    if (rel.includes('\\0') || rel.split(/[\\\\/]/).some((s) => s === '..')) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const logical = path.resolve(WORK_REAL, rel);
    if (!isInsideRoot(logical, WORK_REAL)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!existsSync(logical)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const real = realpathSync(logical);
    if (!ALLOWED_REALS.some((rootDir) => isInsideRoot(real, rootDir))) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const stat = statSync(real);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(real).toLowerCase();
    const ct = MIME[ext] || 'application/octet-stream';
    const range = req.headers.range;
    if (range) {
      const m = String(range).match(/^bytes=(\\d*)-(\\d*)$/);
      if (!m || stat.size <= 0 || (!m[1] && !m[2])) {
        res.writeHead(416, { 'Content-Range': \`bytes */\${stat.size}\` });
        res.end();
        return;
      }
      const start = m[1] ? Number(m[1]) : Math.max(0, stat.size - Number(m[2]));
      const end = m[1] && m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': \`bytes */\${stat.size}\` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': ct,
        'Accept-Ranges': 'bytes',
        'Content-Range': \`bytes \${start}-\${end}/\${stat.size}\`,
        'Content-Length': String(end - start + 1),
        'Cache-Control': 'no-store',
      });
      createReadStream(real, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': ct,
      'Content-Length': String(stat.size),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    });
    createReadStream(real).pipe(res);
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
const executablePath = CHROMIUM_EXEC || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
  args: ['--autoplay-policy=no-user-gesture-required', '--ignore-gpu-blocklist'],
});

const previewDir = path.join(WORK_REAL, 'preview');
mkdirSync(previewDir, { recursive: true });
const errors = [];

try {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
  // Block all non-loopback network egress so composition HTML stays 100% self-contained
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith(\`\${baseUrl}/\`) || u === baseUrl || u.startsWith('data:') || u.startsWith('blob:') || u.startsWith('about:')) {
      return route.continue();
    }
    return route.abort('blockedbyclient');
  });
  page.on('pageerror', (e) => errors.push(\`pageerror: \${e.message}\`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(\`console.error: \${m.text()}\`); });
  await page.goto(\`\${baseUrl}/index.html\`, { waitUntil: 'load', timeout: 30_000 });
  await page.evaluate(async () => {
    try { await document.fonts?.ready; } catch {}
    const vids = Array.from(document.querySelectorAll('video'));
    await Promise.all(vids.map((v) => new Promise((resolve) => {
      v.pause();
      if (v.readyState >= 2) return resolve();
      const done = () => resolve();
      v.addEventListener('loadeddata', done, { once: true });
      v.addEventListener('error', done, { once: true });
      setTimeout(done, 4000);
    })));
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
      window.__panfluenceCurrentTime = timeSec;
      const videos = Array.from(document.querySelectorAll('video'));
      const prevTimes = videos.map((v) => v.currentTime || 0);
      let handledVideo = false;
      if (typeof window.__panfluenceSeek === 'function') {
        const r = await window.__panfluenceSeek(timeSec);
        if (r === 'video-handled') handledVideo = true;
      } else if (typeof window.renderAt === 'function') {
        const r = await window.renderAt(timeSec);
        if (r === 'video-handled') handledVideo = true;
      } else if (window.__hf && typeof window.__hf.seek === 'function') {
        const r = await window.__hf.seek(timeSec);
        if (r === 'video-handled') handledVideo = true;
      }
      if (window.gsap?.globalTimeline) {
        try { window.gsap.globalTimeline.pause(timeSec, false); } catch {}
      }
      if (typeof document.getAnimations === 'function') {
        for (const a of document.getAnimations()) {
          try { a.pause(); a.currentTime = timeSec * 1000; } catch {}
        }
      }
      for (let vi = 0; vi < videos.length; vi += 1) {
        const v = videos[vi];
        try {
          v.pause();
          const customMutated = handledVideo || v.seeking || Math.abs((v.currentTime || 0) - prevTimes[vi]) > 1e-4;
          if (customMutated) {
            if (v.seeking) {
              await new Promise((res) => {
                let done = false;
                const finish = () => { if (!done) { done = true; res(); } };
                v.addEventListener('seeked', finish, { once: true });
                setTimeout(finish, 400);
              });
            }
            continue;
          }
          const start = Number(v.dataset.start || 0);
          const trim = Number(v.dataset.trimStart || 0);
          const rate = Number(v.dataset.rate || 1) || 1;
          const rawTarget = Math.max(0, trim + Math.max(0, timeSec - start) * rate);
          const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : rawTarget;
          const target = Math.min(Math.max(0, dur - 0.01), rawTarget);
          if (Math.abs((v.currentTime || 0) - target) > 0.012 && v.readyState >= 1) {
            await new Promise((res) => {
              let done = false;
              const finish = () => { if (!done) { done = true; res(); } };
              v.addEventListener('seeked', finish, { once: true });
              setTimeout(finish, 400);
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

  const sheetPath = path.join(WORK_REAL, 'preview_sheet.jpg');
  const inputs = framePaths.flatMap((p) => ['-i', p]);
  const ff = runFfmpegSync(FFMPEG_PATH, [
    '-y',
    ...inputs,
    '-filter_complex', 'xstack=inputs=6:layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0,scale=1080:-2',
    '-frames:v', '1',
    '-q:v', '4',
    sheetPath,
  ]);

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
  inputsDir = null,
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
    if (a.kind === 'server_voice') continue;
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
        chromiumExecutablePath: runtime.chromiumExecutablePath || null,
        inputsDir: inputsDir || path.join(path.dirname(path.resolve(workDir)), 'inputs'),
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
    '   - Expose `window.__panfluenceSeek(timeSec)` (deterministic pure seek function for any `timeSec` in `[0, duration_s]`) so every frame `0 .. totalFrames-1` animates smoothly in exact lockstep with `words.json` (kinetic scene beats, camera/parallax motion, visual transitions, and word-timed captions when `brief.captions` is true). If `window.__panfluenceSeek(timeSec)` sets `<video>.currentTime` directly (for jump cuts, B-roll timing, or speed ramps), return `"video-handled"` so the compositor preserves your exact video seek.',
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
  const dataJson = JSON.stringify({ durationS, words, phrases, title: brief.title || 'Panfluence Studio', accent })
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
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

function resolveConfinedAudioFile(workDir, relFile, allowedRoots) {
  const logical = safeJobPath(workDir, relFile);
  if (!existsSync(logical)) return null;
  const real = realpathSync(logical);
  if (!allowedRoots.some((rootDir) => isPathInsideRoot(real, rootDir))) {
    return null;
  }
  const st = statSync(real);
  if (!st.isFile()) return null;
  return real;
}

export function sanitizeMixManifest(rawManifest, workDir, stagedAssets, durationS, { inputsDir = null } = {}) {
  const fallback = buildDefaultMixManifest(stagedAssets, durationS);
  const doc = rawManifest && typeof rawManifest === 'object' ? rawManifest : {};
  const allowedRoots = [];
  try {
    allowedRoots.push(realpathSync(workDir));
  } catch {
    allowedRoots.push(path.resolve(workDir));
  }
  const candidateInputs = inputsDir || path.join(path.dirname(path.resolve(workDir)), 'inputs');
  if (candidateInputs && existsSync(candidateInputs)) {
    try {
      const realInputs = realpathSync(candidateInputs);
      if (!allowedRoots.includes(realInputs)) allowedRoots.push(realInputs);
    } catch {}
  }

  let music = null;
  if (doc.music && typeof doc.music === 'object' && typeof doc.music.file === 'string' && doc.music.file.trim()) {
    try {
      const realPath = resolveConfinedAudioFile(workDir, doc.music.file.trim(), allowedRoots);
      if (realPath) {
        music = {
          file: doc.music.file.trim(),
          resolvedPath: realPath,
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
      const realPath = resolveConfinedAudioFile(workDir, fallback.music.file, allowedRoots);
      if (realPath) {
        music = { ...fallback.music, resolvedPath: realPath };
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
      const realPath = resolveConfinedAudioFile(workDir, item.file.trim(), allowedRoots);
      if (!realPath) continue;
      const atS = clampNum(item.at_s, 0, Math.max(0, durationS - 0.05), 0);
      sfx.push({
        file: item.file.trim(),
        resolvedPath: realPath,
        at_s: Math.round(atS * 1000) / 1000,
        volume_db: clampNum(item.volume_db, -36, 0, -10),
      });
    } catch {
      // skip invalid or escaping sfx path
    }
  }

  return { version: 1, music, sfx };
}

export const DIRECTOR_IDLE_TIMEOUT_MS = 8 * 60_000;
export const DIRECTOR_MAX_TIMEOUT_MS = 45 * 60_000;
export const DIRECTOR_TIMEOUT_MS = DIRECTOR_MAX_TIMEOUT_MS;
export const MAX_DIRECTOR_CONTINUATIONS = 3;
export const PROVIDER_DEGRADED_TTL_MS = 10 * 60_000;

export const PAUSED_MESSAGES = Object.freeze({
  ai_login: 'Paused · sign in to Claude or Codex to continue automatically',
  ai_limit: 'Paused · waiting for your AI limit to reset — resumes automatically',
  disk_full: 'Paused · free a little disk space — resumes automatically',
});

export class WorkerPauseError extends Error {
  constructor(pausedReason, message = null, { cause = null, providerFailures = [], diagnostic = '' } = {}) {
    super(message || PAUSED_MESSAGES[pausedReason] || PAUSED_MESSAGES.ai_limit);
    this.name = 'WorkerPauseError';
    this.pausedReason = pausedReason;
    this.isWorkerPause = true;
    this.providerFailures = Array.isArray(providerFailures) ? providerFailures : [];
    this.diagnostic = String(diagnostic || '');
    if (cause) this.cause = cause;
  }
}

const DISK_FULL_RE = /\bENOSPC\b|no\s+space\s+left\s+on\s+device|disk\s+(?:is\s+)?full|not\s+enough\s+(?:disk\s+)?space/i;
const AI_LOGIN_RE = /failed\s+to\s+authenticate|auth\s+login|not\s+logged\s+in|please\s+(?:log|sign)\s*in|login\s+required|unauthorized|invalid_grant|token\s+(?:has\s+)?expired|authentication_error|oauth[^\n]*expired|login\s+reached\s+its\s+time\s+limit|(?:auth|login)\s+session\s+expired|re-?authenticate|no\s+api\s+key|run\s+[`'"]?(?:claude|codex)\s+(?:auth\s+)?login|api\s+key\s+(?:not\s+set|missing|invalid)/i;
const AI_LIMIT_RE = /rate[\s_-]*limit|usage[\s_-]*limit|quota|too\s+many\s+requests|\b429\b|5[\s-]*hour|five[\s-]*hour|credits?\s+(?:exhausted|depleted|ran\s+out)|hit\s+your\s+(?:[\w-]+\s+)?limit|plan\s+(?:is\s+at\s+its\s+)?limit|capacity\s+limit|overloaded|try\s+again\s+(?:later|at|in)/i;

/**
 * Classify a local AI provider / worker error into:
 *   'disk_full' | 'ai_login' | 'ai_limit' | 'transient'
 */
export function isDiskFullError(err) {
  if (!err) return false;
  if (err.pausedReason === 'disk_full') return true;
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  if (code === 'ENOSPC') return true;
  const text = `${err.message || ''} ${err.stderr || ''} ${err.stdout || ''} ${err.diagnostic || ''}`;
  return DISK_FULL_RE.test(text);
}

export function classifyProviderFailure(err) {
  if (!err) return 'transient';
  if (err.isTransientDirectorError) return 'transient';
  if (err.pausedReason === 'disk_full' || err.pausedReason === 'ai_login' || err.pausedReason === 'ai_limit') {
    return err.pausedReason;
  }
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  if (code === 'ENOSPC') return 'disk_full';
  const text = `${err.message || ''} ${err.stderr || ''} ${err.stdout || ''} ${err.diagnostic || ''}`;
  if (DISK_FULL_RE.test(text)) return 'disk_full';
  if (AI_LOGIN_RE.test(text)) return 'ai_login';
  if (AI_LIMIT_RE.test(text)) return 'ai_limit';
  return 'transient';
}

// Remember degraded providers (auth expired / rate limited) for 10 min so subsequent runs start directly on the healthy provider.
const _degradedProviders = new Map();
const _providerVerifiedAt = new Map();

export function markProviderDegraded(provider, reason, nowMs = Date.now()) {
  if (!provider) return;
  const key = String(provider);
  const normalizedReason = String(reason || 'ai_limit');
  if (normalizedReason === 'ai_login') {
    _providerVerifiedAt.delete(key);
  }
  _degradedProviders.set(key, {
    reason: normalizedReason,
    untilMs: nowMs + PROVIDER_DEGRADED_TTL_MS,
    markedAtMs: nowMs,
  });
}

export function getDegradedProvider(provider, nowMs = Date.now()) {
  const key = String(provider || '');
  const rec = _degradedProviders.get(key);
  if (!rec) return null;
  if (nowMs >= rec.untilMs) {
    _degradedProviders.delete(key);
    return null;
  }
  return rec;
}

export function clearProviderDegraded(provider, nowMs = Date.now()) {
  if (!provider) return;
  const key = String(provider);
  _degradedProviders.delete(key);
  _providerVerifiedAt.set(key, nowMs);
}

export function resetProviderHealth() {
  _degradedProviders.clear();
  _providerVerifiedAt.clear();
}

/**
 * Structured local AI auth/degradation snapshot for heartbeat telemetry (POST /v1/local-worker/heartbeat).
 * Surfaces Claude/Codex login expiration immediately even when fallback succeeds on the secondary CLI.
 */
export function getAiAuthHealthSnapshot({ hostInfo = null, nowMs = Date.now() } = {}) {
  const claudeDeg = getDegradedProvider('claude', nowMs);
  const codexDeg = getDegradedProvider('codex', nowMs);

  const claudeStartupIssue = Boolean(hostInfo?.claude_auth_issue) && !_providerVerifiedAt.has('claude');
  const codexStartupIssue = Boolean(hostInfo?.codex_auth_issue) && !_providerVerifiedAt.has('codex');

  const claudeAuthIssue = Boolean(claudeDeg?.reason === 'ai_login' || claudeStartupIssue);
  const codexAuthIssue = Boolean(codexDeg?.reason === 'ai_login' || codexStartupIssue);

  let degradedProvider = null;
  let degradedReason = null;
  let aiAuthMessage = null;

  const primaryClaudeHealthy = Boolean(hostInfo?.has_claude) && !claudeAuthIssue && !claudeDeg;
  const surfaceCodexAuthAlert = codexAuthIssue && (codexDeg?.reason === 'ai_login' || !primaryClaudeHealthy);

  if (claudeAuthIssue) {
    degradedProvider = 'claude';
    degradedReason = 'ai_login';
    aiAuthMessage = 'Claude login expired on your computer — run claude auth login';
  } else if (surfaceCodexAuthAlert) {
    degradedProvider = 'codex';
    degradedReason = 'ai_login';
    aiAuthMessage = 'Codex login expired on your computer — run codex login';
  } else if (claudeDeg) {
    degradedProvider = 'claude';
    degradedReason = claudeDeg.reason || 'ai_limit';
    aiAuthMessage = 'Claude usage limit reached on your computer — resumes automatically';
  } else if (codexDeg) {
    degradedProvider = 'codex';
    degradedReason = codexDeg.reason || 'ai_limit';
    aiAuthMessage = 'Codex usage limit reached on your computer — resumes automatically';
  }

  return {
    claude_auth_issue: claudeAuthIssue,
    codex_auth_issue: codexAuthIssue,
    degraded_ai_provider: degradedProvider,
    degraded_ai_reason: degradedReason,
    ai_auth_message: aiAuthMessage,
  };
}

export function isDirectorTimeoutError(err) {
  return Boolean(err && (err.isProcessTimeout || err.isIdleTimeout || err.isOuterCeilingTimeout || /timed?\s*out/i.test(String(err.message || ''))));
}

/**
 * Truncate each provider failure independently so one verbose error (e.g. Claude auth)
 * never hides the next provider's real error (e.g. Codex timeout).
 */
export function formatProviderFailures(failures, { maxPerProvider = 110, maxTotal = 260 } = {}) {
  const parts = [];
  for (const item of failures || []) {
    const raw = typeof item === 'string'
      ? item
      : `${item?.provider || 'provider'}: ${item?.message || ''}`;
    const clean = String(raw).replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const chars = Array.from(clean);
    parts.push(chars.length > maxPerProvider ? `${chars.slice(0, maxPerProvider - 1).join('').trimEnd()}…` : clean);
  }
  const joined = parts.join(' | ');
  const joinedChars = Array.from(joined);
  return joinedChars.length > maxTotal ? `${joinedChars.slice(0, maxTotal - 1).join('').trimEnd()}…` : joined;
}

function hasPreviewOutputs(workDir) {
  if (existsSync(path.join(workDir, 'preview_sheet.jpg'))) return true;
  try {
    const entries = readdirSync(workDir);
    return entries.some((name) => /^preview[_-].*\.(jpe?g|png|webp)$/i.test(name));
  } catch {
    return false;
  }
}

export async function runV2Director({
  bundle,
  downloadedAssets = [],
  voiceResult = null,
  wordsManifest = null,
  sourceContactPath = null,
  workDir,
  inputsDir = null,
  runtime = null,
  hostInfo,
  dryRun = false,
  platform = process.platform,
  resumeSessionId = null,
  resumeProvider = null,
  onSessionId = null,
  onProgress = null,
  timeoutMs = null,
  idleTimeoutMs = DIRECTOR_IDLE_TIMEOUT_MS,
  maxTimeoutMs = DIRECTOR_MAX_TIMEOUT_MS,
  maxContinuations = MAX_DIRECTOR_CONTINUATIONS,
  progressPollMs = 15_000,
  signal = null,
  nowFn = () => Date.now(),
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
    inputsDir,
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

  const baseProviders = [];
  if (resumeProvider === 'codex') {
    if (hostInfo?.codex_path) baseProviders.push('codex');
    if (hostInfo?.claude_path) baseProviders.push('claude');
  } else {
    if (hostInfo?.claude_path) baseProviders.push('claude');
    if (hostInfo?.codex_path) baseProviders.push('codex');
  }

  if (baseProviders.length === 0) {
    throw new WorkerPauseError('ai_login', PAUSED_MESSAGES.ai_login, {
      diagnostic: 'Neither Claude Code nor Codex CLI is installed or detected in PATH.',
    });
  }

  // Prefer healthy providers first; push degraded providers (auth/limit within 10 min) behind healthy ones.
  const nowStart = nowFn();
  const healthyProviders = [];
  const degradedProviders = [];
  for (const p of baseProviders) {
    if (getDegradedProvider(p, nowStart)) degradedProviders.push(p);
    else healthyProviders.push(p);
  }
  const providers = [...healthyProviders, ...degradedProviders];
  if (healthyProviders.length > 0 && degradedProviders.length > 0) {
    log(`Starting directly on healthy provider ${healthyProviders[0]} (skipping recently degraded ${degradedProviders.join(', ')} unless needed).`);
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

  const continuePrompt = [
    'Continue in this exact session from where you left off without redoing finished work.',
    'Finish writing a complete, valid `index.html` (30fps animated timeline with `window.__panfluenceSeek(timeSec)`), `mix_manifest.json`, and `packaging.json` in the current working directory.',
    'Verify `index.html` closes with `</html>` and `packaging.json` is valid JSON before finishing.',
  ].join('\n');

  const claudeAllowedTools = 'Read,Write,Edit,Glob,Grep,Bash(node preview.mjs),Bash(node ./preview.mjs),Bash(ls *),Bash(cat *),Bash(ffprobe *)';
  const claudeBaseFlags = [
    '--print',
    '--tools', 'Bash,Read,Write,Edit,Glob,Grep',
    '--permission-mode', 'acceptEdits',
    '--allowedTools', claudeAllowedTools,
    '--disable-slash-commands',
  ];

  const clearDraftOutputs = () => {
    for (const f of [htmlPath, mixPath, pkgPath]) {
      try { unlinkSync(f); } catch {}
    }
  };

  let authoredBy = null;
  let activeSessionId = resumeSessionId || null;
  const failures = [];

  const explicitTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : null;
  const effectiveMaxTimeoutMs = explicitTimeoutMs !== null
    ? explicitTimeoutMs
    : (Number.isFinite(Number(maxTimeoutMs)) && Number(maxTimeoutMs) > 0 ? Number(maxTimeoutMs) : DIRECTOR_MAX_TIMEOUT_MS);
  const rawIdleMs = Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0
    ? Number(idleTimeoutMs)
    : DIRECTOR_IDLE_TIMEOUT_MS;
  const effectiveIdleTimeoutMs = Math.min(rawIdleMs, effectiveMaxTimeoutMs);
  const effectiveMaxContinuations = Math.max(0, Math.min(10, Number.isFinite(Number(maxContinuations)) ? Number(maxContinuations) : MAX_DIRECTOR_CONTINUATIONS));

  const trySalvageOnExit = (provider, err, { sessionId = null, failureKind = 'transient' } = {}) => {
    if (failureKind !== 'transient' || !isDirectorTimeoutError(err) || !isValidHtmlFile(htmlPath)) return false;
    log(`${provider} Director timed out after writing a valid index.html; salvaging work on disk and proceeding.`);
    if (sessionId) activeSessionId = sessionId;
    return true;
  };

  const tryExtractHtml = (rawOut) => {
    if (isValidHtmlFile(htmlPath)) return true;
    const stdoutHtml = extractHtmlFromOutput(rawOut);
    if (stdoutHtml) {
      atomicWriteFile(htmlPath, stdoutHtml);
      return isValidHtmlFile(htmlPath);
    }
    return false;
  };

  let lastProgressPct = 30;
  const pollAuthoringProgress = () => {
    if (typeof onProgress !== 'function') return;
    let next = null;
    if (existsSync(pkgPath)) {
      next = { pct: 58, msg: 'Dialing in the soundstage' };
    } else if (hasPreviewOutputs(workDir)) {
      next = { pct: 52, msg: 'Reviewing the edit' };
    } else if (existsSync(htmlPath)) {
      try {
        if (statSync(htmlPath).size > 0) {
          next = { pct: 42, msg: 'Forging your reel' };
        }
      } catch {}
    }
    if (next && next.pct > lastProgressPct) {
      lastProgressPct = next.pct;
      Promise.resolve(onProgress(next.pct, next.msg)).catch(() => {});
    }
  };

  const pollIntervalMs = Number.isFinite(Number(progressPollMs)) && Number(progressPollMs) > 0
    ? Number(progressPollMs)
    : 15_000;
  const pollTimer = typeof onProgress === 'function'
    ? setInterval(pollAuthoringProgress, pollIntervalMs)
    : null;
  pollTimer?.unref?.();

  const buildProcOpts = (input, extra = {}) => ({
    cwd: workDir,
    watchDir: workDir,
    input,
    timeoutMs: effectiveMaxTimeoutMs,
    maxTimeoutMs: effectiveMaxTimeoutMs,
    idleTimeoutMs: effectiveIdleTimeoutMs,
    platform,
    ...(signal ? { signal } : {}),
    ...extra,
  });

  try {
    for (let idx = 0; idx < providers.length; idx += 1) {
      const provider = providers[idx];
      activeSessionId = null;
      let rawOut = '';
      let providerBlockedKind = null;
      let providerOuterCeiling = false;

      const recordProviderError = (err, { sessionId = null } = {}) => {
        if (isResumableJobErrorFn(err)) throw err;
        const kind = classifyProviderFailure(err);
        if (trySalvageOnExit(provider, err, { sessionId, failureKind: kind })) {
          return { salvaged: true, kind };
        }
        if (kind === 'disk_full') {
          clearDraftOutputs();
          log(`${provider} Director hit disk full: ${err?.message || String(err)}`);
          throw new WorkerPauseError('disk_full', PAUSED_MESSAGES.disk_full, {
            cause: err,
            providerFailures: [{ provider, kind, message: err?.message || String(err) }],
            diagnostic: err?.message || String(err),
          });
        }
        if (kind === 'ai_login' || kind === 'ai_limit') {
          markProviderDegraded(provider, kind, nowFn());
          providerBlockedKind = kind;
          clearDraftOutputs();
          failures.push({ provider, kind, message: err?.message || String(err) });
          log(`${provider} Director unavailable (${kind}); remembering degraded state for 10m. Detail: ${err?.message || String(err)}`);
          return { salvaged: false, kind };
        }
        if (err?.isOuterCeilingTimeout) providerOuterCeiling = true;
        failures.push({ provider, kind: 'transient', message: err?.message || String(err) });
        log(`${provider} Director step issue: ${err?.message || String(err)}`);
        return { salvaged: false, kind: 'transient' };
      };

      if (provider === 'claude') {
        const canResume = Boolean(resumeSessionId && (!resumeProvider || resumeProvider === 'claude'));
        let ranInitial = false;
        if (canResume) {
          try {
            const res = await runProcessFn(
              hostInfo.claude_path,
              [...claudeBaseFlags, '--resume', resumeSessionId],
              buildProcOpts(resumePrompt),
            );
            rawOut = res.stdout || '';
            activeSessionId = resumeSessionId;
            ranInitial = true;
          } catch (err) {
            const outcome = recordProviderError(err, { sessionId: resumeSessionId });
            if (outcome.salvaged) {
              ranInitial = true;
            } else if (!providerBlockedKind) {
              clearDraftOutputs();
              rawOut = '';
            }
          }
        }

        if (!providerBlockedKind && (!ranInitial || !tryExtractHtml(rawOut))) {
          if (!ranInitial) {
            const freshSessionId = randomUUID();
            activeSessionId = freshSessionId;
            if (typeof onSessionId === 'function') {
              onSessionId({ provider: 'claude', session_id: freshSessionId });
            }
            try {
              const res = await runProcessFn(
                hostInfo.claude_path,
                [...claudeBaseFlags, '--session-id', freshSessionId],
                buildProcOpts(prompt),
              );
              rawOut = res.stdout || '';
              ranInitial = true;
            } catch (err) {
              const outcome = recordProviderError(err, { sessionId: freshSessionId });
              if (outcome.salvaged) {
                ranInitial = true;
              } else {
                rawOut = '';
              }
            }
          }
        }

        // Seamless Auto-Continue (up to maxContinuations passes) on the exact same Claude session.
        let contPass = 0;
        while (
          !providerBlockedKind
          && !tryExtractHtml(rawOut)
          && activeSessionId
          && contPass < effectiveMaxContinuations
          && !providerOuterCeiling
        ) {
          contPass += 1;
          log(`claude Director exited without a finalized index.html; auto-continuing session ${activeSessionId} (pass ${contPass}/${effectiveMaxContinuations})...`);
          try {
            const res = await runProcessFn(
              hostInfo.claude_path,
              [...claudeBaseFlags, '--resume', activeSessionId],
              buildProcOpts(continuePrompt),
            );
            rawOut = res.stdout || '';
          } catch (err) {
            const outcome = recordProviderError(err, { sessionId: activeSessionId });
            if (outcome.salvaged) break;
            rawOut = '';
            if (providerBlockedKind) break;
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
        let ranInitial = false;
        if (canResume) {
          try {
            const res = await runProcessFn(
              hostInfo.codex_path,
              ['exec', 'resume', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"', '--skip-git-repo-check', resumeSessionId, '-'],
              buildProcOpts(resumePrompt, { onOutput: captureCodexSession }),
            );
            captureCodexSession(`${res.stdout || ''}\n${res.stderr || ''}`);
            rawOut = res.stdout || '';
            activeSessionId = activeSessionId || resumeSessionId;
            ranInitial = true;
          } catch (err) {
            const outcome = recordProviderError(err, { sessionId: resumeSessionId });
            if (outcome.salvaged) {
              ranInitial = true;
            } else if (!providerBlockedKind) {
              clearDraftOutputs();
              rawOut = '';
            }
          }
        }

        if (!providerBlockedKind && (!ranInitial || !tryExtractHtml(rawOut))) {
          if (!ranInitial) {
            codexTail = '';
            activeSessionId = null;
            try {
              const res = await runProcessFn(
                hostInfo.codex_path,
                ['exec', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"', '--skip-git-repo-check', '--cd', workDir, '-'],
                buildProcOpts(prompt, { onOutput: captureCodexSession }),
              );
              captureCodexSession(`${res.stdout || ''}\n${res.stderr || ''}`);
              rawOut = res.stdout || '';
              ranInitial = true;
            } catch (err) {
              const outcome = recordProviderError(err, { sessionId: activeSessionId });
              if (outcome.salvaged) {
                ranInitial = true;
              } else {
                rawOut = '';
              }
            }
          }
        }

        // Seamless Auto-Continue (up to maxContinuations passes) on the exact same Codex session.
        let contPass = 0;
        while (
          !providerBlockedKind
          && !tryExtractHtml(rawOut)
          && activeSessionId
          && contPass < effectiveMaxContinuations
          && !providerOuterCeiling
        ) {
          contPass += 1;
          log(`codex Director exited without a finalized index.html; auto-continuing session ${activeSessionId} (pass ${contPass}/${effectiveMaxContinuations})...`);
          try {
            const res = await runProcessFn(
              hostInfo.codex_path,
              ['exec', 'resume', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"', '--skip-git-repo-check', activeSessionId, '-'],
              buildProcOpts(continuePrompt, { onOutput: captureCodexSession }),
            );
            captureCodexSession(`${res.stdout || ''}\n${res.stderr || ''}`);
            rawOut = res.stdout || '';
          } catch (err) {
            const outcome = recordProviderError(err, { sessionId: activeSessionId });
            if (outcome.salvaged) break;
            rawOut = '';
            if (providerBlockedKind) break;
          }
        }
      }

      if (!providerBlockedKind && tryExtractHtml(rawOut) && isValidHtmlFile(htmlPath)) {
        clearProviderDegraded(provider);
        authoredBy = provider;
        break;
      }

      clearDraftOutputs();
      if (idx + 1 < providers.length) {
        log(`${provider} Director did not produce a valid index.html; switching automatically to ${providers[idx + 1]}...`);
      }
    }
  } finally {
    if (pollTimer) clearInterval(pollTimer);
  }

  if (!authoredBy || !isValidHtmlFile(htmlPath)) {
    const formatted = formatProviderFailures(failures);
    // Determine if ALL installed providers were blocked by auth/limit/disk -> enter structured calm pause (NEVER /fail!)
    const lastKindByProvider = new Map();
    for (const f of failures) {
      if (f && f.provider) lastKindByProvider.set(f.provider, f.kind || 'transient');
    }
    const providerKinds = providers.map((p) => lastKindByProvider.get(p) || 'transient');
    if (providerKinds.includes('disk_full')) {
      throw new WorkerPauseError('disk_full', PAUSED_MESSAGES.disk_full, {
        providerFailures: failures,
        diagnostic: formatted,
      });
    }
    const allPausedByAuthOrLimit = providerKinds.length > 0
      && providerKinds.every((k) => k === 'ai_login' || k === 'ai_limit');
    if (allPausedByAuthOrLimit) {
      const pausedReason = providerKinds.every((k) => k === 'ai_limit') ? 'ai_limit' : 'ai_login';
      throw new WorkerPauseError(pausedReason, PAUSED_MESSAGES[pausedReason], {
        providerFailures: failures,
        diagnostic: formatted,
      });
    }

    const detail = formatted ? ` (${formatted})` : '';
    const authErr = new Error(`Local AI authoring failed — check your Claude/Codex plan limits${detail}`);
    authErr.isAuthoringError = true;
    authErr.isTransientDirectorError = true;
    authErr.providerFailures = failures;
    authErr.diagnostic = formatted;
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
  const mixManifest = sanitizeMixManifest(diskMix, workDir, staged.stagedAssets, staged.durationS, { inputsDir });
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
