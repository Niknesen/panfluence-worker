// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { isPathInsideRoot } from './platform.mjs';

export const STYLE_REF_DIR_NAME = '_style_ref';

const STYLE_REF_LEAK_RE = /(?:^|[^a-z0-9_-])(?:_style_ref|template_preview|reference_contact|template_poster|reference\.mp4)(?:[^a-z0-9_-]|$)/i;

const THREE_CORE_FILES = new Set([
  'three.module.js',
  'three.core.js',
  'three.module.min.js',
  'three.core.min.js',
  'three.webgpu.js',
  'three.tsl.js',
]);

/**
 * Deterministic pre-render static gate: reject any HTML that references template style-reference files
 * (_style_ref, template_preview, reference_contact, template_poster) so original template footage
 * can NEVER leak into a customer's rendered reel. Strips HTML comments so benign comments do not
 * false-positive while catching all attributes, CSS url(), JS strings, and percent-encoded paths.
 */
export function findStyleRefLeak(html) {
  const raw = String(html || '').replace(/<!--[\s\S]*?-->/g, ' ');
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw.replace(/%(?![0-9a-fA-F]{2})/g, '%25'));
  } catch {
    decoded = raw;
  }
  for (const text of [raw, decoded]) {
    const m = text.match(STYLE_REF_LEAK_RE);
    if (m) {
      return m[0].trim();
    }
  }
  return null;
}

export function assertNoStyleRefLeak(html) {
  const hit = findStyleRefLeak(html);
  if (hit) {
    const err = new Error(
      `Style reference leak blocked: index.html referenced '${hit}'. Template reference files in _style_ref/ are read-only visual guides and must NEVER be embedded in the output reel.`,
    );
    err.code = 'STYLE_REF_LEAK';
    err.isStyleRefLeak = true;
    throw err;
  }
}

/**
 * Returns true if an HTTP request path or resolved real filesystem path attempts to access
 * read-only template style references (_style_ref/ or known template reference source files).
 */
export function isStyleRefBlockedRequest(relPath, realPath = null, blockedRealPaths = [], platform = process.platform) {
  const normRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const segs = normRel.split('/').filter(Boolean);
  if (segs.some((s) => s.toLowerCase() === STYLE_REF_DIR_NAME)) {
    return true;
  }
  const base = (segs[segs.length - 1] || '').toLowerCase();
  if (/^(?:template_preview|reference_contact|template_poster)(?:\.[a-z0-9]+)?$/i.test(base) || base === 'reference.mp4') {
    return true;
  }
  if (realPath && Array.isArray(blockedRealPaths) && blockedRealPaths.length > 0) {
    for (const blocked of blockedRealPaths) {
      if (blocked && isPathInsideRoot(realPath, blocked, platform)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns true if a normalized relative path targets the reserved `vendor/three` namespace
 * (case-insensitive, collapsing slashes and `.` segments) so workspace decoys can NEVER leak.
 */
export function isReservedVendorThreePath(urlOrRelPath) {
  const clean = String(urlOrRelPath || '').replace(/\\/g, '/');
  if (clean.includes('\0')) return false;
  const norm = path.posix.normalize('/' + clean.replace(/^\/+/, '')).toLowerCase();
  return norm === '/vendor/three' || norm.startsWith('/vendor/three/');
}

/**
 * Resolve offline Three.js r170 assets served under reserved namespace `/vendor/three/...`:
 *   /vendor/three/three.module.js (+ three.core.js, *.min.js) -> <threeVendorDir>/build/<file> (or <threeVendorDir>/<file>)
 *   /vendor/three/addons/<subpath>.js|.mjs                    -> <threeVendorDir>/examples/jsm/<subpath> (or <threeVendorDir>/addons/<subpath>)
 * Strictly blocks traversal, normalized/case-variant decoy fallthrough, non-JS extensions, and symlinks escaping threeVendorDir.
 */
export function resolveVendorThreeRequest(urlPath, threeVendorDir, platform = process.platform) {
  const raw = String(urlPath || '');
  if (raw.includes('\0') || raw.includes('\\')) {
    if (isReservedVendorThreePath(raw)) return { handled: true, status: 403 };
    return { handled: false };
  }
  // Check raw segments BEFORE normalize so `/vendor/three/../../etc/passwd` is intercepted as 403 rather than falling through
  const rawParts = raw.replace(/^\/+/, '').split('/');
  const hasVendorPrefixRaw = rawParts.length >= 2
    && rawParts[0].toLowerCase() === 'vendor'
    && rawParts[1].toLowerCase() === 'three';
  const norm = path.posix.normalize('/' + raw.replace(/^\/+/, ''));
  const normLow = norm.toLowerCase();
  const isReserved = hasVendorPrefixRaw || normLow === '/vendor/three' || normLow.startsWith('/vendor/three/');
  if (!isReserved) {
    return { handled: false };
  }
  if (rawParts.some((s) => s === '..')) {
    return { handled: true, status: 403 };
  }
  if (!threeVendorDir || !existsSync(threeVendorDir)) {
    return { handled: true, status: 404 };
  }
  if (raw.endsWith('/') || normLow === '/vendor/three' || normLow === '/vendor/three/') {
    return { handled: true, status: 404 };
  }
  // Reject non-exact casing or unnormalized prefix tricks (e.g. //vendor/three, /./vendor/three, /VENDOR/three)
  if (!raw.startsWith('/vendor/three/') || raw.startsWith('//') || raw.includes('/./')) {
    return { handled: true, status: 404 };
  }
  const rel = raw.slice('/vendor/three/'.length);
  const parts = rel.split('/');
  if (!rel || parts.some((s) => !s || s === '.' || s === '..')) {
    return { handled: true, status: 403 };
  }
  const ext = path.extname(parts[parts.length - 1]).toLowerCase();
  const isAddonPath = parts[0] === 'addons' && parts.length >= 2;
  const allowedExts = isAddonPath ? new Set(['.js', '.mjs', '.wasm', '.json']) : new Set(['.js', '.mjs']);
  if (!allowedExts.has(ext)) {
    return { handled: true, status: 404 };
  }

  let vendorReal;
  try {
    vendorReal = realpathSync(threeVendorDir);
  } catch {
    return { handled: true, status: 404 };
  }

  const candidates = [];
  if (parts.length === 1 && THREE_CORE_FILES.has(rel)) {
    candidates.push(path.join(vendorReal, 'build', rel));
    candidates.push(path.join(vendorReal, rel));
  } else if (parts[0] === 'addons' && parts.length >= 2) {
    const sub = parts.slice(1);
    candidates.push(path.join(vendorReal, 'examples', 'jsm', ...sub));
    candidates.push(path.join(vendorReal, 'addons', ...sub));
  } else {
    return { handled: true, status: 404 };
  }

  for (const cand of candidates) {
    if (!isPathInsideRoot(cand, vendorReal, platform)) continue;
    if (!existsSync(cand)) continue;
    try {
      const real = realpathSync(cand);
      if (!isPathInsideRoot(real, vendorReal, platform)) {
        return { handled: true, status: 403 };
      }
      const st = statSync(real);
      if (!st.isFile()) continue;
      return {
        handled: true,
        status: 200,
        filePath: real,
        contentType: ext === '.wasm'
          ? 'application/wasm'
          : (ext === '.json' ? 'application/json; charset=utf-8' : 'application/javascript; charset=utf-8'),
      };
    } catch {
      continue;
    }
  }
  return { handled: true, status: 404 };
}

/**
 * Ephemeral loopback-only (127.0.0.1:0) media bridge active ONLY during Stage 3 authoring.
 * Keeps the real pflw_ worker token strictly in parent Node memory (NEVER written to workDir or subprocess env).
 */
export async function startDirectorMediaBridge({ client = null, jobId = null, leaseToken = null } = {}) {
  const token = randomBytes(24).toString('hex');

  const readJsonBody = (req, maxBytes = 65_536) => new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const txt = Buffer.concat(chunks).toString('utf8');
        resolve(txt ? JSON.parse(txt) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    try {
      const hdr = String(req.headers['x-panfluence-bridge-token'] || '');
      if (hdr !== token) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized bridge request' }));
        return;
      }
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && parsed.pathname === '/media/search') {
        if (!client || typeof client.searchMedia !== 'function') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Media search proxy unavailable' }));
          return;
        }
        const kind = parsed.searchParams.get('kind') || 'image';
        const q = parsed.searchParams.get('q') || '';
        const limit = Number(parsed.searchParams.get('limit') || 8) || 8;
        const data = await client.searchMedia({ kind, query: q, limit });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(data));
        return;
      }
      if (req.method === 'GET' && parsed.pathname === '/library/search') {
        if (!client || typeof client.searchLibrary !== 'function' || !jobId || !leaseToken) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Workspace library search unavailable' }));
          return;
        }
        const q = parsed.searchParams.get('q') || '';
        const kind = parsed.searchParams.get('kind') || 'all';
        const limit = Number(parsed.searchParams.get('limit') || 12) || 12;
        const data = await client.searchLibrary(jobId, leaseToken, { query: q, kind, limit });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(data));
        return;
      }
      if (req.method === 'GET' && parsed.pathname.startsWith('/library/')) {
        const assetId = decodeURIComponent(parsed.pathname.slice('/library/'.length));
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(assetId)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid library asset_id' }));
          return;
        }
        if (!client || typeof client.fetchLibraryAssetBytes !== 'function' || !jobId || !leaseToken) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Workspace library download unavailable' }));
          return;
        }
        const { buffer, contentType } = await client.fetchLibraryAssetBytes(jobId, leaseToken, assetId);
        res.writeHead(200, {
          'Content-Type': contentType || 'application/octet-stream',
          'Content-Length': String(buffer.length),
          'Cache-Control': 'no-store',
        });
        res.end(buffer);
        return;
      }
      if (req.method === 'GET' && parsed.pathname === '/media/music/search') {
        if (!client || typeof client.searchMusic !== 'function') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Music search proxy unavailable' }));
          return;
        }
        const q = parsed.searchParams.get('q') || '';
        const energy = parsed.searchParams.get('energy') || '';
        const instrumental = parsed.searchParams.get('instrumental') === '1' || parsed.searchParams.get('instrumental') === 'true';
        const limit = Number(parsed.searchParams.get('limit') || 16) || 16;
        const data = await client.searchMusic({ query: q, energy, instrumental, limit });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(data));
        return;
      }
      if (req.method === 'GET' && parsed.pathname.startsWith('/media/music/')) {
        const itemId = parsed.pathname.slice('/media/music/'.length);
        if (!/^[0-9a-f]{16}$/i.test(itemId)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid music id' }));
          return;
        }
        if (!client || typeof client.fetchMusicBytes !== 'function') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Music proxy unavailable' }));
          return;
        }
        const { buffer, contentType } = await client.fetchMusicBytes(itemId.toLowerCase());
        res.writeHead(200, {
          'Content-Type': contentType || 'audio/mpeg',
          'Content-Length': String(buffer.length),
          'Cache-Control': 'no-store',
        });
        res.end(buffer);
        return;
      }
      if (req.method === 'GET' && parsed.pathname.startsWith('/media/sfx/')) {
        const itemId = parsed.pathname.slice('/media/sfx/'.length);
        if (!/^[0-9a-f]{16}$/i.test(itemId)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid SFX id' }));
          return;
        }
        if (!client || typeof client.fetchSfxBytes !== 'function') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'SFX proxy unavailable' }));
          return;
        }
        const { buffer, contentType } = await client.fetchSfxBytes(itemId.toLowerCase());
        res.writeHead(200, {
          'Content-Type': contentType || 'audio/wav',
          'Content-Length': String(buffer.length),
          'Cache-Control': 'no-store',
        });
        res.end(buffer);
        return;
      }
      if (req.method === 'POST' && parsed.pathname === '/media/generate-image') {
        if (!client || typeof client.generateImage !== 'function' || !jobId || !leaseToken) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Image generator proxy unavailable' }));
          return;
        }
        const body = await readJsonBody(req);
        const pngBuf = await client.generateImage({
          jobId,
          leaseToken,
          prompt: String(body.prompt || ''),
          aspect: body.aspect || '9:16',
          size: body.size || 'fast',
          steps: Number(body.steps || 8),
          seed: body.seed !== undefined && body.seed !== null ? Number(body.seed) : null,
          matte: Boolean(body.matte),
        });
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': String(pngBuf.length),
          'Cache-Control': 'no-store',
        });
        res.end(pngBuf);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    } catch (err) {
      const status = Number(err?.status) >= 400 && Number(err?.status) < 600 ? Number(err.status) : 502;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message || 'Bridge error').slice(0, 300) }));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    token,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * Shared JS snippet injected into generated CLI helpers for cross-platform Windows .cmd/.bat spawnSync
 * and airtight workDir path confinement (parent symlink walk + dangling symlink rejection + PROTECTED_TOP).
 */
