// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { execFile as execFileCb } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

export const DEFAULT_MAX_RAM_USAGE_RATIO = 0.80;
export const DEFAULT_FIRST_RENDER_RAM_RATIO = 0.92;
export const DEFAULT_CLAIM_RAM_USAGE_RATIO = 0.95;
export const DEFAULT_ADDITIONAL_CLAIM_MIN_FREE_BYTES = Math.round(2.5 * (1024 ** 3));
export const DEFAULT_RENDER_ACTIVE_CLAIM_MIN_FREE_BYTES = Math.round(4.0 * (1024 ** 3));
export const DEFAULT_CONCURRENT_CLAIM_MIN_DISK_FREE_MB = 12_288;
export const DEFAULT_IDLE_AUTO_PRUNE_DISK_FREE_MB = 2_048;
export const DEFAULT_IDLE_HARD_MIN_DISK_FREE_MB = 1_024;
export const DEFAULT_LOW_DISK_AUTO_PRUNE_MB = 6_144;
export const DEFAULT_LOW_DISK_PRUNE_MAX_AGE_HOURS = 0.25;
export const DEFAULT_LOW_DISK_PRUNE_COOLDOWN_MS = 60_000;
export const MIN_RAM_PCT = 50;
export const MAX_RAM_PCT = 98;
export const MIN_CONCURRENT_RENDERS = 1;
export const MAX_CONCURRENT_RENDERS = 4;
export const MIN_CONCURRENT_JOBS = 1;
export const MAX_CONCURRENT_JOBS = 6;

/**
 * RAM-aware local render concurrency safety cap (prevents laptop freeze/OOM):
 *  - <= 18 GB RAM (8 GB / 16 GB / 18 GB MacBook Air/Pro & Windows laptops) -> 1 active render
 *  - >= 24 GB RAM (24 GB / 32 GB / 64 GB+) -> 2 active renders (unless <= 4 CPU cores -> 1)
 *  - Optional --max-renders=N override (clamped to 1..4)
 */
export function computeMaxConcurrentRenders({
  totalMemBytes = os.totalmem(),
  cpuCount = os.cpus().length,
  override = null,
} = {}) {
  if (override !== null && override !== undefined && override !== '') {
    const n = Number(override);
    if (Number.isInteger(n) && n >= MIN_CONCURRENT_RENDERS && n <= MAX_CONCURRENT_RENDERS) {
      return n;
    }
  }
  const ramGb = Number(totalMemBytes || 0) / (1024 ** 3);
  const cpus = Number(cpuCount || 0);
  if (cpus > 0 && cpus <= 4) return 1;
  if (ramGb >= 24) return 2;
  return 1;
}

/**
 * First-principles physical-RAM concurrency cap for claimed jobs:
 * Each Stage 3/4 job peaks at ~6-9 GiB RSS (Claude/Codex + Chromium + FFmpeg/Metal) plus ~4 GiB OS overhead.
 *  - <= 20 GiB RAM (8 / 12 / 16 / 18 / 20 GiB laptops) OR <= 4 CPU cores: 1 job at a time (zero swap thrash)
 *  - 21-36 GiB RAM (> 20 GiB and <= 36 GiB, e.g. 24 / 32 / 36 GiB machines) with >= 5 cores,
 *    or > 36 GiB with 5 cores: 2 parallel jobs
 *  - > 36 GiB RAM (e.g. 48 / 64 / 128 GiB+ workstations) and >= 6 CPU cores: 3 parallel jobs
 *  - Optional --max-jobs=N override (clamped to 1..6), always raised to at least minJobs
 *    (e.g., maxConcurrentRenders so --max-renders=N always works intuitively).
 */
