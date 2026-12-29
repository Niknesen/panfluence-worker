import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  atomicWriteFile,
  computeFileSha256,
  createEmptyCheckpoint,
  pruneCheckpointFrom,
  pruneDownstreamStages,
  readCheckpoint,
  verifyCheckpointArtifacts,
  writeCheckpoint,
} from './checkpoint.mjs';
import {
  isJobCancelledError,
  isLeaseExpiredError,
  isTransientNetworkError,
  WorkerApiError,
} from './client.mjs';
import { safeJobPath, spawnTool } from './platform.mjs';
import { applyPolitePriority, computeFfmpegThreads } from './resources.mjs';
import { prepareVoiceTrack } from './voice.mjs';

export async function fileHashes(filePath) {
  const sha = createHash('sha256');
  const md5 = createHash('md5');
  let bytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    bytes += chunk.length;
    sha.update(chunk);
    md5.update(chunk);
  }
  return {
    bytes,
    sha256: sha.digest('hex'),
    md5: md5.digest('base64'),
  };
}

export class WorkerInterruptedError extends Error {
  constructor(message = 'Worker interrupted before job completion') {
    super(message);
    this.name = 'WorkerInterruptedError';
    this.interrupted = true;
  }
}

export function isResumableJobError(err) {
  if (!err) return false;
  if (err instanceof WorkerInterruptedError || err.interrupted || err.name === 'AbortError') return true;
  if (err instanceof WorkerApiError && err.fatal) return true;
  if (isLeaseExpiredError(err)) return true;
  if (isTransientNetworkError(err)) return true;
  return false;
}

const PANFLUENCE_SIGNAL_RE = /(?:panfluence[a-z0-9_.-]*|панфл(?:ю|у)[еэ]нс[а-яёіїєa-z0-9_.-]*|panfluen[a-z0-9_.-]*)/i;

function _cleanLine(val) {
  return String(val || '').replace(/[\r\n\x00]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function _flattenBriefValue(val, out) {
  if (!val) return;
  if (typeof val === 'string') {
    const s = _cleanLine(val);
    if (s) out.push(s);
  } else if (Array.isArray(val)) {
    for (const item of val.slice(0, 32)) _flattenBriefValue(item, out);
  } else if (typeof val === 'object') {
    for (const v of Object.values(val)) _flattenBriefValue(v, out);
  }
}

export function buildPromoPreservingExcerpt(brief, { maxChars = 1200, includeTitle = false } = {}) {
  const b = brief || {};
  const parts = [];
  const keys = includeTitle
    ? ['title', 'script_text', 'notes', 'director_notes', 'reel_wishes', 'wishes', 'packaging_text', 'carousel_topic', 'hashtags']
    : ['script_text', 'notes', 'director_notes', 'reel_wishes', 'wishes', 'packaging_text', 'carousel_topic', 'hashtags'];
  for (const k of keys) {
    if (b[k] !== undefined && b[k] !== null) _flattenBriefValue(b[k], parts);
  }
  const full = parts.join(' | ').trim();
  if (!full) return _cleanLine(b.title || '').slice(0, maxChars);
  if (full.length <= maxChars) return full;

  const head = full.slice(0, maxChars);
  if (PANFLUENCE_SIGNAL_RE.test(head)) return head;
  const match = PANFLUENCE_SIGNAL_RE.exec(full);
  if (!match) return head;

  const winStart = Math.max(0, match.index - 80);
  const winEnd = Math.min(full.length, match.index + match[0].length + 120);
  const snippet = full.slice(winStart, winEnd).trim();
  const sep = ' ... ';
  const headBudget = Math.max(0, maxChars - snippet.length - sep.length);
  if (headBudget <= 0) return snippet.slice(0, maxChars);
  return `${full.slice(0, headBudget).trimEnd()}${sep}${snippet}`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function defaultSceneHtml(bundle) {
  const brief = bundle?.brief || {};
  const title = escapeHtml(brief.title || 'Panfluence Reel');
  const script = escapeHtml((brief.script_text || brief.notes || '').slice(0, 320));
  const accent = /^#[0-9a-fA-F]{6}$/.test(String(brief.accent || '')) ? brief.accent : '#159CFF';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; width: 1080px; height: 1920px; overflow: hidden; background: #0B0D12; color: #F5F7FA; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
  .stage { position: relative; width: 1080px; height: 1920px; display: flex; flex-direction: column; justify-content: center; padding: 110px 84px; box-sizing: border-box; }
  .accent-bar { width: 96px; height: 8px; background: ${accent}; margin-bottom: 40px; }
  h1 { font-size: 84px; line-height: 1.05; margin: 0 0 36px 0; font-weight: 800; letter-spacing: -0.02em; }
  p { font-size: 40px; line-height: 1.35; margin: 0; color: rgba(245, 247, 250, 0.84); }
</style>
</head>
<body>
  <div class="stage">
    <div class="accent-bar"></div>
    <h1>${title}</h1>
    <p>${script}</p>
  </div>
</body>
</html>`;
}

function runProcess(cmdPath, args, { cwd, input = null, timeoutMs = 180_000, platform = process.platform, polite = false, onOutput = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnTool(cmdPath, args, {
      cwd,
      platform,
      polite,
      stdio: [input !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      const timeoutErr = new Error(`Process timed out after ${timeoutMs}ms: ${path.basename(cmdPath)}`);
      timeoutErr.isProcessTimeout = true;
      reject(timeoutErr);
    }, timeoutMs);
    if (input !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(String(input));
    }
    child.stdout?.on('data', (d) => {
      const s = d.toString();
      stdout += s;
      if (typeof onOutput === 'function') onOutput(s, 'stdout');
    });
    child.stderr?.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      if (typeof onOutput === 'function') onOutput(s, 'stderr');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return;
      if (signal === 'SIGTERM' || signal === 'SIGINT' || signal === 'SIGKILL') {
        reject(new WorkerInterruptedError(`${path.basename(cmdPath)} interrupted by ${signal}`));
        return;
      }
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${path.basename(cmdPath)} exited ${code}: ${(stderr || stdout).slice(0, 300)}`));
    });
  });
}