const SHARED_HELPER_SNIPPET = `
const PROTECTED_TOP = new Set([
  '_style_ref', 'preview.mjs', 'fetch_media.mjs', 'cutout.mjs',
  'generate_image.mjs', 'render_blender.mjs', 'brief.json', 'template_spec.json', 'words.json',
]);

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
    if (ch === '"') { out += '\\\\'.repeat(bs * 2) + '"\\\\^""'; bs = 0; continue; }
    if (ch === '%') { out += '\\\\'.repeat(bs * 2) + '"^%"'; bs = 0; continue; }
    if (bs > 0) { out += '\\\\'.repeat(bs); bs = 0; }
    out += ch;
  }
  if (bs > 0) out += '\\\\'.repeat(bs * 2);
  return out + '"';
}

function runBinSync(bin, args, opts = {}) {
  const baseOpts = { encoding: 'utf8', windowsHide: true, ...opts };
  if (IS_WIN && /\\.(cmd|bat)$/i.test(String(bin || ''))) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const cmdLine = [bin, ...args].map(quoteWinArg).join(' ');
    return spawnSync(comspec, ['/d', '/s', '/c', \`"\${cmdLine}"\`], {
      ...baseOpts,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(bin, args, baseOpts);
}

function safeConfinedOutPath(relInput, { requireExt = null } = {}) {
  const raw = String(relInput || '').trim();
  if (!raw) throw new Error('Missing --out path');
  if (/[\\x00-\\x1f]/.test(raw) || raw.includes(':') || raw.startsWith('/') || raw.startsWith('\\\\')) {
    throw new Error(\`Unsafe output path refused: \${raw}\`);
  }
  const parts = raw.replace(/\\\\/g, '/').split('/');
  if (parts.some((s) => !s || s === '.' || s === '..')) {
    throw new Error(\`Path traversal refused: \${raw}\`);
  }
  if (PROTECTED_TOP.has(parts[0].toLowerCase()) || parts.some((s) => s.toLowerCase() === '_style_ref')) {
    throw new Error(\`Writing into protected path '\${parts[0]}' is refused\`);
  }
  if (requireExt && !raw.toLowerCase().endsWith(requireExt)) {
    throw new Error(\`--out must end with \${requireExt}\`);
  }
  const full = path.resolve(WORK_REAL, ...parts);
  if (!isInsideRoot(full, WORK_REAL)) {
    throw new Error(\`Output path escapes job directory: \${raw}\`);
  }
  // Walk every existing parent segment to reject symlinked directories escaping WORK_REAL (including dangling)
  let cur = WORK_REAL;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = path.join(cur, parts[i]);
    let st = null;
    try { st = lstatSync(cur); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
    if (st) {
      if (st.isSymbolicLink()) throw new Error(\`Symlinked parent directory refused: \${raw}\`);
      const r = realpathSync(cur);
      if (!isInsideRoot(r, WORK_REAL)) throw new Error(\`Symlink escape refused: \${raw}\`);
    }
  }
  // Direct lstatSync catches BOTH live and dangling symlinks (existsSync misses dangling symlinks!)
  try {
    const lst = lstatSync(full);
    if (lst.isSymbolicLink()) throw new Error(\`Refusing to overwrite symlink: \${raw}\`);
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;
  }
  return { full, rel: parts.join('/') };
}
`;