export function computeMaxConcurrentJobs({
  totalMemBytes = os.totalmem(),
  cpuCount = os.cpus().length,
  override = null,
  minJobs = MIN_CONCURRENT_JOBS,
} = {}) {
  const rawMin = Number(minJobs);
  const floor = Number.isInteger(rawMin)
    ? Math.max(MIN_CONCURRENT_JOBS, Math.min(MAX_CONCURRENT_JOBS, rawMin))
    : MIN_CONCURRENT_JOBS;
  if (override !== null && override !== undefined && override !== '') {
    const n = Number(override);
    if (Number.isInteger(n) && n >= MIN_CONCURRENT_JOBS && n <= MAX_CONCURRENT_JOBS) {
      return Math.min(MAX_CONCURRENT_JOBS, Math.max(n, floor));
    }
  }
  const ramGb = Number(totalMemBytes || 0) / (1024 ** 3);
  const cpus = Number(cpuCount || 0);
  let autoJobs;
  if (!Number.isFinite(ramGb) || ramGb <= 20 || (cpus > 0 && cpus <= 4)) {
    autoJobs = 1;
  } else if (ramGb > 36 && (cpus === 0 || cpus >= 6)) {
    autoJobs = 3;
  } else {
    autoJobs = 2;
  }
  return Math.min(MAX_CONCURRENT_JOBS, Math.max(autoJobs, floor));
}

export function formatConcurrencySummary({
  maxConcurrentJobs = 3,
  maxConcurrentRenders = 1,
  maxRamPct = null,
} = {}) {
  const jobs = Math.max(1, Number(maxConcurrentJobs) || 1);
  const renders = Math.max(1, Number(maxConcurrentRenders) || 1);
  const renderLabel = renders === 1 ? 'render' : 'renders';
  const ramLabel = maxRamPct !== null && maxRamPct !== undefined
    ? `${maxRamPct}% RAM guard active`
    : 'RAM guard active';
  return `${jobs} authoring / ${renders} ${renderLabel} at a time (${ramLabel})`;
}

/**
 * Cap FFmpeg encoding threads to <= 75% of logical CPU cores so the user's laptop stays
 * responsive and cool while reels forge in the background.
 */
export function computeFfmpegThreads(cpuCount = os.cpus().length) {
  const cpus = Number(cpuCount || 0);
  if (!Number.isFinite(cpus) || cpus <= 1) return 1;
  return Math.max(1, Math.floor(cpus * 0.75));
}