function extractSessionId(text) {
  const m = String(text || '').match(/session[_\s-]*id\s*[:=]\s*([0-9a-fA-F-]{8,64})/i);
  return m ? m[1] : null;
}

const INTERNAL_INSTRUCTION_RE = /(?:^|\n|\|)\s*(?:editing instructions?|director(?:'s)? notes?|reel wishes?|template(?:\s+notes?)?|internal notes?)\s*[:\-].*/gim;

function _pickFirstString(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

/**
 * Strip internal template suffixes (" // @gobbi.studio...", "· 20s test", "· edited by ...")
 * and produce a crisp, scroll-stopping social title (<= 90 chars) while preserving URLs.
 */
export function sanitizeSocialTitle(rawTitle, brief = {}) {
  const safeBrief = brief && typeof brief === 'object' ? brief : {};
  const cleanCandidate = (val) => {
    let s = _cleanLine(val);
    if (!s) return '';
    // Strip " // template..." internal separator without harming http:// or https:// URLs
    s = s.replace(/(?:^|\s)\/\/.*$/, '').trim();
    // Strip internal test / editor suffixes like "· 20s test", "· edited by claude..." (require spaces around ASCII '-')
    s = s.replace(/(?:\s*[·•|—]\s*|\s+-\s+)(?:\d+\s*s(?:ec)?\s+test|edited\s+by\b[^·•|]*|local\s+worker\b[^·•|]*|draft\b[^·•|]*)/gi, '').trim();
    // Strip leading/trailing quotes or stray separators
    s = s.replace(/^["'“”«»]+|["'“”«»]+$/g, '').replace(/[·•|\-–—\s]+$/, '').trim();
    return s;
  };

  let title = cleanCandidate(rawTitle);
  if (!title) title = cleanCandidate(safeBrief.title);
  if (!title) {
    const firstSentence = _cleanLine(safeBrief.script_text || '').split(/[.!?\n]/)[0] || '';
    title = cleanCandidate(firstSentence);
  }
  if (!title) title = 'New Reel';
  if (title.length > 90) {
    const cut = title.slice(0, 89);
    const lastSpace = cut.lastIndexOf(' ');
    title = (lastSpace > 45 ? cut.slice(0, lastSpace) : cut).replace(/[,;:\-–—]+$/, '').trim();
  }
  if (!title || !/[\p{L}\p{N}]/u.test(title)) title = 'New Reel';
  return title;
}

/**
 * Strip raw internal editing instructions and template markers from a social caption,
 * falling back cleanly to a script/Hero-grounded social description when needed.
 */
export function sanitizeSocialDescription(rawText, brief = {}, fallbackTitle = '') {
  const safeBrief = brief && typeof brief === 'object' ? brief : {};
  const stripLeaks = (val) => {
    let s = String(val || '').replace(/\r\n?/g, '\n');
    s = s.replace(INTERNAL_INSTRUCTION_RE, '').trim();
    // Strip " // @template..." without corrupting http:// or https:// URLs
    s = s.replace(/(?:^|\s)\/\/\s*@?[A-Za-z0-9_.-]+[^\n]*/g, '').trim();
    s = s.replace(/\s*·\s*edited\s+by\b[^\n]*/gi, '').trim();
    s = s.replace(/\n{3,}/g, '\n\n').trim();
    return s;
  };

  let text = stripLeaks(rawText);
  if (!text) {
    const scriptClean = stripLeaks(safeBrief.script_text || '');
    const hero = safeBrief.hero && typeof safeBrief.hero === 'object' ? safeBrief.hero : null;
    const cta = _cleanLine(_pickFirstString(hero?.cta?.text, hero?.cta, hero?.offer?.cta));
    const parts = [];
    if (scriptClean) parts.push(scriptClean.slice(0, 360));
    else if (fallbackTitle) parts.push(fallbackTitle);
    if (cta && !parts.join(' ').toLowerCase().includes(cta.toLowerCase())) {
      parts.push(cta);
    }
    text = parts.join('\n\n').trim();
  }
  if (!text) text = fallbackTitle || 'New Reel';

  const PROMO_SUFFIX = '\n\nMade with Panfluence.';
  const promoBrief = Boolean(safeBrief.promo_only)
    || PANFLUENCE_SIGNAL_RE.test(buildPromoPreservingExcerpt(safeBrief, { maxChars: 1200, includeTitle: false }));
  const needsPromo = promoBrief && !PANFLUENCE_SIGNAL_RE.test(text);
  if (needsPromo) {
    const maxBody = Math.max(0, 2000 - PROMO_SUFFIX.length);
    text = `${text.slice(0, maxBody).trimEnd()}${PROMO_SUFFIX}`.trim();
  } else if (text.length > 2000) {
    text = text.slice(0, 2000).trim();
  }
  return text;
}

export function sanitizeHashtags(rawTags, brief = {}) {
  const safeBrief = brief && typeof brief === 'object' ? brief : {};
  const list = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === 'string'
      ? rawTags.split(/[\s,]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const normalized = item.normalize('NFC');
    const clean = normalized.replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '').trim();
    if (!clean || clean.length > 40) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`#${clean}`);
    if (out.length >= 10) break;
  }
  if (safeBrief.promo_only && !seen.has('panfluence')) {
    out.push('#Panfluence');
  }
  return out;
}

/**
 * Extract and strip optional <script type="application/json" id="panfluence-packaging">...</script>
 * embedded by local AI authoring so the rendered HTML stays completely clean.
 */
export function extractAndStripPackaging(html) {
  const src = String(html || '');
  const re = /<script\b[^>]*\bid\s*=\s*["']panfluence-packaging["'][^>]*>([\s\S]*?)<\/script>/i;
  const m = src.match(re);
  if (!m) return { html: src, packaging: null };
  let packaging = null;
  try {
    const parsed = JSON.parse(m[1].trim());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      packaging = parsed;
    }
  } catch {
    packaging = null;
  }
  return { html: src.replace(re, '').trim(), packaging };
}

export function buildHeroContextSummary(brief = {}) {
  const safeBrief = brief && typeof brief === 'object' ? brief : {};
  const lines = [];
  const brand = _cleanLine(safeBrief.brand_name);
  if (brand) lines.push(`Brand: ${brand}`);
  const hero = safeBrief.hero && typeof safeBrief.hero === 'object' ? safeBrief.hero : null;
  if (hero) {
    const cleanHero = {};
    for (const [k, v] of Object.entries(hero)) {
      if (k === '_meta' || k === 'workspace_profile') continue;
      cleanHero[k] = v;
    }
    const flat = JSON.stringify(cleanHero);
    if (flat && flat !== '{}') lines.push(`Hero profile: ${flat.slice(0, 1400)}`);
  }
  return lines.join('\n');
}

export function buildSanitizedPackaging(aiPackaging, brief = {}) {
  const safeBrief = brief && typeof brief === 'object' ? brief : {};
  const pkg = aiPackaging && typeof aiPackaging === 'object' ? aiPackaging : {};
  const title = sanitizeSocialTitle(_pickFirstString(pkg.title), safeBrief);
  const text = sanitizeSocialDescription(_pickFirstString(pkg.text, pkg.description, pkg.caption), safeBrief, title);
  const hasAiTags = (Array.isArray(pkg.hashtags) && pkg.hashtags.length > 0)
    || (typeof pkg.hashtags === 'string' && pkg.hashtags.trim().length > 0);
  const hashtags = sanitizeHashtags(hasAiTags ? pkg.hashtags : safeBrief.hashtags, safeBrief);
  return { version: 1, title, text, hashtags };
}

function extractValidHtmlDocument(rawOutput) {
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

/**
 * Local authoring step using the user's own local Claude or Codex CLI (never server AI credentials).
 * - Automatically falls back from Claude -> Codex (and vice versa) if one CLI fails or hits its usage limit.
 * - NEVER silently falls back to a static black text slide in real runs (!dryRun): fails cleanly instead.
 * - Crafts social-adapted marketing packaging from (1) reel content/script, (2) Hero/brand context, and (3) user inputs.
 */
export async function runLocalAuthoring({
  bundle,
  workDir,
  hostInfo,
  dryRun = false,
  platform = process.platform,
  resumeSessionId = null,
  resumeProvider = null,
  onSessionId = null,
  runProcessFn = runProcess,
  log = () => {},
}) {
  mkdirSync(workDir, { recursive: true });
  const htmlPath = path.join(workDir, 'scene.html');
  const pkgPath = path.join(workDir, 'packaging.json');
  const brief = bundle?.brief || {};

  if (dryRun) {
    const packaging = buildSanitizedPackaging(null, brief);
    atomicWriteFile(htmlPath, defaultSceneHtml(bundle));
    atomicWriteFile(pkgPath, JSON.stringify(packaging, null, 2));
    return { htmlPath, pkgPath, authoredBy: 'dry-run', sessionId: null };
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

  const heroSummary = buildHeroContextSummary(brief);
  const userInputs = [brief.reel_wishes, brief.notes, brief.director_notes]
    .map((v) => _cleanLine(v))
    .filter(Boolean)
    .join(' | ')
    .slice(0, 1200);
  const cleanHintTitle = sanitizeSocialTitle(brief.title, brief);

  const prompt = [
    'Generate a single self-contained 1080x1920 vertical HTML5 document (valid HTML starting with <!doctype html> and ending with </html>) for a studio-grade short-form reel.',
    'Do not use external network fonts or rounded pill/bubble boxes around text labels; use crisp, high-contrast typography and dynamic visual layout.',
    'Also embed a JSON block inside <head> using <script type="application/json" id="panfluence-packaging">{"title":"...","text":"...","hashtags":["#..."]}</script> containing platform-adapted social marketing packaging:',
    '  - title: crisp, scroll-stopping social hook (<= 90 chars, NEVER any "// template" suffix or internal run labels)',
    '  - text: punchy social media caption tailored from (1) the reel script/content, (2) the creator Hero/brand context, and (3) any user inputs below (NEVER include raw editing instructions or internal notes)',
    '  - hashtags: 3-8 relevant social hashtags.',
    `Topic / Hook Hint: ${cleanHintTitle}`,
    `Script / Content: ${(brief.script_text || '').slice(0, 2400)}`,
    ...(heroSummary ? [`Hero & Brand Context: ${heroSummary}`] : []),
    ...(userInputs ? [`User Inputs / Direction: ${userInputs}`] : []),
    ...(brief.promo_only ? ['Promo Mode: Naturally feature or credit Panfluence in the social caption.'] : []),
    `Accent: ${brief.accent || '#159CFF'}`,
  ].join('\n');

  const resumePrompt = [
    'Continue from where the interrupted session stopped and output the complete self-contained 1080x1920 vertical HTML5 document starting with <!doctype html> and ending with </html> (including the <script type="application/json" id="panfluence-packaging"> block).',
    `Topic / Hook Hint: ${cleanHintTitle}`,
  ].join('\n');

  let validHtml = null;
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
            ['--print', '--resume', resumeSessionId],
            { cwd: workDir, input: resumePrompt, timeoutMs: 120_000, platform },
          );
          rawOut = res.stdout;
          activeSessionId = resumeSessionId;
        } catch (err) {
          if (isResumableJobError(err)) throw err;
          rawOut = '';
        }
      }
      if (!extractValidHtmlDocument(rawOut)) {
        const freshSessionId = randomUUID();
        activeSessionId = freshSessionId;
        if (typeof onSessionId === 'function') {
          onSessionId({ provider: 'claude', session_id: freshSessionId });
        }
        try {
          const res = await runProcessFn(
            hostInfo.claude_path,
            ['--print', '--session-id', freshSessionId],
            { cwd: workDir, input: prompt, timeoutMs: 120_000, platform },
          );
          rawOut = res.stdout;
        } catch (err) {
          if (isResumableJobError(err)) throw err;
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
            { cwd: workDir, input: resumePrompt, timeoutMs: 120_000, platform, onOutput: captureCodexSession },
          );
          rawOut = res.stdout;
          activeSessionId = resumeSessionId;
        } catch (err) {
          if (isResumableJobError(err)) throw err;
          rawOut = '';
        }
      }
      if (!extractValidHtmlDocument(rawOut)) {
        codexTail = '';
        activeSessionId = null;
        try {
          const res = await runProcessFn(
            hostInfo.codex_path,
            ['exec', '-'],
            { cwd: workDir, input: prompt, timeoutMs: 120_000, platform, onOutput: captureCodexSession },
          );
          captureCodexSession(`${res.stdout}\n${res.stderr}`);
          rawOut = res.stdout;
        } catch (err) {
          if (isResumableJobError(err)) throw err;
          failures.push(`codex: ${err?.message || String(err)}`);
          rawOut = '';
        }
      }
    }

    const extracted = extractValidHtmlDocument(rawOut);
    if (extracted) {
      validHtml = extracted;
      authoredBy = provider;
      break;
    }
    if (idx + 1 < providers.length) {
      log(`${provider} authoring did not produce a valid reel; falling back automatically to ${providers[idx + 1]}...`);
    }
  }

  if (!validHtml || !authoredBy) {
    const detail = failures.length ? ` (${failures.join('; ').slice(0, 220)})` : '';
    const authErr = new Error(`Local AI authoring failed — check your Claude/Codex plan limits${detail}`);
    authErr.isAuthoringError = true;
    throw authErr;
  }

  const { html: cleanHtml, packaging: aiPackaging } = extractAndStripPackaging(validHtml);
  const packaging = buildSanitizedPackaging(aiPackaging, brief);
  atomicWriteFile(htmlPath, cleanHtml);
  atomicWriteFile(pkgPath, JSON.stringify(packaging, null, 2));
  return { htmlPath, pkgPath, authoredBy, sessionId: activeSessionId };
}