/**
 * Generates `workDir/fetch_media.mjs`:
 * Sandbox-confined real stock/archival video, image & SFX search + DNS-pinned HTTPS download + normalization helper.
 */
export function buildFetchMediaHelperScript({
  bridgeUrl = '',
  bridgeToken = '',
  ffmpegPath = 'ffmpeg',
  ffprobePath = '',
} = {}) {
  const bridgeUrlJson = JSON.stringify(String(bridgeUrl || ''));
  const bridgeTokenJson = JSON.stringify(String(bridgeToken || ''));
  const ffmpegJson = JSON.stringify(String(ffmpegPath || 'ffmpeg'));
  const ffprobeJson = JSON.stringify(String(ffprobePath || ''));

  return `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import dns from 'node:dns/promises';
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';

const WORK_REAL = realpathSync(process.cwd());
const BRIDGE_URL = ${bridgeUrlJson};
const BRIDGE_TOKEN = ${bridgeTokenJson};
const FFMPEG_PATH = ${ffmpegJson};
const FFPROBE_PATH = ${ffprobeJson} || (/ffmpeg(\\.exe)?$/i.test(FFMPEG_PATH) ? FFMPEG_PATH.replace(/ffmpeg(\\.exe)?$/i, 'ffprobe$1') : 'ffprobe');
const IS_WIN = process.platform === 'win32';
const UA = 'PanfluenceWorkerMedia/1.0 (+https://panfluence.com)';
${SHARED_HELPER_SNIPPET}

function isPrivateIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (v === 6) {
    const low = ip.toLowerCase().split('%')[0];
    if (low.startsWith('::ffff:')) {
      const mapped = low.slice(7);
      if (net.isIP(mapped) === 4) return isPrivateIp(mapped);
      return true;
    }
    // Expand first two 16-bit groups strictly; allow ONLY Global Unicast 2000::/3 excluding 2001:db8::/32 (doc), 2001:0::/32 (Teredo), 2002::/16 (6to4)
    const parts = low.split(':');
    if (!parts[0]) return true; // rejects ::, ::1, ::/96 IPv4-compatible
    const g0 = parseInt(parts[0], 16);
    const g1 = parts[1] ? parseInt(parts[1], 16) : 0;
    if (!Number.isFinite(g0) || g0 < 0x2000 || g0 > 0x3fff) return true;
    if (g0 === 0x2002) return true; // 6to4
    if (g0 === 0x2001 && (g1 === 0x0db8 || g1 === 0x0000)) return true; // documentation & Teredo
    return false;
  }
  return true;
}

async function resolvePinnedPublicHttps(rawUrl) {
  const parsed = new URL(String(rawUrl || ''));
  if (parsed.protocol !== 'https:') {
    throw new Error(\`Only https:// external URLs are permitted (got \${parsed.protocol})\`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are refused');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error(\`Non-443 HTTPS port refused: \${parsed.port}\`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(\`Local/internal host refused: \${host}\`);
  }
  const rawIp = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const ipVer = net.isIP(rawIp);
  if (ipVer) {
    if (isPrivateIp(rawIp)) throw new Error(\`Private IP refused: \${rawIp}\`);
    return { parsed, host: rawIp, ip: rawIp, family: ipVer };
  }
  const addrs = await dns.lookup(host, { all: true });
  if (!addrs || addrs.length === 0) throw new Error(\`DNS resolution failed for \${host}\`);
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      throw new Error(\`Host \${host} resolves to non-public IP \${a.address}\`);
    }
  }
  const picked = addrs.find((a) => a.family === 4 || net.isIP(a.address) === 4) || addrs[0];
  return { parsed, host, ip: picked.address, family: picked.family || net.isIP(picked.address) || 4 };
}

function pinnedHttpsGetOnce({ parsed, host, ip, family }, { maxBytes, timeoutMs, headers }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    const req = https.request({
      protocol: 'https:',
      hostname: host,
      port: 443,
      path: \`\${parsed.pathname || '/'}\${parsed.search || ''}\`,
      method: 'GET',
      ...(net.isIP(host) ? {} : { servername: host }),
      lookup: (_h, opts, cb) => (opts && opts.all
        ? cb(null, [{ address: ip, family }])
        : cb(null, ip, family)),
      headers: {
        Host: parsed.host,
        'User-Agent': UA,
        'Accept-Encoding': 'identity',
        ...headers,
      },
      timeout: timeoutMs,
    }, (res) => {
      const status = Number(res.statusCode || 0);
      const location = res.headers.location ? String(res.headers.location) : '';
      const contentType = String(res.headers['content-type'] || '');
      if (status >= 300 && status < 400) {
        res.resume();
        done(null, { status, location, contentType, buffer: Buffer.alloc(0) });
        return;
      }
      const cl = Number(res.headers['content-length'] || 0);
      if (cl > maxBytes) {
        res.destroy();
        done(new Error(\`Remote file too large (\${cl} > \${maxBytes} bytes)\`));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          done(new Error(\`Downloaded bytes exceeded cap (\${maxBytes})\`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => done(null, { status, location, contentType, buffer: Buffer.concat(chunks) }));
      res.on('error', (err) => done(err));
    });
    req.on('timeout', () => {
      req.destroy();
      done(new Error(\`Request timed out after \${timeoutMs}ms\`));
    });
    req.on('error', (err) => done(err));
    req.end();
  });
}

async function fetchPublicBytes(rawUrl, { maxBytes = 25 * 1024 * 1024, timeoutMs = 45_000, headers = {} } = {}) {
  let cur = String(rawUrl || '');
  for (let hop = 0; hop <= 5; hop += 1) {
    const pinned = await resolvePinnedPublicHttps(cur);
    const res = await pinnedHttpsGetOnce(pinned, { maxBytes, timeoutMs, headers });
    if (res.status >= 300 && res.status < 400) {
      if (!res.location) throw new Error(\`Redirect \${res.status} without Location\`);
      cur = new URL(res.location, cur).href;
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(\`HTTP \${res.status} fetching \${cur}\`);
    }
    return {
      buffer: res.buffer,
      contentType: res.contentType,
      finalUrl: cur,
    };
  }
  throw new Error('Too many redirects');
}

async function fetchBridge(relPath) {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) return null;
  const res = await fetch(\`\${BRIDGE_URL}\${relPath}\`, {
    method: 'GET',
    headers: { 'X-Panfluence-Bridge-Token': BRIDGE_TOKEN },
    signal: AbortSignal.timeout(25_000),
  });
  return res;
}

async function fallbackSearchWikimedia(kind, query, limit) {
  const searchQ = kind === 'video' ? \`\${query} filetype:video\` : \`\${query} filetype:bitmap\`;
  const params = new URLSearchParams({
    action: 'query', format: 'json', generator: 'search', gsrnamespace: '6',
    gsrsearch: searchQ, gsrlimit: String(Math.min(20, Math.max(limit * 3, 12))),
    prop: 'imageinfo', iiprop: 'url|size|mime|extmetadata', iiurlwidth: '640',
  });
  try {
    const { buffer } = await fetchPublicBytes(\`https://commons.wikimedia.org/w/api.php?\${params}\`, {
      maxBytes: 4 * 1024 * 1024, timeoutMs: 15_000, headers: { Accept: 'application/json' },
    });
    const doc = JSON.parse(buffer.toString('utf8'));
    const pages = doc?.query?.pages || {};
    const out = [];
    for (const pg of Object.values(pages)) {
      const info = pg?.imageinfo?.[0];
      if (!info?.url || !info.url.startsWith('https://upload.wikimedia.org/')) continue;
      const lic = String(info?.extmetadata?.LicenseShortName?.value || '');
      if (/(?:^|[^a-z])(nc|nd|non-?commercial|copyrighted)/i.test(lic)) continue;
      if (!/(public domain|cc0|cc-by|cc by|pdm|pd-)/i.test(lic)) continue;
      const mime = String(info.mime || '').toLowerCase();
      if (kind === 'video' && !mime.startsWith('video/')) continue;
      if (kind === 'image' && (!mime.startsWith('image/') || /svg|gif/.test(mime) || Number(info.width || 0) < 640)) continue;
      out.push({
        id: \`wm_\${pg.pageid}\`,
        source: 'wikimedia_direct',
        kind,
        title: String(pg.title || '').replace(/^File:/, '').replace(/\\.[^.]+$/, '').replace(/_/g, ' ').slice(0, 140),
        width: Number(info.width || 0) || null,
        height: Number(info.height || 0) || null,
        duration_s: Number(info.duration || 0) || null,
        license: lic.toLowerCase(),
        url: info.url,
        thumb_url: info.thumburl || (kind === 'image' ? info.url : null),
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function fallbackSearchOpenverse(kind, query, limit) {
  const endpoint = kind === 'sfx' ? 'https://api.openverse.org/v1/audio/' : 'https://api.openverse.org/v1/images/';
  const params = new URLSearchParams({
    q: query, mature: 'false', license: 'cc0,pdm,by,by-sa', page_size: '20',
    ...(kind === 'image' ? { category: 'photograph' } : {}),
  });
  try {
    const { buffer } = await fetchPublicBytes(\`\${endpoint}?\${params}\`, {
      maxBytes: 4 * 1024 * 1024, timeoutMs: 15_000, headers: { Accept: 'application/json' },
    });
    const doc = JSON.parse(buffer.toString('utf8'));
    const out = [];
    for (const row of (doc?.results || [])) {
      if (!row?.url || !String(row.url).startsWith('https://')) continue;
      if (kind === 'image' && (Number(row.width || 0) < 640 || /svg|gif/i.test(String(row.filetype || row.url)))) continue;
      out.push({
        id: \`ov_\${row.id}\`,
        source: kind === 'sfx' ? 'openverse_audio_direct' : 'openverse_direct',
        kind,
        title: String(row.title || query).slice(0, 140),
        width: Number(row.width || 0) || null,
        height: Number(row.height || 0) || null,
        duration_s: kind === 'sfx' && row.duration ? Math.round((Number(row.duration) / 1000) * 100) / 100 : null,
        license: String(row.license || 'cc0').toLowerCase(),
        url: row.url,
        thumb_url: row.thumbnail || (kind === 'image' ? row.url : null),
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function searchAll(kind, query, limit) {
  let results = [];
  if (BRIDGE_URL && BRIDGE_TOKEN) {
    try {
      const qs = new URLSearchParams({ kind, q: query, limit: String(limit) });
      const res = await fetchBridge(\`/media/search?\${qs}\`);
      if (res && res.ok) {
        const doc = await res.json();
        if (Array.isArray(doc?.results)) results = doc.results;
      }
    } catch {}
  }
  if (results.length === 0) {
    if (kind === 'image') {
      const [ov, wm] = await Promise.all([
        fallbackSearchOpenverse('image', query, limit),
        fallbackSearchWikimedia('image', query, limit),
      ]);
      results = [...ov, ...wm].slice(0, limit);
    } else if (kind === 'video') {
      results = await fallbackSearchWikimedia('video', query, limit);
    } else if (kind === 'sfx') {
      results = await fallbackSearchOpenverse('sfx', query, limit);
    }
  }
  return results.slice(0, limit);
}

function runFfmpeg(args) {
  return runBinSync(FFMPEG_PATH, args, { timeout: 120_000 });
}

function probeMedia(filePath) {
  const res = runBinSync(FFPROBE_PATH, [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath,
  ], { timeout: 20_000 });
  if (res.status !== 0) return null;
  try {
    return JSON.parse(res.stdout || '{}');
  } catch {
    return null;
  }
}

function verifyImageMagic(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

function parseArgs(argv) {
  const out = { search: false, type: 'image', query: '', out: '', url: '', sfxId: '', assetId: '', energy: '', instrumental: false, mediaKind: 'all', index: 1, limit: 8, trim: 0, start: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--search') { out.search = true; continue; }
    if (a === '--instrumental') { out.instrumental = true; continue; }
    const eq = a.indexOf('=');
    const k = eq >= 0 ? a.slice(0, eq) : a;
    const v = eq >= 0 ? a.slice(eq + 1) : (argv[i + 1] ?? '');
    if (eq < 0 && a.startsWith('--')) i += 1;
    if (k === '--type' || k === '--kind') out.type = String(v).toLowerCase();
    else if (k === '--query' || k === '-q') out.query = String(v);
    else if (k === '--out' || k === '-o') out.out = String(v);
    else if (k === '--url') out.url = String(v);
    else if (k === '--sfx-id') out.sfxId = String(v);
    else if (k === '--id' || k === '--asset-id') out.assetId = String(v);
    else if (k === '--energy') out.energy = String(v).toLowerCase();
    else if (k === '--instrumental') out.instrumental = v === '' || v === '1' || v === 'true';
    else if (k === '--media-kind') out.mediaKind = String(v).toLowerCase();
    else if (k === '--index') out.index = Math.max(1, Number(v) || 1);
    else if (k === '--limit') out.limit = Math.max(1, Math.min(12, Number(v) || 8));
    else if (k === '--trim' || k === '--duration') out.trim = Math.max(0, Number(v) || 0);
    else if (k === '--start') out.start = Math.max(0, Number(v) || 0);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!['video', 'image', 'sfx', 'library', 'music'].includes(args.type)) {
    throw new Error('--type/--kind must be video, image, sfx, music, or library');
  }

  if (args.type === 'library') {
    if (args.assetId) {
      if (!args.out) throw new Error('--out=assets/user/... is required with --kind=library --id=<asset_id>');
      const dest = safeConfinedOutPath(args.out);
      mkdirSync(path.dirname(dest.full), { recursive: true });
      const res = await fetchBridge(\`/library/\${encodeURIComponent(args.assetId.trim())}\`);
      if (!res || !res.ok) throw new Error(\`Failed to download library asset \${args.assetId} (HTTP \${res?.status || 0})\`);
      const buf = Buffer.from(await res.arrayBuffer());
      writeFileSync(dest.full, buf);
      const info = probeMedia(dest.full);
      const vs = (info?.streams || []).find((s) => s.codec_type === 'video') || {};
      console.log(JSON.stringify({
        ok: true, type: 'library', asset_id: args.assetId.trim(), out: dest.rel, bytes: buf.length,
        width: Number(vs.width || 0) || null, height: Number(vs.height || 0) || null,
        duration_s: Number(info?.format?.duration || 0) || null,
      }, null, 2));
      return;
    }
    const qs = new URLSearchParams({
      q: args.query.trim(),
      kind: args.mediaKind || 'all',
      limit: String(Math.max(1, Math.min(24, args.limit || 12))),
    });
    const res = await fetchBridge(\`/library/search?\${qs}\`);
    if (!res || !res.ok) throw new Error(\`Workspace library search failed (HTTP \${res?.status || 0})\`);
    const data = await res.json();
    console.log(JSON.stringify({ ok: true, ...data }, null, 2));
    return;
  }

  if (args.type === 'music') {
    const qs = new URLSearchParams({
      q: args.query.trim(),
      ...(args.energy ? { energy: args.energy } : {}),
      ...(args.instrumental ? { instrumental: '1' } : {}),
      limit: String(Math.max(1, Math.min(32, args.limit || 16))),
    });
    if (args.search || (!args.out && !args.assetId)) {
      const res = await fetchBridge(\`/media/music/search?\${qs}\`);
      if (!res || !res.ok) throw new Error(\`Music search failed (HTTP \${res?.status || 0})\`);
      const data = await res.json();
      console.log(JSON.stringify({ ok: true, ...data }, null, 2));
      return;
    }
    const dest = safeConfinedOutPath(args.out);
    mkdirSync(path.dirname(dest.full), { recursive: true });
    let musicId = args.assetId.trim().toLowerCase();
    let chosenMusic = null;
    if (!musicId) {
      const res = await fetchBridge(\`/media/music/search?\${qs}\`);
      if (!res || !res.ok) throw new Error(\`Music search failed (HTTP \${res?.status || 0})\`);
      const data = await res.json();
      const rows = Array.isArray(data?.results) ? data.results : [];
      if (rows.length === 0) throw new Error(\`No music results found for "\${args.query.trim()}"\`);
      chosenMusic = rows[Math.min(args.index - 1, rows.length - 1)];
      musicId = String(chosenMusic.id || '').trim().toLowerCase();
    }
    const dl = await fetchBridge(\`/media/music/\${encodeURIComponent(musicId)}\`);
    if (!dl || !dl.ok) throw new Error(\`Failed to download music \${musicId} (HTTP \${dl?.status || 0})\`);
    const buf = Buffer.from(await dl.arrayBuffer());
    writeFileSync(dest.full, buf);
    console.log(JSON.stringify({
      ok: true, type: 'music', id: musicId, out: dest.rel, bytes: buf.length,
      ...(chosenMusic ? { title: chosenMusic.title, artist: chosenMusic.artist || null, energy: chosenMusic.energy || null, moods: chosenMusic.moods || [] } : {}),
    }, null, 2));
    return;
  }

  if (args.search) {
    if (!args.query.trim()) throw new Error('--query is required with --search');
    const results = await searchAll(args.type, args.query.trim(), args.limit);
    console.log(JSON.stringify({ ok: true, kind: args.type, query: args.query.trim(), count: results.length, results }, null, 2));
    return;
  }

  if (!args.out) throw new Error('--out=assets/fetched/... is required unless --search is passed');
  const dest = safeConfinedOutPath(args.out);
  mkdirSync(path.dirname(dest.full), { recursive: true });

  let chosenUrl = args.url.trim();
  let chosenItem = null;
  if (args.sfxId) {
    chosenUrl = \`/v1/local-worker/media/sfx/\${args.sfxId.trim().toLowerCase()}\`;
  } else if (!chosenUrl) {
    if (!args.query.trim()) throw new Error('Provide --query, --url, or --sfx-id');
    const results = await searchAll(args.type, args.query.trim(), Math.max(args.limit, args.index));
    if (results.length === 0) throw new Error(\`No \${args.type} results found for "\${args.query.trim()}"\`);
    chosenItem = results[Math.min(args.index - 1, results.length - 1)];
    chosenUrl = String(chosenItem.url || '').trim();
  }

  const maxCap = args.type === 'video' ? 100 * 1024 * 1024 : 25 * 1024 * 1024;
  let downloaded;
  if (chosenUrl.startsWith('/v1/local-worker/media/sfx/')) {
    const id = chosenUrl.slice('/v1/local-worker/media/sfx/'.length);
    const res = await fetchBridge(\`/media/sfx/\${encodeURIComponent(id)}\`);
    if (!res || !res.ok) throw new Error(\`Failed to download Panfluence SFX \${id} (HTTP \${res?.status || 0})\`);
    downloaded = { buffer: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || 'audio/wav', finalUrl: chosenUrl };
  } else {
    downloaded = await fetchPublicBytes(chosenUrl, { maxBytes: maxCap });
  }

  const tmpRaw = path.join(path.dirname(dest.full), \`.\${path.basename(dest.full)}.\${process.pid}.raw\`);
  const tmpOut = path.join(path.dirname(dest.full), \`.\${path.basename(dest.full)}.\${process.pid}.out\`);
  try {
    writeFileSync(tmpRaw, downloaded.buffer);
    if (args.type === 'image') {
      const fmt = verifyImageMagic(downloaded.buffer);
      if (!fmt) throw new Error('Downloaded file is not a valid PNG/JPEG/WebP image');
      renameSync(tmpRaw, dest.full);
      const info = probeMedia(dest.full);
      const vs = (info?.streams || []).find((s) => s.codec_type === 'video') || {};
      console.log(JSON.stringify({
        ok: true, type: 'image', out: dest.rel, format: fmt,
        width: Number(vs.width || 0) || null, height: Number(vs.height || 0) || null,
        bytes: statSync(dest.full).size, source: chosenItem?.source || 'url',
        attribution: chosenItem?.attribution || '',
      }, null, 2));
      return;
    }

    if (args.type === 'video') {
      const ffArgs = ['-nostdin', '-y', '-protocol_whitelist', 'file'];
      if (args.start > 0) ffArgs.push('-ss', String(args.start));
      ffArgs.push('-i', tmpRaw);
      if (args.trim > 0) ffArgs.push('-t', String(Math.min(30, args.trim)));
      ffArgs.push(
        '-vf', 'scale=trunc(min(1080\\\\,iw)/2)*2:-2:flags=lanczos,format=yuv420p',
        '-c:v', 'libx264', '-preset', 'fast', '-tune', 'fastdecode', '-crf', '20',
        '-g', '15', '-keyint_min', '15', '-sc_threshold', '0', '-bf', '0', '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart', '-an', '-f', 'mp4', tmpOut,
      );
      const enc = runFfmpeg(ffArgs);
      if (enc.status !== 0 || !existsSync(tmpOut) || statSync(tmpOut).size < 1024) {
        throw new Error(\`Video normalization failed: \${String(enc.stderr || '').slice(-300)}\`);
      }
      renameSync(tmpOut, dest.full);
      const info = probeMedia(dest.full);
      const vs = (info?.streams || []).find((s) => s.codec_type === 'video') || {};
      console.log(JSON.stringify({
        ok: true, type: 'video', out: dest.rel,
        width: Number(vs.width || 0) || null, height: Number(vs.height || 0) || null,
        duration_s: Number(info?.format?.duration || 0) || null,
        bytes: statSync(dest.full).size, source: chosenItem?.source || 'url',
        attribution: chosenItem?.attribution || '',
      }, null, 2));
      return;
    }

    // sfx
    const ext = path.extname(dest.full).toLowerCase();
    const isWav = ext === '.wav';
    const ffArgs = ['-nostdin', '-y', '-protocol_whitelist', 'file', '-i', tmpRaw];
    if (args.trim > 0) ffArgs.push('-t', String(Math.min(20, args.trim)));
    if (isWav) {
      ffArgs.push('-vn', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', '-f', 'wav', tmpOut);
    } else {
      ffArgs.push('-vn', '-ac', '2', '-ar', '48000', '-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', tmpOut);
    }
    const enc = runFfmpeg(ffArgs);
    if (enc.status !== 0 || !existsSync(tmpOut) || statSync(tmpOut).size < 256) {
      throw new Error(\`Audio normalization failed: \${String(enc.stderr || '').slice(-300)}\`);
    }
    renameSync(tmpOut, dest.full);
    const info = probeMedia(dest.full);
    console.log(JSON.stringify({
      ok: true, type: 'sfx', out: dest.rel,
      duration_s: Number(info?.format?.duration || 0) || null,
      bytes: statSync(dest.full).size, source: chosenItem?.source || 'url',
      attribution: chosenItem?.attribution || '',
    }, null, 2));
  } finally {
    try { rmSync(tmpRaw, { force: true }); } catch {}
    try { rmSync(tmpOut, { force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  process.exit(1);
});
`;
}