function clampRatio(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/**
 * Parse macOS `memory_pressure -Q` output for real kernel-reported free memory percentage:
 *   `System-wide memory free percentage: 56%` -> `usedRatio = 0.44`
 * Unlike raw `vm_stat`, macOS `memory_pressure` accounts for compressed pages and reclaimable
 * file-backed caches accurately so a normal 16 GB MacBook isn't misclassified as nearly OOM.
 */
export function parseMacMemoryPressure(stdout, totalMemBytes) {
  const totalBytes = Number(totalMemBytes || 0);
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  const m = String(stdout || '').match(/System-wide memory free percentage:\s*(\d+(?:\.\d+)?)\s*%/i);
  if (!m) return null;
  const freePct = Number(m[1]);
  if (!Number.isFinite(freePct) || freePct < 0 || freePct > 100) return null;
  const freeRatio = clampRatio(freePct / 100);
  const usedRatio = clampRatio(1 - freeRatio);
  const availableBytes = Math.min(totalBytes, Math.round(totalBytes * freeRatio));
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  return {
    totalBytes,
    availableBytes,
    usedBytes,
    usedRatio,
    freeRatio,
    source: 'memory_pressure',
  };
}

/**
 * Parse macOS `vm_stat` output for real available memory:
 *   available = (free + max(inactive, fileBacked) + speculative + purgeable) * pageSize
 * Using max(inactive, fileBacked) captures reclaimable file-backed cache inside active pages
 * without double-counting file-backed pages that already live on the inactive queue.
 */
export function parseMacVmStat(stdout, totalMemBytes) {
  const totalBytes = Number(totalMemBytes || 0);
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  const text = String(stdout || '');
  const pageMatch = text.match(/page size of\s+(\d+)\s+bytes/i);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

  const extractPages = (label) => {
    const re = new RegExp(`^${label}:\\s+(\\d+)\\.?`, 'im');
    const m = text.match(re);
    return m ? Number(m[1]) : 0;
  };

  const free = extractPages('Pages free');
  const inactive = extractPages('Pages inactive');
  const fileBacked = extractPages('File-backed pages');
  const speculative = extractPages('Pages speculative');
  const purgeable = extractPages('Pages purgeable');
  const totalAvailPages = free + Math.max(inactive, fileBacked) + speculative + purgeable;
  if (totalAvailPages <= 0) return null;

  const availableBytes = Math.min(totalBytes, totalAvailPages * pageSize);
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedRatio = clampRatio(usedBytes / totalBytes);
  return {
    totalBytes,
    availableBytes,
    usedBytes,
    usedRatio,
    freeRatio: clampRatio(1 - usedRatio),
    source: 'vm_stat',
  };
}

/**
 * Parse Linux `/proc/meminfo` for `MemAvailable` (accurate available RAM excluding reclaimable page cache).
 */
export function parseLinuxMeminfo(content, totalMemBytes) {
  const totalBytes = Number(totalMemBytes || 0);
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  const m = String(content || '').match(/^MemAvailable:\s+(\d+)\s+kB/im);
  if (!m) return null;
  const availableBytes = Math.min(totalBytes, Number(m[1]) * 1024);
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedRatio = clampRatio(usedBytes / totalBytes);
  return {
    totalBytes,
    availableBytes,
    usedBytes,
    usedRatio,
    freeRatio: clampRatio(1 - usedRatio),
    source: 'proc_meminfo',
  };
}

/**
 * Read current system RAM pressure cross-platform:
 *  - macOS: `memory_pressure -Q` first, then `vm_stat` fallback, then os.freemem()
 *  - Linux: `/proc/meminfo` MemAvailable with os.freemem() fallback
 *  - Windows: os.freemem() / os.totalmem()
 */
export async function readMemoryPressure({
  platform = process.platform,
  totalmemFn = os.totalmem,
  freememFn = os.freemem,
  execFileFn = execFileAsync,
  readFileFn = readFileSync,
} = {}) {
  const totalBytes = Number(totalmemFn() || 0);
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return {
      totalBytes: 0,
      availableBytes: 0,
      usedBytes: 0,
      usedRatio: 0,
      freeRatio: 1,
      source: 'unknown',
    };
  }

  if (platform === 'darwin') {
    try {
      const { stdout } = await execFileFn('memory_pressure', ['-Q'], { timeout: 3000 });
      const parsed = parseMacMemoryPressure(stdout, totalBytes);
      if (parsed) return parsed;
    } catch {
      // fall back to vm_stat
    }
    try {
      const { stdout } = await execFileFn('vm_stat', [], { timeout: 3000 });
      const parsed = parseMacVmStat(stdout, totalBytes);
      if (parsed) return parsed;
    } catch {
      // fall back to os.freemem()
    }
  } else if (platform === 'linux') {
    try {
      const content = readFileFn('/proc/meminfo', 'utf8');
      const parsed = parseLinuxMeminfo(content, totalBytes);
      if (parsed) return parsed;
    } catch {
      // fall back to os.freemem()
    }
  }

  const availableBytes = Math.max(0, Math.min(totalBytes, Number(freememFn() || 0)));
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedRatio = clampRatio(usedBytes / totalBytes);
  return {
    totalBytes,
    availableBytes,
    usedBytes,
    usedRatio,
    freeRatio: clampRatio(1 - usedRatio),
    source: 'os_freemem',
  };
}

/**
 * Split RAM ceiling guard + concurrency slot check:
 *  - 1st render (active === 0): allows up to 92% real memory pressure by default so a normal
 *    16 GB MacBook sitting at ~78-85% with browsers open always starts 1 render while guarding
 *    against genuine critical OOM (>= 92%).
 *  - 2nd+ concurrent render (active >= 1): enforces strict 80% headroom ceiling so extra renders
 *    never stack onto a busy laptop.
 */