/**
 * Local 1080x1920 30fps Chromium + ffmpeg render into outDir/reel.mp4 + outDir/poster.jpg.
 */
export async function runLocalRender({
  bundle = null,
  htmlPath,
  outDir,
  runtime,
  audioPath = null,
  durationSeconds = 3,
  ffmpegThreads = computeFfmpegThreads(),
  platform = process.platform,
}) {
  mkdirSync(outDir, { recursive: true });
  const posterPath = path.join(outDir, 'poster.jpg');
  const reelPath = path.join(outDir, 'reel.mp4');

  if (!runtime?.ffmpegPath) {
    throw new Error('ffmpeg is not available locally (install ffmpeg or run without --no-bootstrap)');
  }

  if (runtime.playwrightRef) {
    const mod = runtime.playwrightRef === 'playwright'
      ? await import('playwright')
      : await import(pathToFileURL(runtime.playwrightRef).href);
    const chromium = mod.chromium || mod.default?.chromium;
    if (chromium) {
      const browser = await chromium.launch({ headless: true });
      try { applyPolitePriority(browser.process?.()?.pid, { platform }); } catch {}
      try {
        const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
        await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load', timeout: 30_000 });
        await page.screenshot({ path: posterPath, type: 'jpeg', quality: 90 });
      } finally {
        await browser.close();
      }
    }
  }

  const brief = bundle?.brief || {};
  const metaTitle = _cleanLine(brief.title || 'Panfluence Reel').slice(0, 160);
  const metaCommentParts = [];
  if (bundle?.job_id) metaCommentParts.push(`panfluence_job_id=${bundle.job_id}`);
  const briefExcerpt = buildPromoPreservingExcerpt(brief, { maxChars: 1200, includeTitle: false });
  if (briefExcerpt) metaCommentParts.push(briefExcerpt);
  const metaComment = metaCommentParts.join(' | ');
  const metaArgs = [
    '-metadata', `title=${metaTitle}`,
    ...(metaComment ? ['-metadata', `comment=${metaComment}`] : []),
  ];
  const hasVoiceAudio = Boolean(audioPath && existsSync(audioPath));

  const threadArgs = ['-threads', String(Math.max(1, Number(ffmpegThreads || computeFfmpegThreads())))];
  if (existsSync(posterPath)) {
    const audioInputArgs = hasVoiceAudio
      ? ['-i', audioPath]
      : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', String(durationSeconds)];
    await runProcess(runtime.ffmpegPath, [
      '-y',
      '-loop', '1',
      '-i', posterPath,
      ...audioInputArgs,
      ...threadArgs,
      '-r', '30',
      '-vf', 'scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,format=yuv420p',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k',
      ...metaArgs,
      '-movflags', '+faststart',
      '-shortest',
      reelPath,
    ], { cwd: outDir, timeoutMs: 180_000, platform, polite: true });
  } else {
    const videoSrc = hasVoiceAudio
      ? 'color=c=0x0B0D12:s=1080x1920:r=30'
      : `color=c=0x0B0D12:s=1080x1920:r=30:d=${durationSeconds}`;
    const audioInputArgs = hasVoiceAudio
      ? ['-i', audioPath]
      : ['-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo:d=${durationSeconds}`];
    await runProcess(runtime.ffmpegPath, [
      '-y',
      '-f', 'lavfi', '-i', videoSrc,
      ...audioInputArgs,
      ...threadArgs,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k',
      ...metaArgs,
      '-movflags', '+faststart',
      '-shortest',
      reelPath,
    ], { cwd: outDir, timeoutMs: 180_000, platform, polite: true });
  }

  return {
    reelPath,
    posterPath: existsSync(posterPath) ? posterPath : null,
  };
}

function toRelPosix(jobRoot, fullPath) {
  const rel = path.relative(jobRoot, fullPath).split(path.sep).join('/');
  safeJobPath(jobRoot, rel);
  return rel;
}

function safeRemoveDir(dirPath) {
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
}

/**
 * Full isolated per-job checkpointed pipeline:
 *   bundle -> voice -> author (with session --resume) -> render -> upload -> complete -> cleanup.
 *
 * Resilience invariant:
 *   NEVER deletes ~/.panfluence/jobs/<job_id>/ on crash, SIGTERM, sleep, reboot, network drop, or lease expiry.
 *   ONLY deletes ~/.panfluence/jobs/<job_id>/ after POST /complete returns 200, job is cancelled, or terminal /fail.
 */
export async function executeJob({
  client,
  claim,
  runtime,
  hostInfo,
  dryRun = false,
  ffmpegThreads = computeFfmpegThreads(hostInfo?.cpu_count),
  authorFn = runLocalAuthoring,
  voiceFn = prepareVoiceTrack,
  renderFn = runLocalRender,
  log = () => {},
}) {
  const { job_id: jobId, lease_token: leaseToken } = claim;
  const jobRoot = safeJobPath(runtime.jobsDir, jobId);
  const inputsDir = path.join(jobRoot, 'inputs');
  const workDir = path.join(jobRoot, 'work');
  const outDir = path.join(jobRoot, 'out');
  mkdirSync(inputsDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const existingCp = readCheckpoint(jobRoot, jobId);
  const checkpoint = existingCp || createEmptyCheckpoint(jobId);
  const verified = await verifyCheckpointArtifacts(jobRoot, existingCp, { currentLeaseToken: leaseToken });

  // Immediately prune invalidated and downstream stages so a subsequent crash cannot resurrect stale artifacts.
  if (existingCp) {
    let pruned = false;
    if (!verified.bundleValid) {
      pruned = pruneCheckpointFrom(checkpoint, 'bundle', { keepAuthorSession: false });
    } else if (!verified.voiceValid) {
      pruned = pruneCheckpointFrom(checkpoint, 'voice', { keepAuthorSession: false });
    } else if (!verified.authorValid) {
      pruned = pruneCheckpointFrom(checkpoint, 'author', { keepAuthorSession: true });
    } else if (!verified.renderValid) {
      pruned = pruneCheckpointFrom(checkpoint, 'render', { keepAuthorSession: true });
    } else if (!verified.uploadValid) {
      pruned = pruneCheckpointFrom(checkpoint, 'upload', { keepAuthorSession: true });
    }
    if (pruned) {
      writeCheckpoint(jobRoot, checkpoint);
    }
  }

  const startedAt = Date.now();
  let currentStage = 'bundle';

  const reportBestEffort = async (stage, percent, message, checkpointStage = null) => {
    try {
      await client.reportProgress(jobId, {
        leaseToken,
        stage,
        percent,
        message,
        checkpointStage,
      });
    } catch (err) {
      if (isJobCancelledError(err) || isLeaseExpiredError(err) || (err instanceof WorkerApiError && err.fatal)) {
        throw err;
      }
      log(`Progress report warning (${stage}): ${err?.message || String(err)}`);
    }
  };

  try {
    // ---- Stage 1: bundle
    currentStage = 'bundle';
    let bundle;
    let downloadedAssets;
    if (verified.bundleValid) {
      bundle = verified.bundle;
      downloadedAssets = verified.downloadedAssets;
      log(`Resuming job ${jobId}: skipping completed stage 'bundle' (checksums verified)`);
    } else {
      await reportBestEffort('preparing', 10, 'Downloading job bundle');
      bundle = await client.getBundle(jobId, leaseToken);
      downloadedAssets = [];
      const assetCheckpoints = [];
      for (const asset of (bundle.assets || [])) {
        const dest = safeJobPath(inputsDir, asset.name);
        mkdirSync(path.dirname(dest), { recursive: true });
        const bytes = await client.downloadFile(asset.url, dest);
        const digest = await computeFileSha256(dest);
        downloadedAssets.push({ ...asset, localPath: dest, downloadedBytes: bytes });
        assetCheckpoints.push({
          name: asset.name,
          kind: asset.kind || 'asset',
          rel_path: toRelPosix(jobRoot, dest),
          sha256: digest.sha256,
          bytes: digest.bytes,
        });
      }
      const bundleFilePath = path.join(jobRoot, 'bundle.json');
      const sanitizedBundle = {
        job_id: bundle.job_id || jobId,
        brief: bundle.brief || {},
        template: bundle.template || null,
        assets: (bundle.assets || []).map(({ url: _dropUrl, ...rest }) => rest),
      };
      atomicWriteFile(bundleFilePath, JSON.stringify(sanitizedBundle, null, 2) + '\n');
      const bundleDigest = await computeFileSha256(bundleFilePath);
      checkpoint.stages.bundle = {
        completed_at: new Date().toISOString(),
        bundle_file: 'bundle.json',
        bundle_sha256: bundleDigest.sha256,
        assets: assetCheckpoints,
      };
      pruneDownstreamStages(checkpoint, 'bundle');
      writeCheckpoint(jobRoot, checkpoint);
      await reportBestEffort('preparing', 15, 'Job bundle cached', 'bundle');
    }

    // ---- Stage 2: voice
    currentStage = 'voice';
    let voiceResult;
    if (verified.voiceValid) {
      voiceResult = verified.voiceResult;
      log(`Resuming job ${jobId}: skipping completed stage 'voice' (checksum verified)`);
    } else {
      await reportBestEffort('voice', 22, 'Preparing local voice track');
      const sourceAsset = downloadedAssets.find((a) => a.kind === 'source' && a.localPath && existsSync(a.localPath));
      voiceResult = await voiceFn({
        brief: bundle.brief || {},
        sourceAudioPath: sourceAsset ? sourceAsset.localPath : null,
        workDir,
        runtime,
        dryRun,
        log,
      });
      let voiceRelPath = null;
      let voiceSha256 = null;
      let voiceBytes = 0;
      if (voiceResult?.audioPath && existsSync(voiceResult.audioPath)) {
        voiceRelPath = toRelPosix(jobRoot, voiceResult.audioPath);
        const vDigest = await computeFileSha256(voiceResult.audioPath);
        voiceSha256 = vDigest.sha256;
        voiceBytes = vDigest.bytes;
      }
      checkpoint.stages.voice = {
        completed_at: new Date().toISOString(),
        engine: voiceResult?.engine || 'none',
        voice_id: voiceResult?.voiceId || '',
        rel_path: voiceRelPath,
        sha256: voiceSha256,
        bytes: voiceBytes,
      };
      pruneDownstreamStages(checkpoint, 'voice');
      writeCheckpoint(jobRoot, checkpoint);
      await reportBestEffort('voice', 28, 'Local voice track ready', 'voice');
    }

    // ---- Stage 3: author
    currentStage = 'author';
    let authored;
    if (verified.authorValid) {
      authored = verified.authored;
      log(`Resuming job ${jobId}: skipping completed stage 'author' (checksums verified)`);
    } else {
      const resumeSess = verified.authorSession;
      await reportBestEffort(
        'authoring',
        30,
        resumeSess ? 'Resuming local authoring session' : 'Authoring scene locally',
      );
      authored = await authorFn({
        bundle,
        inputsDir,
        downloadedAssets,
        workDir,
        hostInfo,
        dryRun,
        log,
        resumeSessionId: resumeSess?.session_id || null,
        resumeProvider: resumeSess?.provider || null,
        onSessionId: (sess) => {
          if (sess && sess.session_id) {
            checkpoint.author_session = {
              provider: String(sess.provider || ''),
              session_id: String(sess.session_id),
              started_at: new Date().toISOString(),
            };
            writeCheckpoint(jobRoot, checkpoint);
          }
        },
      });
      const htmlDigest = await computeFileSha256(authored.htmlPath);
      const pkgDigest = await computeFileSha256(authored.pkgPath);
      checkpoint.stages.author = {
        completed_at: new Date().toISOString(),
        authored_by: authored.authoredBy || 'local',
        session_id: authored.sessionId || checkpoint.author_session?.session_id || null,
        html_rel_path: toRelPosix(jobRoot, authored.htmlPath),
        html_sha256: htmlDigest.sha256,
        pkg_rel_path: toRelPosix(jobRoot, authored.pkgPath),
        pkg_sha256: pkgDigest.sha256,
      };
      pruneDownstreamStages(checkpoint, 'author');
      writeCheckpoint(jobRoot, checkpoint);
      await reportBestEffort('authoring', 55, 'Local authoring complete', 'author');
    }

    // ---- Stage 4: render
    currentStage = 'render';
    let rendered;
    if (verified.renderValid) {
      rendered = verified.rendered;
      log(`Resuming job ${jobId}: skipping completed stage 'render' (checksum verified)`);
    } else {
      await reportBestEffort('rendering', 65, 'Rendering 1080x1920 30fps reel locally');
      rendered = await renderFn({
        bundle,
        htmlPath: authored.htmlPath,
        outDir,
        runtime,
        audioPath: voiceResult?.audioPath || null,
        ffmpegThreads,
        dryRun,
      });
      const reelHashPre = await fileHashes(rendered.reelPath);
      let posterHashPre = null;
      let posterRelPath = null;
      if (rendered.posterPath && existsSync(rendered.posterPath)) {
        posterHashPre = await fileHashes(rendered.posterPath);
        posterRelPath = toRelPosix(jobRoot, rendered.posterPath);
      }
      checkpoint.stages.render = {
        completed_at: new Date().toISOString(),
        reel_rel_path: toRelPosix(jobRoot, rendered.reelPath),
        reel_sha256: reelHashPre.sha256,
        reel_md5: reelHashPre.md5,
        reel_bytes: reelHashPre.bytes,
        poster_rel_path: posterRelPath,
        poster_sha256: posterHashPre ? posterHashPre.sha256 : null,
        poster_md5: posterHashPre ? posterHashPre.md5 : null,
      };
      pruneDownstreamStages(checkpoint, 'render');
      writeCheckpoint(jobRoot, checkpoint);
      await reportBestEffort('rendering', 85, 'Local render complete', 'render');
    }

    // ---- Stage 5: upload + complete
    currentStage = 'upload';
    const reelHash = await fileHashes(rendered.reelPath);
    const hasPosterFile = Boolean(rendered.posterPath && existsSync(rendered.posterPath));
    const posterHash = hasPosterFile ? await fileHashes(rendered.posterPath) : null;
    const hasPkgFile = Boolean(authored.pkgPath && existsSync(authored.pkgPath));
    let uploadedPkg = Boolean(verified.uploadValid && checkpoint.stages.upload?.has_packaging);

    if (verified.uploadValid) {
      log(`Resuming job ${jobId}: skipping completed stage 'upload' on active lease`);
    } else {
      await reportBestEffort('uploading', 90, 'Uploading rendered reel');
      const filesToRequest = ['reel.mp4'];
      if (hasPosterFile) filesToRequest.push('poster.jpg');
      if (hasPkgFile) filesToRequest.push('packaging.json');

      const uploadAll = async () => {
        const uploadPlan = await client.getUploadUrls(jobId, { leaseToken, files: filesToRequest });
        const uploads = uploadPlan.uploads || {};
        await client.uploadFile(
          uploads['reel.mp4'].url,
          rendered.reelPath,
          uploads['reel.mp4'].content_type || 'video/mp4',
          uploads['reel.mp4'].headers || {},
        );
        if (hasPosterFile && uploads['poster.jpg']) {
          await client.uploadFile(
            uploads['poster.jpg'].url,
            rendered.posterPath,
            uploads['poster.jpg'].content_type || 'image/jpeg',
            uploads['poster.jpg'].headers || {},
          );
        }
        uploadedPkg = false;
        if (hasPkgFile && uploads['packaging.json']) {
          await client.uploadFile(
            uploads['packaging.json'].url,
            authored.pkgPath,
            uploads['packaging.json'].content_type || 'application/json',
            uploads['packaging.json'].headers || {},
          );
          uploadedPkg = true;
        }
      };

      try {
        await uploadAll();
      } catch (err) {
        // If a prior PUT retry raced with GCS generation-match (HTTP 412), request a fresh nonce once and upload cleanly.
        if (err instanceof WorkerApiError && err.status === 412) {
          log(`Upload generation conflict (HTTP 412) on ${jobId}; requesting fresh signed upload URLs...`);
          await uploadAll();
        } else {
          throw err;
        }
      }

      checkpoint.stages.upload = {
        completed_at: new Date().toISOString(),
        lease_token: leaseToken,
        reel_sha256: reelHash.sha256,
        poster_sha256: posterHash ? posterHash.sha256 : null,
        has_poster: Boolean(posterHash),
        has_packaging: uploadedPkg,
      };
      pruneDownstreamStages(checkpoint, 'upload');
      writeCheckpoint(jobRoot, checkpoint);
      await reportBestEffort('uploading', 95, 'Uploaded rendered reel', 'upload');
    }

    const done = await client.completeJob(jobId, {
      lease_token: leaseToken,
      reel_sha256: reelHash.sha256,
      reel_md5: reelHash.md5,
      poster_sha256: posterHash ? posterHash.sha256 : null,
      poster_md5: posterHash ? posterHash.md5 : null,
      has_poster: Boolean(posterHash),
      has_packaging: uploadedPkg,
      metrics: {
        local_wall_s: Math.round(((Date.now() - startedAt) / 1000) * 100) / 100,
        authored_by: authored.authoredBy || 'local',
        voice_engine: voiceResult?.engine || 'none',
        voice_id: voiceResult?.voiceId || '',
        resumed_from_checkpoint: Boolean(existingCp),
      },
    });
    log(`Completed job ${jobId} -> ${done.status} (${reelHash.bytes} bytes)`);
    // ONLY clean up ~/.panfluence/jobs/<job_id>/ AFTER POST /complete succeeds with HTTP 200!
    safeRemoveDir(jobRoot);
    return done;
  } catch (err) {
    if (isJobCancelledError(err)) {
      log(`Job ${jobId} was cancelled or removed on server; cleaning up local checkpoint.`);
      safeRemoveDir(jobRoot);
      throw err;
    }
    if (isResumableJobError(err)) {
      log(`Preserving local checkpoint for job ${jobId} after recoverable interruption (${err?.message || String(err)})`);
      throw err;
    }
    let failRes = null;
    try {
      failRes = await client.failJob(jobId, {
        leaseToken,
        error: err?.message || String(err),
        stage: currentStage || 'local_worker',
        retryable: false,
      });
    } catch {
      // If /fail itself failed (e.g. network dropped), preserve jobRoot so nothing is lost.
      failRes = null;
    }
    if (failRes && failRes.requeued !== true) {
      safeRemoveDir(jobRoot);
    }
    throw err;
  }
}