/**
 * Generates `workDir/cutout.mjs`:
 * Local zero-cost background removal / alpha cutout (rembg -> Pillow/numpy flood-fill -> FFmpeg colorkey).
 */
export function buildCutoutHelperScript({
  ffmpegPath = 'ffmpeg',
  python3Path = '',
  inputsDir = '',
  blockedPaths = [],
} = {}) {
  const ffmpegJson = JSON.stringify(String(ffmpegPath || 'ffmpeg'));
  const pythonJson = JSON.stringify(String(python3Path || ''));
  const inputsJson = JSON.stringify(inputsDir ? path.resolve(inputsDir) : '');
  const blockedJson = JSON.stringify((Array.isArray(blockedPaths) ? blockedPaths : []).filter(Boolean).map((p) => path.resolve(p)));

  return `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

const WORK_REAL = realpathSync(process.cwd());
const INPUTS_CAND = ${inputsJson} || path.join(path.dirname(WORK_REAL), 'inputs');
const ALLOWED_IN_ROOTS = [WORK_REAL];
if (INPUTS_CAND && existsSync(INPUTS_CAND)) {
  try {
    const r = realpathSync(INPUTS_CAND);
    if (!ALLOWED_IN_ROOTS.includes(r)) ALLOWED_IN_ROOTS.push(r);
  } catch {}
}
const BLOCKED_REALS = [];
{
  const sr = path.join(WORK_REAL, '_style_ref');
  if (existsSync(sr)) { try { BLOCKED_REALS.push(realpathSync(sr)); } catch {} }
  for (const bp of ${blockedJson}) {
    try { if (existsSync(bp)) { const cr = realpathSync(bp); if (!BLOCKED_REALS.includes(cr)) BLOCKED_REALS.push(cr); } } catch {}
  }
}
const FFMPEG_PATH = ${ffmpegJson};
const PYTHON_PATH = ${pythonJson};
const IS_WIN = process.platform === 'win32';
${SHARED_HELPER_SNIPPET}

function safeInPath(relInput) {
  const raw = String(relInput || '').trim();
  if (!raw || /[\\x00-\\x1f]/.test(raw) || raw.includes(':') || raw.startsWith('/') || raw.startsWith('\\\\')) {
    throw new Error(\`Unsafe input path refused: \${raw}\`);
  }
  const parts = raw.replace(/\\\\/g, '/').split('/');
  if (parts.some((s) => !s || s === '.' || s === '..')) throw new Error(\`Path traversal refused: \${raw}\`);
  if (parts.some((s) => s.toLowerCase() === '_style_ref') || /(?:template_preview|reference_contact|template_poster)/i.test(raw)) {
    throw new Error('Cannot cut out template style-reference files');
  }
  const logical = path.resolve(WORK_REAL, ...parts);
  if (!isInsideRoot(logical, WORK_REAL) || !existsSync(logical)) {
    throw new Error(\`Input image not found: \${raw}\`);
  }
  const real = realpathSync(logical);
  if (!ALLOWED_IN_ROOTS.some((root) => isInsideRoot(real, root))) {
    throw new Error(\`Input symlink escapes job workspace: \${raw}\`);
  }
  if (BLOCKED_REALS.some((b) => isInsideRoot(real, b))) {
    throw new Error('Input symlink targets blocked template style-reference file');
  }
  return real;
}

function parsePngInfo(filePath) {
  const buf = readFileSync(filePath);
  if (buf.length < 26 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error('Output is not a valid PNG file');
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const colorType = buf[25];
  if (colorType !== 6 && colorType !== 4) {
    throw new Error(\`Output PNG does not have an alpha channel (colorType=\${colorType})\`);
  }
  return { width, height, colorType, bytes: buf.length };
}

const PY_CUTOUT_CODE = \`
import json, sys
from collections import deque
in_p, out_p, mode, thresh_s, feather_s, chroma_hex = sys.argv[1:7]
thresh = max(4.0, min(140.0, float(thresh_s)))
feather = max(0, min(12, int(feather_s)))

if mode in ('auto', 'rembg'):
    try:
        from rembg import remove
        from PIL import Image
        import numpy as np
        im = Image.open(in_p).convert('RGBA')
        res = remove(im).convert('RGBA')
        arr = np.array(res)
        tp = round(float((arr[:, :, 3] < 20).mean()) * 100.0, 2)
        res.save(out_p, 'PNG')
        print(json.dumps({'ok': True, 'method': 'rembg', 'width': res.width, 'height': res.height, 'transparent_pct': tp}))
        sys.exit(0)
    except Exception:
        if mode == 'rembg':
            raise

from PIL import Image, ImageFilter
import numpy as np

im = Image.open(in_p).convert('RGBA')
arr = np.array(im, dtype=np.float32)
h, w, _ = arr.shape
rgb = arr[:, :, :3]

if mode == 'white':
    ref = np.array([255.0, 255.0, 255.0], dtype=np.float32)
    dist = np.linalg.norm(rgb - ref, axis=2)
    bg = dist <= thresh
elif mode == 'dark':
    ref = np.array([0.0, 0.0, 0.0], dtype=np.float32)
    dist = np.linalg.norm(rgb - ref, axis=2)
    bg = dist <= thresh
elif mode == 'chroma' and len(chroma_hex.lstrip('#')) == 6:
    hx = chroma_hex.lstrip('#')
    ref = np.array([int(hx[0:2], 16), int(hx[2:4], 16), int(hx[4:6], 16)], dtype=np.float32)
    dist = np.linalg.norm(rgb - ref, axis=2)
    bg = dist <= thresh
else:
    border = np.concatenate([rgb[0, :, :], rgb[-1, :, :], rgb[:, 0, :], rgb[:, -1, :]], axis=0)
    bg_ref = np.median(border, axis=0)
    dist = np.linalg.norm(rgb - bg_ref, axis=2)
    cand = dist <= thresh
    bg = np.zeros((h, w), dtype=bool)
    q = deque()
    for x in range(w):
        if cand[0, x] and not bg[0, x]:
            bg[0, x] = True; q.append((0, x))
        if cand[h - 1, x] and not bg[h - 1, x]:
            bg[h - 1, x] = True; q.append((h - 1, x))
    for y in range(h):
        if cand[y, 0] and not bg[y, 0]:
            bg[y, 0] = True; q.append((y, 0))
        if cand[y, w - 1] and not bg[y, w - 1]:
            bg[y, w - 1] = True; q.append((y, w - 1))
    while q:
        cy, cx = q.popleft()
        for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
            if 0 <= ny < h and 0 <= nx < w and not bg[ny, nx] and cand[ny, nx]:
                bg[ny, nx] = True
                q.append((ny, nx))

alpha = np.where(bg, 0, 255).astype(np.uint8)
alpha_img = Image.fromarray(alpha, mode='L')
if feather > 0:
    alpha_img = alpha_img.filter(ImageFilter.GaussianBlur(radius=float(feather) * 0.65))
a_arr = np.array(alpha_img, dtype=np.uint8)
out_arr = np.array(im, dtype=np.uint8)
out_arr[:, :, 3] = np.minimum(out_arr[:, :, 3], a_arr)
Image.fromarray(out_arr, mode='RGBA').save(out_p, 'PNG')
tp = round(float((out_arr[:, :, 3] < 20).mean()) * 100.0, 2)
print(json.dumps({'ok': True, 'method': f'pillow_{mode}', 'width': w, 'height': h, 'transparent_pct': tp}))
\`;

function parseArgs(argv) {
  const out = { in: '', out: '', mode: 'auto', threshold: 34, feather: 2, color: '#ffffff' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const k = eq >= 0 ? a.slice(0, eq) : a;
    const v = eq >= 0 ? a.slice(eq + 1) : (argv[i + 1] ?? '');
    if (eq < 0 && a.startsWith('--')) i += 1;
    if (k === '--in' || k === '-i') out.in = String(v);
    else if (k === '--out' || k === '-o') out.out = String(v);
    else if (k === '--mode') out.mode = String(v).toLowerCase();
    else if (k === '--threshold') {
      const n = Number(v);
      if (v !== '' && Number.isFinite(n)) out.threshold = n;
    } else if (k === '--feather') {
      const n = Number(v);
      if (v !== '' && Number.isFinite(n)) out.feather = Math.max(0, Math.min(12, Math.round(n)));
    } else if (k === '--color') out.color = String(v);
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!['auto', 'rembg', 'edge', 'white', 'dark', 'chroma'].includes(args.mode)) {
    throw new Error(\`Unsupported --mode: \${args.mode}\`);
  }
  if (args.mode === 'chroma' && !/^#?[0-9a-fA-F]{6}$/.test(args.color)) {
    throw new Error(\`Invalid --color hex: \${args.color}\`);
  }
  const inReal = safeInPath(args.in);
  const dest = safeConfinedOutPath(args.out, { requireExt: '.png' });
  mkdirSync(path.dirname(dest.full), { recursive: true });

  if (PYTHON_PATH) {
    const py = runBinSync(PYTHON_PATH, [
      '-c', PY_CUTOUT_CODE, inReal, dest.full, args.mode, String(args.threshold), String(args.feather), args.color,
    ], { timeout: 90_000 });
    if (py.status === 0 && existsSync(dest.full)) {
      const info = parsePngInfo(dest.full);
      let meta = {};
      try { meta = JSON.parse(String(py.stdout || '').trim().split(/\\r?\\n/).pop() || '{}'); } catch {}
      console.log(JSON.stringify({
        ok: true, out: dest.rel, width: info.width, height: info.height, bytes: info.bytes,
        transparent_pct: meta.transparent_pct ?? null, method: meta.method || 'pillow',
      }, null, 2));
      return;
    }
    if (args.mode === 'rembg') {
      throw new Error(\`Explicit --mode=rembg failed: \${String(py.stderr || py.stdout || 'rembg not installed').slice(-260)}\`);
    }
  } else if (args.mode === 'rembg') {
    throw new Error('Explicit --mode=rembg requested, but Python/rembg is not available locally');
  }

  // Fallback: pure FFmpeg colorkey RGBA PNG (works with zero Python installed)
  const cleanHex = /^#?[0-9a-fA-F]{6}$/.test(args.color) ? args.color.replace(/^#/, '') : 'FFFFFF';
  const keyColor = args.mode === 'dark' ? '0x000000'
    : args.mode === 'chroma' ? \`0x\${cleanHex}\`
      : '0xFFFFFF';
  const sim = Math.max(0.05, Math.min(0.6, args.threshold / 255));
  const blend = Math.max(0.0, Math.min(0.25, args.feather * 0.04));
  const ff = runBinSync(FFMPEG_PATH, [
    '-nostdin', '-y', '-protocol_whitelist', 'file',
    '-i', inReal,
    '-vf', \`format=rgba,colorkey=\${keyColor}:\${sim.toFixed(3)}:\${blend.toFixed(3)}\`,
    '-frames:v', '1', dest.full,
  ], { timeout: 60_000 });
  if (ff.status !== 0 || !existsSync(dest.full)) {
    throw new Error(\`Cutout failed: \${String(ff.stderr || '').slice(-300)}\`);
  }
  const info = parsePngInfo(dest.full);
  console.log(JSON.stringify({
    ok: true, out: dest.rel, width: info.width, height: info.height, bytes: info.bytes, method: 'ffmpeg_colorkey',
  }, null, 2));
}

try {
  main();
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  process.exit(1);
}
`;
}