export function canStartRenderSlot({
  activeCount = 0,
  maxConcurrentRenders = 1,
  memoryPressure = null,
  maxRamUsageRatio = DEFAULT_MAX_RAM_USAGE_RATIO,
  firstRenderRamUsageRatio = undefined,
} = {}) {
  const active = Math.max(0, Number(activeCount || 0));
  const cap = Math.max(1, Number(maxConcurrentRenders || 1));
  const usedRatio = memoryPressure && Number.isFinite(memoryPressure.usedRatio) ? memoryPressure.usedRatio : 0;
  const concurrentLimit = Number.isFinite(maxRamUsageRatio)
    ? clampRatio(maxRamUsageRatio)
    : DEFAULT_MAX_RAM_USAGE_RATIO;
  const firstLimit = firstRenderRamUsageRatio !== undefined && firstRenderRamUsageRatio !== null
    ? (Number.isFinite(firstRenderRamUsageRatio) ? clampRatio(firstRenderRamUsageRatio) : DEFAULT_FIRST_RENDER_RAM_RATIO)
    : (concurrentLimit === DEFAULT_MAX_RAM_USAGE_RATIO ? DEFAULT_FIRST_RENDER_RAM_RATIO : concurrentLimit);
  const effectiveMaxRamRatio = active === 0 ? firstLimit : concurrentLimit;

  if (active >= cap) {
    return {
      allowed: false,
      reason: 'concurrency_cap',
      activeCount: active,
      maxConcurrentRenders: cap,
      usedRatio,
      maxRamUsageRatio: effectiveMaxRamRatio,
    };
  }

  if (memoryPressure && Number.isFinite(memoryPressure.usedRatio) && memoryPressure.usedRatio >= effectiveMaxRamRatio) {
    return {
      allowed: false,
      reason: 'ram_ceiling',
      activeCount: active,
      maxConcurrentRenders: cap,
      usedRatio,
      maxRamUsageRatio: effectiveMaxRamRatio,
    };
  }

  return {
    allowed: true,
    reason: null,
    activeCount: active,
    maxConcurrentRenders: cap,
    usedRatio,
    maxRamUsageRatio: effectiveMaxRamRatio,
  };
}

/**
 * Lightweight live RAM + disk-adaptive authoring/job claim guard:
 *  - Allows claiming up to maxConcurrentJobs in parallel for Stage 1-3 (bundle/voice/author).
 *  - Never blocks the 1st job (activeCount === 0) unless extreme OOM ceiling (>= 95% default)
 *    or hard disk-full floor (< 1,024 MB default) trips.
 *  - For additional concurrent jobs (activeCount >= 1):
 *      * When live diskFreeMb is reported: requires >= 12,288 MB (12 GB) free disk headroom
 *        so tight-SSD machines serialize 1-by-1 instead of ballooning swap + workspaces to ENOSPC.
 *      * When live availableBytes is reported:
 *          - Stage 4 render active (activeRenderCount > 0): requires >= 4.0 GiB available RAM
 *          - No active render: requires >= 2.5 GiB available RAM
 */
