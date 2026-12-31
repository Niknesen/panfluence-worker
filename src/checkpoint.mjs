// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { safeJobPath } from './platform.mjs';

export const CHECKPOINT_VERSION = 1;
export const STAGE_ORDER = Object.freeze(['bundle', 'voice', 'author', 'render', 'upload']);

export function checkpointPath(jobRoot) {
  return path.join(jobRoot, 'checkpoint.json');
}

/**
 * Atomically write a UTF-8 file in the same directory and rename into place.
 * Prevents partial/corrupt checkpoint.json or config.json on sudden power loss or SIGKILL.
 */
export function atomicWriteFile(filePath, content, { mode = null, platform = process.platform } = {}) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpName = `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  try {
    const writeOpts = { encoding: 'utf8' };
    if (mode !== null && platform !== 'win32') {
      writeOpts.mode = mode;
    }
    writeFileSync(tmpPath, content, writeOpts);
    if (mode !== null && platform !== 'win32') {
      chmodSync(tmpPath, mode);
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        renameSync(tmpPath, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (platform !== 'win32' || (err?.code !== 'EPERM' && err?.code !== 'EBUSY')) {
          throw err;
        }
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
        } catch {
          // fallback if SharedArrayBuffer is unavailable
        }
      }
    }
    if (lastErr) throw lastErr;
    if (mode !== null && platform !== 'win32') {
      chmodSync(filePath, mode);
    }
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

export async function computeFileSha256(filePath) {
  const sha = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    bytes += chunk.length;
    sha.update(chunk);
  }
  return { sha256: sha.digest('hex'), bytes };
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidSessionId(value) {
  return typeof value === 'string' && SAFE_SESSION_ID_RE.test(value.trim());
}

export function createEmptyCheckpoint(jobId) {
  return {
    version: CHECKPOINT_VERSION,
    job_id: String(jobId),
    updated_at: new Date().toISOString(),
    last_completed_stage: null,
    author_session: null,
    stages: {},
  };
}

function recomputeLastCompletedStage(stages) {
  let last = null;
  for (const s of STAGE_ORDER) {
    if (stages && stages[s] && typeof stages[s] === 'object') {
      last = s;
    } else {
      break;
    }
  }
  return last;
}

/**
 * Remove `startStage` and all downstream stages from `checkpoint.stages`.
 * Clears `author_session` whenever `bundle` or `voice` is invalidated (or when `keepAuthorSession` is false).
 * Returns true if the checkpoint object was mutated.
 */
export function pruneCheckpointFrom(checkpoint, startStage, { keepAuthorSession = false } = {}) {
  if (!checkpoint || typeof checkpoint !== 'object') return false;
  const idx = STAGE_ORDER.indexOf(startStage);
  if (idx === -1) return false;
  if (!checkpoint.stages || typeof checkpoint.stages !== 'object') {
    checkpoint.stages = {};
  }
  let changed = false;
  for (let i = idx; i < STAGE_ORDER.length; i += 1) {
    const key = STAGE_ORDER[i];
    if (Object.prototype.hasOwnProperty.call(checkpoint.stages, key)) {
      delete checkpoint.stages[key];
      changed = true;
    }
  }
  if ((idx <= 1 || !keepAuthorSession) && checkpoint.author_session !== null && checkpoint.author_session !== undefined) {
    checkpoint.author_session = null;
    changed = true;
  }
  const nextLast = recomputeLastCompletedStage(checkpoint.stages);
  if (checkpoint.last_completed_stage !== nextLast) {
    checkpoint.last_completed_stage = nextLast;
    changed = true;
  }
  return changed;
}

/**
 * Remove all stages strictly downstream of `completedStage` and update `last_completed_stage`.
 * Clears `author_session` whenever `bundle` or `voice` is rewritten.
 */
export function pruneDownstreamStages(checkpoint, completedStage) {
  if (!checkpoint || typeof checkpoint !== 'object') return false;
  const idx = STAGE_ORDER.indexOf(completedStage);
  if (idx === -1) return false;
  if (!checkpoint.stages || typeof checkpoint.stages !== 'object') {
    checkpoint.stages = {};
  }
  let changed = false;
  for (let i = idx + 1; i < STAGE_ORDER.length; i += 1) {
    const key = STAGE_ORDER[i];
    if (Object.prototype.hasOwnProperty.call(checkpoint.stages, key)) {
      delete checkpoint.stages[key];
      changed = true;
    }
  }
  if (idx <= 1 && checkpoint.author_session !== null && checkpoint.author_session !== undefined) {
    checkpoint.author_session = null;
    changed = true;
  }
  if (checkpoint.last_completed_stage !== completedStage) {
    checkpoint.last_completed_stage = completedStage;
    changed = true;
  }
  return changed;
}

export function readCheckpoint(jobRoot, expectedJobId = null) {
  const cpFile = checkpointPath(jobRoot);
  if (!existsSync(cpFile)) return null;
  try {
    const raw = JSON.parse(readFileSync(cpFile, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    if (raw.version !== CHECKPOINT_VERSION) return null;
    if (typeof raw.job_id !== 'string' || !raw.job_id.trim()) return null;
    if (expectedJobId !== null && raw.job_id !== String(expectedJobId)) return null;
    if (!raw.stages || typeof raw.stages !== 'object') {
      raw.stages = {};
    }
    return raw;
  } catch {
    return null;
  }
}

export function writeCheckpoint(jobRoot, checkpoint) {
  const next = {
    version: CHECKPOINT_VERSION,
    job_id: String(checkpoint.job_id),
    updated_at: new Date().toISOString(),
    last_completed_stage: checkpoint.last_completed_stage || null,
    author_session: checkpoint.author_session || null,
    stages: checkpoint.stages && typeof checkpoint.stages === 'object' ? checkpoint.stages : {},
  };
  atomicWriteFile(checkpointPath(jobRoot), JSON.stringify(next, null, 2) + '\n');
  return next;
}

export async function verifyArtifactFile(jobRoot, relPath, expectedSha256) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return { valid: false, fullPath: null };
  }
  if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    return { valid: false, fullPath: null };
  }
  let fullPath;
  try {
    fullPath = safeJobPath(jobRoot, relPath);
  } catch {
    return { valid: false, fullPath: null };
  }
  if (!existsSync(fullPath)) {
    return { valid: false, fullPath };
  }
  try {
    const st = statSync(fullPath);
    if (!st.isFile()) return { valid: false, fullPath };
    const { sha256, bytes } = await computeFileSha256(fullPath);
    return {
      valid: sha256.toLowerCase() === expectedSha256.toLowerCase(),
      fullPath,
      sha256,
      bytes,
    };
  } catch {
    return { valid: false, fullPath };
  }
}

/**
 * Verify persisted checkpoint stages and their local artifact checksums.
 * Any missing or checksum-mismatched artifact safely invalidates that stage so it re-runs.
 */
export async function verifyCheckpointArtifacts(jobRoot, checkpoint, { currentLeaseToken = null } = {}) {
  const result = {
    bundleValid: false,
    voiceValid: false,
    authorValid: false,
    renderValid: false,
    uploadValid: false,
    bundle: null,
    downloadedAssets: [],
    voiceResult: null,
    authored: null,
    rendered: null,
    authorSession: null,
  };
  if (!checkpoint || typeof checkpoint !== 'object') return result;

  const stages = checkpoint.stages || {};

  // 1. Bundle stage
  if (stages.bundle && typeof stages.bundle === 'object') {
    const bMeta = stages.bundle;
    const bFile = await verifyArtifactFile(jobRoot, bMeta.bundle_file || 'bundle.json', bMeta.bundle_sha256);
    if (bFile.valid) {
      let parsedBundle = null;
      try {
        parsedBundle = JSON.parse(readFileSync(bFile.fullPath, 'utf8'));
      } catch {
        parsedBundle = null;
      }
      if (parsedBundle && typeof parsedBundle === 'object') {
        const assets = Array.isArray(bMeta.assets) ? bMeta.assets : [];
        let allAssetsOk = true;
        const verifiedAssets = [];
        for (const a of assets) {
          const v = await verifyArtifactFile(jobRoot, a.rel_path, a.sha256);
          if (!v.valid) {
            allAssetsOk = false;
            break;
          }
          const expectedBytes = Number(a.expected_bytes ?? a.size_bytes);
          if (Number.isSafeInteger(expectedBytes) && expectedBytes > 0 && v.bytes !== expectedBytes) {
            allAssetsOk = false;
            break;
          }
          const expectedSha = typeof a.expected_sha256 === 'string' && /^[0-9a-f]{64}$/i.test(a.expected_sha256.trim())
            ? a.expected_sha256.trim().toLowerCase()
            : null;
          if (expectedSha && v.sha256 !== expectedSha) {
            allAssetsOk = false;
            break;
          }
          verifiedAssets.push({
            ...a,
            localPath: v.fullPath,
            downloadedBytes: v.bytes,
          });
        }
        if (allAssetsOk) {
          result.bundleValid = true;
          result.bundle = parsedBundle;
          result.downloadedAssets = verifiedAssets;
        }
      }
    }
  }

  // 2. Voice stage (requires valid bundle)
  if (result.bundleValid && stages.voice && typeof stages.voice === 'object') {
    const vMeta = stages.voice;
    let audioOk = true;
    let audioFullPath = null;
    if (vMeta.rel_path) {
      const vFile = await verifyArtifactFile(jobRoot, vMeta.rel_path, vMeta.sha256);
      audioOk = vFile.valid;
      audioFullPath = vFile.fullPath;
    }
    if (audioOk) {
      let wordsOk = true;
      let wordsPath = null;
      let wordsManifest = null;
      if (vMeta.words_rel_path) {
        const wFile = await verifyArtifactFile(jobRoot, vMeta.words_rel_path, vMeta.words_sha256);
        if (!wFile.valid) {
          wordsOk = false;
        } else {
          wordsPath = wFile.fullPath;
          try { wordsManifest = JSON.parse(readFileSync(wordsPath, 'utf8')); } catch { wordsOk = false; }
        }
      }
      let scOk = true;
      let sourceContactPath = null;
      if (vMeta.source_contact_rel_path) {
        const sc = await verifyArtifactFile(jobRoot, vMeta.source_contact_rel_path, vMeta.source_contact_sha256);
        if (!sc.valid) {
          scOk = false;
        } else {
          sourceContactPath = sc.fullPath;
        }
      }
      if (wordsOk && scOk) {
        result.voiceValid = true;
        result.voiceResult = {
          audioPath: audioFullPath,
          engine: vMeta.engine || (audioFullPath ? 'local' : 'none'),
          voiceId: vMeta.voice_id || '',
          wordsPath,
          wordsManifest,
          sourceContactPath,
        };
      }
    }
  }

  // Only expose resumable author_session when upstream bundle + voice are valid and session_id is safe (no leading '-').
  if (
    result.bundleValid
    && result.voiceValid
    && checkpoint.author_session
    && typeof checkpoint.author_session === 'object'
    && isValidSessionId(checkpoint.author_session.session_id)
  ) {
    result.authorSession = {
      provider: String(checkpoint.author_session.provider || ''),
      session_id: checkpoint.author_session.session_id.trim(),
    };
  }

  // 3. Author stage (requires valid voice)
  if (result.voiceValid && stages.author && typeof stages.author === 'object') {
    const aMeta = stages.author;
    const htmlCheck = await verifyArtifactFile(jobRoot, aMeta.html_rel_path, aMeta.html_sha256);
    const pkgCheck = await verifyArtifactFile(jobRoot, aMeta.pkg_rel_path, aMeta.pkg_sha256);
    if (htmlCheck.valid && pkgCheck.valid) {
      let mixOk = true;
      let mixPath = null;
      let mixManifest = null;
      if (aMeta.mix_rel_path) {
        const mFile = await verifyArtifactFile(jobRoot, aMeta.mix_rel_path, aMeta.mix_sha256);
        if (!mFile.valid) {
          mixOk = false;
        } else {
          mixPath = mFile.fullPath;
          try { mixManifest = JSON.parse(readFileSync(mixPath, 'utf8')); } catch { mixOk = false; }
        }
      }
      if (mixOk) {
        result.authorValid = true;
        result.authored = {
          htmlPath: htmlCheck.fullPath,
          pkgPath: pkgCheck.fullPath,
          mixPath,
          mixManifest,
          authoredBy: aMeta.authored_by || 'local',
          sessionId: aMeta.session_id || null,
        };
      }
    }
  }

  // 4. Render stage (requires valid author)
  if (result.authorValid && stages.render && typeof stages.render === 'object') {
    const rMeta = stages.render;
    const reelCheck = await verifyArtifactFile(jobRoot, rMeta.reel_rel_path, rMeta.reel_sha256);
    let posterOk = true;
    let posterFullPath = null;
    if (rMeta.poster_rel_path) {
      const pCheck = await verifyArtifactFile(jobRoot, rMeta.poster_rel_path, rMeta.poster_sha256);
      posterOk = pCheck.valid;
      posterFullPath = pCheck.fullPath;
    }
    if (reelCheck.valid && posterOk) {
      result.renderValid = true;
      result.rendered = {
        reelPath: reelCheck.fullPath,
        posterPath: posterFullPath,
        fps: rMeta.fps || 30,
        width: rMeta.width || 1080,
        height: rMeta.height || 1920,
        durationS: Number(rMeta.duration_s || 0),
        totalFrames: Number(rMeta.total_frames || 0),
        audioMix: rMeta.audio_mix || null,
        qualityGate: rMeta.quality_gate || null,
      };
    }
  }

  // 5. Upload stage (only valid for the exact same active lease_token and matching artifact hashes)
  if (
    result.renderValid
    && stages.upload
    && typeof stages.upload === 'object'
    && currentLeaseToken
    && stages.upload.lease_token === currentLeaseToken
    && stages.upload.reel_sha256 === stages.render?.reel_sha256
  ) {
    result.uploadValid = true;
  }

  return result;
}

/**
 * Scan ~/.panfluence/jobs/ for incomplete local job checkpoints (most recently updated first).
 */
export function listResumableJobIds(jobsRoot) {
  if (!jobsRoot || !existsSync(jobsRoot)) return [];
  const found = [];
  let entries = [];
  try {
    entries = readdirSync(jobsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const dirName = ent.name;
    let jobRoot;
    try {
      jobRoot = safeJobPath(jobsRoot, dirName);
    } catch {
      continue;
    }
    const cp = readCheckpoint(jobRoot, dirName);
    if (!cp) continue;
    const ts = Date.parse(cp.updated_at || '') || 0;
    found.push({ jobId: cp.job_id, updatedAt: ts });
  }
  found.sort((a, b) => b.updatedAt - a.updatedAt);
  return found.map((x) => x.jobId);
}