/**
 * Generates `workDir/generate_image.mjs` (staged ONLY when bundle.capabilities.generate_image === true).
 */
export function buildGenerateImageHelperScript({ bridgeUrl = '', bridgeToken = '' } = {}) {
  const bridgeUrlJson = JSON.stringify(String(bridgeUrl || ''));
  const bridgeTokenJson = JSON.stringify(String(bridgeToken || ''));

  return `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const WORK_REAL = realpathSync(process.cwd());
const BRIDGE_URL = ${bridgeUrlJson};
const BRIDGE_TOKEN = ${bridgeTokenJson};
const IS_WIN = process.platform === 'win32';
${SHARED_HELPER_SNIPPET}

function parseArgs(argv) {
  const out = { prompt: '', out: '', aspect: '9:16', size: 'fast', steps: 8, seed: null, matte: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--matte') { out.matte = true; continue; }
    const eq = a.indexOf('=');
    const k = eq >= 0 ? a.slice(0, eq) : a;
    const v = eq >= 0 ? a.slice(eq + 1) : (argv[i + 1] ?? '');
    if (eq < 0 && a.startsWith('--')) i += 1;
    if (k === '--prompt' || k === '-p') out.prompt = String(v);
    else if (k === '--out' || k === '-o') out.out = String(v);
    else if (k === '--aspect') out.aspect = String(v);
    else if (k === '--size') out.size = String(v).toLowerCase();
    else if (k === '--steps') out.steps = Number(v) || 8;
    else if (k === '--seed') out.seed = Number(v);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.prompt.trim()) throw new Error('--prompt is required');
  const dest = safeConfinedOutPath(args.out, { requireExt: '.png' });
  if (!BRIDGE_URL || !BRIDGE_TOKEN) throw new Error('Image generator bridge unavailable');

  const res = await fetch(\`\${BRIDGE_URL}/media/generate-image\`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Panfluence-Bridge-Token': BRIDGE_TOKEN,
    },
    body: JSON.stringify({
      prompt: args.prompt.trim(),
      aspect: args.aspect,
      size: args.size,
      steps: args.steps,
      ...(Number.isFinite(args.seed) ? { seed: args.seed } : {}),
      matte: Boolean(args.matte),
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(\`Image generation failed (HTTP \${res.status}): \${txt.slice(0, 200)}\`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error('Server returned invalid PNG bytes');
  }
  mkdirSync(path.dirname(dest.full), { recursive: true });
  const tmp = \`\${dest.full}.\${process.pid}.tmp\`;
  try {
    writeFileSync(tmp, buf);
    renameSync(tmp, dest.full);
  } finally {
    try { rmSync(tmp, { force: true }); } catch {}
  }
  console.log(JSON.stringify({ ok: true, out: dest.rel, bytes: buf.length, aspect: args.aspect, size: args.size, matte: args.matte }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  process.exit(1);
});
`;
}