export function canClaimJobSlot({
  activeCount = 0,
  maxConcurrentJobs = 3,
  activeRenderCount = 0,
  memoryPressure = null,
  diskFreeMb = null,
  maxRamUsageRatio = DEFAULT_CLAIM_RAM_USAGE_RATIO,
  minAvailableBytesForAdditional = DEFAULT_ADDITIONAL_CLAIM_MIN_FREE_BYTES,
  minAvailableBytesDuringRender = DEFAULT_RENDER_ACTIVE_CLAIM_MIN_FREE_BYTES,
  minDiskFreeMbForAdditional = DEFAULT_CONCURRENT_CLAIM_MIN_DISK_FREE_MB,
  minDiskFreeMbForIdle = DEFAULT_IDLE_HARD_MIN_DISK_FREE_MB,
} = {}) {
  const active = Math.max(0, Number(activeCount || 0));
  const cap = Math.max(1, Number(maxConcurrentJobs || 1));
  const renders = Math.max(0, Number(activeRenderCount || 0));
  const usedRatio = memoryPressure && Number.isFinite(memoryPressure.usedRatio) ? memoryPressure.usedRatio : 0;
  const effectiveMaxRamRatio = Number.isFinite(maxRamUsageRatio)
    ? clampRatio(maxRamUsageRatio)
    : DEFAULT_CLAIM_RAM_USAGE_RATIO;
  const hasRealAvailableBytes = Boolean(
    memoryPressure
    && memoryPressure.source !== 'unknown'
    && (memoryPressure.totalBytes === undefined || Number(memoryPressure.totalBytes) > 0)
    && memoryPressure.availableBytes !== null
    && memoryPressure.availableBytes !== undefined
    && Number.isFinite(Number(memoryPressure.availableBytes)),
  );
  const availableBytes = hasRealAvailableBytes ? Math.max(0, Number(memoryPressure.availableBytes)) : null;
  const hasDiskFree = (
    diskFreeMb !== null
    && diskFreeMb !== undefined
    && diskFreeMb !== ''
    && typeof diskFreeMb !== 'boolean'
    && Number.isFinite(Number(diskFreeMb))
    && Number(diskFreeMb) >= 0
  );
  const normalizedDiskFreeMb = hasDiskFree ? Math.round(Number(diskFreeMb)) : null;
  const parseNonNegInt = (raw, fallback) => (
    raw !== null && raw !== undefined && raw !== '' && typeof raw !== 'boolean' && Number.isFinite(Number(raw))
      ? Math.max(0, Math.round(Number(raw)))
      : fallback
  );
  const minIdleDiskMb = parseNonNegInt(minDiskFreeMbForIdle, DEFAULT_IDLE_HARD_MIN_DISK_FREE_MB);
  const minAdditionalDiskMb = Math.max(
    minIdleDiskMb,
    parseNonNegInt(minDiskFreeMbForAdditional, DEFAULT_CONCURRENT_CLAIM_MIN_DISK_FREE_MB),
  );

  if (active >= cap) {
    return {
      allowed: false,
      reason: 'concurrency_cap',
      activeCount: active,
      maxConcurrentJobs: cap,
      activeRenderCount: renders,
      usedRatio,
      maxRamUsageRatio: effectiveMaxRamRatio,
      availableBytes,
      requiredAvailableBytes: null,
      diskFreeMb: normalizedDiskFreeMb,
      requiredDiskFreeMb: null,
    };
  }

  if (memoryPressure && Number.isFinite(memoryPressure.usedRatio) && memoryPressure.usedRatio >= effectiveMaxRamRatio) {
    return {
      allowed: false,
      reason: 'ram_ceiling',
      activeCount: active,
      maxConcurrentJobs: cap,
      activeRenderCount: renders,
      usedRatio,
      maxRamUsageRatio: effectiveMaxRamRatio,
      availableBytes,
      requiredAvailableBytes: null,
      diskFreeMb: normalizedDiskFreeMb,
      requiredDiskFreeMb: null,
    };
  }

  if (normalizedDiskFreeMb !== null) {
    if (active === 0 && normalizedDiskFreeMb < minIdleDiskMb) {
      return {
        allowed: false,
        reason: 'disk_full',
        activeCount: active,
        maxConcurrentJobs: cap,
        activeRenderCount: renders,
        usedRatio,
        maxRamUsageRatio: effectiveMaxRamRatio,
        availableBytes,
        requiredAvailableBytes: null,
        diskFreeMb: normalizedDiskFreeMb,
        requiredDiskFreeMb: minIdleDiskMb,
      };
    }
    if (active >= 1 && normalizedDiskFreeMb < minAdditionalDiskMb) {
      return {
        allowed: false,
        reason: 'low_disk_concurrent',
        activeCount: active,
        maxConcurrentJobs: cap,
        activeRenderCount: renders,
        usedRatio,
        maxRamUsageRatio: effectiveMaxRamRatio,
        availableBytes,
        requiredAvailableBytes: null,
        diskFreeMb: normalizedDiskFreeMb,
        requiredDiskFreeMb: minAdditionalDiskMb,
      };
    }
  }

  if (active >= 1 && availableBytes !== null) {
    const rawThreshold = renders > 0 ? Number(minAvailableBytesDuringRender) : Number(minAvailableBytesForAdditional);
    const defaultThreshold = renders > 0 ? DEFAULT_RENDER_ACTIVE_CLAIM_MIN_FREE_BYTES : DEFAULT_ADDITIONAL_CLAIM_MIN_FREE_BYTES;
    const minFreeBytes = Number.isFinite(rawThreshold) ? Math.max(0, rawThreshold) : defaultThreshold;
    if (availableBytes < minFreeBytes) {
      return {
        allowed: false,
        reason: renders > 0 ? 'render_ram_pressure' : 'low_available_ram',
        activeCount: active,
        maxConcurrentJobs: cap,
        activeRenderCount: renders,
        usedRatio,
        maxRamUsageRatio: effectiveMaxRamRatio,
        availableBytes,
        requiredAvailableBytes: minFreeBytes,
        diskFreeMb: normalizedDiskFreeMb,
        requiredDiskFreeMb: null,
      };
    }
  }

  return {
    allowed: true,
    reason: null,
    activeCount: active,
    maxConcurrentJobs: cap,
    activeRenderCount: renders,
    usedRatio,
    maxRamUsageRatio: effectiveMaxRamRatio,
    availableBytes,
    requiredAvailableBytes: null,
    diskFreeMb: normalizedDiskFreeMb,
    requiredDiskFreeMb: null,
  };
}

