// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { WORKER_VERSION } from './cli.mjs';
import { abortErrorFromSignal, linkAbortSignals, WorkerInterruptedError } from './platform.mjs';

const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_DOWNLOAD_TRUNCATED',
  'ERR_DOWNLOAD_CHECKSUM_MISMATCH',
]);

export class WorkerApiError extends Error {
  constructor(message, { status = 0, body = '', fatal = false, storage = false } = {}) {
    super(message);
    this.name = 'WorkerApiError';
    this.status = status;
    this.body = body;
    this.fatal = fatal;
    this.storage = Boolean(storage);
  }
}

export function isJobCancelledError(err) {
  if (!(err instanceof WorkerApiError) || err.storage) return false;
  if (err.status === 404) return true;
  if (err.status === 409) {
    return /cancel/i.test(`${err.body || ''} ${err.message || ''}`);
  }
  return false;
}

export function isLeaseExpiredError(err) {
  return err instanceof WorkerApiError && !err.storage && err.status === 409 && !isJobCancelledError(err);
}

export function isTransientNetworkError(err) {
  if (!err || err.isProcessTimeout || err.isAuthoringError || err instanceof WorkerInterruptedError || err.interrupted || err.isRemoteJobAbort || err.name === 'AbortError') return false;
  if (err instanceof WorkerApiError) {
    return err.status === 0 || err.status === 408 || err.status === 429 || (err.status >= 500 && err.status <= 599);
  }
  if (err.isDownloadTruncated || err.isDownloadChecksumMismatch) return true;
  const code = err.code || err.cause?.code || '';
  if (TRANSIENT_ERROR_CODES.has(String(code))) return true;
  const msg = String(err.message || '');
  return /fetch failed|network|socket hang up|econnreset|etimedout|enotfound|eai_again|epipe|timed out|premature close/i.test(msg);
}