/**
 * Generates `workDir/render_blender.mjs` (staged when local Blender is detected on PATH/Applications).
 */
export function buildRenderBlenderHelperScript({ blenderPath = 'blender', ffmpegPath = 'ffmpeg' } = {}) {
  const blenderJson = JSON.stringify(String(blenderPath || 'blender'));
  const ffmpegJson = JSON.stringify(String(ffmpegPath || 'ffmpeg'));

  return `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WORK_REAL = realpathSync(process.cwd());
const BLENDER_PATH = ${blenderJson};
const FFMPEG_PATH = ${ffmpegJson};
const IS_WIN = process.platform === 'win32';
${SHARED_HELPER_SNIPPET}

function safeScenePath(relInput) {
  const raw = String(relInput || '').trim();
  if (!raw || /[\\x00-\\x1f]/.test(raw) || raw.includes(':') || raw.startsWith('/') || raw.startsWith('\\\\')) {
    throw new Error(\`Unsafe scene path refused: \${raw}\`);
  }
  const parts = raw.replace(/\\\\/g, '/').split('/');
  if (parts.some((s) => !s || s === '.' || s === '..')) throw new Error(\`Path traversal refused: \${raw}\`);
  if (parts.some((s) => s.toLowerCase() === '_style_ref')) throw new Error('Cannot access _style_ref');
  const full = path.resolve(WORK_REAL, ...parts);
  if (!isInsideRoot(full, WORK_REAL) || !existsSync(full)) throw new Error(\`Scene script not found: \${raw}\`);
  const real = realpathSync(full);
  if (!isInsideRoot(real, WORK_REAL)) throw new Error(\`Symlink escape refused: \${raw}\`);
  return { full: real, rel: parts.join('/') };
}

function parseArgs(argv) {
  const out = { scene: '', out: '', mode: 'still', width: 1080, height: 1920, frames: 30, fps: 30, samples: 16, transparent: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--transparent') { out.transparent = true; continue; }
    const eq = a.indexOf('=');
    const k = eq >= 0 ? a.slice(0, eq) : a;
    const v = eq >= 0 ? a.slice(eq + 1) : (argv[i + 1] ?? '');
    if (eq < 0 && a.startsWith('--')) i += 1;
    if (k === '--scene') out.scene = String(v);
    else if (k === '--out' || k === '-o') out.out = String(v);
    else if (k === '--mode') out.mode = String(v).toLowerCase();
    else if (k === '--width') out.width = Math.max(256, Math.min(2160, Number(v) || 1080));
    else if (k === '--height') out.height = Math.max(256, Math.min(3840, Number(v) || 1920));
    else if (k === '--frames') out.frames = Math.max(2, Math.min(300, Number(v) || 30));
    else if (k === '--fps') out.fps = Math.max(12, Math.min(60, Number(v) || 30));
    else if (k === '--samples') out.samples = Math.max(4, Math.min(128, Number(v) || 16));
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode !== 'still' && args.mode !== 'clip') {
    throw new Error(\`--mode must be 'still' or 'clip' (got '\${args.mode}')\`);
  }
  const scene = safeScenePath(args.scene);
  const dest = safeConfinedOutPath(args.out, { requireExt: args.mode === 'still' ? '.png' : null });
  mkdirSync(path.dirname(dest.full), { recursive: true });
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pf-blender-'));
  try {
    const runnerPy = path.join(tmpDir, 'run.py');
    const framesDir = path.join(tmpDir, 'frames');
    mkdirSync(framesDir, { recursive: true });
    const renderTarget = args.mode === 'clip' ? path.join(framesDir, 'frame_####.png') : dest.full;
    const pySrc = [
      'import bpy, runpy',
      \`runpy.run_path(\${JSON.stringify(scene.full)}, run_name="__main__")\`,
      'sc = bpy.context.scene',
      \`sc.render.resolution_x = \${args.width}\`,
      \`sc.render.resolution_y = \${args.height}\`,
      'sc.render.resolution_percentage = 100',
      \`sc.render.film_transparent = \${args.transparent ? 'True' : 'False'}\`,
      'sc.render.image_settings.file_format = "PNG"',
      \`sc.render.image_settings.color_mode = "\${args.transparent ? 'RGBA' : 'RGB'}"\`,
      'sc.render.engine = "CYCLES"',
      \`sc.cycles.samples = \${args.samples}\`,
      'sc.cycles.use_denoising = True',
      'try:',
      '    prefs = bpy.context.preferences.addons["cycles"].preferences',
      '    chosen_gpu = False',
      '    for btype in ("METAL", "OPTIX", "CUDA", "HIP"):',
      '        try:',
      '            prefs.compute_device_type = btype',
      '            prefs.get_devices()',
      '            gpu_devs = [d for d in prefs.devices if getattr(d, "type", "") == btype]',
      '            if gpu_devs:',
      '                for d in prefs.devices: d.use = (getattr(d, "type", "") == btype)',
      '                sc.cycles.device = "GPU"',
      '                chosen_gpu = True',
      '                break',
      '        except Exception:',
      '            continue',
      '    if not chosen_gpu:',
      '        sc.cycles.device = "CPU"',
      'except Exception:',
      '    sc.cycles.device = "CPU"',
      \`sc.render.filepath = \${JSON.stringify(renderTarget)}\`,
      ...(args.mode === 'clip'
        ? [\`sc.frame_start = 1\`, \`sc.frame_end = \${args.frames}\`, \`sc.render.fps = \${args.fps}\`, 'bpy.ops.render.render(animation=True)']
        : ['bpy.ops.render.render(write_still=True)']),
    ].join('\\n') + '\\n';
    writeFileSync(runnerPy, pySrc, 'utf8');

    const res = runBinSync(BLENDER_PATH, ['--background', '--factory-startup', '--python', runnerPy], {
      cwd: WORK_REAL, timeout: 240_000,
    });
    if (res.status !== 0) {
      throw new Error(\`Blender failed (exit \${res.status}): \${String(res.stderr || res.stdout || '').slice(-400)}\`);
    }
    if (args.mode === 'clip') {
      const pattern = path.join(framesDir, 'frame_%04d.png');
      const isWebm = dest.full.toLowerCase().endsWith('.webm');
      const ffArgs = [
        '-nostdin', '-y', '-framerate', String(args.fps), '-i', pattern,
        ...(isWebm
          ? ['-c:v', 'libvpx-vp9', '-pix_fmt', args.transparent ? 'yuva420p' : 'yuv420p', '-b:v', '2M']
          : ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '15', '-keyint_min', '15', '-sc_threshold', '0', '-bf', '0', '-movflags', '+faststart']),
        '-an', dest.full,
      ];
      const enc = runBinSync(FFMPEG_PATH, ffArgs, { timeout: 120_000 });
      if (enc.status !== 0 || !existsSync(dest.full)) {
        throw new Error(\`Blender clip encode failed: \${String(enc.stderr || '').slice(-300)}\`);
      }
    }
    if (!existsSync(dest.full)) throw new Error('Blender produced no output file');
    console.log(JSON.stringify({ ok: true, mode: args.mode, out: dest.rel, bytes: statSync(dest.full).size }, null, 2));
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

try {
  main();
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  process.exit(1);
}
`;
}


