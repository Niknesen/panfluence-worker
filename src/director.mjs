// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './checkpoint.mjs';
import { abortErrorFromSignal, buildSpawnSpec, isPathInsideRoot, safeJobPath, WorkerInterruptedError } from './platform.mjs';
import {
  assertNoStyleRefLeak,
  buildCutoutHelperScript,
  buildFetchMediaHelperScript,
  buildGenerateImageHelperScript,
  buildListenAudioHelperScript,
  buildRenderBlenderHelperScript,
  findStyleRefLeak,
  isStyleRefBlockedRequest,
  startDirectorMediaBridge,
  STYLE_REF_DIR_NAME,
} from './tools.mjs';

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
  threeVendorDir = null,
  blockedPaths = [],
  width = 1080,
  height = 1920,
  durationS = 10,
} = {}) {
  const pwRefJson = JSON.stringify(playwrightRef || 'playwright');
  const ffPathJson = JSON.stringify(ffmpegPath || 'ffmpeg');
  const execPathJson = JSON.stringify(chromiumExecutablePath || '');
  const inputsDirJson = JSON.stringify(inputsDir ? path.resolve(inputsDir) : '');
  const threeDirJson = JSON.stringify(threeVendorDir ? path.resolve(threeVendorDir) : '');
  const blockedPathsJson = JSON.stringify((Array.isArray(blockedPaths) ? blockedPaths : []).filter(Boolean).map((p) => path.resolve(p)));
  return `#!/usr/bin/env node
import { copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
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
const THREE_VENDOR_CAND = ${threeDirJson};
const THREE_VENDOR_REAL = THREE_VENDOR_CAND && existsSync(THREE_VENDOR_CAND) ? realpathSync(THREE_VENDOR_CAND) : '';
const BLOCKED_REALS = [];
{
  const srDir = path.join(WORK_REAL, '_style_ref');
  if (existsSync(srDir)) { try { BLOCKED_REALS.push(realpathSync(srDir)); } catch {} }
  for (const bp of ${blockedPathsJson}) {
    try { if (existsSync(bp)) { const cr = realpathSync(bp); if (!BLOCKED_REALS.includes(cr)) BLOCKED_REALS.push(cr); } } catch {}
  }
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
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.wasm': 'application/wasm',
  '.hdr': 'application/octet-stream',
  '.exr': 'application/octet-stream',
};

let durationS = ${Number(durationS) || 10};
try {
  const wordsDoc = JSON.parse(readFileSync(path.join(WORK_REAL, 'words.json'), 'utf8'));
  if (Number(wordsDoc.duration_s) > 0.5) durationS = Number(wordsDoc.duration_s);
} catch {}
try {
  const mixDoc = JSON.parse(readFileSync(path.join(WORK_REAL, 'mix_manifest.json'), 'utf8'));
  const rawMixDur = mixDoc?.duration_s ?? mixDoc?.duration_seconds;
  let appliedMixDur = false;
  if (rawMixDur !== null && rawMixDur !== undefined && rawMixDur !== '' && typeof rawMixDur !== 'boolean') {
    const mixDur = Number(rawMixDur);
    if (Number.isFinite(mixDur) && mixDur >= 0.5 && mixDur <= 3600) {
      durationS = mixDur;
      appliedMixDur = true;
    }
  }
  if (!appliedMixDur && !(typeof mixDoc?.voice_path === 'string' && mixDoc.voice_path.trim()) && Array.isArray(mixDoc?.voice_segments) && mixDoc.voice_segments.length > 0) {
    let segSum = 0;
    for (const seg of mixDoc.voice_segments.slice(0, 1024)) {
      if (!seg || typeof seg !== 'object' || typeof seg.start === 'boolean' || typeof seg.end === 'boolean') continue;
      const s = Number(seg.start);
      const e = Number(seg.end);
      if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s + 0.02 || e > 3601) continue;
      segSum += (e - s);
    }
    segSum = Math.round(segSum * 1000) / 1000;
    if (segSum >= 0.5 && segSum <= 3600) durationS = segSum;
  }
} catch {}

const MAX_PREVIEW_FRAMES = 240;
const FRAMES_PER_SHEET = 16;

function readOptValue(argv, idx, flagName) {
  const arg = argv[idx];
  if (arg.startsWith(flagName + '=')) {
    return { value: arg.slice(flagName.length + 1), nextIdx: idx };
  }
  if (arg === flagName) {
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith('--')) {
      console.error(\`ERROR: \${flagName} requires a value\`);
      process.exit(1);
    }
    return { value: next, nextIdx: idx + 1 };
  }
  return null;
}

let hasAt = false;
const rawAtValues = [];
let fpsOpt = null;
let fromOpt = null;
let toOpt = null;

for (let ai = 2; ai < process.argv.length; ai += 1) {
  const atOpt = readOptValue(process.argv, ai, '--at');
  if (atOpt) {
    hasAt = true;
    rawAtValues.push(atOpt.value);
    ai = atOpt.nextIdx;
    continue;
  }
  const fOpt = readOptValue(process.argv, ai, '--fps');
  if (fOpt) {
    const rawFps = String(fOpt.value).trim();
    const parsed = rawFps ? Number(rawFps) : NaN;
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1000) {
      console.error(\`ERROR: invalid --fps value "\${fOpt.value}" (must be > 0 and <= 1000)\`);
      process.exit(1);
    }
    fpsOpt = parsed;
    ai = fOpt.nextIdx;
    continue;
  }
  const frOpt = readOptValue(process.argv, ai, '--from');
  if (frOpt) {
    const rawFrom = String(frOpt.value).trim();
    const parsed = rawFrom ? Number(rawFrom) : NaN;
    if (!Number.isFinite(parsed) || parsed < 0) {
      console.error(\`ERROR: invalid --from value "\${frOpt.value}" (must be a non-negative number)\`);
      process.exit(1);
    }
    fromOpt = parsed;
    ai = frOpt.nextIdx;
    continue;
  }
  const tOpt = readOptValue(process.argv, ai, '--to');
  if (tOpt) {
    const rawTo = String(tOpt.value).trim();
    const parsed = rawTo ? Number(rawTo) : NaN;
    if (!Number.isFinite(parsed) || parsed < 0) {
      console.error(\`ERROR: invalid --to value "\${tOpt.value}" (must be a non-negative number)\`);
      process.exit(1);
    }
    toOpt = parsed;
    ai = tOpt.nextIdx;
    continue;
  }
  console.error(\`ERROR: unknown argument "\${process.argv[ai]}" (supported: --at <t1,t2,...>, --fps <n>, --from <s>, --to <s>)\`);
  process.exit(1);
}

if (fromOpt !== null && toOpt !== null && fromOpt > toOpt) {
  console.error(\`ERROR: --from (\${fromOpt}) must be <= --to (\${toOpt})\`);
  process.exit(1);
}

const customTimes = [];
if (hasAt) {
  for (const rawList of rawAtValues) {
    for (const tok of String(rawList).split(',')) {
      const s = tok.trim();
      if (!s) continue;
      const n = Number(s);
      if (!Number.isFinite(n) || n < 0) {
        console.error(\`ERROR: invalid --at timestamp "\${s}" (must be a non-negative number)\`);
        process.exit(1);
      }
      customTimes.push(n);
    }
  }
  if (customTimes.length === 0) {
    console.error('ERROR: --at requires at least one valid non-negative timestamp');
    process.exit(1);
  }
}

const warnings = [];
let truncated = false;
let requestedCount = 0;
let rawTimes = [];

if (hasAt) {
  if (fpsOpt !== null || fromOpt !== null || toOpt !== null) {
    warnings.push('Both --at and --fps/--from/--to were provided; using explicit --at timestamps.');
  }
  requestedCount = customTimes.length;
  if (customTimes.length > MAX_PREVIEW_FRAMES) {
    truncated = true;
    rawTimes = customTimes.slice(0, MAX_PREVIEW_FRAMES);
    const msg = \`Requested \${requestedCount} frames via --at; capped at safety ceiling \${MAX_PREVIEW_FRAMES} frames to prevent OOM.\`;
    warnings.push(msg);
    console.error(\`WARNING: \${msg}\`);
  } else {
    rawTimes = customTimes;
  }
} else if (fpsOpt !== null) {
  const fromS = Math.max(0, Math.min(durationS, fromOpt !== null ? fromOpt : 0));
  const toS = Math.max(fromS, Math.min(durationS, toOpt !== null ? toOpt : durationS));
  const spanS = Math.max(0, toS - fromS);
  const totalPossible = Math.floor(spanS * fpsOpt + 1e-6) + 1;
  requestedCount = totalPossible;
  const count = Math.min(totalPossible, MAX_PREVIEW_FRAMES);
  if (totalPossible > MAX_PREVIEW_FRAMES) {
    truncated = true;
    const msg = \`Requested \${requestedCount} frames at \${fpsOpt} fps (\${fromS}s..\${toS}s); capped at safety ceiling \${MAX_PREVIEW_FRAMES} frames. Use --from/--to or lower --fps to inspect a specific window.\`;
    warnings.push(msg);
    console.error(\`WARNING: \${msg}\`);
  }
  for (let k = 0; k < count; k += 1) {
    rawTimes.push(Math.min(toS, fromS + k / fpsOpt));
  }
} else if (fromOpt !== null || toOpt !== null) {
  const fromS = Math.max(0, Math.min(durationS, fromOpt !== null ? fromOpt : 0));
  const toS = Math.max(fromS, Math.min(durationS, toOpt !== null ? toOpt : durationS));
  if (toS - fromS < 1e-6) {
    rawTimes = [fromS];
  } else {
    const steps = 6;
    for (let k = 0; k < steps; k += 1) {
      rawTimes.push(fromS + ((toS - fromS) * k) / (steps - 1));
    }
  }
  requestedCount = rawTimes.length;
} else {
  rawTimes = [
    Math.min(0.5, durationS * 0.1),
    durationS * 0.2,
    durationS * 0.4,
    durationS * 0.6,
    durationS * 0.8,
    Math.max(0, durationS * 0.95),
  ];
  requestedCount = rawTimes.length;
}

const times = rawTimes.map((t) => Math.round(Math.max(0, Math.min(durationS, t)) * 1000) / 1000);

const htmlPath = path.join(WORK_REAL, 'index.html');
if (!existsSync(htmlPath)) {
  console.error('ERROR: index.html not found in workspace');
  process.exit(1);
}

const previewDirCandidate = path.join(WORK_REAL, 'preview');
try {
  const pst = lstatSync(previewDirCandidate);
  if (pst.isSymbolicLink() || !pst.isDirectory()) {
    console.error('ERROR: preview path must be a real directory inside workspace (not a symlink)');
    process.exit(1);
  }
} catch (err) {
  if (err?.code !== 'ENOENT') {
    console.error(\`ERROR: unable to inspect preview directory: \${err?.message || String(err)}\`);
    process.exit(1);
  }
}
mkdirSync(previewDirCandidate, { recursive: true });
const previewDir = realpathSync(previewDirCandidate);
if (!isInsideRoot(previewDir, WORK_REAL)) {
  console.error('ERROR: preview directory resolves outside workspace');
  process.exit(1);
}

function isStyleRefBlocked(relPath, realPath) {
  const segs = String(relPath || '').replace(/\\\\/g, '/').replace(/^\\/+/, '').split('/').filter(Boolean);
  if (segs.some((s) => s.toLowerCase() === '_style_ref')) return true;
  const base = (segs[segs.length - 1] || '').toLowerCase();
  if (/^(?:reference|template_preview|reference_contact|template_poster)(?:\\.[a-z0-9]+)?$/i.test(base)) return true;
  if (realPath && BLOCKED_REALS.some((b) => isInsideRoot(realPath, b))) return true;
  return false;
}

const server = http.createServer((req, res) => {
  try {
    const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
    // Reserved offline Three.js r170 namespace (/vendor/three/...) — includes three.core.js & blocks normalized/case decoys
    const normReq = path.posix.normalize('/' + reqPath.replace(/\\\\/g, '/').replace(/^\\/+/, ''));
    const rawSegs = reqPath.replace(/\\\\/g, '/').replace(/^\\/+/, '').split('/');
    const isVendorNs = (rawSegs.length >= 2 && rawSegs[0].toLowerCase() === 'vendor' && rawSegs[1].toLowerCase() === 'three')
      || normReq.toLowerCase() === '/vendor/three'
      || normReq.toLowerCase().startsWith('/vendor/three/');
    if (isVendorNs) {
      if (reqPath.includes('\\0') || reqPath.includes('\\\\') || rawSegs.some((s) => s === '..')) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      if (!THREE_VENDOR_REAL || reqPath.endsWith('/') || !reqPath.startsWith('/vendor/three/') || reqPath.startsWith('//') || reqPath.includes('/./')) {
        res.writeHead(404); res.end('Not found'); return;
      }
      const vrel = reqPath.slice('/vendor/three/'.length);
      const vparts = vrel.split('/');
      if (!vrel || vparts.some((s) => !s || s === '.' || s === '..')) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      const vext = path.extname(vparts[vparts.length - 1]).toLowerCase();
      const allowAddonExt = vparts[0] === 'addons' && (vext === '.wasm' || vext === '.json');
      if (vext !== '.js' && vext !== '.mjs' && !allowAddonExt) { res.writeHead(404); res.end('Not found'); return; }
      const coreFiles = new Set(['three.module.js', 'three.core.js', 'three.module.min.js', 'three.core.min.js', 'three.webgpu.js', 'three.tsl.js']);
      const cands = (vparts.length === 1 && coreFiles.has(vrel))
        ? [path.join(THREE_VENDOR_REAL, 'build', vrel), path.join(THREE_VENDOR_REAL, vrel)]
        : (vparts[0] === 'addons' && vparts.length >= 2
          ? [path.join(THREE_VENDOR_REAL, 'examples', 'jsm', ...vparts.slice(1)), path.join(THREE_VENDOR_REAL, 'addons', ...vparts.slice(1))]
          : []);
      let served = null;
      for (const c of cands) {
        if (!isInsideRoot(c, THREE_VENDOR_REAL) || !existsSync(c)) continue;
        const r = realpathSync(c);
        if (!isInsideRoot(r, THREE_VENDOR_REAL)) { res.writeHead(403); res.end('Forbidden'); return; }
        if (statSync(r).isFile()) { served = r; break; }
      }
      if (!served) { res.writeHead(404); res.end('Not found'); return; }
      const vst = statSync(served);
      const vct = vext === '.wasm' ? 'application/wasm' : (vext === '.json' ? 'application/json; charset=utf-8' : 'application/javascript; charset=utf-8');
      res.writeHead(200, { 'Content-Type': vct, 'Content-Length': String(vst.size), 'Cache-Control': 'no-store' });
      createReadStream(served).pipe(res);
      return;
    }

    const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\\/+/, '');
    if (rel.includes('\\0') || rel.split(/[\\\\/]/).some((s) => s === '..')) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (isStyleRefBlocked(rel, null)) {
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
    if (!ALLOWED_REALS.some((rootDir) => isInsideRoot(real, rootDir)) || isStyleRefBlocked(rel, real)) {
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
const launchArgs = [
  '--autoplay-policy=no-user-gesture-required',
  '--ignore-gpu-blocklist',
  '--enable-webgl',
  '--mute-audio',
  '--disable-dev-shm-usage',
];
if (process.platform === 'darwin') {
  launchArgs.push('--use-gl=angle', '--use-angle=metal', '--enable-unsafe-swiftshader');
} else if (process.platform === 'win32') {
  launchArgs.push('--use-gl=angle', '--use-angle=d3d11', '--enable-unsafe-swiftshader');
} else {
  launchArgs.push('--enable-unsafe-swiftshader');
}
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
  args: launchArgs,
});

const errors = [];
const httpErrorUrls = [];
let requestFailedCount = 0;

try {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
  // Force preserveDrawingBuffer: true on WebGL/WebGL2 so Three.js & shader frames never capture black
  if (typeof page.addInitScript === 'function') await page.addInitScript(() => {
    if (typeof HTMLCanvasElement === 'undefined') return;
    const orig = HTMLCanvasElement.prototype.getContext;
    if (typeof orig !== 'function' || orig.__pfPreserveWrapped) return;
    const wrapped = function getContext(type, attrs) {
      if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
        const merged = (attrs && typeof attrs === 'object') ? Object.assign({}, attrs, { preserveDrawingBuffer: true }) : { preserveDrawingBuffer: true };
        return orig.call(this, type, merged);
      }
      return orig.call(this, type, attrs);
    };
    wrapped.__pfPreserveWrapped = true;
    HTMLCanvasElement.prototype.getContext = wrapped;
  });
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
  page.on('requestfailed', (req) => {
    requestFailedCount += 1;
    errors.push(\`requestfailed: \${req.url()}\`);
  });
  page.on('response', (resp) => {
    if (resp.status() >= 400) {
      httpErrorUrls.push({ status: resp.status(), url: resp.url() });
    }
  });
  await page.goto(\`\${baseUrl}/index.html\`, { waitUntil: 'load', timeout: 120_000 });
  await page.evaluate(async () => {
    try {
      if (document.fonts?.ready) {
        await Promise.race([
          document.fonts.ready.catch(() => {}),
          new Promise((r) => setTimeout(r, 3000)),
        ]);
      }
    } catch {}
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

  // Clean stale preview frames and preview sheets from previous runs
  try {
    for (const entry of readdirSync(previewDir)) {
      if (/^frame_\\d+\\.jpg$/i.test(entry)) {
        try { unlinkSync(path.join(previewDir, entry)); } catch {}
      }
    }
  } catch {}
  try {
    for (const entry of readdirSync(WORK_REAL)) {
      if (/^preview_sheet(?:_\\d+)?\\.jpg$/i.test(entry)) {
        try { unlinkSync(path.join(WORK_REAL, entry)); } catch {}
      }
    }
  } catch {}

  const framePaths = [];
  const frameRelPaths = [];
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
      const waitVideoFrameReady = (v, setTarget) => new Promise((res) => {
        let done = false;
        let timer = null;
        let vfcFallback = null;
        let vfcRegistered = false;
        let vfcFired = false;
        let vfcHandle = null;
        let seekedReady = false;
        const finish = () => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          if (vfcFallback) clearTimeout(vfcFallback);
          if (vfcHandle !== null && typeof v.cancelVideoFrameCallback === 'function') {
            try { v.cancelVideoFrameCallback(vfcHandle); } catch {}
            vfcHandle = null;
          }
          v.removeEventListener('seeked', onSeeked);
          v.removeEventListener('loadeddata', onReady);
          v.removeEventListener('canplay', onReady);
          v.removeEventListener('error', onReady);
          res();
        };
        const onReady = () => finish();
        const onSeeked = () => {
          if (v.readyState >= 2) {
            seekedReady = true;
            if (!vfcRegistered || vfcFired) {
              finish();
              return;
            }
            vfcFallback = setTimeout(finish, 40);
          } else {
            v.addEventListener('loadeddata', onReady, { once: true });
            v.addEventListener('canplay', onReady, { once: true });
          }
        };
        v.addEventListener('seeked', onSeeked, { once: true });
        v.addEventListener('error', onReady, { once: true });
        timer = setTimeout(finish, 1500);
        if (typeof v.requestVideoFrameCallback === 'function') {
          const registerRvfc = (allowRetry) => {
            vfcHandle = v.requestVideoFrameCallback((_now, metadata) => {
              vfcHandle = null;
              if (allowRetry && v.seeking && setTarget !== null
                && metadata && Number.isFinite(metadata.mediaTime)
                && Math.abs(metadata.mediaTime - setTarget) > 0.08) {
                try {
                  registerRvfc(false);
                  return;
                } catch {}
              }
              vfcFired = true;
              if (seekedReady) finish();
            });
          };
          try {
            vfcRegistered = true;
            registerRvfc(true);
          } catch {
            vfcRegistered = false;
          }
        }
        if (setTarget !== null) {
          try {
            v.currentTime = setTarget;
          } catch {
            finish();
          }
        } else if (!v.seeking) {
          onSeeked();
        }
      });
      await Promise.all(videos.map((v, vi) => (async () => {
        try {
          if (v.error || v.readyState < 1 || v.networkState === 3 || (!v.currentSrc && !v.src)) return;
          v.pause();
          const customMutated = handledVideo || v.seeking || Math.abs((v.currentTime || 0) - prevTimes[vi]) > 1e-4;
          if (customMutated) {
            if (v.seeking) {
              await waitVideoFrameReady(v, null);
            }
            return;
          }
          const start = Number(v.dataset.start || 0);
          const trim = Number(v.dataset.trimStart || 0);
          const rate = Number(v.dataset.rate || 1) || 1;
          const rawTarget = Math.max(0, trim + Math.max(0, timeSec - start) * rate);
          const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : rawTarget;
          const target = Math.min(Math.max(0, dur - 0.01), rawTarget);
          if (Math.abs((v.currentTime || 0) - target) > 0.012 && v.readyState >= 1) {
            await waitVideoFrameReady(v, target);
          }
        } catch {}
      })()));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }, t);
    const fp = path.join(previewDir, \`frame_\${i}.jpg\`);
    const buf = await page.screenshot({ type: 'jpeg', quality: 88 });
    writeFileSync(fp, buf);
    framePaths.push(fp);
    frameRelPaths.push(\`preview/frame_\${i}.jpg\`);
    sizes.push(buf.length);
  }

  function renderSheet(chunkPaths, targetSheetPath) {
    let ffArgs;
    if (chunkPaths.length === 1) {
      ffArgs = ['-y', '-i', chunkPaths[0], '-vf', 'scale=1080:-2', '-frames:v', '1', '-q:v', '4', targetSheetPath];
    } else {
      const cols = chunkPaths.length <= 3
        ? chunkPaths.length
        : (chunkPaths.length === 4 ? 2 : (chunkPaths.length <= 9 ? 3 : 4));
      const tileW = Math.max(180, Math.floor(1080 / cols / 2) * 2);
      const inputs = chunkPaths.flatMap((p) => ['-i', p]);
      const scaleChain = chunkPaths.map((_, idx) => \`[\${idx}:v]scale=\${tileW}:-2[v\${idx}]\`).join(';');
      const stackInputs = chunkPaths.map((_, idx) => \`[v\${idx}]\`).join('');
      const layoutParts = chunkPaths.map((_, idx) => {
        const c = idx % cols;
        const r = Math.floor(idx / cols);
        const xExpr = c === 0 ? '0' : Array.from({ length: c }, (__, k) => \`w\${k}\`).join('+');
        const yExpr = r === 0 ? '0' : Array.from({ length: r }, (__, k) => \`h\${k * cols}\`).join('+');
        return \`\${xExpr}_\${yExpr}\`;
      }).join('|');
      ffArgs = [
        '-y', ...inputs,
        '-filter_complex', \`\${scaleChain};\${stackInputs}xstack=inputs=\${chunkPaths.length}:layout=\${layoutParts}:fill=black[out]\`,
        '-map', '[out]', '-frames:v', '1', '-q:v', '4', targetSheetPath,
      ];
    }
    const res = runFfmpegSync(FFMPEG_PATH, ffArgs);
    return { ok: res.status === 0 && existsSync(targetSheetPath), status: res.status, stderr: res.stderr || '' };
  }

  const sheetPath = path.join(WORK_REAL, 'preview_sheet.jpg');
  const sheetRelPaths = [];
  const sheetDetails = [];
  let allSheetsOk = framePaths.length > 0;

  if (framePaths.length <= FRAMES_PER_SHEET) {
    const res = renderSheet(framePaths, sheetPath);
    if (!res.ok) {
      allSheetsOk = false;
      errors.push(\`ffmpeg preview_sheet.jpg failed (status=\${res.status}): \${String(res.stderr).slice(-300)}\`);
    } else {
      sheetRelPaths.push('preview_sheet.jpg');
    }
    sheetDetails.push({
      file: 'preview_sheet.jpg',
      ok: res.ok,
      frame_count: framePaths.length,
      start_index: 0,
      end_index: framePaths.length - 1,
      timestamps: times.slice(),
      frames: frameRelPaths.slice(),
    });
  } else {
    const totalSheets = Math.ceil(framePaths.length / FRAMES_PER_SHEET);
    let firstSheetAbs = null;
    for (let si = 0; si < totalSheets; si += 1) {
      const startIdx = si * FRAMES_PER_SHEET;
      const endIdx = Math.min(framePaths.length, startIdx + FRAMES_PER_SHEET);
      const chunk = framePaths.slice(startIdx, endIdx);
      const relSheet = \`preview_sheet_\${si + 1}.jpg\`;
      const absSheet = path.join(WORK_REAL, relSheet);
      const res = renderSheet(chunk, absSheet);
      if (!res.ok) {
        allSheetsOk = false;
        errors.push(\`ffmpeg \${relSheet} failed (status=\${res.status}): \${String(res.stderr).slice(-300)}\`);
      } else {
        sheetRelPaths.push(relSheet);
      }
      if (si === 0) firstSheetAbs = absSheet;
      sheetDetails.push({
        file: relSheet,
        ok: res.ok,
        frame_count: chunk.length,
        start_index: startIdx,
        end_index: endIdx - 1,
        timestamps: times.slice(startIdx, endIdx),
        frames: frameRelPaths.slice(startIdx, endIdx),
      });
    }
    if (firstSheetAbs && existsSync(firstSheetAbs)) {
      try { copyFileSync(firstSheetAbs, sheetPath); } catch (err) {
        allSheetsOk = false;
        errors.push(\`copy preview_sheet.jpg failed: \${err?.message || String(err)}\`);
      }
    }
  }

  // Structured QA inspection (broken <img>/<video>, failed document.fonts, missing mix_manifest files)
  let domQa = { broken_images: [], broken_videos: [], failed_fonts: [] };
  try {
    domQa = await page.evaluate(() => {
      const broken_images = Array.from(document.querySelectorAll('img'))
        .filter((img) => !img.complete || img.naturalWidth === 0)
        .map((img) => img.getAttribute('src') || '(no src)')
        .slice(0, 20);
      const broken_videos = Array.from(document.querySelectorAll('video'))
        .filter((v) => Boolean(v.error) || v.networkState === 3 || v.readyState < 2)
        .map((v) => v.getAttribute('src') || v.currentSrc || '(no src)')
        .slice(0, 20);
      const failed_fonts = [];
      try {
        for (const f of document.fonts || []) {
          if (f.status === 'error') failed_fonts.push(f.family || 'unknown');
        }
      } catch {}
      return { broken_images, broken_videos, failed_fonts: failed_fonts.slice(0, 20) };
    });
  } catch {}
  const missingMixFiles = [];
  try {
    const mmPath = path.join(WORK_REAL, 'mix_manifest.json');
    if (existsSync(mmPath)) {
      const mm = JSON.parse(readFileSync(mmPath, 'utf8'));
      const checkRel = (rel) => {
        if (typeof rel !== 'string' || !rel.trim()) return;
        const p = path.resolve(WORK_REAL, rel.trim());
        if (!isInsideRoot(p, WORK_REAL) || !existsSync(p)) missingMixFiles.push(rel.trim());
      };
      if (mm?.music?.file) checkRel(mm.music.file);
      if (mm?.voice_path) checkRel(mm.voice_path);
      if (mm?.master_audio_path) checkRel(mm.master_audio_path);
      for (const sx of (Array.isArray(mm?.sfx) ? mm.sfx : [])) {
        if (sx?.file) checkRel(sx.file);
      }
    }
  } catch {}

  const qaPayload = {
    ok: allSheetsOk && existsSync(sheetPath),
    duration_s: durationS,
    frame_count: times.length,
    timestamps: times,
    frames: frameRelPaths,
    frame_bytes: sizes,
    preview_sheet: 'preview_sheet.jpg',
    preview_sheets: sheetRelPaths,
    sheets: sheetDetails,
    preview_qa: 'preview_qa.json',
    ...(truncated ? { truncated: true, requested_frame_count: requestedCount, max_frames: MAX_PREVIEW_FRAMES } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    requestfailed_count: requestFailedCount,
    http_error_urls: httpErrorUrls.slice(0, 25),
    broken_images: domQa.broken_images,
    broken_videos: domQa.broken_videos,
    failed_fonts: domQa.failed_fonts,
    missing_mix_files: missingMixFiles.slice(0, 25),
    errors,
  };
  try { writeFileSync(path.join(WORK_REAL, 'preview_qa.json'), JSON.stringify(qaPayload, null, 2) + '\\n'); } catch {}
  console.log(JSON.stringify(qaPayload, null, 2));
} finally {
  await browser.close();
  server.close();
}
`;
}