/**
 * RAM-aware async FIFO semaphore for heavy Stage 4 Chromium+FFmpeg renders.
 * Serializes / caps Stage 4 renders to maxConcurrentRenders while checking the
 * split 92% (1st render) / 80% (2nd+ render) RAM ceiling immediately before granting
 * each permit, and rejects waiters immediately on AbortSignal.
 */
export class RenderSemaphore {
  constructor({
    maxConcurrentRenders = 1,
    readMemoryPressureFn = readMemoryPressure,
    maxRamUsageRatio = DEFAULT_MAX_RAM_USAGE_RATIO,
    firstRenderRamUsageRatio = undefined,
    ramPollMs = 2_000,
    log = () => {},
  } = {}) {
    this.maxConcurrentRenders = Math.max(1, Number(maxConcurrentRenders) || 1);
    this.readMemoryPressureFn = readMemoryPressureFn;
    this.maxRamUsageRatio = maxRamUsageRatio;
    this.firstRenderRamUsageRatio = firstRenderRamUsageRatio;
    this.ramPollMs = Math.max(10, Number(ramPollMs) || 2_000);
    this.log = log;
    this._activeCount = 0;
    this._queue = [];
    this._draining = false;
    this._drainPending = false;
    this._ramRetryTimer = null;
    this._lastRamLogAt = 0;
    this._destroyed = false;
  }

  get activeCount() {
    return this._activeCount;
  }

  get queueLength() {
    return this._queue.length;
  }

  _makeAbortError(createAbortError, msg = 'Stage 4 render wait aborted by worker shutdown') {
    if (typeof createAbortError === 'function') {
      return createAbortError(msg);
    }
    const err = new Error(msg);
    err.name = 'WorkerInterruptedError';
    err.interrupted = true;
    return err;
  }

  _clearRamTimer() {
    if (this._ramRetryTimer) {
      clearTimeout(this._ramRetryTimer);
      this._ramRetryTimer = null;
    }
  }

  _scheduleRamRetry() {
    if (this._ramRetryTimer || this._queue.length === 0) return;
    this._ramRetryTimer = setTimeout(() => {
      this._ramRetryTimer = null;
      void this._drain();
    }, this.ramPollMs);
  }

  _rejectWaiter(waiter, msg = 'Stage 4 render wait aborted by worker shutdown') {
    if (waiter.settled) return;
    waiter.settled = true;
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    waiter.reject(this._makeAbortError(waiter.createAbortError, msg));
  }