/**
 * Lightweight audio self-QA helper staged as listen_audio.mjs inside Director workDir (P1-1 parity with Cloud V2 ./bin/rf listen).
 * Measures integrated LUFS, LRA, true peak (TPK), clipping risk, duration, and silence gaps via ffmpeg.
 */
export function buildListenAudioHelperScript({ ffmpegPath = 'ffmpeg' } = {}) {
  const ffPathJson = JSON.stringify(ffmpegPath || 'ffmpeg');
  return `#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const WORK_REAL = realpathSync(process.cwd());
const FFMPEG_PATH = ${ffPathJson};
const IS_WIN = process.platform === 'win32';

function isInsideRoot(targetPath, rootPath) {
  const norm = (v) => (IS_WIN ? String(v).toLowerCase() : String(v));
  const t = norm(path.resolve(targetPath));
  const r = norm(path.resolve(rootPath));
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return t === r || t.startsWith(prefix);
}

let rawArg = '';
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i];
  if (a.startsWith('--in=')) { rawArg = a.slice(5); break; }
  if (a.startsWith('--file=')) { rawArg = a.slice(7); break; }
  if ((a === '--in' || a === '--file') && process.argv[i + 1]) { rawArg = process.argv[i + 1]; break; }
  if (!a.startsWith('--')) { rawArg = a; break; }
}
if (!rawArg) rawArg = 'art/audio.wav';
const target = path.resolve(WORK_REAL, rawArg);
if (!isInsideRoot(target, WORK_REAL) || !existsSync(target)) {
  console.error(JSON.stringify({ ok: false, error: 'Audio file not found inside workspace: ' + rawArg }));
  process.exit(1);
}
const realTarget = realpathSync(target);
if (!isInsideRoot(realTarget, WORK_REAL)) {
  console.error(JSON.stringify({ ok: false, error: 'Audio path escapes workspace' }));
  process.exit(1);
}

const ln = spawnSync(FFMPEG_PATH, [
  '-nostdin', '-hide_banner', '-i', realTarget,
  '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json,silencedetect=noise=-42dB:d=0.6',
  '-f', 'null', '-',
], { encoding: 'utf8', timeout: 60_000, windowsHide: true });

const stderr = String(ln.stderr || '');
const durMatch = stderr.match(/Duration:\\s*(\\d+):(\\d+):(\\d+(?:\\.\\d+)?)/);
const duration_s = durMatch
  ? Math.round((Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])) * 1000) / 1000
  : null;

let loudnorm = null;
const jsonBlocks = stderr.match(/\\{[\\s\\S]*?"input_i"[\\s\\S]*?\\}/g);
if (jsonBlocks && jsonBlocks.length > 0) {
  try { loudnorm = JSON.parse(jsonBlocks[jsonBlocks.length - 1]); } catch {}
}

const silence_gaps = [];
const silRe = /silence_end:\\s*([\\d.]+)\\s*\\|\\s*silence_duration:\\s*([\\d.]+)/g;
let sm;
while ((sm = silRe.exec(stderr)) !== null) {
  const end = Number(sm[1]);
  const dur = Number(sm[2]);
  if (Number.isFinite(end) && Number.isFinite(dur)) {
    silence_gaps.push({ start: Math.round((end - dur) * 1000) / 1000, end: Math.round(end * 1000) / 1000, duration: Math.round(dur * 1000) / 1000 });
  }
}

const inputI = loudnorm ? Number(loudnorm.input_i) : null;
const inputTp = loudnorm ? Number(loudnorm.input_tp) : null;
const inputLra = loudnorm ? Number(loudnorm.input_lra) : null;
const clipping = Number.isFinite(inputTp) && inputTp > -0.2;

console.log(JSON.stringify({
  ok: ln.status === 0,
  file: path.relative(WORK_REAL, realTarget).split(path.sep).join('/'),
  duration_s,
  integrated_lufs: Number.isFinite(inputI) ? inputI : null,
  true_peak_dbtp: Number.isFinite(inputTp) ? inputTp : null,
  lra_lu: Number.isFinite(inputLra) ? inputLra : null,
  clipping,
  silence_gaps,
}, null, 2));
`;
}
