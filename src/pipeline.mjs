import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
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
import { runV2Director } from './director.mjs';
import { safeJobPath, spawnTool, terminateProcessTree, WorkerInterruptedError } from './platform.mjs';
import { renderV2Timeline } from './render.mjs';
import { computeFfmpegThreads } from './resources.mjs';
import { buildWordsManifest, extractSourceContactSheet } from './transcribe.mjs';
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

export { WorkerInterruptedError };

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

export function runProcess(cmdPath, args, { cwd, input = null, timeoutMs = 180_000, platform = process.platform, polite = false, onOutput = null } = {}) {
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
      terminateProcessTree(child, { platform });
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

const INTERNAL_INSTRUCTION_RE = /(?:^|\n|\|)\s*(?:editing instructions?|director(?:'s)? notes?|reel wishes?|template(?:\s+notes?)?|internal notes?)\s*[:\-].*/gim;

function _pickFirstString(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

export function sanitizeSocialTitle(rawTitle, brief = {}) {
  const safeBrief = brief && typeof brief === 'object' ? brief : {};
  const cleanCandidate = (val) => {
    let s = _cleanLine(val);
    if (!s) return '';
    s = s.replace(/(?:^|\s)\/\/.*$/, '').trim();
    s = s.replace(/(?:\s*[·•|—]\s*|\s+-\s+)(?:\d+\s*s(?:ec)?\s+test|edited\s+by\b[^·•|]*|local\s+worker\b[^·•|]*|draft\b[^·•|]*)/gi, '').trim();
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

export function sanitizeSocialDescription(rawText, brief = {}, fallbackTitle = '') {
  const safeBrief = brief && typeof brief === 'object' ? brief : {};
  const stripLeaks = (val) => {
    let s = String(val || '').replace(/\r\n?/g, '\n');
    s = s.replace(INTERNAL_INSTRUCTION_RE, '').trim();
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

/**
 * Stage 2 — Local V2 Agentic Director authoring (delegates to src/director.mjs).
 */
export async function runLocalAuthoring({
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
  runProcessFn = runProcess,
  log = () => {},
}) {
  return await runV2Director({
    bundle,
    downloadedAssets,
    voiceResult,
    wordsManifest,
    sourceContactPath,
    workDir,
    inputsDir,
    runtime,
    hostInfo,
    dryRun,
    platform,
    resumeSessionId,
    resumeProvider,
    onSessionId,
    runProcessFn,
    isResumableJobErrorFn: isResumableJobError,
    buildSanitizedPackagingFn: buildSanitizedPackaging,
    extractAndStripPackagingFn: extractAndStripPackaging,
    buildHeroContextSummaryFn: buildHeroContextSummary,
    sanitizeSocialTitleFn: sanitizeSocialTitle,
    log,
  });
}

/**
 * Stage 3 & 4 — True 30fps Deterministic Chromium Seek-Walk Compositor + Pro Audio Mix + Quality Gate.
 * ZERO -loop 1 static slideshows!
 */
export async function runLocalRender({
  bundle = null,
  htmlPath,
  workDir = null,
  inputsDir = null,
  outDir,
  runtime,
  audioPath = null,
  wordsManifest = null,
  mixManifest = null,
  durationSeconds = null,
  width = null,
  height = null,
  fps = null,
  ffmpegThreads = computeFfmpegThreads(),
  platform = process.platform,
  onProgress = null,
  log = () => {},
}) {
  return await renderV2Timeline({
    bundle,
    htmlPath,
    workDir,
    inputsDir,
    outDir,
    runtime,
    audioPath,
    wordsManifest,
    mixManifest,
    durationSeconds,
    width,
    height,
    fps,
    ffmpegThreads,
    platform,
    buildPromoExcerptFn: buildPromoPreservingExcerpt,
    onProgress,
    log,
  });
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

function collectBundleAssets(bundle) {
  const out = [];
  for (const list of [bundle?.assets, bundle?.template_assets, bundle?.audio_assets]) {
    if (Array.isArray(list)) {
      for (const a of list) {
        if (a && typeof a === 'object' && a.url) out.push(a);
      }
    }
  }
  return out;
}

/**
 * Full isolated per-job checkpointed V2 pipeline:
 *   bundle -> voice + word timestamps -> V2 Director (multi-turn + visual self-check) ->
 *   30fps Chromium seek-walk compositor + pro EBU R128 audio mix + hard animated quality gate ->
 *   upload -> complete -> cleanup.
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
  transcribeFn = buildWordsManifest,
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
    // ---- Stage 1: bundle (download source, template visuals/fonts, curated music/SFX, user assets)
    currentStage = 'bundle';
    let bundle;
    let downloadedAssets;
    if (verified.bundleValid) {
      bundle = verified.bundle;
      downloadedAssets = verified.downloadedAssets;
      log(`Resuming job ${jobId}: skipping completed stage 'bundle' (checksums verified)`);
    } else {
      await reportBestEffort('preparing', 10, 'Downloading V2 job bundle & assets');
      bundle = await client.getBundle(jobId, leaseToken);
      const allBundleAssets = collectBundleAssets(bundle);
      downloadedAssets = [];
      const assetCheckpoints = [];
      for (const asset of allBundleAssets) {
        const dest = safeJobPath(inputsDir, asset.name);
        mkdirSync(path.dirname(dest), { recursive: true });
        const bytes = await client.downloadFile(asset.url, dest, { leaseToken });
        const digest = await computeFileSha256(dest);
        const { url: _dropUrl, ...metaWithoutUrl } = asset;
        downloadedAssets.push({ ...metaWithoutUrl, localPath: dest, downloadedBytes: bytes });
        assetCheckpoints.push({
          ...metaWithoutUrl,
          kind: asset.kind || 'asset',
          rel_path: toRelPosix(jobRoot, dest),
          sha256: digest.sha256,
          bytes: digest.bytes,
        });
      }
      const bundleFilePath = path.join(jobRoot, 'bundle.json');
      const stripUrls = (arr) => (Array.isArray(arr) ? arr.map(({ url: _u, ...rest }) => rest) : []);
      const sanitizedBundle = {
        bundle_version: bundle.bundle_version || 2,
        job_id: bundle.job_id || jobId,
        render_profile: bundle.render_profile || { width: 1080, height: 1920, fps: 30 },
        brief: bundle.brief || {},
        template: bundle.template || null,
        assets: stripUrls(bundle.assets),
        template_assets: stripUrls(bundle.template_assets),
        audio_assets: stripUrls(bundle.audio_assets),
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

    // ---- Stage 2: voice + exact word timestamps (+ source contact sheet in Edit mode)
    currentStage = 'voice';
    let voiceResult;
    let wordsManifest = null;
    let sourceContactPath = null;
    if (verified.voiceValid) {
      voiceResult = verified.voiceResult;
      wordsManifest = voiceResult?.wordsManifest || null;
      sourceContactPath = voiceResult?.sourceContactPath || null;
      log(`Resuming job ${jobId}: skipping completed stage 'voice' (checksum verified)`);
    } else {
      await reportBestEffort('voice', 20, 'Preparing local voice track & word timestamps');
      const sourceAsset = downloadedAssets.find((a) => a.kind === 'source' && a.localPath && existsSync(a.localPath));
      voiceResult = await voiceFn({
        brief: bundle.brief || {},
        sourceAudioPath: sourceAsset ? sourceAsset.localPath : null,
        workDir,
        runtime,
        dryRun,
        log,
      });

      const fps = Number(bundle?.render_profile?.fps) || 30;
      const scriptText = String(bundle?.brief?.script_text || '').trim();
      const wordsRes = await transcribeFn({
        audioPath: voiceResult?.audioPath || null,
        sourceVideoPath: sourceAsset ? sourceAsset.localPath : null,
        scriptText,
        nativeWordTimings: voiceResult?.wordTimings || null,
        language: bundle?.brief?.language || voiceResult?.language || 'en',
        fps,
        fallbackDurationS: dryRun ? 4.0 : 6.0,
        workDir,
        runtime,
        log,
      });
      wordsManifest = wordsRes?.manifest || null;

      if (sourceAsset && runtime?.ffmpegPath && !dryRun) {
        try {
          sourceContactPath = await extractSourceContactSheet(
            sourceAsset.localPath,
            path.join(workDir, 'source_contact.jpg'),
            { ffmpegPath: runtime.ffmpegPath, durationS: wordsManifest?.duration_s || 0 },
          );
        } catch (err) {
          log(`Source contact sheet warning: ${err?.message || String(err)}`);
        }
      }

      let voiceRelPath = null;
      let voiceSha256 = null;
      let voiceBytes = 0;
      if (voiceResult?.audioPath && existsSync(voiceResult.audioPath)) {
        voiceRelPath = toRelPosix(jobRoot, voiceResult.audioPath);
        const vDigest = await computeFileSha256(voiceResult.audioPath);
        voiceSha256 = vDigest.sha256;
        voiceBytes = vDigest.bytes;
      }
      let wordsRelPath = null;
      let wordsSha256 = null;
      if (wordsRes?.wordsPath && existsSync(wordsRes.wordsPath)) {
        wordsRelPath = toRelPosix(jobRoot, wordsRes.wordsPath);
        wordsSha256 = (await computeFileSha256(wordsRes.wordsPath)).sha256;
      }
      let scRelPath = null;
      let scSha256 = null;
      if (sourceContactPath && existsSync(sourceContactPath)) {
        scRelPath = toRelPosix(jobRoot, sourceContactPath);
        scSha256 = (await computeFileSha256(sourceContactPath)).sha256;
      }

      checkpoint.stages.voice = {
        completed_at: new Date().toISOString(),
        engine: voiceResult?.engine || 'none',
        voice_id: voiceResult?.voiceId || '',
        rel_path: voiceRelPath,
        sha256: voiceSha256,
        bytes: voiceBytes,
        words_rel_path: wordsRelPath,
        words_sha256: wordsSha256,
        source_contact_rel_path: scRelPath,
        source_contact_sha256: scSha256,
      };
      pruneDownstreamStages(checkpoint, 'voice');
      writeCheckpoint(jobRoot, checkpoint);
      await reportBestEffort('voice', 28, 'Voice track & word timestamps ready', 'voice');
    }

    // ---- Stage 3: V2 Director (agentic multi-turn Claude/Codex + visual self-check)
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
        resumeSess ? 'Resuming local V2 Director session' : 'Directing animated V2 reel locally',
      );
      authored = await authorFn({
        bundle,
        inputsDir,
        downloadedAssets,
        voiceResult,
        wordsManifest,
        sourceContactPath,
        workDir,
        runtime,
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
      let mixRelPath = null;
      let mixSha256 = null;
      if (authored.mixPath && existsSync(authored.mixPath)) {
        mixRelPath = toRelPosix(jobRoot, authored.mixPath);
        mixSha256 = (await computeFileSha256(authored.mixPath)).sha256;
      }
      checkpoint.stages.author = {
        completed_at: new Date().toISOString(),
        authored_by: authored.authoredBy || 'local',
        session_id: authored.sessionId || checkpoint.author_session?.session_id || null,
        html_rel_path: toRelPosix(jobRoot, authored.htmlPath),
        html_sha256: htmlDigest.sha256,
        pkg_rel_path: toRelPosix(jobRoot, authored.pkgPath),
        pkg_sha256: pkgDigest.sha256,
        mix_rel_path: mixRelPath,
        mix_sha256: mixSha256,
      };
      pruneDownstreamStages(checkpoint, 'author');
      writeCheckpoint(jobRoot, checkpoint);
      await reportBestEffort('authoring', 55, 'V2 Director composition complete', 'author');
    }

    // ---- Stage 4: 30fps Chromium seek-walk compositor + pro audio mix + quality gate
    currentStage = 'render';
    let rendered;
    if (verified.renderValid) {
      rendered = verified.rendered;
      log(`Resuming job ${jobId}: skipping completed stage 'render' (checksum verified)`);
    } else {
      await reportBestEffort('rendering', 65, 'Rendering 30fps animated V2 reel locally');
      let lastReportedPct = 65;
      rendered = await renderFn({
        bundle,
        htmlPath: authored.htmlPath,
        workDir,
        inputsDir,
        outDir,
        runtime,
        audioPath: voiceResult?.audioPath || null,
        wordsManifest,
        mixManifest: authored.mixManifest || null,
        ffmpegThreads,
        dryRun,
        log,
        onProgress: (frame, total) => {
          const pct = Math.min(84, 65 + Math.floor((frame / Math.max(1, total)) * 19));
          if (pct >= lastReportedPct + 6) {
            lastReportedPct = pct;
            reportBestEffort('rendering', pct, `Rendering frame ${frame}/${total} @ 30fps`).catch(() => {});
          }
        },
      });
      const reelHashPre = await fileHashes(rendered.reelPath);
      let posterHashPre = null;
      if (rendered.posterPath && existsSync(rendered.posterPath)) {
        posterHashPre = await fileHashes(rendered.posterPath);
      }
      checkpoint.stages.render = {
        completed_at: new Date().toISOString(),
        reel_rel_path: toRelPosix(jobRoot, rendered.reelPath),
        reel_sha256: reelHashPre.sha256,
        reel_md5: reelHashPre.md5,
        reel_bytes: reelHashPre.bytes,
        poster_rel_path: posterHashPre ? toRelPosix(jobRoot, rendered.posterPath) : null,
        poster_sha256: posterHashPre ? posterHashPre.sha256 : null,
        poster_md5: posterHashPre ? posterHashPre.md5 : null,
        fps: rendered.fps || 30,
        width: rendered.width || 1080,
        height: rendered.height || 1920,
        duration_s: Number(rendered.durationS || 0),
        total_frames: Number(rendered.totalFrames || 0),
        audio_mix: rendered.audioMix || null,
        quality_gate: rendered.qualityGate || null,
      };
      pruneDownstreamStages(checkpoint, 'render');
      writeCheckpoint(jobRoot, checkpoint);
      await reportBestEffort('rendering', 85, 'Local 30fps V2 render verified', 'render');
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
      await reportBestEffort('uploading', 90, 'Uploading rendered V2 reel');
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
        engine_version: 'local_v2',
        local_wall_s: Math.round(((Date.now() - startedAt) / 1000) * 100) / 100,
        authored_by: authored.authoredBy || 'local',
        voice_engine: voiceResult?.engine || 'none',
        voice_id: voiceResult?.voiceId || '',
        words_method: wordsManifest?.method || 'none',
        fps: rendered.fps || 30,
        width: rendered.width || 1080,
        height: rendered.height || 1920,
        duration_s: rendered.durationS || wordsManifest?.duration_s || 0,
        total_frames: rendered.totalFrames || 0,
        has_music: Boolean(rendered.audioMix?.hasMusic),
        sfx_count: Number(rendered.audioMix?.sfxCount || 0),
        motion_mad: Number(rendered.qualityGate?.maxMotionMad || 0),
        resumed_from_checkpoint: Boolean(existingCp),
      },
    });
    log(`Completed job ${jobId} -> ${done.status} (${reelHash.bytes} bytes)`);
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
      failRes = null;
    }
    if (failRes && failRes.requeued !== true) {
      safeRemoveDir(jobRoot);
    }
    throw err;
  }
}