  _notifyWaiting(info) {
    for (const waiter of [...this._queue]) {
      if (!waiter.settled && !waiter.notifiedWait && typeof waiter.onWait === 'function') {
        waiter.notifiedWait = true;
        try {
          waiter.onWait(info);
        } catch {
          // non-fatal waiter callback
        }
      }
    }
  }

  acquire({ jobId = '', signal = null, onWait = null, createAbortError = null } = {}) {
    if (this._destroyed || signal?.aborted) {
      return Promise.reject(this._makeAbortError(createAbortError));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        jobId,
        resolve,
        reject,
        signal,
        onWait,
        createAbortError,
        settled: false,
        notifiedWait: false,
        onAbort: null,
      };
      if (signal) {
        waiter.onAbort = () => {
          const idx = this._queue.indexOf(waiter);
          if (idx !== -1) this._queue.splice(idx, 1);
          if (this._queue.length === 0) this._clearRamTimer();
          this._rejectWaiter(waiter);
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this._queue.push(waiter);
      void this._drain();
    });
  }

  async _drain() {
    if (this._draining) {
      this._drainPending = true;
      return;
    }
    this._draining = true;
    try {
      do {
        this._drainPending = false;
        this._clearRamTimer();
        while (this._queue.length > 0) {
          while (this._queue.length > 0 && (this._queue[0].settled || this._queue[0].signal?.aborted)) {
            const stale = this._queue.shift();
            if (!stale.settled) this._rejectWaiter(stale);
          }
          if (this._queue.length === 0) break;
          if (this._activeCount >= this.maxConcurrentRenders) {
            this._notifyWaiting({
              reason: 'concurrency_cap',
              activeCount: this._activeCount,
              maxConcurrentRenders: this.maxConcurrentRenders,
              queueLength: this._queue.length,
              usedRatio: 0,
              maxRamUsageRatio: this.maxRamUsageRatio,
            });
            break;
          }

          const mem = await this.readMemoryPressureFn().catch(() => null);
          while (this._queue.length > 0 && (this._queue[0].settled || this._queue[0].signal?.aborted)) {
            const stale = this._queue.shift();
            if (!stale.settled) this._rejectWaiter(stale);
          }
          if (this._queue.length === 0) break;
          if (this._activeCount >= this.maxConcurrentRenders) {
            this._notifyWaiting({
              reason: 'concurrency_cap',
              activeCount: this._activeCount,
              maxConcurrentRenders: this.maxConcurrentRenders,
              queueLength: this._queue.length,
              usedRatio: mem?.usedRatio ?? 0,
              maxRamUsageRatio: this.maxRamUsageRatio,
            });
            break;
          }

          const slot = canStartRenderSlot({
            activeCount: this._activeCount,
            maxConcurrentRenders: this.maxConcurrentRenders,
            memoryPressure: mem,
            maxRamUsageRatio: this.maxRamUsageRatio,
            firstRenderRamUsageRatio: this.firstRenderRamUsageRatio,
          });
          if (!slot.allowed) {
            this._notifyWaiting({
              reason: slot.reason,
              activeCount: this._activeCount,
              maxConcurrentRenders: this.maxConcurrentRenders,
              queueLength: this._queue.length,
              usedRatio: slot.usedRatio,
              maxRamUsageRatio: slot.maxRamUsageRatio,
            });
            if (slot.reason === 'ram_ceiling') {
              const now = Date.now();
              if (now - this._lastRamLogAt >= 15_000) {
                this._lastRamLogAt = now;
                const pct = Math.round(slot.usedRatio * 100);
                const capPct = Math.round(slot.maxRamUsageRatio * 100);
                this.log(`Memory at ${pct}% (>= ${capPct}% safety ceiling; activeRenders=${this._activeCount}/${this.maxConcurrentRenders}); waiting for RAM headroom before starting Stage 4 render.`);
              }
              this._scheduleRamRetry();
            }
            break;
          }

          const next = this._queue.shift();
          next.settled = true;
          if (next.signal && next.onAbort) {
            next.signal.removeEventListener('abort', next.onAbort);
          }
          this._activeCount += 1;
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            this._activeCount = Math.max(0, this._activeCount - 1);
            void this._drain();
          };
          next.resolve(release);
        }
      } while (this._drainPending);
    } finally {
      this._draining = false;
    }
  }

  destroy() {
    this._destroyed = true;
    this._clearRamTimer();
    while (this._queue.length > 0) {
      const waiter = this._queue.shift();
      this._rejectWaiter(waiter);
    }
  }
}