function defaultSleep(ms, signal = null) {
  if (signal?.aborted) {
    return Promise.reject(abortErrorFromSignal(signal, 'Retry sleep aborted'));
  }
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(abortErrorFromSignal(signal, 'Retry sleep aborted'));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function withRetry(fn, {
  maxAttempts = 4,
  baseDelayMs = 400,
  maxDelayMs = 8_000,
  shouldRetry = isTransientNetworkError,
  sleepFn = defaultSleep,
  onRetry = null,
  signal = null,
} = {}) {
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (signal?.aborted) {
      throw abortErrorFromSignal(signal, 'Request aborted');
    }
    try {
      return await fn(attempt);
    } catch (err) {
      if (signal?.aborted) {
        throw abortErrorFromSignal(signal, err?.message || 'Request aborted');
      }
      lastErr = err;
      if (attempt >= attempts || !shouldRetry(err, attempt)) {
        throw err;
      }
      const delay = Math.min(maxDelayMs, Math.round(baseDelayMs * (2 ** (attempt - 1))));
      if (typeof onRetry === 'function') {
        onRetry(err, attempt, delay);
      }
      await sleepFn(delay, signal);
    }
  }
  throw lastErr;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_BUNDLE_TIMEOUT_MS = 180_000;
export const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
export const DEFAULT_UPLOAD_STALL_TIMEOUT_MS = 45_000;
export const MAX_UPLOAD_TIMEOUT_MS = 600_000;

/**
 * Compute a bounded per-PUT upload timeout (ms) that never deadlocks on a dropped GCS packet
 * while giving large finished reels enough wall-clock headroom at >= 256 KB/s (~2 Mbps).
 */
export function computeUploadTimeoutMs(sizeBytes, {
  baseTimeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
  maxTimeoutMs = MAX_UPLOAD_TIMEOUT_MS,
} = {}) {
  const floorMs = Math.max(50, Number(baseTimeoutMs) || DEFAULT_UPLOAD_TIMEOUT_MS);
  const ceilMs = Math.max(floorMs, Number(maxTimeoutMs) || MAX_UPLOAD_TIMEOUT_MS);
  const bytes = Math.max(0, Number(sizeBytes) || 0);
  const scaledMs = Math.ceil(bytes / (256 * 1024)) * 1000;
  return Math.max(floorMs, Math.min(ceilMs, scaledMs));
}

export class LocalWorkerClient {
  constructor({
    apiUrl,
    token,
    fetchFn = globalThis.fetch,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    uploadTimeoutMs = null,
    uploadStallTimeoutMs = null,
    retry = {},
  }) {
    this.apiUrl = String(apiUrl).replace(/\/+$/, '');
    this.token = String(token);
    this.fetchFn = fetchFn;
    this.requestTimeoutMs = Math.max(100, Number(requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
    this.uploadTimeoutMs = uploadTimeoutMs != null
      ? Math.max(50, Number(uploadTimeoutMs) || DEFAULT_UPLOAD_TIMEOUT_MS)
      : null;
    this.uploadStallTimeoutMs = uploadStallTimeoutMs != null
      ? Math.max(20, Number(uploadStallTimeoutMs) || DEFAULT_UPLOAD_STALL_TIMEOUT_MS)
      : null;
    this.retry = {
      maxAttempts: 4,
      baseDelayMs: 400,
      maxDelayMs: 8_000,
      sleepFn: defaultSleep,
      ...retry,
    };
  }

  async _json(method, routePath, body = undefined, extraHeaders = {}, { timeoutMs = this.requestTimeoutMs, signal = null } = {}) {
    if (signal?.aborted) {
      throw abortErrorFromSignal(signal, `${method} ${routePath} aborted`);
    }
    const headers = {
      Authorization: `Bearer ${this.token}`,
      'User-Agent': `panfluence-worker/${WORKER_VERSION}`,
      Accept: 'application/json',
      ...extraHeaders,
    };
    const timeoutController = new AbortController();
    const safeTimeoutMs = Math.max(100, Number(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
    const timer = setTimeout(() => {
      timeoutController.abort(new Error(`${method} ${routePath} timed out after ${safeTimeoutMs}ms`));
    }, safeTimeoutMs);
    const linked = linkAbortSignals(timeoutController.signal, signal);

    const init = { method, headers, signal: linked.signal };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res;
    let text;
    try {
      res = await this.fetchFn(`${this.apiUrl}${routePath}`, init);
      text = await res.text();
    } catch (err) {
      if (signal?.aborted) {
        throw abortErrorFromSignal(signal, `${method} ${routePath} aborted`);
      }
      if (timeoutController.signal.aborted) {
        const timeoutErr = new Error(`${method} ${routePath} timed out after ${safeTimeoutMs}ms`);
        timeoutErr.code = 'ETIMEDOUT';
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      linked.cleanup();
    }
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const detail = (parsed && typeof parsed.detail === 'string') ? parsed.detail : text.slice(0, 240);
      throw new WorkerApiError(
        `${method} ${routePath} failed (HTTP ${res.status}): ${detail}`,
        { status: res.status, body: detail, fatal: res.status === 401 },
      );
    }
    return parsed;
  }

  heartbeat(payload, { retry = true } = {}) {
    if (!retry) return this._json('POST', '/v1/local-worker/heartbeat', payload);
    return withRetry(() => this._json('POST', '/v1/local-worker/heartbeat', payload), this.retry);
  }

  claim(payload = {}) {
    return this._json('POST', '/v1/local-worker/claim', payload);
  }

  getBundle(jobId, leaseToken, { signal = null, timeoutMs = null } = {}) {
    const bundleTimeoutMs = timeoutMs != null
      ? Math.max(100, Number(timeoutMs) || DEFAULT_BUNDLE_TIMEOUT_MS)
      : Math.max(this.requestTimeoutMs, DEFAULT_BUNDLE_TIMEOUT_MS);
    return withRetry(
      () => this._json('GET', `/v1/local-worker/jobs/${encodeURIComponent(jobId)}/bundle`, undefined, {
        'X-RF-Lease-Token': leaseToken,
      }, { signal, timeoutMs: bundleTimeoutMs }),
      { ...this.retry, signal },
    );
  }

  getJobVoice(jobId, leaseToken, { signal = null } = {}) {
    return withRetry(
      () => this._json('GET', `/v1/local-worker/jobs/${encodeURIComponent(jobId)}/voice`, undefined, {
        'X-RF-Lease-Token': leaseToken,
      }, { signal, timeoutMs: Math.max(this.requestTimeoutMs, 60_000) }),
      { ...this.retry, maxAttempts: Math.min(2, this.retry.maxAttempts), signal },
    );
  }

  searchLibrary(jobId, leaseToken, { query = '', kind = 'all', limit = 12, offset = 0 } = {}) {
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const qs = new URLSearchParams({
      q: String(query || ''),
      kind: String(kind || 'all'),
      limit: String(Math.max(1, Math.min(64, Number(limit) || 12))),
      ...(safeOffset > 0 ? { offset: String(safeOffset) } : {}),
    });
    return withRetry(
      () => this._json(
        'GET',
        `/v1/local-worker/jobs/${encodeURIComponent(jobId)}/library/search?${qs.toString()}`,
        undefined,
        { 'X-RF-Lease-Token': leaseToken },
      ),
      { ...this.retry, maxAttempts: Math.min(2, this.retry.maxAttempts) },
    );
  }

  async fetchLibraryAssetBytes(jobId, leaseToken, assetId) {
    const clean = String(assetId || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(clean) || clean.includes('..')) {
      throw new WorkerApiError('Invalid library asset_id', { status: 400 });
    }
    const res = await this.fetchFn(
      `${this.apiUrl}/v1/local-worker/jobs/${encodeURIComponent(jobId)}/library/${encodeURIComponent(clean)}`,
      {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'X-RF-Lease-Token': leaseToken,
          'User-Agent': `panfluence-worker/${WORKER_VERSION}`,
        },
      },
    );
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location') || '';
      if (!loc.startsWith('https://')) {
        throw new WorkerApiError('Refused non-HTTPS library redirect', { status: 502 });
      }
      const signedRes = await this.fetchFn(loc, {
        method: 'GET',
        redirect: 'error',
        headers: { 'User-Agent': `panfluence-worker/${WORKER_VERSION}` },
      });
      if (!signedRes.ok) {
        throw new WorkerApiError(`Library signed download failed (HTTP ${signedRes.status})`, { status: signedRes.status });
      }
      return {
        buffer: Buffer.from(await signedRes.arrayBuffer()),
        contentType: signedRes.headers.get('content-type') || 'application/octet-stream',
      };
    }
    if (!res.ok) {
      throw new WorkerApiError(`Library download failed (HTTP ${res.status})`, { status: res.status });
    }
    return {
      buffer: Buffer.from(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') || 'application/octet-stream',
    };
  }

  searchMusic({ query = '', energy = '', instrumental = false, limit = 16, offset = 0 } = {}) {
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const qs = new URLSearchParams({
      q: String(query || ''),
      ...(energy ? { energy: String(energy) } : {}),
      ...(instrumental ? { instrumental: '1' } : {}),
      limit: String(Math.max(1, Math.min(64, Number(limit) || 16))),
      ...(safeOffset > 0 ? { offset: String(safeOffset) } : {}),
    });
    return withRetry(
      () => this._json('GET', `/v1/local-worker/media/music/search?${qs.toString()}`),
      { ...this.retry, maxAttempts: Math.min(2, this.retry.maxAttempts) },
    );
  }

  async fetchMusicBytes(itemId) {
    const clean = String(itemId || '').trim().toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(clean)) {
      throw new WorkerApiError('Invalid music id', { status: 400 });
    }
    const res = await this.fetchFn(`${this.apiUrl}/v1/local-worker/media/music/${clean}`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'User-Agent': `panfluence-worker/${WORKER_VERSION}`,
      },
    });
    if (!res.ok) {
      throw new WorkerApiError(`Music download failed (HTTP ${res.status})`, { status: res.status });
    }
    return {
      buffer: Buffer.from(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') || 'audio/mpeg',
    };
  }

  reportProgress(jobId, { leaseToken, stage, percent, message, checkpointStage = null, pausedReason = null, signal = null }) {
    const body = {
      lease_token: leaseToken,
      stage,
      percent,
      message,
    };
    if (checkpointStage) {
      body.checkpoint_stage = checkpointStage;
    }
    if (pausedReason) {
      body.paused_reason = pausedReason;
    }
    return withRetry(
      () => this._json('POST', `/v1/local-worker/jobs/${encodeURIComponent(jobId)}/progress`, body, {}, { signal }),
      { ...this.retry, maxAttempts: Math.min(3, this.retry.maxAttempts), signal },
    );
  }

  getUploadUrls(jobId, { leaseToken, files = ['reel.mp4'], signal = null }) {
    return withRetry(
      () => this._json('POST', `/v1/local-worker/jobs/${encodeURIComponent(jobId)}/upload-url`, {
        lease_token: leaseToken,
        files,
      }, {}, { signal }),
      { ...this.retry, signal },
    );
  }

  completeJob(jobId, payload, { signal = null } = {}) {
    return withRetry(
      () => this._json('POST', `/v1/local-worker/jobs/${encodeURIComponent(jobId)}/complete`, payload, {}, { signal }),
      { ...this.retry, signal },
    );
  }

  releaseJob(jobId, { leaseToken, reason = 'abort' } = {}) {
    return this._json('POST', `/v1/local-worker/jobs/${encodeURIComponent(jobId)}/release`, {
      lease_token: leaseToken,
      reason: String(reason || 'abort').slice(0, 64),
    });
  }

  ackCommand({ command_id, status = 'acked', result = {} }, { retry = false } = {}) {
    const payload = {
      command_id: String(command_id || ''),
      status: status === 'failed' ? 'failed' : 'acked',
      result: result && typeof result === 'object' ? result : {},
    };
    if (!retry) return this._json('POST', '/v1/local-worker/command-ack', payload);
    return withRetry(() => this._json('POST', '/v1/local-worker/command-ack', payload), {
      ...this.retry,
      maxAttempts: Math.min(3, this.retry.maxAttempts),
    });
  }

  failJob(jobId, { leaseToken, error, stage = 'local_worker', retryable = false }) {
    return this._json('POST', `/v1/local-worker/jobs/${encodeURIComponent(jobId)}/fail`, {
      lease_token: leaseToken,
      error: String(error || 'Unknown error').slice(0, 1000),
      stage,
      retryable: Boolean(retryable),
    });
  }

  searchMedia({ kind = 'image', query = '', limit = 8, offset = 0 } = {}) {
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const qs = new URLSearchParams({
      kind: String(kind || 'image'),
      q: String(query || ''),
      limit: String(Math.max(1, Math.min(32, Number(limit) || 8))),
      ...(safeOffset > 0 ? { offset: String(safeOffset) } : {}),
    });
    return withRetry(
      () => this._json('GET', `/v1/local-worker/media/search?${qs.toString()}`),
      { ...this.retry, maxAttempts: Math.min(2, this.retry.maxAttempts) },
    );
  }

  async fetchSfxBytes(itemId) {
    const clean = String(itemId || '').trim().toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(clean)) {
      throw new WorkerApiError('Invalid SFX id', { status: 400 });
    }
    const res = await this.fetchFn(`${this.apiUrl}/v1/local-worker/media/sfx/${clean}`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'User-Agent': `panfluence-worker/${WORKER_VERSION}`,
      },
    });
    if (!res.ok) {
      throw new WorkerApiError(`SFX download failed (HTTP ${res.status})`, { status: res.status, fatal: res.status === 401 });
    }
    return {
      buffer: Buffer.from(await res.arrayBuffer()),
      contentType: String(res.headers.get('content-type') || 'audio/wav'),
    };
  }

  async generateImage({ jobId, leaseToken, prompt, aspect = '9:16', size = 'fast', width = null, height = null, steps = 8, seed = null, matte = false, timeoutMs = 250_000 }) {
    const safeWidth = (width !== null && width !== undefined && width !== '' && Number.isFinite(Number(width)) && Number(width) > 0)
      ? Math.max(256, Math.min(2048, Math.round(Number(width))))
      : null;
    const safeHeight = (height !== null && height !== undefined && height !== '' && Number.isFinite(Number(height)) && Number(height) > 0)
      ? Math.max(256, Math.min(2048, Math.round(Number(height))))
      : null;
    const safeTimeoutMs = typeof timeoutMs !== 'boolean' && Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.max(1_000, Math.round(Number(timeoutMs)))
      : 250_000;
    const res = await this.fetchFn(`${this.apiUrl}/v1/local-worker/media/generate-image`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(safeTimeoutMs),
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        'User-Agent': `panfluence-worker/${WORKER_VERSION}`,
      },
      body: JSON.stringify({
        job_id: String(jobId),
        lease_token: String(leaseToken),
        prompt: String(prompt || ''),
        aspect: String(aspect || '9:16'),
        size: String(size || 'fast'),
        ...(safeWidth !== null ? { width: safeWidth } : {}),
        ...(safeHeight !== null ? { height: safeHeight } : {}),
        steps: Math.max(1, Math.min(30, Math.round(Number(steps) || 8))),
        ...(seed !== null && seed !== undefined && Number.isFinite(Number(seed)) ? { seed: Number(seed) } : {}),
        matte: Boolean(matte),
      }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new WorkerApiError(txt || `Image generation failed (HTTP ${res.status})`, { status: res.status, fatal: res.status === 401 });
    }
    return Buffer.from(await res.arrayBuffer());
  }

  _resolveDownloadRequest(signedUrl, leaseToken = null) {
    const raw = String(signedUrl || '').trim();
    if (!raw) throw new Error('Empty download URL');
    const resolved = new URL(raw, `${this.apiUrl}/`);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      throw new Error(`Unsupported download URL protocol: ${resolved.protocol}`);
    }
    const apiBase = new URL(`${this.apiUrl}/`);
    const isSameApiAsset = (
      resolved.origin === apiBase.origin
      && resolved.pathname.startsWith('/v1/local-worker/')
    );
    const headers = {};
    if (isSameApiAsset) {
      headers.Authorization = `Bearer ${this.token}`;
      headers['User-Agent'] = `panfluence-worker/${WORKER_VERSION}`;
      if (leaseToken) {
        headers['X-RF-Lease-Token'] = String(leaseToken);
      }
    }
    return { url: resolved.href, headers, isSameApiAsset };
  }

  _isCompressedResponse(headers) {
    if (!headers || typeof headers.get !== 'function') return false;
    const encoding = String(headers.get('content-encoding') || '').trim().toLowerCase();
    return Boolean(encoding && encoding !== 'identity');
  }

  _extractStrongEtag(headers) {
    if (!headers || typeof headers.get !== 'function') return null;
    const raw = String(headers.get('etag') || '').trim();
    if (!raw || raw.startsWith('W/') || raw.startsWith('w/')) return null;
    return raw;
  }

  _parseUncompressedContentLength(headers) {
    if (!headers || typeof headers.get !== 'function') return null;
    if (this._isCompressedResponse(headers)) return null;
    const raw = String(headers.get('content-length') || '').trim();
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }

  _parseContentRange(headers) {
    if (!headers || typeof headers.get !== 'function') return null;
    const raw = String(headers.get('content-range') || '').trim();
    if (!raw) return null;
    const rangeMatch = raw.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      const total = rangeMatch[3] === '*' ? null : Number(rangeMatch[3]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
      if (total !== null && (!Number.isSafeInteger(total) || total <= end)) return null;
      return { start, end, total, unsatisfied: false };
    }
    const unsatMatch = raw.match(/^bytes\s+\*\/(\d+)$/i);
    if (unsatMatch) {
      const total = Number(unsatMatch[1]);
      if (!Number.isSafeInteger(total) || total < 0) return null;
      return { start: null, end: null, total, unsatisfied: true };
    }
    return null;
  }

  async _computeFileSha256(filePath, signal = null) {
    if (signal?.aborted) {
      throw abortErrorFromSignal(signal, 'Asset download aborted');
    }
    return await new Promise((resolve, reject) => {
      const hash = createHash('sha256');
      const stream = createReadStream(filePath);
      let firstErr = null;
      let digest = null;
      let settled = false;
      const cleanup = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };
      const settle = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (firstErr) reject(firstErr);
        else resolve(digest);
      };
      const onAbort = signal ? () => {
        if (!firstErr) firstErr = abortErrorFromSignal(signal, 'Asset download aborted');
        if (!stream.destroyed) stream.destroy();
        if (stream.closed) settle();
      } : null;
      if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true });
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', (err) => {
        if (!firstErr) firstErr = err;
        if (stream.closed) settle();
      });
      stream.on('end', () => {
        digest = hash.digest('hex');
      });
      // Wait for 'close' before settling so stream.fd is guaranteed released before renameSync/rmSync on Windows.
      stream.once('close', settle);
    });
  }

  async downloadFile(signedUrl, destPath, {
    leaseToken = null,
    signal = null,
    expectedBytes = null,
    expectedSha256 = null,
    maxResumeChunks = 24,
  } = {}) {
    if (signal?.aborted) {
      throw abortErrorFromSignal(signal, 'Asset download aborted');
    }
    const req = this._resolveDownloadRequest(signedUrl, leaseToken);
    const normExpectedBytes = Number.isSafeInteger(Number(expectedBytes)) && Number(expectedBytes) > 0
      ? Number(expectedBytes)
      : null;
    const normExpectedSha256 = typeof expectedSha256 === 'string' && /^[0-9a-f]{64}$/i.test(expectedSha256.trim())
      ? expectedSha256.trim().toLowerCase()
      : null;
    const maxAttempts = Math.max(1, Number(this.retry.maxAttempts) || 4);
    const baseDelayMs = Number(this.retry.baseDelayMs ?? 400);
    const maxDelayMs = Number(this.retry.maxDelayMs ?? 8_000);
    const sleepFn = typeof this.retry.sleepFn === 'function' ? this.retry.sleepFn : defaultSleep;
    const maxSegments = Math.max(0, Math.floor(Number(maxResumeChunks) || 0));

    const tmpPath = path.join(
      path.dirname(destPath),
      `.${path.basename(destPath)}.${process.pid}.${randomBytes(4).toString('hex')}.part`,
    );

    let committed = false;
    let offset = 0;
    let totalBytes = normExpectedBytes;
    let expectedEtag = null;
    let acceptsRanges = false;
    let serverIgnoredRange = false;
    let resumeSegments = 0;
    let transientFailures = 0;

    const resetPartial = () => {
      offset = 0;
      totalBytes = normExpectedBytes;
      expectedEtag = null;
      try { rmSync(tmpPath, { force: true }); } catch {}
    };

    const failOrWaitTransient = async (err) => {
      if (signal?.aborted) {
        throw abortErrorFromSignal(signal, 'Asset download aborted');
      }
      transientFailures += 1;
      if (transientFailures >= maxAttempts || !isTransientNetworkError(err)) {
        throw err;
      }
      const delay = Math.min(maxDelayMs, Math.round(baseDelayMs * (2 ** (transientFailures - 1))));
      if (typeof this.retry.onRetry === 'function') {
        this.retry.onRetry(err, transientFailures, delay);
      }
      await sleepFn(delay, signal);
    };

    try {
      while (true) {
        if (signal?.aborted) {
          throw abortErrorFromSignal(signal, 'Asset download aborted');
        }
        const useRange = offset > 0 && !serverIgnoredRange;
        const reqHeaders = useRange
          ? { ...req.headers, Range: `bytes=${offset}-`, 'Accept-Encoding': 'identity' }
          : { ...req.headers };
        const init = {
          method: 'GET',
          ...(Object.keys(reqHeaders).length > 0 ? { headers: reqHeaders } : {}),
          ...(req.isSameApiAsset ? { redirect: 'error' } : {}),
          ...(signal ? { signal } : {}),
        };

        let res;
        try {
          res = await this.fetchFn(req.url, init);
        } catch (err) {
          if (signal?.aborted) throw abortErrorFromSignal(signal, 'Asset download aborted');
          if (!useRange) resetPartial();
          await failOrWaitTransient(err);
          continue;
        }

        if (res.status === 416 && useRange) {
          try { await res?.body?.cancel?.(); } catch {}
          const parsed416 = this._parseContentRange(res.headers);
          const onDisk = existsSync(tmpPath) ? statSync(tmpPath).size : 0;
          const knownTotal = normExpectedBytes ?? totalBytes;
          if (
            parsed416?.unsatisfied
            && onDisk === offset
            && onDisk > 0
            && parsed416.total === onDisk
            && (knownTotal === null || parsed416.total === knownTotal)
          ) {
            if (normExpectedSha256) {
              const actualSha = await this._computeFileSha256(tmpPath, signal);
              if (actualSha !== normExpectedSha256) {
                resetPartial();
                const shaErr = new Error(`Asset download SHA-256 mismatch (expected ${normExpectedSha256}, got ${actualSha})`);
                shaErr.code = 'ERR_DOWNLOAD_CHECKSUM_MISMATCH';
                shaErr.isDownloadChecksumMismatch = true;
                await failOrWaitTransient(shaErr);
                continue;
              }
            }
            renameSync(tmpPath, destPath);
            committed = true;
            return onDisk;
          }
          serverIgnoredRange = true;
          resetPartial();
          continue;
        }

        if (!res.ok) {
          let detail = `Asset download failed (HTTP ${res.status})`;
          let code = '';
          if (req.isSameApiAsset) {
            try {
              const txt = await res.text();
              const parsed = txt ? JSON.parse(txt) : null;
              if (parsed && typeof parsed === 'object') {
                if (typeof parsed.detail === 'string' && parsed.detail) detail = parsed.detail;
                if (typeof parsed.code === 'string') code = parsed.code;
              }
            } catch {}
          } else {
            try { await res?.body?.cancel?.(); } catch {}
          }
          const apiErr = new WorkerApiError(detail, {
            status: res.status,
            fatal: req.isSameApiAsset && res.status === 401,
            storage: !req.isSameApiAsset,
            code,
          });
          if (!useRange) resetPartial();
          await failOrWaitTransient(apiErr);
          continue;
        }

        const isCompressed = this._isCompressedResponse(res.headers);
        const acceptRangesHdr = String(res.headers?.get?.('accept-ranges') || '').trim().toLowerCase();
        if (isCompressed || acceptRangesHdr === 'none') {
          serverIgnoredRange = true;
        } else if (acceptRangesHdr === 'bytes') {
          acceptsRanges = true;
        }

        const headerLen = this._parseUncompressedContentLength(res.headers);
        let writeFlags = 'w';
        let expectedSegmentBytes = headerLen;

        if (res.status === 206) {
          if (isCompressed) {
            try { await res?.body?.cancel?.(); } catch {}
            serverIgnoredRange = true;
            resetPartial();
            const compErr = new Error('Asset download received compressed 206 Partial Content; retrying full download');
            compErr.code = 'ERR_DOWNLOAD_TRUNCATED';
            compErr.isDownloadTruncated = true;
            await failOrWaitTransient(compErr);
            continue;
          }
          const parsedRange = this._parseContentRange(res.headers);
          if (!parsedRange || parsedRange.unsatisfied || parsedRange.start !== offset) {
            try { await res?.body?.cancel?.(); } catch {}
            serverIgnoredRange = true;
            resetPartial();
            const rangeErr = new Error(`Asset download returned unexpected Content-Range for offset ${offset}`);
            rangeErr.code = 'ERR_DOWNLOAD_TRUNCATED';
            rangeErr.isDownloadTruncated = true;
            await failOrWaitTransient(rangeErr);
            continue;
          }
          const rangeSpan = parsedRange.end - parsedRange.start + 1;
          if (headerLen !== null && headerLen !== rangeSpan) {
            try { await res?.body?.cancel?.(); } catch {}
            serverIgnoredRange = true;
            resetPartial();
            const spanErr = new Error(`Asset download 206 Content-Length (${headerLen}) disagrees with Content-Range span (${rangeSpan})`);
            spanErr.code = 'ERR_DOWNLOAD_TRUNCATED';
            spanErr.isDownloadTruncated = true;
            await failOrWaitTransient(spanErr);
            continue;
          }
          const knownTotal = normExpectedBytes ?? totalBytes;
          if (parsedRange.total !== null) {
            if (knownTotal !== null && parsedRange.total !== knownTotal) {
              try { await res?.body?.cancel?.(); } catch {}
              resetPartial();
              const sizeErr = new Error(`Asset download Content-Range total (${parsedRange.total}) does not match expected size (${knownTotal})`);
              sizeErr.code = 'ERR_DOWNLOAD_TRUNCATED';
              sizeErr.isDownloadTruncated = true;
              await failOrWaitTransient(sizeErr);
              continue;
            }
            totalBytes = parsedRange.total;
          }
          const resEtag = this._extractStrongEtag(res.headers);
          if (expectedEtag && resEtag && resEtag !== expectedEtag) {
            try { await res?.body?.cancel?.(); } catch {}
            resetPartial();
            const etagErr = new Error(`Asset download ETag changed mid-transfer (${expectedEtag} -> ${resEtag})`);
            etagErr.code = 'ERR_DOWNLOAD_TRUNCATED';
            etagErr.isDownloadTruncated = true;
            await failOrWaitTransient(etagErr);
            continue;
          }
          acceptsRanges = true;
          writeFlags = offset > 0 ? 'a' : 'w';
          expectedSegmentBytes = rangeSpan;
        } else {
          if (useRange) {
            serverIgnoredRange = true;
            offset = 0;
            expectedEtag = null;
          }
          if (!isCompressed) {
            expectedEtag = this._extractStrongEtag(res.headers);
          } else {
            expectedEtag = null;
          }
          if (headerLen !== null) {
            if (normExpectedBytes !== null && headerLen !== normExpectedBytes) {
              try { await res?.body?.cancel?.(); } catch {}
              resetPartial();
              const sizeErr = new Error(`Asset download Content-Length (${headerLen}) does not match expected size (${normExpectedBytes})`);
              sizeErr.code = 'ERR_DOWNLOAD_TRUNCATED';
              sizeErr.isDownloadTruncated = true;
              await failOrWaitTransient(sizeErr);
              continue;
            }
            totalBytes = headerLen;
          }
        }

        const startOffset = writeFlags === 'a' ? offset : 0;
        try {
          if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            const out = createWriteStream(tmpPath, { flags: writeFlags });
            let outErr = null;
            const onOutErr = (e) => { outErr = e; };
            out.on('error', onOutErr);
            const closeOut = (flush) => new Promise((resolve) => {
              if (out.closed) return resolve();
              out.once('close', resolve);
              if (!out.destroyed) {
                if (flush && !outErr) {
                  try { out.end(); } catch { resolve(); }
                } else {
                  try { out.destroy(); } catch { resolve(); }
                }
              }
            });
            const onAbort = signal ? () => {
              const abortErr = abortErrorFromSignal(signal, 'Asset download aborted');
              try { reader.cancel(abortErr).catch(() => {}); } catch {}
              try {
                if (!out.destroyed) out.destroy(abortErr);
              } catch {}
            } : null;
            if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true });
            try {
              while (true) {
                if (signal?.aborted) throw abortErrorFromSignal(signal, 'Asset download aborted');
                const { done, value } = await reader.read();
                if (done) break;
                if (outErr) throw outErr;
                if (value && value.byteLength > 0) {
                  const ok = out.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
                  if (!ok) {
                    if (outErr) throw outErr;
                    if (signal?.aborted) throw abortErrorFromSignal(signal, 'Asset download aborted');
                    if (out.closed || out.destroyed) {
                      throw new Error('Asset download write stream closed during backpressure');
                    }
                    await new Promise((resolve, reject) => {
                      const cleanupWait = () => {
                        out.off('drain', onDrain);
                        out.off('error', onErr);
                        out.off('close', onClose);
                      };
                      const onDrain = () => { cleanupWait(); resolve(); };
                      const onErr = (e) => { cleanupWait(); reject(e); };
                      const onClose = () => {
                        cleanupWait();
                        reject(signal?.aborted
                          ? abortErrorFromSignal(signal, 'Asset download aborted')
                          : (outErr || new Error('Asset download write stream closed during backpressure')));
                      };
                      out.once('drain', onDrain);
                      out.once('error', onErr);
                      out.once('close', onClose);
                    });
                  }
                }
              }
              if (outErr) throw outErr;
              await closeOut(true);
              if (outErr) throw outErr;
            } catch (err) {
              try { await reader.cancel().catch(() => {}); } catch {}
              // Flush any already-received bytes to disk and wait for fd close so Range resume sees exact byte offset (and Windows avoids EBUSY).
              await closeOut(!signal?.aborted && !outErr);
              throw err;
            } finally {
              if (signal && onAbort) signal.removeEventListener('abort', onAbort);
              out.off('error', onOutErr);
            }
          } else if (res.body) {
            const nodeStream = Readable.fromWeb(res.body);
            await streamPipeline(nodeStream, createWriteStream(tmpPath, { flags: writeFlags }), signal ? { signal } : {});
          } else {
            const buf = Buffer.from(await res.arrayBuffer());
            const out = createWriteStream(tmpPath, { flags: writeFlags });
            await new Promise((resolve, reject) => {
              let outErr = null;
              out.on('error', (e) => { if (!outErr) outErr = e; });
              out.once('close', () => { if (outErr) reject(outErr); else resolve(); });
              out.end(buf);
            });
          }
        } catch (streamErr) {
          if (signal?.aborted) {
            throw abortErrorFromSignal(signal, 'Asset download aborted');
          }
          const onDisk = existsSync(tmpPath) ? statSync(tmpPath).size : 0;
          const canResumeProgress = (
            !isCompressed
            && onDisk > startOffset
            && !serverIgnoredRange
            && (acceptsRanges || totalBytes !== null)
            && resumeSegments < maxSegments
          );
          if (canResumeProgress && isTransientNetworkError(streamErr)) {
            offset = onDisk;
            resumeSegments += 1;
            const delay = Math.min(maxDelayMs, Math.max(0, baseDelayMs));
            if (typeof this.retry.onRetry === 'function') {
              this.retry.onRetry(streamErr, resumeSegments, delay);
            }
            await sleepFn(delay, signal);
            continue;
          }
          // Preserve already-downloaded prefix if a Range resume dropped before writing any new bytes.
          const canRetrySameOffset = (
            useRange
            && !isCompressed
            && onDisk === startOffset
            && onDisk > 0
            && !serverIgnoredRange
            && isTransientNetworkError(streamErr)
          );
          if (canRetrySameOffset) {
            await failOrWaitTransient(streamErr);
            continue;
          }
          resetPartial();
          await failOrWaitTransient(streamErr);
          continue;
        }

        const onDisk = existsSync(tmpPath) ? statSync(tmpPath).size : 0;
        const segmentWritten = onDisk - startOffset;
        const effectiveTotal = totalBytes ?? normExpectedBytes;

        const isIncompleteTotal = !isCompressed && effectiveTotal !== null && onDisk < effectiveTotal;
        const isIncompleteSegment = !isCompressed && expectedSegmentBytes !== null && segmentWritten < expectedSegmentBytes;
        const isOversizedTotal = !isCompressed && effectiveTotal !== null && onDisk > effectiveTotal;

        if (isOversizedTotal) {
          resetPartial();
          const overErr = new Error(`Asset download size mismatch: received ${onDisk} bytes, expected ${effectiveTotal} bytes`);
          overErr.code = 'ERR_DOWNLOAD_TRUNCATED';
          overErr.isDownloadTruncated = true;
          await failOrWaitTransient(overErr);
          continue;
        }

        if (isIncompleteTotal || isIncompleteSegment) {
          const canResume = (
            !isCompressed
            && onDisk > startOffset
            && !serverIgnoredRange
            && (acceptsRanges || res.status === 206 || effectiveTotal !== null)
            && resumeSegments < maxSegments
          );
          if (canResume) {
            offset = onDisk;
            resumeSegments += 1;
            const delay = Math.min(maxDelayMs, Math.max(0, baseDelayMs));
            await sleepFn(delay, signal);
            continue;
          }
          const expectedDesc = effectiveTotal ?? expectedSegmentBytes;
          resetPartial();
          const truncErr = new Error(`Asset download truncated: received ${onDisk} of ${expectedDesc} bytes`);
          truncErr.code = 'ERR_DOWNLOAD_TRUNCATED';
          truncErr.isDownloadTruncated = true;
          await failOrWaitTransient(truncErr);
          continue;
        }

        if (normExpectedSha256) {
          const actualSha = await this._computeFileSha256(tmpPath, signal);
          if (actualSha !== normExpectedSha256) {
            resetPartial();
            const shaErr = new Error(`Asset download SHA-256 mismatch (expected ${normExpectedSha256}, got ${actualSha})`);
            shaErr.code = 'ERR_DOWNLOAD_CHECKSUM_MISMATCH';
            shaErr.isDownloadChecksumMismatch = true;
            await failOrWaitTransient(shaErr);
            continue;
          }
        }

        renameSync(tmpPath, destPath);
        committed = true;
        return onDisk;
      }
    } finally {
      if (!committed) {
        try { rmSync(tmpPath, { force: true }); } catch {}
      }
    }
  }

  async uploadFile(
    signedUrl,
    filePath,
    contentType = 'application/octet-stream',
    extraHeaders = {},
    { signal = null, timeoutMs = null, stallTimeoutMs = null, maxAttempts = null } = {},
  ) {
    const size = statSync(filePath).size;
    const effectiveTimeoutMs = timeoutMs != null
      ? Math.max(50, Number(timeoutMs) || DEFAULT_UPLOAD_TIMEOUT_MS)
      : (this.uploadTimeoutMs != null ? this.uploadTimeoutMs : computeUploadTimeoutMs(size));
    const rawStallMs = stallTimeoutMs != null
      ? Math.max(20, Number(stallTimeoutMs) || DEFAULT_UPLOAD_STALL_TIMEOUT_MS)
      : (this.uploadStallTimeoutMs != null ? this.uploadStallTimeoutMs : DEFAULT_UPLOAD_STALL_TIMEOUT_MS);
    const effectiveStallMs = Math.min(effectiveTimeoutMs, rawStallMs);
    const effectiveMaxAttempts = maxAttempts != null
      ? Math.max(1, Number(maxAttempts) || 1)
      : this.retry.maxAttempts;

    return withRetry(async () => {
      if (signal?.aborted) {
        throw abortErrorFromSignal(signal, 'Artifact upload aborted');
      }
      const timeoutController = new AbortController();
      const linked = linkAbortSignals(timeoutController.signal, signal);
      let timeoutKind = '';
      let settled = false;
      let hardTimer = null;
      let stallTimer = null;

      const armStallTimer = () => {
        if (settled) return;
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          if (settled || timeoutController.signal.aborted) return;
          timeoutKind = 'stall';
          timeoutController.abort(new Error(`Artifact upload stalled after ${effectiveStallMs}ms`));
        }, effectiveStallMs);
      };

      hardTimer = setTimeout(() => {
        if (settled || timeoutController.signal.aborted) return;
        timeoutKind = 'timeout';
        timeoutController.abort(new Error(`Artifact upload timed out after ${effectiveTimeoutMs}ms`));
      }, effectiveTimeoutMs);
      armStallTimer();

      const stream = createReadStream(filePath);
      const baseReader = Readable.toWeb(stream).getReader();
      const bodyStream = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await baseReader.read();
            if (done) {
              armStallTimer();
              controller.close();
            } else {
              armStallTimer();
              controller.enqueue(value);
            }
          } catch (readErr) {
            controller.error(readErr);
          }
        },
        cancel(reason) {
          try { baseReader.cancel(reason).catch(() => {}); } catch {}
          if (!stream.destroyed) {
            try { stream.destroy(); } catch {}
          }
        },
      });

      const onAbort = () => {
        try { baseReader.cancel(linked.signal.reason).catch(() => {}); } catch {}
        if (!stream.destroyed) {
          try { stream.destroy(); } catch {}
        }
      };
      linked.signal.addEventListener('abort', onAbort, { once: true });

      try {
        const res = await this.fetchFn(signedUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(size),
            ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
          },
          body: bodyStream,
          duplex: 'half',
          signal: linked.signal,
        });
        try { await res?.body?.cancel?.(); } catch {}
        if (!res.ok) {
          throw new WorkerApiError(`Artifact upload failed (HTTP ${res.status})`, { status: res.status, storage: true });
        }
        return size;
      } catch (err) {
        if (signal?.aborted) {
          throw abortErrorFromSignal(signal, 'Artifact upload aborted');
        }
        if (timeoutController.signal.aborted) {
          const msg = timeoutKind === 'stall'
            ? `Artifact upload stalled after ${effectiveStallMs}ms`
            : `Artifact upload timed out after ${effectiveTimeoutMs}ms`;
          const timeoutErr = new Error(msg);
          timeoutErr.code = 'ETIMEDOUT';
          timeoutErr.isUploadTimeout = true;
          throw timeoutErr;
        }
        throw err;
      } finally {
        settled = true;
        if (hardTimer) clearTimeout(hardTimer);
        if (stallTimer) clearTimeout(stallTimer);
        linked.signal.removeEventListener('abort', onAbort);
        linked.cleanup();
        try { baseReader.cancel().catch(() => {}); } catch {}
        if (!stream.destroyed) {
          try { stream.destroy(); } catch {}
        }
      }
    }, { ...this.retry, maxAttempts: effectiveMaxAttempts, signal });
  }
}