/**
 * Sanitize a template HTML graphic name down to a strict safe basename (never path traversal,
 * never hidden dotfile, never subdirectories) for read-only staging under _style_ref/html_graphics/.
 */
export function sanitizeTemplateGraphicBasename(rawName, fallbackIndex = 0) {
  const normalized = String(rawName || '').replace(/\\/g, '/');
  const rawBase = path.posix.basename(normalized).trim();
  const cleaned = rawBase
    .replace(/^\.+/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `graphic_${fallbackIndex + 1}.html`;
  }
  return cleaned.slice(0, 120);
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
  hostInfo = null,
  bridge = null,
  dryRun = false,
}) {
  mkdirSync(workDir, { recursive: true });
  const assetsDir = path.join(workDir, 'assets');
  const styleRefDir = path.join(workDir, STYLE_REF_DIR_NAME);
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(path.join(assetsDir, 'fetched'), { recursive: true });
  mkdirSync(path.join(assetsDir, 'cutouts'), { recursive: true });
  mkdirSync(path.join(workDir, 'art'), { recursive: true });

  const profile = bundle?.render_profile || { width: 1080, height: 1920, fps: 30 };
  const width = Number(profile.width) || 1080;
  const height = Number(profile.height) || 1920;
  const fps = Number(profile.fps) || 30;
  const brief = bundle?.brief || {};

  const stagedAssets = {
    source: null,
    reference_contact: null,
    template_poster: null,
    template_preview: null,
    template_html_graphics: [],
    voice: null,
    music: [],
    sfx: [],
    fonts: [],
    user_assets: [],
  };
  const blockedStyleRefPaths = [];
  const usedHtmlGraphicNames = new Set();

  const hasTemplatePreview = (downloadedAssets || []).some(
    (a) => a?.kind === 'template_preview' && a?.localPath && existsSync(a.localPath),
  );

  for (const a of (downloadedAssets || [])) {
    if (!a?.localPath || !existsSync(a.localPath)) continue;
    if (a.kind === 'server_voice') continue;
    const relName = String(a.name || path.basename(a.localPath)).replace(/\\/g, '/');
    // P0 Mechanical Isolation: template style reference files live in _style_ref/ (read-only for Director, NEVER served over HTTP or embedded in index.html!)
    if (a.kind === 'template_contact' || a.kind === 'template_poster' || a.kind === 'template_preview') {
      blockedStyleRefPaths.push(a.localPath);
      // Cloud V2 parity (engine_v2.py:5875): when reference.mp4 is present, do NOT stage redundant
      // legacy reference_contact shortcut into _style_ref/.
      if (a.kind === 'template_contact' && hasTemplatePreview) {
        continue;
      }
      mkdirSync(styleRefDir, { recursive: true });
      const refBase = a.kind === 'template_contact'
        ? `reference_contact${path.extname(a.localPath) || '.jpg'}`
        : a.kind === 'template_poster'
          ? `template_poster${path.extname(a.localPath) || '.jpg'}`
          : `reference${path.extname(a.localPath) || '.mp4'}`;
      const refDest = safeJobPath(styleRefDir, refBase);
      linkOrCopyAsset(a.localPath, refDest);
      const relRef = `${STYLE_REF_DIR_NAME}/${refBase}`;
      if (a.kind === 'template_contact') stagedAssets.reference_contact = relRef;
      else if (a.kind === 'template_poster') stagedAssets.template_poster = relRef;
      else if (a.kind === 'template_preview') stagedAssets.template_preview = relRef;
      continue;
    }
    if (a.kind === 'template_html_graphic') {
      const htmlGraphicsDir = path.join(styleRefDir, 'html_graphics');
      mkdirSync(htmlGraphicsDir, { recursive: true });
      let safeBase = sanitizeTemplateGraphicBasename(a.name || path.basename(a.localPath), stagedAssets.template_html_graphics.length);
      if (usedHtmlGraphicNames.has(safeBase.toLowerCase())) {
        const ext = path.extname(safeBase);
        const stem = ext ? safeBase.slice(0, -ext.length) : safeBase;
        let suffix = 2;
        while (usedHtmlGraphicNames.has(`${stem}_${suffix}${ext}`.toLowerCase())) suffix += 1;
        safeBase = `${stem}_${suffix}${ext}`;
      }
      usedHtmlGraphicNames.add(safeBase.toLowerCase());
      const refDest = safeJobPath(htmlGraphicsDir, safeBase);
      linkOrCopyAsset(a.localPath, refDest);
      blockedStyleRefPaths.push(a.localPath);
      stagedAssets.template_html_graphics.push({
        file: `${STYLE_REF_DIR_NAME}/html_graphics/${safeBase}`,
        name: safeBase,
        ...(a.title ? { title: a.title } : {}),
        ...(a.description ? { description: a.description } : {}),
      });
      continue;
    }
    if (a.kind === 'template_sfx') {
      // P0-4: stage template SFX safely into assets/sfx/ BEFORE general staging so collisions never overwrite/unlink existing SFX
      const sfxDir = path.join(assetsDir, 'sfx');
      mkdirSync(sfxDir, { recursive: true });
      const rawBase = path.posix.basename(String(a.name || path.basename(a.localPath)).replace(/\\/g, '/'))
        .replace(/[^A-Za-z0-9._-]+/g, '_')
        .replace(/^[._-]+/, '')
        .slice(0, 96) || `tpl_sfx_${stagedAssets.sfx.length + 1}${path.extname(a.localPath) || '.wav'}`;
      let safeSfxBase = rawBase;
      const existingLower = new Set(stagedAssets.sfx.map((x) => path.posix.basename(String(x.file || '')).toLowerCase()));
      const isTaken = (cand) => existingLower.has(cand.toLowerCase()) || existsSync(safeJobPath(sfxDir, cand));
      if (isTaken(safeSfxBase)) {
        const ext = path.extname(safeSfxBase);
        const stem = ext ? safeSfxBase.slice(0, -ext.length) : safeSfxBase;
        let idxN = 2;
        while (isTaken(`${stem}_${idxN}${ext}`)) idxN += 1;
        safeSfxBase = `${stem}_${idxN}${ext}`;
      }
      const sfxDest = safeJobPath(sfxDir, safeSfxBase);
      linkOrCopyAsset(a.localPath, sfxDest);
      stagedAssets.sfx.push({
        file: `assets/sfx/${safeSfxBase}`,
        category: a.category || 'template_sfx',
        title: a.title || safeSfxBase,
        duration_s: a.duration_s || null,
        source: 'template',
      });
      continue;
    }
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
    } else if (a.kind === 'music') {
      stagedAssets.music.push({
        file: relFromWork,
        title: a.title || path.basename(relName),
        duration_s: a.duration_s || null,
        has_vocals: Boolean(a.has_vocals),
        instrumental: a.instrumental !== undefined ? Boolean(a.instrumental) : !Boolean(a.has_vocals),
        pack: a.pack || '',
        ...(a.artist ? { artist: a.artist } : {}),
        ...(a.energy ? { energy: a.energy } : {}),
        ...(Array.isArray(a.moods) && a.moods.length ? { moods: a.moods } : {}),
        ...(Array.isArray(a.vibes) && a.vibes.length ? { vibes: a.vibes } : {}),
        ...(Array.isArray(a.genres) && a.genres.length ? { genres: a.genres } : {}),
        ...(a.best_for ? { best_for: a.best_for } : {}),
        ...(Number.isFinite(Number(a.bpm)) ? { bpm: Number(a.bpm) } : {}),
        ...(a.template_preferred ? { template_preferred: true } : {}),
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

  // Cloud V2 Parity (engine_v2.py:2039): do NOT stage 6-frame assets/source_contact.jpg shortcut.
  void sourceContactPath;

  const isEditMode = Boolean(stagedAssets.source && brief.narration_input !== 'script_tts');
  const manifestDurationS = Number(wordsManifest?.duration_s);
  const manifestProbed = wordsManifest?.duration_probed !== false;
  const voiceDurationS = Number(voiceResult?.durationS);
  const sourceDurationS = Number(stagedAssets.source?.duration_s);
  const validManifestDur = (manifestProbed && Number.isFinite(manifestDurationS) && manifestDurationS > 0.2)
    ? manifestDurationS
    : null;
  const validFallbackEditDur = (Number.isFinite(voiceDurationS) && voiceDurationS > 0.2)
    ? voiceDurationS
    : ((Number.isFinite(sourceDurationS) && sourceDurationS > 0.2) ? sourceDurationS : null);
  const isEditModeGuardTarget = isEditMode && (
    voiceResult?.engine === 'edit_mode'
    || voiceResult?.engine === 'edit_mode_silent'
    || !String(brief.script_text || '').trim()
  );
  if (!dryRun && isEditModeGuardTarget && wordsManifest !== null && !validManifestDur && !validFallbackEditDur) {
    throw new Error('Edit Mode requires a valid probed duration (> 0.2s); refusing to fall back to 6.0s');
  }
  const durationS = validManifestDur
    || (isEditMode ? validFallbackEditDur : null)
    || (Number.isFinite(manifestDurationS) && manifestDurationS > 0.2 ? manifestDurationS : null)
    || 6.0;

  let stagedRefVideoPath = null;
  if (stagedAssets.template_preview) {
    try { stagedRefVideoPath = safeJobPath(workDir, stagedAssets.template_preview); } catch {}
  }
  const hasStagedRefVideo = Boolean(stagedRefVideoPath && existsSync(stagedRefVideoPath));
  if (hasStagedRefVideo) {
    stagedAssets.reference_contact = null;
    cleanupStaleStyleRefContact(workDir, styleRefDir);
  }
  const briefAssets = { ...stagedAssets };
  if (hasStagedRefVideo) {
    delete briefAssets.reference_contact;
  }

  atomicWriteFile(
    path.join(workDir, 'brief.json'),
    JSON.stringify({
      mode: isEditMode ? 'edit' : 'generate',
      render_profile: { width, height, fps, duration_s: durationS, total_frames: Math.ceil(durationS * fps) },
      brief,
      assets: briefAssets,
      workspace_contract: {
        words_json: 'words.json (word-level timestamps, phrases, and silence_gaps >= 0.6s)',
        mix_manifest_json: 'mix_manifest.json (music, sfx, optional duration_s, optional voice_path inside workspace or staged assets, or optional voice_segments [{start,end}])',
      },
    }, null, 2) + '\n',
  );

  const templateSpecPayload = {
    ...(bundle?.template && typeof bundle.template === 'object' ? bundle.template : {}),
    ...(stagedAssets.template_html_graphics.length > 0
      ? { staged_html_graphics: stagedAssets.template_html_graphics }
      : {}),
  };
  atomicWriteFile(
    path.join(workDir, 'template_spec.json'),
    JSON.stringify(templateSpecPayload, null, 2) + '\n',
  );

  // Cloud V2 parity (P1-4): stage full untruncated hero.json in workDir
  if (brief?.hero && ((typeof brief.hero === 'object' && Object.keys(brief.hero).length > 0) || (typeof brief.hero === 'string' && brief.hero.trim()))) {
    atomicWriteFile(
      path.join(workDir, 'hero.json'),
      JSON.stringify(brief.hero, null, 2) + '\n',
    );
  }

  const resolvedInputsDir = inputsDir || path.join(path.dirname(path.resolve(workDir)), 'inputs');
  const threeVendorDir = runtime?.threeVendorDir
    || (runtime?.runtimeDir && existsSync(path.join(runtime.runtimeDir, 'node_modules', 'three'))
      ? path.join(runtime.runtimeDir, 'node_modules', 'three')
      : null);

  if (runtime?.playwrightRef && runtime?.ffmpegPath) {
    atomicWriteFile(
      path.join(workDir, 'preview.mjs'),
      buildPreviewHelperScript({
        playwrightRef: runtime.playwrightRef,
        ffmpegPath: runtime.ffmpegPath,
        chromiumExecutablePath: runtime.chromiumExecutablePath || null,
        inputsDir: resolvedInputsDir,
        threeVendorDir,
        blockedPaths: blockedStyleRefPaths,
        width,
        height,
        durationS,
      }),
    );
  }

  // Stage F614 creative helper toolkit (strictly path-confined inside workDir)
  atomicWriteFile(
    path.join(workDir, 'fetch_media.mjs'),
    buildFetchMediaHelperScript({
      bridgeUrl: bridge?.url || '',
      bridgeToken: bridge?.token || '',
      ffmpegPath: runtime?.ffmpegPath || 'ffmpeg',
    }),
  );
  atomicWriteFile(
    path.join(workDir, 'listen_audio.mjs'),
    buildListenAudioHelperScript({
      ffmpegPath: runtime?.ffmpegPath || 'ffmpeg',
      inputsDir: resolvedInputsDir,
      blockedPaths: blockedStyleRefPaths,
    }),
  );
  atomicWriteFile(
    path.join(workDir, 'cutout.mjs'),
    buildCutoutHelperScript({
      ffmpegPath: runtime?.ffmpegPath || 'ffmpeg',
      python3Path: hostInfo?.python3_path || '',
      inputsDir: resolvedInputsDir,
      blockedPaths: blockedStyleRefPaths,
    }),
  );

  const hasGenerateImage = Boolean(bundle?.capabilities?.generate_image && bridge?.url && bridge?.token);
  if (hasGenerateImage) {
    atomicWriteFile(
      path.join(workDir, 'generate_image.mjs'),
      buildGenerateImageHelperScript({
        bridgeUrl: bridge.url,
        bridgeToken: bridge.token,
      }),
    );
  }

  const hasBlender = Boolean(hostInfo?.blender_path);
  if (hasBlender) {
    atomicWriteFile(
      path.join(workDir, 'render_blender.mjs'),
      buildRenderBlenderHelperScript({
        blenderPath: hostInfo.blender_path,
        ffmpegPath: runtime?.ffmpegPath || 'ffmpeg',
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
    blockedStyleRefPaths,
    tools: {
      three: Boolean(threeVendorDir),
      fetch_media: true,
      listen_audio: true,
      cutout: true,
      generate_image: hasGenerateImage,
      blender: hasBlender,
      python3: Boolean(hostInfo?.python3_path),
      pythonCmd: hostInfo?.python3_path ? (/python3/i.test(path.basename(hostInfo.python3_path)) ? 'python3' : 'python') : '',
      pillow: Boolean(hostInfo?.has_pillow),
    },
  };
}

/**
 * Pure mechanical parity with Cloud V2 (engine_v2.py:5875): when _style_ref/reference.mp4
 * (stagedAssets.template_preview) exists on disk, do NOT generate or stage a redundant 9-frame
 * _style_ref/reference_contact.jpg shortcut (and omit reference_contact from brief.json).
 * Only preserve/return reference_contact.jpg when a template has NO reference.mp4 video on disk.
 */
function cleanupStaleStyleRefContact(workDir, styleRefDir) {
  if (!workDir || !styleRefDir) return;
  try {
    const st = lstatSync(styleRefDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    const workReal = realpathSync(workDir);
    const styleRefReal = realpathSync(styleRefDir);
    if (!isPathInsideRoot(styleRefReal, workReal)) return;
    for (const entry of readdirSync(styleRefReal)) {
      if (/^reference_contact(?:\.[a-z0-9]+)?$/i.test(entry)) {
        try { unlinkSync(path.join(styleRefReal, entry)); } catch {}
      }
    }
  } catch {}
}

export async function ensureTemplateReferenceContactSheet({
  staged,
  workDir,
  ffmpegPath = null,
  platform = process.platform,
  signal = null,
  extractContactSheetFn = null,
  log = () => {},
} = {}) {
  void ffmpegPath;
  void platform;
  void signal;
  void extractContactSheetFn;
  void log;
  if (!staged?.stagedAssets) return null;
  const previewRel = staged.stagedAssets.template_preview;
  let previewPath = null;
  if (previewRel && workDir) {
    try { previewPath = safeJobPath(workDir, previewRel); } catch {}
  }
  if (previewPath && existsSync(previewPath)) {
    staged.stagedAssets.reference_contact = null;
    const styleRefDir = path.join(workDir, STYLE_REF_DIR_NAME);
    cleanupStaleStyleRefContact(workDir, styleRefDir);
    const briefPath = path.join(workDir, 'brief.json');
    if (existsSync(briefPath)) {
      try {
        const briefDoc = JSON.parse(readFileSync(briefPath, 'utf8'));
        if (briefDoc && typeof briefDoc === 'object' && briefDoc.assets && typeof briefDoc.assets === 'object' && !Array.isArray(briefDoc.assets) && Object.prototype.hasOwnProperty.call(briefDoc.assets, 'reference_contact')) {
          const nextAssets = { ...briefDoc.assets };
          delete nextAssets.reference_contact;
          briefDoc.assets = nextAssets;
          atomicWriteFile(briefPath, JSON.stringify(briefDoc, null, 2) + '\n');
        }
      } catch {}
    }
    return null;
  }
  return staged.stagedAssets.reference_contact || null;
}

export function buildV2DirectorPrompt({
  bundle,
  staged,
  wordsManifest,
  buildHeroContextSummaryFn,
  sanitizeSocialTitleFn,
  extraDiagnostic = '',
}) {
  const brief = bundle?.brief || {};
  const { width, height, fps, durationS, isEditMode, stagedAssets, tools = {} } = staged;
  const totalFrames = Math.ceil(durationS * fps);

  const runtimeFacts = [
    `Render target: ${width}x${height} @ ${fps} fps, duration ${durationS}s (${totalFrames} frames).`,
    ...(tools.three ? ['Offline Three.js r170: `/vendor/three/three.module.js` and `/vendor/three/addons/...` (.js/.mjs/.wasm/.json).'] : []),
    ...(tools.blender ? ['Local Blender 3D available: `node render_blender.mjs --scene=art/scene.py --mode=still --out=assets/rendered/frame.png` (or `--mode=clip --out=assets/rendered/clip.mp4`; auto-uses CYCLES + GPU).'] : []),
    ...(tools.python3 ? [`Local Python available: \`${tools.pythonCmd || 'python3'}\`${tools.pillow ? ' (with Pillow)' : ''}.`] : []),
    ...(tools.generate_image ? ['Bespoke image generation available: `node generate_image.mjs --prompt="..." --out=assets/generated/img.png`.'] : []),
    'Local media & library bridge: `node fetch_media.mjs --kind=library --query="..."` (user own videos/photos), `--kind=video|image|sfx --query="..."`, `--type=music --query="..."`.',
    'Local cutout helper: `node cutout.mjs --in=... --out=assets/cutouts/...`.',
    'Local audio self-check: `node listen_audio.mjs` (reports LUFS, LRA, true peak, clipping, silence).',
    'Local visual self-check: `node preview.mjs` (supports `--at t1,t2,...` and `--fps <n> [--from <s> --to <s>]`; writes `preview_sheet.jpg` / paginated `preview_sheet_N.jpg`, `preview/frame_*.jpg`, and `preview_qa.json`).',
  ];

  // IP Protection (0% quality nerf): prefer authenticated server-side director_brief when provided by engine.
  if (typeof bundle?.director_brief === 'string' && bundle.director_brief.trim()) {
    const parts = [
      bundle.director_brief.trim(),
      `Local Runtime Status:
${runtimeFacts.map((l) => `- ${l}`).join('\n')}`,
    ];
    if (typeof extraDiagnostic === 'string' && extraDiagnostic.trim()) {
      parts.push(`PREVIOUS RENDER QUALITY DIAGNOSTIC (fix before finishing):
${extraDiagnostic.trim().slice(0, 6000)}`);
    }
    return parts.join('\n\n');
  }

  // Minimal mechanical fallback ONLY when older engine omits bundle.director_brief (zero proprietary craft prose hardcoded).
  const flattenText = (val) => {
    if (Array.isArray(val)) return val.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()).join('\n');
    if (typeof val === 'string') return val.trim();
    return '';
  };
  const heroSummary = typeof buildHeroContextSummaryFn === 'function' ? buildHeroContextSummaryFn(brief) : '';
  const rawTitle = cleanLine(brief.title || '');
  const cleanHintTitle = typeof sanitizeSocialTitleFn === 'function' ? sanitizeSocialTitleFn(rawTitle, brief) : rawTitle;
  const wishes = [
    flattenText(brief.notes),
    flattenText(brief.director_notes),
    flattenText(brief.reel_wishes),
    flattenText(brief.wishes),
    flattenText(brief.asks),
  ].filter(Boolean).join('\n');
  const templateInstructions = flattenText(bundle?.template?.instructions);

  const blocks = [];
  blocks.push(
    isEditMode
      ? 'Edit the user recording in this workspace into an animated HTML reel matching the template reference.'
      : 'Author an animated HTML reel in this workspace matching the template reference.',
  );

  const tplBullets = [];
  if (stagedAssets.template_preview) {
    tplBullets.push(`- Reference: \`${stagedAssets.template_preview}\` (blocked from HTTP/index.html).`);
  } else if (stagedAssets.reference_contact) {
    tplBullets.push(`- Reference: \`${stagedAssets.reference_contact}\` (blocked from HTTP/index.html).`);
  } else if (stagedAssets.template_poster) {
    tplBullets.push(`- Reference: \`${stagedAssets.template_poster}\` (blocked from HTTP/index.html).`);
  }
  tplBullets.push('- Template spec: `template_spec.json`');
  if (Array.isArray(stagedAssets.template_html_graphics) && stagedAssets.template_html_graphics.length > 0) {
    tplBullets.push(
      '- Template HTML graphics (`_style_ref/html_graphics/`, blocked from HTTP/index.html): '
      + stagedAssets.template_html_graphics.map((g) => `\`${g.file}\`${g.title ? ` (${g.title})` : ''}`).join(', '),
    );
  }
  if (stagedAssets.sfx.length > 0) {
    tplBullets.push(
      '- Staged SFX (`assets/sfx/`): '
      + stagedAssets.sfx.map((sx) => `${sx.file} (${sx.category})`).join(', '),
    );
  }
  if (stagedAssets.fonts.length > 0) {
    tplBullets.push(
      '- Staged fonts (`assets/fonts/`): '
      + stagedAssets.fonts.map((f) => `${f.family} (${f.file})`).join(', '),
    );
  }
  blocks.push(['Template:', ...tplBullets].join('\n'));

  if (templateInstructions) {
    blocks.push(`Template Instructions:\n${templateInstructions}`);
  }

  const ctxLines = [];
  if (isEditMode && stagedAssets.source) {
    ctxLines.push(`Source video: \`${stagedAssets.source.file}\`.`);
  } else if (stagedAssets.voice || brief.script_text) {
    ctxLines.push(`Voice track: \`${stagedAssets.voice || 'assets/voice.wav'}\`.`);
  }
  ctxLines.push(`Timing & transcript: \`words.json\` (words, phrases, \`silence_gaps\`, ${durationS}s, ${totalFrames} frames @ ${fps} fps).`);
  if (stagedAssets.music.length > 0) {
    ctxLines.push('Music in `assets/music/`: ' + stagedAssets.music.map((m) => `${m.file} ("${m.title}"${m.energy ? `, ${m.energy}` : ''}${m.has_vocals ? ', vocals' : ', instrumental'})`).join('; '));
  }
  if (stagedAssets.user_assets.length > 0) {
    ctxLines.push('User assets in `assets/`: ' + stagedAssets.user_assets.map((u) => `${u.file} (${u.media_kind}: ${u.title})`).join(', '));
  }
  ctxLines.push('Creator context: `brief.json` and `hero.json`.');
  blocks.push(ctxLines.join('\n'));

  const reelDetails = [];
  if (cleanHintTitle) reelDetails.push(`Title: ${cleanHintTitle}`);
  if (brief.script_text) reelDetails.push(`Script:\n${flattenText(brief.script_text)}`);
  if (heroSummary) reelDetails.push(`Hero:\n${heroSummary}`);
  if (reelDetails.length > 0) blocks.push(reelDetails.join('\n'));
  if (wishes) blocks.push(`FOR THIS REEL:\n${wishes}`);

  blocks.push(`Local Runtime Status:\n${runtimeFacts.map((l) => `- ${l}`).join('\n')}`);
  blocks.push([
    'Deliverables:',
    `1. \`index.html\` (${width}x${height} @ ${fps} fps, ${durationS}s) with \`window.__panfluenceSeek(timeSec)\` and zero external network calls.`,
    '2. `mix_manifest.json` (music, sfx, optional `master_audio_path` / `art/audio.wav`, optional `voice_path` or `voice_segments`, optional `duration_s`).',
    '3. `packaging.json` (`{"title","text","hashtags","cover_time_s"}`).',
  ].join('\n'));

  if (typeof extraDiagnostic === 'string' && extraDiagnostic.trim()) {
    blocks.push(`PREVIOUS RENDER QUALITY DIAGNOSTIC (fix before finishing):\n${extraDiagnostic.trim().slice(0, 6000)}`);
  }

  return blocks.join('\n\n');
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
          duck_db: 0,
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
    if (raw.length < 32 || !/<html[\s>]/i.test(raw) || !/<\/html\s*>/i.test(raw)) return false;
    if (findStyleRefLeak(raw)) return false;
    return true;
  } catch {
    return false;
  }
}

function clampNum(val, min, max, fallback) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function resolveConfinedAudioFile(workDir, relFile, allowedRoots, blockedReals = []) {
  if (isStyleRefBlockedRequest(relFile, null, blockedReals)) return null;
  const logical = safeJobPath(workDir, relFile);
  if (!existsSync(logical)) return null;
  const real = realpathSync(logical);
  if (!allowedRoots.some((rootDir) => isPathInsideRoot(real, rootDir))) {
    return null;
  }
  if (isStyleRefBlockedRequest(relFile, real, blockedReals)) return null;
  const st = statSync(real);
  if (!st.isFile()) return null;
  return real;
}

/**
 * Strictly resolve a regular, non-symlink file confined inside workDir (never inputsDir,
 * never symlinks at any path component, never _style_ref/ or blocked style-ref paths).
 */
export function resolveConfinedWorkDirRegularFile(workDir, relFile, blockedReals = [], platform = process.platform) {
  if (typeof relFile !== 'string' || !relFile.trim()) return null;
  if (isStyleRefBlockedRequest(relFile, null, blockedReals, platform)) return null;
  let logical;
  try {
    logical = safeJobPath(workDir, relFile);
  } catch {
    return null;
  }
  if (!existsSync(logical)) return null;
  let workReal;
  try {
    workReal = realpathSync(workDir);
  } catch {
    return null;
  }
  const relNorm = relFile.replace(/\\/g, '/');
  const parts = relNorm.split('/').filter(Boolean);
  let cursor = path.resolve(workDir);
  for (const seg of parts) {
    cursor = path.join(cursor, seg);
    let lst;
    try {
      lst = lstatSync(cursor);
    } catch {
      return null;
    }
    if (lst.isSymbolicLink()) return null;
  }
  let targetLstat;
  try {
    targetLstat = lstatSync(logical);
  } catch {
    return null;
  }
  if (targetLstat.isSymbolicLink() || !targetLstat.isFile()) return null;
  let real;
  try {
    real = realpathSync(logical);
  } catch {
    return null;
  }
  if (!isPathInsideRoot(real, workReal, platform)) return null;
  if (isStyleRefBlockedRequest(relFile, real, blockedReals, platform)) return null;
  return real;
}

export function sanitizeMixManifest(rawManifest, workDir, stagedAssets, durationS, { inputsDir = null, blockedPaths = null } = {}) {
  const fallback = buildDefaultMixManifest(stagedAssets, durationS);
  const doc = rawManifest && typeof rawManifest === 'object' ? rawManifest : {};
  const blockedReals = [];
  const srDir = path.join(workDir, STYLE_REF_DIR_NAME);
  if (existsSync(srDir)) { try { blockedReals.push(realpathSync(srDir)); } catch {} }
  for (const bp of (Array.isArray(blockedPaths) ? blockedPaths : [])) {
    if (!bp) continue;
    try { if (existsSync(bp)) { const cr = realpathSync(bp); if (!blockedReals.includes(cr)) blockedReals.push(cr); } } catch {}
  }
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
      const realPath = resolveConfinedAudioFile(workDir, doc.music.file.trim(), allowedRoots, blockedReals);
      if (realPath) {
        music = {
          file: doc.music.file.trim(),
          resolvedPath: realPath,
          volume_db: clampNum(doc.music.volume_db, -48, 6, -16),
          duck_db: clampNum(doc.music.duck_db, -24, 24, 0),
          fade_in_s: clampNum(doc.music.fade_in_s, 0, 15, 0.35),
          fade_out_s: clampNum(doc.music.fade_out_s, 0, 15, 0.9),
          start_offset_s: clampNum(doc.music.start_offset_s, 0, 3600, 0),
        };
      }
    } catch {
      music = null;
    }
  } else if (doc.music !== null && fallback.music) {
    try {
      const realPath = resolveConfinedAudioFile(workDir, fallback.music.file, allowedRoots, blockedReals);
      if (realPath) {
        music = { ...fallback.music, resolvedPath: realPath };
      }
    } catch {
      music = null;
    }
  }

  // Optional voice track (confined to workDir or inputsDir symlinks like assets/voice.wav; strictly blocks .., abs, external escapes, _style_ref/)
  let voicePathRel = null;
  let voiceResolvedPath = null;
  if (typeof doc.voice_path === 'string' && doc.voice_path.trim()) {
    try {
      const trimmedVoice = doc.voice_path.trim();
      const realVoice = resolveConfinedAudioFile(workDir, trimmedVoice, allowedRoots, blockedReals);
      if (realVoice) {
        voicePathRel = trimmedVoice;
        voiceResolvedPath = realVoice;
      }
    } catch {
      voicePathRel = null;
      voiceResolvedPath = null;
    }
  }

  // Optional voice keep-segments [{ start, end }] when editing raw source audio without a separate cut file
  let voiceSegments = null;
  if (!voiceResolvedPath && Array.isArray(doc.voice_segments) && doc.voice_segments.length > 0) {
    const maxSegEnd = Math.max(Number(durationS) || 0, 3600);
    const cleanSegs = [];
    for (const seg of doc.voice_segments.slice(0, 1024)) {
      if (!seg || typeof seg !== 'object') continue;
      if (typeof seg.start === 'boolean' || typeof seg.end === 'boolean') continue;
      const s = Number(seg.start);
      const e = Number(seg.end);
      if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s + 0.02 || e > maxSegEnd + 1) continue;
      cleanSegs.push({
        start: Math.round(s * 1000) / 1000,
        end: Math.round(e * 1000) / 1000,
      });
    }
    if (cleanSegs.length > 0) {
      voiceSegments = cleanSegs;
    }
  }

  const rawDur = doc.duration_s ?? doc.duration_seconds;
  let authoredDurationS = null;
  if (rawDur !== null && rawDur !== undefined && rawDur !== '' && typeof rawDur !== 'boolean') {
    const parsedDur = Number(rawDur);
    if (Number.isFinite(parsedDur) && parsedDur >= 0.5 && parsedDur <= 3600) {
      authoredDurationS = Math.round(parsedDur * 1000) / 1000;
    }
  }
  const segDurSum = voiceSegments
    ? Math.round(voiceSegments.reduce((acc, seg) => acc + (seg.end - seg.start), 0) * 1000) / 1000
    : 0;
  const effectiveDurationS = authoredDurationS || (segDurSum >= 0.5 ? segDurSum : durationS);

  const rawSfx = Array.isArray(doc.sfx) ? doc.sfx : fallback.sfx;
  const sfx = [];
  for (const item of rawSfx.slice(0, 1024)) {
    if (!item || typeof item !== 'object' || typeof item.file !== 'string' || !item.file.trim()) continue;
    try {
      const realPath = resolveConfinedAudioFile(workDir, item.file.trim(), allowedRoots, blockedReals);
      if (!realPath) continue;
      const atS = clampNum(item.at_s, 0, Math.max(0, effectiveDurationS - 0.05), 0);
      const entry = {
        file: item.file.trim(),
        resolvedPath: realPath,
        at_s: Math.round(atS * 1000) / 1000,
        volume_db: clampNum(item.volume_db, -48, 12, -10),
      };
      if (item.trim_start_s !== undefined && item.trim_start_s !== null && item.trim_start_s !== '') {
        const ts = clampNum(item.trim_start_s, 0, 3600, 0);
        if (ts > 0) entry.trim_start_s = Math.round(ts * 1000) / 1000;
      }
      if (item.duration_s !== undefined && item.duration_s !== null && item.duration_s !== '') {
        const ds = clampNum(item.duration_s, 0.05, 3600, 0);
        if (ds >= 0.05) entry.duration_s = Math.round(ds * 1000) / 1000;
      }
      if (item.fade_in_s !== undefined && item.fade_in_s !== null && item.fade_in_s !== '') {
        const fi = clampNum(item.fade_in_s, 0, 15, 0);
        if (fi > 0) entry.fade_in_s = Math.round(fi * 1000) / 1000;
      }
      if (item.fade_out_s !== undefined && item.fade_out_s !== null && item.fade_out_s !== '') {
        const fo = clampNum(item.fade_out_s, 0, 15, 0);
        if (fo > 0) entry.fade_out_s = Math.round(fo * 1000) / 1000;
      }
      if (item.loop === true) entry.loop = true;
      sfx.push(entry);
    } catch {
      // skip invalid or escaping sfx path
    }
  }

  const masterAudioDisabled = doc.use_master_audio === false || doc.master_audio_path === false || doc.master_audio_path === null;
  let masterAudioRel = null;
  let masterAudioResolved = null;
  let masterAudioExplicit = false;
  if (!masterAudioDisabled) {
    const explicitDocMaster = typeof doc.master_audio_path === 'string' && doc.master_audio_path.trim()
      ? doc.master_audio_path.trim()
      : '';
    const rawMasterRel = explicitDocMaster
      || (existsSync(path.join(workDir, 'art', 'audio.wav')) ? 'art/audio.wav' : '');
    if (rawMasterRel) {
      try {
        const realMaster = resolveConfinedWorkDirRegularFile(workDir, rawMasterRel, blockedReals);
        if (realMaster) {
          masterAudioRel = rawMasterRel;
          masterAudioResolved = realMaster;
          masterAudioExplicit = Boolean(explicitDocMaster);
        }
      } catch {
        masterAudioRel = null;
        masterAudioResolved = null;
      }
    }
  }

  return {
    version: 1,
    ...(authoredDurationS !== null ? { duration_s: authoredDurationS } : {}),
    ...(masterAudioDisabled ? { use_master_audio: false } : {}),
    ...(masterAudioRel && masterAudioResolved
      ? {
          master_audio_path: masterAudioRel,
          master_audio_resolved_path: masterAudioResolved,
          master_audio_explicit: masterAudioExplicit,
        }
      : {}),
    ...(voicePathRel && voiceResolvedPath ? { voice_path: voicePathRel, voice_resolved_path: voiceResolvedPath } : {}),
    ...(voiceSegments ? { voice_segments: voiceSegments } : {}),
    music,
    sfx,
  };
}

const MODEL_UNAVAILABLE_RE = /(?:model[\s_-]*not[\s_-]*found|unknown\s+model|invalid\s+model|unsupported\s+model|no\s+such\s+model|could\s+not\s+resolve\s+model|model\b[^\n]{0,80}\b(?:not\s+available|unavailable|does\s+not\s+exist|not\s+supported|not\s+found|is\s+not\s+accessible|access\s+denied))/i;

export function sanitizePinnedModelId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  if (!/^[A-Za-z0-9._:@/-]{1,120}$/.test(trimmed)) return null;
  return trimmed;
}

export function isModelUnavailableError(err) {
  if (!err) return false;
  const kind = classifyProviderFailure(err);
  if (kind === 'ai_login' || kind === 'ai_limit' || kind === 'disk_full') return false;
  const blob = [err?.message, err?.stderr, err?.stdout].filter(Boolean).join('\n');
  return MODEL_UNAVAILABLE_RE.test(blob);
}

const _codexIgnoreUserConfigCache = new Map();

export function supportsCodexIgnoreUserConfig(codexPath, { subcommand = 'exec', platform = process.platform } = {}) {
  if (!codexPath || typeof codexPath !== 'string') return false;
  const sub = subcommand === 'resume' ? 'resume' : 'exec';
  const cacheKey = `${platform}:${sub}:${codexPath}`;
  if (_codexIgnoreUserConfigCache.has(cacheKey)) {
    return _codexIgnoreUserConfigCache.get(cacheKey);
  }
  let supported = false;
  try {
    if (existsSync(codexPath)) {
      const probeArgs = sub === 'resume' ? ['exec', 'resume', '--help'] : ['exec', '--help'];
      const spec = buildSpawnSpec(codexPath, probeArgs, { platform });
      const out = execFileSync(spec.command, spec.args, {
        encoding: 'utf8',
        timeout: 3_000,
        windowsHide: spec.windowsHide,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      supported = /--ignore-user-config\b/.test(String(out || ''));
    }
  } catch (err) {
    const combined = `${err?.stdout || ''}\n${err?.stderr || ''}`;
    supported = /--ignore-user-config\b/.test(combined);
  }
  _codexIgnoreUserConfigCache.set(cacheKey, supported);
  return supported;
}

/**
 * Pre-Render Verification Gate (1:1 Cloud V2 parity):
 * Inspect preview_qa.json (if present) for runtime JS errors, broken_images, broken_videos,
 * or missing_mix_files, AND verify packaging.json exists and is valid JSON object.
 */
export function inspectPreRenderQaFailures(workDir, { pkgPath = null, htmlPath = null } = {}) {
  const failures = [];
  if (!workDir) return failures;
  const qaPath = path.join(workDir, 'preview_qa.json');
  if (existsSync(qaPath)) {
    try {
      const qa = JSON.parse(readFileSync(qaPath, 'utf8'));
      if (!qa || typeof qa !== 'object' || Array.isArray(qa)) {
        failures.push('preview_qa.json is not a valid JSON object — re-run node preview.mjs');
      } else {
        const errs = Array.isArray(qa.errors) ? qa.errors.filter((e) => typeof e === 'string' && e.trim()) : [];
        if (errs.length > 0) {
          failures.push(`preview_qa.json runtime errors (${errs.length}): ${errs.slice(0, 10).join(' | ')}`);
        } else if (qa.ok === false) {
          failures.push('preview_qa.json reported ok=false — re-run node preview.mjs and fix preview rendering');
        }
        const bi = Array.isArray(qa.broken_images) ? qa.broken_images.filter(Boolean) : [];
        if (bi.length > 0) {
          failures.push(`preview_qa.json broken_images (${bi.length}): ${bi.slice(0, 10).join(', ')}`);
        }
        const bv = Array.isArray(qa.broken_videos) ? qa.broken_videos.filter(Boolean) : [];
        if (bv.length > 0) {
          failures.push(`preview_qa.json broken_videos (${bv.length}): ${bv.slice(0, 10).join(', ')}`);
        }
        const mm = Array.isArray(qa.missing_mix_files) ? qa.missing_mix_files.filter(Boolean) : [];
        if (mm.length > 0) {
          failures.push(`preview_qa.json missing_mix_files (${mm.length}): ${mm.slice(0, 10).join(', ')}`);
        }
      }
    } catch {
      failures.push('preview_qa.json is invalid JSON — re-run node preview.mjs');
    }
  }
  const effectivePkgPath = pkgPath || path.join(workDir, 'packaging.json');
  const effectiveHtmlPath = htmlPath || path.join(workDir, 'index.html');
  if (!existsSync(effectivePkgPath)) {
    let hasValidEmbeddedPkg = false;
    try {
      if (existsSync(effectiveHtmlPath)) {
        const htmlRaw = readFileSync(effectiveHtmlPath, 'utf8');
        const m = htmlRaw.match(/<script\b[^>]*\bid\s*=\s*["']panfluence-packaging["'][^>]*>([\s\S]*?)<\/script>/i);
        if (m) {
          const parsed = JSON.parse(m[1].trim());
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            hasValidEmbeddedPkg = true;
          }
        }
      }
    } catch {
      hasValidEmbeddedPkg = false;
    }
    if (!hasValidEmbeddedPkg) {
      failures.push('packaging.json is missing — write valid packaging.json ({"title","text","hashtags","cover_time_s"})');
    }
  } else {
    try {
      const parsedPkg = JSON.parse(readFileSync(effectivePkgPath, 'utf8'));
      if (!parsedPkg || typeof parsedPkg !== 'object' || Array.isArray(parsedPkg)) {
        failures.push('packaging.json must be a valid JSON object');
      }
    } catch {
      failures.push('packaging.json is invalid JSON — rewrite valid JSON object');
    }
  }
  return failures;
}

export const DIRECTOR_IDLE_TIMEOUT_MS = 8 * 60_000;
export const DIRECTOR_MAX_TIMEOUT_MS = 45 * 60_000;
export const DIRECTOR_STANDARD_TOTAL_BUDGET_MS = 60 * 60_000;
export const DIRECTOR_LONG_FORM_DURATION_S = 75;
export const DIRECTOR_LONG_FORM_TOTAL_BUDGET_MS = 65 * 60_000;
export const DIRECTOR_LONG_FORM_MAX_TOTAL_BUDGET_MS = 90 * 60_000;
export const DIRECTOR_QA_MAX_TIMEOUT_MS = 12 * 60_000;
export const DIRECTOR_TIMEOUT_MS = DIRECTOR_MAX_TIMEOUT_MS;
export const MAX_DIRECTOR_CONTINUATIONS = 3;
export const MAX_OUTER_CEILING_CONTINUATIONS = 2;
export const PROVIDER_DEGRADED_TTL_MS = 10 * 60_000;

/**
 * Compute per-attempt and total provider time budgets cleanly from reel duration.
 * - Standard reels (< 75s): 45m per-attempt ceiling, 60m total provider budget across warm continuations.
 * - Long-form reels (>= 75s): 45m per-attempt ceiling, proportional total budget starting at 65m (capped at 90m).
 * - Dead/hung processes stay strictly bounded by DIRECTOR_IDLE_TIMEOUT_MS (8m).
 */
export function computeDirectorTimeBudgets({
  durationS = 0,
  timeoutMs = null,
  maxTimeoutMs = DIRECTOR_MAX_TIMEOUT_MS,
  totalBudgetMs = null,
  idleTimeoutMs = DIRECTOR_IDLE_TIMEOUT_MS,
  qaTimeoutMs = DIRECTOR_QA_MAX_TIMEOUT_MS,
} = {}) {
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
  const rawQaMaxMs = Number.isFinite(Number(qaTimeoutMs)) && Number(qaTimeoutMs) > 0
    ? Number(qaTimeoutMs)
    : DIRECTOR_QA_MAX_TIMEOUT_MS;
  const effectiveQaMaxTimeoutMs = Math.min(rawQaMaxMs, effectiveMaxTimeoutMs);
  const effectiveQaIdleTimeoutMs = Math.min(effectiveIdleTimeoutMs, effectiveQaMaxTimeoutMs);

  const safeDurS = Number.isFinite(Number(durationS)) && Number(durationS) > 0 ? Number(durationS) : 0;
  const isLongForm = safeDurS >= DIRECTOR_LONG_FORM_DURATION_S;
  const explicitTotalMs = Number.isFinite(Number(totalBudgetMs)) && Number(totalBudgetMs) > 0
    ? Number(totalBudgetMs)
    : null;

  let providerTotalBudgetMs;
  if (explicitTotalMs !== null) {
    providerTotalBudgetMs = Math.max(effectiveMaxTimeoutMs, explicitTotalMs);
  } else if (effectiveMaxTimeoutMs === DIRECTOR_MAX_TIMEOUT_MS) {
    if (isLongForm) {
      const extraMs = Math.round(Math.max(0, safeDurS - DIRECTOR_LONG_FORM_DURATION_S) * 10_000);
      providerTotalBudgetMs = Math.min(
        DIRECTOR_LONG_FORM_MAX_TOTAL_BUDGET_MS,
        DIRECTOR_LONG_FORM_TOTAL_BUDGET_MS + extraMs,
      );
    } else {
      providerTotalBudgetMs = DIRECTOR_STANDARD_TOTAL_BUDGET_MS;
    }
  } else {
    const ratio = isLongForm
      ? (DIRECTOR_LONG_FORM_TOTAL_BUDGET_MS / DIRECTOR_MAX_TIMEOUT_MS)
      : (DIRECTOR_STANDARD_TOTAL_BUDGET_MS / DIRECTOR_MAX_TIMEOUT_MS);
    providerTotalBudgetMs = Math.max(effectiveMaxTimeoutMs, Math.round(effectiveMaxTimeoutMs * ratio));
  }

  const minContinueTimeoutMs = Math.min(60_000, Math.max(50, Math.floor(effectiveMaxTimeoutMs * 0.1)));
  return {
    isLongForm,
    effectiveMaxTimeoutMs,
    effectiveIdleTimeoutMs,
    effectiveQaMaxTimeoutMs,
    effectiveQaIdleTimeoutMs,
    providerTotalBudgetMs,
    minContinueTimeoutMs,
  };
}

function snapshotDirectorWorkDir(dirPath, { maxDepth = 5, maxEntries = 2000 } = {}) {
  if (!dirPath || !existsSync(dirPath)) return '0:0:0';
  let count = 0;
  let totalBytes = 0;
  let maxMtime = 0;
  const walk = (cur, depth) => {
    if (depth > maxDepth || count >= maxEntries) return;
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (count >= maxEntries) break;
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const full = path.join(cur, ent.name);
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      count += 1;
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      if (st.isDirectory()) {
        walk(full, depth + 1);
      } else if (st.isFile()) {
        totalBytes += st.size;
      }
    }
  };
  walk(dirPath, 0);
  return `${count}:${totalBytes}:${Math.floor(maxMtime)}`;
}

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

const CLAUDE_STREAM_MAX_STDOUT_BYTES = 256 * 1024;
const CLAUDE_STREAM_MAX_STDERR_BYTES = 128 * 1024;
const CLAUDE_STREAM_MAX_LINE_BYTES = 2 * 1024 * 1024;
const CLAUDE_STREAM_MAX_RESULT_BYTES = 512 * 1024;
const CLAUDE_STREAM_MAX_TAIL_BYTES = 32 * 1024;
const CLAUDE_STREAM_MAX_ERROR_BYTES = 16 * 1024;
const DIRECTOR_PROGRESS_HEARTBEAT_MS = 60_000;
const CLAUDE_RATE_LIMIT_REJECTED_STATUSES = new Set(['rejected', 'blocked', 'exceeded']);
const CLAUDE_ASSISTANT_ERROR_RE = /^(?:API Error\b|(?:Claude AI )?usage limit reached\b|failed to authenticate\b|authentication_error\b|invalid_grant\b|model not found\b|unknown model\b)/i;

function isValidStreamSessionId(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  return s.length >= 6 && s.length <= 128 && !/\s/.test(s);
}

/**
 * Bounded-memory NDJSON parser for `claude --print --output-format stream-json --verbose`.
 * - Handles arbitrary chunk boundaries, CRLF/LF, non-JSON noise, and oversized single lines safely.
 * - Extracts live `session_id` immediately from init/system/result/any stream event.
 * - Extracts final `result` text, stream `error` / `result.is_error` / `rate_limit_event` diagnostics.
 * - Never retains full raw event history in memory (O(1) bounded memory).
 */
export function createClaudeStreamParser({
  onSessionId = null,
  onActivity = null,
  maxLineBytes = CLAUDE_STREAM_MAX_LINE_BYTES,
  maxResultBytes = CLAUDE_STREAM_MAX_RESULT_BYTES,
  maxTailBytes = CLAUDE_STREAM_MAX_TAIL_BYTES,
  maxErrorBytes = CLAUDE_STREAM_MAX_ERROR_BYTES,
} = {}) {
  const safeMaxLine = Math.max(1024, Number(maxLineBytes) || CLAUDE_STREAM_MAX_LINE_BYTES);
  const safeMaxResult = Math.max(1024, Number(maxResultBytes) || CLAUDE_STREAM_MAX_RESULT_BYTES);
  const safeMaxTail = Math.max(512, Number(maxTailBytes) || CLAUDE_STREAM_MAX_TAIL_BYTES);
  const safeMaxError = Math.max(512, Number(maxErrorBytes) || CLAUDE_STREAM_MAX_ERROR_BYTES);

  let lineBuf = '';
  let droppingOversizedLine = false;
  let oversizedLinesSkipped = 0;
  let receivedChunks = 0;
  let receivedStderrChunks = 0;
  let hasStreamJson = false;
  let eventCount = 0;
  let toolUseCount = 0;
  let sessionId = null;
  let resultText = '';
  let resultSubtype = null;
  let resultIsError = false;
  let hasResultEvent = false;
  let rateLimitRejected = false;
  let lastAssistantText = '';
  let lastAssistantErrorLine = '';
  let errorBytes = 0;
  const errorParts = [];
  const seenErrors = new Set();
  let nonJsonText = '';
  let nonJsonTail = '';
  let stderrTail = '';

  const appendTail = (buf, chunk, limit) => {
    const next = buf + chunk;
    return next.length > limit * 2 ? next.slice(-limit) : next;
  };
  const finalizeTail = (buf, limit) => (buf.length > limit ? buf.slice(-limit) : buf);

  const recordSessionId = (rawSid) => {
    if (!isValidStreamSessionId(rawSid)) return;
    const sid = rawSid.trim();
    if (sid !== sessionId) {
      sessionId = sid;
      if (typeof onSessionId === 'function') {
        try { onSessionId(sid); } catch {}
      }
    }
  };

  const appendError = (raw) => {
    const text = String(raw || '').trim();
    if (!text) return;
    const clipped = text.length > 2000 ? text.slice(0, 2000) : text;
    if (seenErrors.has(clipped)) return;
    if (errorBytes >= safeMaxError) return;
    seenErrors.add(clipped);
    const remaining = safeMaxError - errorBytes;
    const piece = clipped.length > remaining ? clipped.slice(0, remaining) : clipped;
    if (!piece) return;
    errorParts.push(piece);
    errorBytes += piece.length + 1;
  };

  const processLine = (rawLine) => {
    const line = String(rawLine || '').replace(/\r$/, '');
    const trimmed = line.trim();
    if (!trimmed) return;

    if (trimmed.startsWith('{')) {
      let ev = null;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        ev = null;
      }
      if (ev && typeof ev === 'object' && !Array.isArray(ev) && typeof ev.type === 'string') {
        if (!hasStreamJson) {
          hasStreamJson = true;
          nonJsonText = '';
        }
        eventCount += 1;
        if (typeof ev.session_id === 'string') recordSessionId(ev.session_id);
        else if (typeof ev.sessionId === 'string') recordSessionId(ev.sessionId);

        if (ev.type === 'result') {
          hasResultEvent = true;
          resultSubtype = typeof ev.subtype === 'string' ? ev.subtype : null;
          resultIsError = Boolean(ev.is_error || (resultSubtype && resultSubtype !== 'success'));
          if (typeof ev.result === 'string') {
            resultText = ev.result.length > safeMaxResult ? ev.result.slice(0, safeMaxResult) : ev.result;
          }
          if (resultIsError) {
            if (typeof ev.result === 'string' && ev.result.trim()) {
              appendError(ev.result);
            } else if (resultSubtype) {
              appendError(resultSubtype);
            }
            if (Array.isArray(ev.errors)) {
              for (const item of ev.errors) {
                appendError(typeof item === 'string' ? item : JSON.stringify(item));
              }
            }
          }
        } else if (ev.type === 'error') {
          const msg = typeof ev.error?.message === 'string'
            ? ev.error.message
            : (typeof ev.message === 'string' ? ev.message : JSON.stringify(ev));
          appendError(msg);
        } else if (ev.type === 'rate_limit_event') {
          const info = ev.rate_limit_info && typeof ev.rate_limit_info === 'object' ? ev.rate_limit_info : null;
          const status = String(info?.status || '').trim().toLowerCase();
          if (CLAUDE_RATE_LIMIT_REJECTED_STATUSES.has(status)) {
            rateLimitRejected = true;
            const detail = info?.message || (info?.resetsAt ? `resetsAt=${info.resetsAt}` : '');
            appendError(`Claude rate limit ${status}${detail ? `: ${detail}` : ''}`);
          }
        } else if (ev.type === 'assistant') {
          if (ev.error) {
            const asstErr = typeof ev.error === 'string'
              ? ev.error
              : (typeof ev.error?.message === 'string' ? ev.error.message : JSON.stringify(ev.error));
            appendError(asstErr);
          }
          const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
          let turnText = '';
          for (const block of blocks) {
            if (block?.type === 'tool_use') {
              toolUseCount += 1;
            } else if (block?.type === 'text' && typeof block.text === 'string') {
              if (turnText.length < safeMaxResult) {
                const sep = turnText ? '\n' : '';
                const room = safeMaxResult - turnText.length - sep.length;
                if (room > 0) turnText += sep + block.text.slice(0, room);
              }
              const trimmedBlock = block.text.trim();
              if (CLAUDE_ASSISTANT_ERROR_RE.test(trimmedBlock)) {
                lastAssistantErrorLine = trimmedBlock.slice(0, 2000);
              }
            }
          }
          if (turnText) {
            lastAssistantText = turnText;
          }
        }

        if (typeof onActivity === 'function') {
          try {
            onActivity({
              type: ev.type,
              subtype: typeof ev.subtype === 'string' ? ev.subtype : null,
              eventCount,
              toolUseCount,
            });
          } catch {}
        }
        return;
      }
    }

    if (!sessionId) {
      const sid = extractSessionId(trimmed);
      if (sid) recordSessionId(sid);
    }
    const lineWithNl = `${line}\n`;
    if (!hasStreamJson) {
      nonJsonText = appendTail(nonJsonText, lineWithNl, safeMaxResult);
    }
    nonJsonTail = appendTail(nonJsonTail, lineWithNl, safeMaxTail);
  };

  const rescueOversizedSessionId = (prefixA, prefixB) => {
    if (sessionId) return;
    const sample = `${String(prefixA || '').slice(0, 4096)}${String(prefixB || '').slice(0, 4096)}`;
    const sid = extractSessionId(sample);
    if (sid) recordSessionId(sid);
  };

  const push = (chunk, stream = 'stdout') => {
    if (chunk === null || chunk === undefined) return;
    const str = typeof chunk === 'string' ? chunk : String(chunk);
    if (!str) return;
    if (stream === 'stderr') {
      receivedStderrChunks += 1;
      stderrTail = appendTail(stderrTail, str, safeMaxTail);
      return;
    }
    receivedChunks += 1;
    let pos = 0;
    while (pos < str.length) {
      const nlIdx = str.indexOf('\n', pos);
      if (droppingOversizedLine) {
        if (nlIdx === -1) return;
        droppingOversizedLine = false;
        pos = nlIdx + 1;
        continue;
      }
      if (nlIdx === -1) {
        const rem = str.slice(pos);
        if (lineBuf.length + rem.length > safeMaxLine) {
          rescueOversizedSessionId(lineBuf, rem);
          lineBuf = '';
          droppingOversizedLine = true;
          oversizedLinesSkipped += 1;
        } else {
          lineBuf += rem;
        }
        return;
      }
      const seg = str.slice(pos, nlIdx);
      if (lineBuf.length + seg.length > safeMaxLine) {
        rescueOversizedSessionId(lineBuf, seg);
        lineBuf = '';
        oversizedLinesSkipped += 1;
      } else {
        const fullLine = lineBuf ? lineBuf + seg : seg;
        lineBuf = '';
        processLine(fullLine);
      }
      pos = nlIdx + 1;
    }
  };

  const flush = () => {
    if (!droppingOversizedLine && lineBuf.trim()) {
      const rem = lineBuf;
      lineBuf = '';
      processLine(rem);
    } else {
      lineBuf = '';
      droppingOversizedLine = false;
    }
  };

  const getSummary = () => {
    const combinedErrors = [...errorParts];
    if ((resultIsError || rateLimitRejected) && lastAssistantErrorLine && !seenErrors.has(lastAssistantErrorLine)) {
      combinedErrors.push(lastAssistantErrorLine);
    }
    const errorText = combinedErrors.join('\n').slice(0, safeMaxError);
    const finalNonJsonText = finalizeTail(nonJsonText, safeMaxResult);
    const finalNonJsonTail = finalizeTail(nonJsonTail, safeMaxTail);
    const finalStderrTail = finalizeTail(stderrTail, safeMaxTail);
    const resolvedResultText = resultText || (hasStreamJson ? lastAssistantText : finalNonJsonText);
    return {
      hasStreamJson,
      eventCount,
      toolUseCount,
      oversizedLinesSkipped,
      receivedChunks,
      receivedStderrChunks,
      sessionId,
      hasResultEvent,
      resultSubtype,
      resultIsError,
      rateLimitRejected,
      resultText: resolvedResultText,
      lastAssistantErrorLine,
      errorText,
      nonJsonTail: finalNonJsonTail,
      stderrTail: finalStderrTail,
    };
  };

  return { push, flush, getSummary };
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
  client = null,
  jobId = null,
  leaseToken = null,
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
  totalBudgetMs = null,
  qaTimeoutMs = DIRECTOR_QA_MAX_TIMEOUT_MS,
  maxContinuations = MAX_DIRECTOR_CONTINUATIONS,
  maxOuterCeilingContinuations = MAX_OUTER_CEILING_CONTINUATIONS,
  progressPollMs = 15_000,
  progressHeartbeatMs = DIRECTOR_PROGRESS_HEARTBEAT_MS,
  signal = null,
  nowFn = () => Date.now(),
  runProcessFn,
  isResumableJobErrorFn,
  buildSanitizedPackagingFn,
  extractAndStripPackagingFn,
  buildHeroContextSummaryFn,
  sanitizeSocialTitleFn,
  extraDiagnostic = '',
  log = () => {},
}) {
  let mediaBridge = null;
  if (!dryRun && client) {
    try {
      mediaBridge = await startDirectorMediaBridge({ client, jobId, leaseToken });
    } catch (err) {
      log(`Media bridge startup warning: ${err?.message || String(err)}`);
    }
  }
  const closeMediaBridge = async () => {
    if (mediaBridge) {
      const b = mediaBridge;
      mediaBridge = null;
      try { await b.close(); } catch {}
    }
  };
  let pollTimer = null;
  const htmlPath = path.join(workDir, 'index.html');
  const pkgPath = path.join(workDir, 'packaging.json');
  const mixPath = path.join(workDir, 'mix_manifest.json');
  const brief = bundle?.brief || {};
  let staged;
  let authoredBy = null;
  let activeSessionId = resumeSessionId || null;
  const failures = [];
  let providers = [];

  try {
    staged = stageDirectorWorkspace({
      bundle,
      downloadedAssets,
      voiceResult,
      wordsManifest,
      sourceContactPath,
      workDir,
      inputsDir,
      runtime,
      hostInfo,
      bridge: mediaBridge,
      dryRun,
    });

    // F640 exact Cloud V2 parity: when full _style_ref/reference.mp4 is present, do NOT push a sparse
    // 9-frame contact sheet ahead of it — Claude/Codex studies the full reference video directly.

    if (dryRun) {
      const html = buildAnimatedDryRunHtml({ bundle, wordsManifest, staged });
      const packaging = buildSanitizedPackagingFn(null, brief);
      const mixManifest = sanitizeMixManifest(null, workDir, staged.stagedAssets, staged.durationS, {
        inputsDir,
        blockedPaths: staged.blockedStyleRefPaths,
      });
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

    const rawPrefs = bundle?.ai_preferences && typeof bundle.ai_preferences === 'object' ? bundle.ai_preferences : {};
    const rawPrimary = String(rawPrefs.primary_provider || '').trim().toLowerCase();
    const preferredPrimary = rawPrimary === 'codex' || rawPrimary === 'claude' ? rawPrimary : null;
    const rawPolicy = String(rawPrefs.when_out || rawPrefs.fallback_policy || '').trim().toLowerCase();
    const fallbackPolicy = rawPolicy === 'pause' || rawPolicy === 'ask'
      ? rawPolicy
      : (rawPolicy === 'backup' || rawPolicy === 'switch_backup' ? 'backup' : null);

    const strictNoBackup = fallbackPolicy === 'pause' || fallbackPolicy === 'ask';
    // Under explicit pause/ask, workspace primary_provider takes precedence over stale resumeProvider
    // so switching Make main unblocks a paused job instead of trapping it on the exhausted provider.
    const leadProvider = strictNoBackup
      ? (preferredPrimary || resumeProvider || 'claude')
      : (resumeProvider || preferredPrimary || 'claude');

    const baseProviders = [];
    if (leadProvider === 'codex') {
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

    // Honor explicit pause/ask policy: keep work on the chosen primary provider rather than silently switching to backup.
    if (fallbackPolicy === 'pause' || fallbackPolicy === 'ask') {
      providers = [baseProviders[0]];
    } else {
      // Prefer healthy providers first; push degraded providers (auth/limit within 10 min) behind healthy ones.
      const nowStart = nowFn();
      const healthyProviders = [];
      const degradedProviders = [];
      for (const p of baseProviders) {
        if (getDegradedProvider(p, nowStart)) degradedProviders.push(p);
        else healthyProviders.push(p);
      }
      providers = [...healthyProviders, ...degradedProviders];
      if (healthyProviders.length > 0 && degradedProviders.length > 0) {
        log(`Starting directly on healthy provider ${healthyProviders[0]} (skipping recently degraded ${degradedProviders.join(', ')} unless needed).`);
      }
    }

    const prompt = buildV2DirectorPrompt({
      bundle,
      staged,
      wordsManifest,
      buildHeroContextSummaryFn,
      sanitizeSocialTitleFn,
      extraDiagnostic,
    });

    const resumePrompt = [
      'Continue from where the interrupted V2 Director session stopped.',
      'Ensure `index.html` (animated 30fps timeline with `window.__panfluenceSeek(timeSec)`), `mix_manifest.json`, and `packaging.json` are complete in the current working directory.',
      'Run `node preview.mjs` and inspect `preview_sheet.jpg` to verify visual craft and motion before finishing.',
    ].join('\n');

    const buildContinuePrompt = () => {
      let leakHint = '';
      if (existsSync(htmlPath)) {
        try {
          const hit = findStyleRefLeak(readFileSync(htmlPath, 'utf8'));
          if (hit) {
            leakHint = `\nIMPORTANT: Your previous index.html was rejected because it referenced blocked template style-reference '${hit}'. Remove all _style_ref / template_preview / reference_contact / template_poster references and use real assets (assets/user/, assets/fetched/, assets/cutouts/, Three.js, Canvas, SVG).`;
          }
        } catch {}
      }
      return [
        'Continue in this exact session from where you left off without redoing finished work.',
        'Finish writing a complete, valid `index.html` (30fps animated timeline with `window.__panfluenceSeek(timeSec)`), `mix_manifest.json`, and `packaging.json` in the current working directory.',
        'Verify `index.html` closes with `</html>` and `packaging.json` is valid JSON before finishing.',
      ].join('\n') + leakHint;
    };

    const pinnedClaudeModel = sanitizePinnedModelId(rawPrefs.claude_model);
    const pinnedCodexModel = sanitizePinnedModelId(rawPrefs.codex_model);

    // Full Cloud V2 Director CLI parity:
    // - WebSearch + WebFetch unlocked alongside Bash/Read/Write/Edit/Glob/Grep/Agent
    // - No narrow --allowedTools Bash prefix whitelist under --permission-mode bypassPermissions
    // - Optional pinned model from bundle.ai_preferences.claude_model / codex_model with clean single fallback to CLI default
    const buildClaudeFlags = (modelId = null) => [
      '--print',
      '--output-format', 'stream-json',
      '--verbose',
      '--tools', 'Bash,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,Agent',
      '--permission-mode', 'bypassPermissions',
      '--effort', 'high',
      '--strict-mcp-config',
      '--setting-sources', 'user',
      '--disable-slash-commands',
      ...(modelId ? ['--model', modelId] : []),
    ];

    const codexIgnoreExec = supportsCodexIgnoreUserConfig(hostInfo?.codex_path, { subcommand: 'exec', platform });
    const codexIgnoreResume = supportsCodexIgnoreUserConfig(hostInfo?.codex_path, { subcommand: 'resume', platform });
    const buildCodexFlags = ({ resumeId = null, modelId = null } = {}) => [
      ...(resumeId ? ['exec', 'resume'] : ['exec']),
      ...((resumeId ? codexIgnoreResume : codexIgnoreExec) ? ['--ignore-user-config'] : []),
      ...(modelId ? ['--model', modelId] : []),
      '-c', 'model_reasoning_effort="high"',
      '-c', 'default_exec_yield_time_ms=1200000',
      '-c', 'approval_policy="never"',
      '-c', 'sandbox_mode="workspace-write"',
      '-c', 'sandbox_workspace_write.network_access=true',
      '--skip-git-repo-check',
      ...(resumeId ? [resumeId, '-'] : ['--cd', workDir, '-']),
    ];

    const buildQaFixPrompt = (qaFailures) => {
      const needsPreview = qaFailures.some((f) => f.startsWith('preview_qa.json'));
      return [
        'PRE-RENDER VERIFICATION FAILED — fix every issue below in this exact session before finishing:',
        ...qaFailures.map((f, i) => `${i + 1}. ${f}`),
        ...(needsPreview ? ['After fixing, re-run `node preview.mjs` and verify `preview_qa.json` reports zero runtime errors, broken images/videos, or missing mix files.'] : []),
        'Ensure `index.html`, `mix_manifest.json`, and valid `packaging.json` (`{"title","text","hashtags","cover_time_s"}`) are saved before exiting.',
      ].join('\n');
    };

    const clearDraftOutputs = () => {
      for (const f of [htmlPath, mixPath, pkgPath, path.join(workDir, 'preview_qa.json')]) {
        try { unlinkSync(f); } catch {}
      }
    };

    const budgets = computeDirectorTimeBudgets({
      durationS: staged.durationS,
      timeoutMs,
      maxTimeoutMs,
      totalBudgetMs,
      idleTimeoutMs,
      qaTimeoutMs,
    });
    const {
      effectiveMaxTimeoutMs,
      effectiveIdleTimeoutMs,
      effectiveQaMaxTimeoutMs,
      effectiveQaIdleTimeoutMs,
      providerTotalBudgetMs,
      minContinueTimeoutMs,
    } = budgets;
    const qaTimeoutOverrides = {
      timeoutMs: effectiveQaMaxTimeoutMs,
      maxTimeoutMs: effectiveQaMaxTimeoutMs,
      idleTimeoutMs: effectiveQaIdleTimeoutMs,
    };
    const effectiveMaxContinuations = Math.max(0, Math.min(10, Number.isFinite(Number(maxContinuations)) ? Number(maxContinuations) : MAX_DIRECTOR_CONTINUATIONS));
    const effectiveMaxOuterCeilingContinuations = Math.max(
      0,
      Math.min(
        effectiveMaxContinuations,
        Number.isFinite(Number(maxOuterCeilingContinuations)) ? Number(maxOuterCeilingContinuations) : MAX_OUTER_CEILING_CONTINUATIONS,
      ),
    );
    const buildWarmOuterCeilingContinuePrompt = () => [
      'Your previous authoring turn hit its per-turn time limit while actively building this reel.',
      'All generated images, audio, and workspace files you already created are intact on disk — DO NOT regenerate existing assets or restart from scratch.',
      'Finish wiring and saving `index.html` (with `window.__panfluenceSeek(timeSec)`), `mix_manifest.json`, and `packaging.json` (`{"title","text","hashtags","cover_time_s"}`) cleanly now.',
    ].join('\n');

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
    let lastProgressMsg = resumeSessionId ? 'Picking up in the edit bay' : 'Forging your reel';
    let lastProgressEmitAt = nowFn();
    let lastStreamActivityAt = 0;
    const heartbeatIntervalMs = Number.isFinite(Number(progressHeartbeatMs)) && Number(progressHeartbeatMs) > 0
      ? Number(progressHeartbeatMs)
      : DIRECTOR_PROGRESS_HEARTBEAT_MS;

    const safeEmitProgress = (pct, msg) => {
      if (typeof onProgress !== 'function') return;
      try {
        Promise.resolve(onProgress(pct, msg)).catch(() => {});
      } catch {}
    };

    const markStreamActivity = () => {
      const now = nowFn();
      lastStreamActivityAt = now;
      if (typeof onProgress === 'function' && (now - lastProgressEmitAt) >= heartbeatIntervalMs) {
        lastProgressEmitAt = now;
        safeEmitProgress(lastProgressPct, lastProgressMsg);
      }
    };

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
        lastProgressMsg = next.msg;
        lastProgressEmitAt = nowFn();
        safeEmitProgress(next.pct, next.msg);
      } else if (lastStreamActivityAt > lastProgressEmitAt && (nowFn() - lastProgressEmitAt) >= heartbeatIntervalMs) {
        lastProgressEmitAt = nowFn();
        safeEmitProgress(lastProgressPct, lastProgressMsg);
      }
    };

    const pollIntervalMs = Number.isFinite(Number(progressPollMs)) && Number(progressPollMs) > 0
      ? Number(progressPollMs)
      : 15_000;
    pollTimer = typeof onProgress === 'function'
      ? setInterval(pollAuthoringProgress, pollIntervalMs)
      : null;
    pollTimer?.unref?.();

    const childEnv = {
      ...process.env,
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000',
      BASH_DEFAULT_TIMEOUT_MS: '1200000',
      BASH_MAX_TIMEOUT_MS: '1200000',
      ENABLE_PROMPT_CACHING_1H: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    };
    delete childEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    delete childEnv.PANFLUENCE_WORKER_TOKEN;

    const buildProcOpts = (input, extra = {}) => ({
      cwd: workDir,
      watchDir: workDir,
      env: childEnv,
      input,
      timeoutMs: effectiveMaxTimeoutMs,
      maxTimeoutMs: effectiveMaxTimeoutMs,
      idleTimeoutMs: effectiveIdleTimeoutMs,
      ...(mediaBridge ? { isExternalWaitActive: () => Boolean(mediaBridge?.isImageGenInflight?.()) } : {}),
      platform,
      ...(signal ? { signal } : {}),
      ...extra,
    });
    const captureProgressMarker = () => ({
      dirSnap: snapshotDirectorWorkDir(workDir),
      imgGenCompleted: Number(mediaBridge?.getCompletedImageGenCount?.() || 0),
    });
    const hasProgressSince = (before) => {
      if (!before) return false;
      const after = captureProgressMarker();
      return (
        after.dirSnap !== before.dirSnap
        || after.imgGenCompleted > before.imgGenCompleted
        || Boolean(mediaBridge?.isImageGenInflight?.())
      );
    };

    for (let idx = 0; idx < providers.length; idx += 1) {
      if (signal?.aborted) {
        throw abortErrorFromSignal(signal, 'Stage 3 authoring aborted');
      }
      const provider = providers[idx];
      const providerStartedAt = nowFn();
      activeSessionId = null;
      let rawOut = '';
      let providerBlockedKind = null;
      let providerOuterCeiling = false;
      let outerCeilingContinuationsUsed = 0;
      let nextContinueIsWarmOuterCeiling = false;

      const getRemainingProviderBudgetMs = () => Math.max(0, providerTotalBudgetMs - Math.max(0, nowFn() - providerStartedAt));
      const buildBoundedContinueTimeouts = () => {
        const remMs = getRemainingProviderBudgetMs();
        if (remMs < minContinueTimeoutMs) return null;
        const attemptMaxMs = Math.min(effectiveMaxTimeoutMs, remMs);
        return {
          timeoutMs: attemptMaxMs,
          maxTimeoutMs: attemptMaxMs,
          idleTimeoutMs: Math.min(effectiveIdleTimeoutMs, attemptMaxMs),
        };
      };

      const recordProviderError = (err, { sessionId = null, madeProgress = false, isQaPass = false } = {}) => {
        if (signal?.aborted) throw abortErrorFromSignal(signal, err?.message || 'Stage 3 authoring aborted');
        if (err?.isRemoteJobAbort || isResumableJobErrorFn(err)) throw err;
        const kind = classifyProviderFailure(err);
        if (trySalvageOnExit(provider, err, { sessionId, failureKind: kind })) {
          return { salvaged: true, kind, warmOuterCeilingContinue: false };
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
          return { salvaged: false, kind, warmOuterCeilingContinue: false };
        }
        let warmOuterCeilingContinue = false;
        if (err?.isOuterCeilingTimeout) {
          const sid = activeSessionId || sessionId;
          const remMs = getRemainingProviderBudgetMs();
          if (
            !isQaPass
            && sid
            && madeProgress
            && outerCeilingContinuationsUsed < effectiveMaxOuterCeilingContinuations
            && remMs >= minContinueTimeoutMs
          ) {
            outerCeilingContinuationsUsed += 1;
            nextContinueIsWarmOuterCeiling = true;
            warmOuterCeilingContinue = true;
            if (!activeSessionId) activeSessionId = sid;
            log(`${provider} Director hit per-attempt ceiling while actively making progress; preserving warm session ${sid} for continuation ${outerCeilingContinuationsUsed}/${effectiveMaxOuterCeilingContinuations} (${Math.round(remMs / 1000)}s budget remaining).`);
          } else {
            providerOuterCeiling = true;
          }
        }
        failures.push({ provider, kind: 'transient', message: err?.message || String(err) });
        log(`${provider} Director step issue: ${err?.message || String(err)}`);
        return { salvaged: false, kind: 'transient', warmOuterCeilingContinue };
      };

      if (provider === 'claude') {
        let activeClaudeModel = pinnedClaudeModel;
        let claudeModelFallbackUsed = false;
        const emitClaudeSessionId = (sid) => {
          if (sid && sid !== activeSessionId) {
            activeSessionId = sid;
            if (typeof onSessionId === 'function') {
              try { onSessionId({ provider: 'claude', session_id: sid }); } catch {}
            }
          }
        };

        const invokeClaudeAttempt = async ({ mode, sessionId, modelId, input, timeoutOverrides = null }) => {
          const parser = createClaudeStreamParser({
            onSessionId: emitClaudeSessionId,
            onActivity: markStreamActivity,
          });
          const args = [
            ...buildClaudeFlags(modelId),
            mode === 'resume' ? '--resume' : '--session-id',
            sessionId,
          ];
          const procOpts = buildProcOpts(input, {
            onOutput: (chunk, stream) => parser.push(chunk, stream),
            maxStdoutBytes: CLAUDE_STREAM_MAX_STDOUT_BYTES,
            maxStderrBytes: CLAUDE_STREAM_MAX_STDERR_BYTES,
            ...(timeoutOverrides || {}),
          });

          let res;
          try {
            res = await runProcessFn(hostInfo.claude_path, args, procOpts);
          } catch (err) {
            const preSummary = parser.getSummary();
            if (preSummary.receivedChunks === 0 && err?.stdout) {
              parser.push(err.stdout, 'stdout');
            }
            if (preSummary.receivedStderrChunks === 0 && err?.stderr) {
              parser.push(err.stderr, 'stderr');
            }
            parser.flush();
            const summary = parser.getSummary();
            if (summary.sessionId) emitClaudeSessionId(summary.sessionId);
            if (summary.hasStreamJson) {
              const fallbackAsstErr = (
                !summary.hasResultEvent
                && summary.lastAssistantErrorLine
                && !summary.errorText.includes(summary.lastAssistantErrorLine)
              ) ? summary.lastAssistantErrorLine : '';
              const structuredErr = [summary.errorText, fallbackAsstErr].filter(Boolean).join('\n').trim();
              const cleanStdoutDiag = [structuredErr, summary.nonJsonTail.trim()].filter(Boolean).join('\n').slice(0, 4096);
              // Always scrub raw stream-json NDJSON out of err.stdout so normal rate_limit_event("allowed")
              // or agent prose/tool_result text never falsely triggers ai_limit/ai_login/disk_full.
              try { err.stdout = cleanStdoutDiag; } catch {}
              // For non-zero process exits, rebuild err.message from clean structured diagnostics only
              // (preserving timeout / abort / pause error messages untouched).
              if (typeof err?.exitCode === 'number') {
                const binName = path.basename(hostInfo.claude_path || 'claude');
                const cleanStderr = String(err.stderr || summary.stderrTail || '').trim();
                const cleanMsgDetail = (structuredErr || cleanStderr || summary.nonJsonTail.trim()).slice(0, 600);
                try {
                  err.message = cleanMsgDetail
                    ? `${binName} exited ${err.exitCode}: ${cleanMsgDetail}`
                    : `${binName} exited ${err.exitCode} (stream-json)`;
                } catch {}
              }
            }
            try { err.claudeStreamSummary = summary; } catch {}
            throw err;
          }

          const postSummary = parser.getSummary();
          if (postSummary.receivedChunks === 0 && res?.stdout) {
            parser.push(res.stdout, 'stdout');
          }
          if (postSummary.receivedStderrChunks === 0 && res?.stderr) {
            parser.push(res.stderr, 'stderr');
          }
          parser.flush();
          const summary = parser.getSummary();
          if (summary.sessionId) emitClaudeSessionId(summary.sessionId);

          if (summary.resultIsError || (summary.rateLimitRejected && !isValidHtmlFile(htmlPath))) {
            const errDetail = (
              summary.errorText
              || summary.resultText
              || summary.stderrTail
              || `claude stream-json error (${summary.resultSubtype || 'unknown'})`
            ).trim();
            const streamErr = new Error(`claude stream-json error: ${errDetail.slice(0, 600)}`);
            streamErr.stdout = errDetail.slice(0, 4096);
            streamErr.stderr = String(res?.stderr || summary.stderrTail || '').slice(-2048);
            streamErr.claudeStreamSummary = summary;
            throw streamErr;
          }

          return {
            stdout: summary.hasStreamJson ? summary.resultText : (res?.stdout || ''),
            stderr: res?.stderr || '',
            streamSummary: summary,
          };
        };

        const runClaudeWithModelFallback = async ({ mode, sessionId, input, timeoutOverrides = null }) => {
          try {
            return await invokeClaudeAttempt({ mode, sessionId, modelId: activeClaudeModel, input, timeoutOverrides });
          } catch (err) {
            if (activeClaudeModel && !claudeModelFallbackUsed && isModelUnavailableError(err)) {
              const rejected = activeClaudeModel;
              claudeModelFallbackUsed = true;
              activeClaudeModel = null;
              log(`claude CLI rejected pinned model '${rejected}'; falling back once to CLI default model.`);
              let retrySid = sessionId;
              if (mode === 'fresh') {
                retrySid = randomUUID();
                emitClaudeSessionId(retrySid);
              }
              return await invokeClaudeAttempt({ mode, sessionId: retrySid, modelId: null, input, timeoutOverrides });
            }
            throw err;
          }
        };

        const canResume = Boolean(resumeSessionId && (!resumeProvider || resumeProvider === 'claude'));
        let ranInitial = false;
        if (canResume) {
          const beforeResume = captureProgressMarker();
          try {
            const res = await runClaudeWithModelFallback({ mode: 'resume', sessionId: resumeSessionId, input: resumePrompt });
            rawOut = res.stdout || '';
            activeSessionId = res.streamSummary?.sessionId || activeSessionId || resumeSessionId;
            ranInitial = true;
          } catch (err) {
            const outcome = recordProviderError(err, {
              sessionId: resumeSessionId,
              madeProgress: hasProgressSince(beforeResume),
            });
            if (outcome.salvaged || outcome.warmOuterCeilingContinue) {
              ranInitial = true;
              if (!outcome.salvaged) rawOut = '';
            } else if (!providerBlockedKind) {
              clearDraftOutputs();
              rawOut = '';
            }
          }
        }

        if (signal?.aborted) {
          throw abortErrorFromSignal(signal, 'Stage 3 authoring aborted');
        }
        if (!providerBlockedKind && !providerOuterCeiling && (!ranInitial || !tryExtractHtml(rawOut))) {
          if (!ranInitial) {
            const freshSessionId = randomUUID();
            emitClaudeSessionId(freshSessionId);
            const beforeFresh = captureProgressMarker();
            try {
              const res = await runClaudeWithModelFallback({ mode: 'fresh', sessionId: freshSessionId, input: prompt });
              rawOut = res.stdout || '';
              ranInitial = true;
            } catch (err) {
              const outcome = recordProviderError(err, {
                sessionId: activeSessionId,
                madeProgress: hasProgressSince(beforeFresh),
              });
              if (outcome.salvaged || outcome.warmOuterCeilingContinue) {
                ranInitial = true;
                if (!outcome.salvaged) rawOut = '';
              } else {
                rawOut = '';
              }
            }
          }
        }

        // Seamless Auto-Continue (up to maxContinuations passes) on the exact same Claude session.
        let contPass = 0;
        while (
          !signal?.aborted
          && !providerBlockedKind
          && !tryExtractHtml(rawOut)
          && activeSessionId
          && contPass < effectiveMaxContinuations
          && !providerOuterCeiling
        ) {
          const contTimeouts = buildBoundedContinueTimeouts();
          if (!contTimeouts) {
            providerOuterCeiling = true;
            log(`claude Director total provider budget exhausted before continuation pass ${contPass + 1}; stopping continuations.`);
            break;
          }
          contPass += 1;
          const isWarmCeiling = nextContinueIsWarmOuterCeiling;
          nextContinueIsWarmOuterCeiling = false;
          const contPrompt = isWarmCeiling ? buildWarmOuterCeilingContinuePrompt() : buildContinuePrompt();
          log(`claude Director ${isWarmCeiling ? 'hit per-attempt ceiling with active progress' : 'exited without a finalized index.html'}; auto-continuing session ${activeSessionId} (pass ${contPass}/${effectiveMaxContinuations})...`);
          const beforeCont = captureProgressMarker();
          try {
            const res = await runClaudeWithModelFallback({
              mode: 'resume',
              sessionId: activeSessionId,
              input: contPrompt,
              timeoutOverrides: contTimeouts,
            });
            rawOut = res.stdout || '';
          } catch (err) {
            const outcome = recordProviderError(err, {
              sessionId: activeSessionId,
              madeProgress: hasProgressSince(beforeCont),
            });
            if (outcome.salvaged) break;
            rawOut = '';
            if (providerBlockedKind) break;
          }
        }

        // Pre-Render Verification Gate (Item 10): dedicated QA-fix budget so prior HTML continuations never starve QA checks.
        let claudeQaPass = 0;
        const maxQaPasses = effectiveMaxContinuations > 0 ? Math.min(2, effectiveMaxContinuations) : 0;
        while (
          !signal?.aborted
          && !providerBlockedKind
          && tryExtractHtml(rawOut)
          && isValidHtmlFile(htmlPath)
          && activeSessionId
          && claudeQaPass < maxQaPasses
          && !providerOuterCeiling
        ) {
          const qaFailures = inspectPreRenderQaFailures(workDir, { pkgPath, htmlPath });
          if (qaFailures.length === 0) break;
          claudeQaPass += 1;
          log(`claude Director pre-render verification found ${qaFailures.length} issue(s); auto-continuing session ${activeSessionId} (QA pass ${claudeQaPass}/${maxQaPasses}): ${qaFailures.join(' ; ')}`);
          try {
            const res = await runClaudeWithModelFallback({ mode: 'resume', sessionId: activeSessionId, input: buildQaFixPrompt(qaFailures), timeoutOverrides: qaTimeoutOverrides });
            rawOut = res.stdout || '';
          } catch (err) {
            const outcome = recordProviderError(err, { sessionId: activeSessionId, isQaPass: true });
            if (outcome.salvaged) break;
            rawOut = '';
            if (providerBlockedKind) break;
          }
        }
      } else if (provider === 'codex') {
        let activeCodexModel = pinnedCodexModel;
        let codexModelFallbackUsed = false;
        const canResume = Boolean(resumeSessionId && resumeProvider === 'codex');
        let codexTail = '';
        const captureCodexSession = (chunk) => {
          if (chunk) markStreamActivity();
          codexTail = (codexTail + String(chunk || '')).slice(-4096);
          const sid = extractSessionId(codexTail);
          if (sid && sid !== activeSessionId) {
            activeSessionId = sid;
            if (typeof onSessionId === 'function') {
              try { onSessionId({ provider: 'codex', session_id: sid }); } catch {}
            }
          }
        };
        const runCodexWithModelFallback = async ({ resumeId = null, input, timeoutOverrides = null }) => {
          try {
            const res = await runProcessFn(
              hostInfo.codex_path,
              buildCodexFlags({ resumeId, modelId: activeCodexModel }),
              buildProcOpts(input, { onOutput: captureCodexSession, ...(timeoutOverrides || {}) }),
            );
            captureCodexSession(`${res.stdout || ''}\n${res.stderr || ''}`);
            return res;
          } catch (err) {
            if (activeCodexModel && !codexModelFallbackUsed && isModelUnavailableError(err)) {
              const rejected = activeCodexModel;
              codexModelFallbackUsed = true;
              activeCodexModel = null;
              log(`codex CLI rejected pinned model '${rejected}'; falling back once to CLI default model.`);
              const res = await runProcessFn(
                hostInfo.codex_path,
                buildCodexFlags({ resumeId, modelId: null }),
                buildProcOpts(input, { onOutput: captureCodexSession, ...(timeoutOverrides || {}) }),
              );
              captureCodexSession(`${res.stdout || ''}\n${res.stderr || ''}`);
              return res;
            }
            throw err;
          }
        };

        let ranInitial = false;
        if (canResume) {
          const beforeResume = captureProgressMarker();
          try {
            const res = await runCodexWithModelFallback({ resumeId: resumeSessionId, input: resumePrompt });
            rawOut = res.stdout || '';
            activeSessionId = activeSessionId || resumeSessionId;
            ranInitial = true;
          } catch (err) {
            const outcome = recordProviderError(err, {
              sessionId: resumeSessionId,
              madeProgress: hasProgressSince(beforeResume),
            });
            if (outcome.salvaged || outcome.warmOuterCeilingContinue) {
              ranInitial = true;
              if (!outcome.salvaged) rawOut = '';
            } else if (!providerBlockedKind) {
              clearDraftOutputs();
              rawOut = '';
            }
          }
        }

        if (signal?.aborted) {
          throw abortErrorFromSignal(signal, 'Stage 3 authoring aborted');
        }
        if (!providerBlockedKind && !providerOuterCeiling && (!ranInitial || !tryExtractHtml(rawOut))) {
          if (!ranInitial) {
            codexTail = '';
            activeSessionId = null;
            const beforeFresh = captureProgressMarker();
            try {
              const res = await runCodexWithModelFallback({ resumeId: null, input: prompt });
              rawOut = res.stdout || '';
              ranInitial = true;
            } catch (err) {
              const outcome = recordProviderError(err, {
                sessionId: activeSessionId,
                madeProgress: hasProgressSince(beforeFresh),
              });
              if (outcome.salvaged || outcome.warmOuterCeilingContinue) {
                ranInitial = true;
                if (!outcome.salvaged) rawOut = '';
              } else {
                rawOut = '';
              }
            }
          }
        }

        // Seamless Auto-Continue (up to maxContinuations passes) on the exact same Codex session.
        let contPass = 0;
        while (
          !signal?.aborted
          && !providerBlockedKind
          && !tryExtractHtml(rawOut)
          && activeSessionId
          && contPass < effectiveMaxContinuations
          && !providerOuterCeiling
        ) {
          const contTimeouts = buildBoundedContinueTimeouts();
          if (!contTimeouts) {
            providerOuterCeiling = true;
            log(`codex Director total provider budget exhausted before continuation pass ${contPass + 1}; stopping continuations.`);
            break;
          }
          contPass += 1;
          const isWarmCeiling = nextContinueIsWarmOuterCeiling;
          nextContinueIsWarmOuterCeiling = false;
          const contPrompt = isWarmCeiling ? buildWarmOuterCeilingContinuePrompt() : buildContinuePrompt();
          log(`codex Director ${isWarmCeiling ? 'hit per-attempt ceiling with active progress' : 'exited without a finalized index.html'}; auto-continuing session ${activeSessionId} (pass ${contPass}/${effectiveMaxContinuations})...`);
          const beforeCont = captureProgressMarker();
          try {
            const res = await runCodexWithModelFallback({
              resumeId: activeSessionId,
              input: contPrompt,
              timeoutOverrides: contTimeouts,
            });
            rawOut = res.stdout || '';
          } catch (err) {
            const outcome = recordProviderError(err, {
              sessionId: activeSessionId,
              madeProgress: hasProgressSince(beforeCont),
            });
            if (outcome.salvaged) break;
            rawOut = '';
            if (providerBlockedKind) break;
          }
        }

        // Pre-Render Verification Gate (Item 10): dedicated QA-fix budget so prior HTML continuations never starve QA checks.
        let codexQaPass = 0;
        const maxQaPasses = effectiveMaxContinuations > 0 ? Math.min(2, effectiveMaxContinuations) : 0;
        while (
          !signal?.aborted
          && !providerBlockedKind
          && tryExtractHtml(rawOut)
          && isValidHtmlFile(htmlPath)
          && activeSessionId
          && codexQaPass < maxQaPasses
          && !providerOuterCeiling
        ) {
          const qaFailures = inspectPreRenderQaFailures(workDir, { pkgPath, htmlPath });
          if (qaFailures.length === 0) break;
          codexQaPass += 1;
          log(`codex Director pre-render verification found ${qaFailures.length} issue(s); auto-continuing session ${activeSessionId} (QA pass ${codexQaPass}/${maxQaPasses}): ${qaFailures.join(' ; ')}`);
          try {
            const res = await runCodexWithModelFallback({ resumeId: activeSessionId, input: buildQaFixPrompt(qaFailures), timeoutOverrides: qaTimeoutOverrides });
            rawOut = res.stdout || '';
          } catch (err) {
            const outcome = recordProviderError(err, { sessionId: activeSessionId, isQaPass: true });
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
    await closeMediaBridge();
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
  assertNoStyleRefLeak(rawHtml);
  const { html: cleanHtml, packaging: embeddedPkg } = extractAndStripPackagingFn(rawHtml);
  if (cleanHtml !== rawHtml) {
    atomicWriteFile(htmlPath, cleanHtml);
  }
  const diskPkg = readJsonSafe(pkgPath);
  const packaging = buildSanitizedPackagingFn(diskPkg || embeddedPkg, brief);
  atomicWriteFile(pkgPath, JSON.stringify(packaging, null, 2) + '\n');

  const diskMix = readJsonSafe(mixPath);
  const mixManifest = sanitizeMixManifest(diskMix, workDir, staged.stagedAssets, staged.durationS, { inputsDir, blockedPaths: staged.blockedStyleRefPaths });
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