/**
 * 1-at-a-time FIFO async mutex for Stage 2 voice synthesis & local Whisper alignment.
 * Prevents concurrent Kokoro-82M / Whisper ONNX sessions from colliding or spiking RAM
 * while keeping WorkerRunner lease heartbeats active and aborting waits immediately on stop().
 */
export class VoiceMutex {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this._activeCount = 0;
    this._queue = [];
    this._destroyed = false;
  }

  get activeCount() {
    return this._activeCount;
  }

  get queueLength() {
    return this._queue.length;
  }

  _makeAbortError(createAbortError, msg = 'Stage 2 voice wait aborted by worker shutdown') {
    if (typeof createAbortError === 'function') {
      return createAbortError(msg);
    }
    const err = new Error(msg);
    err.name = 'WorkerInterruptedError';
    err.interrupted = true;
    return err;
  }

  _rejectWaiter(waiter, msg = 'Stage 2 voice wait aborted by worker shutdown') {
    if (waiter.settled) return;
    waiter.settled = true;
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    waiter.reject(this._makeAbortError(waiter.createAbortError, msg));
  }

  _makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._activeCount = Math.max(0, this._activeCount - 1);
      this._drain();
    };
  }

  _drain() {
    while (this._activeCount === 0 && this._queue.length > 0) {
      const next = this._queue.shift();
      if (next.settled || next.signal?.aborted || this._destroyed) {
        if (!next.settled) this._rejectWaiter(next);
        continue;
      }
      next.settled = true;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      this._activeCount = 1;
      next.resolve(this._makeRelease());
      break;
    }
  }

  acquire({ jobId = '', signal = null, onWait = null, createAbortError = null } = {}) {
    if (this._destroyed || signal?.aborted) {
      return Promise.reject(this._makeAbortError(createAbortError));
    }
    if (this._activeCount === 0 && this._queue.length === 0) {
      this._activeCount = 1;
      return Promise.resolve(this._makeRelease());
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        jobId,
        resolve,
        reject,
        signal,
        createAbortError,
        settled: false,
        onAbort: null,
      };
      if (signal) {
        waiter.onAbort = () => {
          const idx = this._queue.indexOf(waiter);
          if (idx !== -1) this._queue.splice(idx, 1);
          this._rejectWaiter(waiter);
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this._queue.push(waiter);
      if (typeof onWait === 'function') {
        try {
          onWait({
            reason: 'voice_busy',
            activeCount: this._activeCount,
            queueLength: this._queue.length,
          });
        } catch {
          // non-fatal waiter callback
        }
      }
    });
  }

  destroy() {
    this._destroyed = true;
    while (this._queue.length > 0) {
      const waiter = this._queue.shift();
      this._rejectWaiter(waiter);
    }
  }
}

/**
 * Set polite background CPU priority on a spawned child process:
 *  - Windows: PRIORITY_BELOW_NORMAL (10)
 *  - macOS/Linux: nice +10
 * Best-effort; never throws if process has already exited or OS denies priority adjustment.
 */
export function applyPolitePriority(pid, {
  platform = process.platform,
  setPriorityFn = os.setPriority,
} = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const prio = platform === 'win32'
    ? (os.constants?.priority?.PRIORITY_BELOW_NORMAL ?? 10)
    : 10;
  try {
    setPriorityFn(pid, prio);
    return true;
  } catch {
    return false;
  }
}
