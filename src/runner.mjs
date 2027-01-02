// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, listResumableJobIds } from './checkpoint.mjs';
import {
  isJobCancelledError,
  isLeaseExpiredError,
  WorkerApiError,
} from './client.mjs';
import { createAiUsageTracker } from './ai-usage.mjs';
import { getAiAuthHealthSnapshot } from './director.mjs';
import { createWakeLock } from './wake-lock.mjs';
import { executeJob, isResumableJobError, sweepStaleJobDirs, WorkerInterruptedError, WorkerJobAbortedError } from './pipeline.mjs';
import { abortErrorFromSignal, heartbeatFilePath, isPathInsideRoot, jobsDir as defaultJobsDir, linkAbortSignals, panfluenceHome, pidFilePath, refreshMissingAiTools, safeJobPath } from './platform.mjs';
import {
  buildRenderTelemetry,
  collectDiagnostics,
  DEFAULT_PRUNE_MAX_AGE_HOURS,
  isAllowedRemoteAction,
  isSafeJobId,
  MAX_PRUNE_MAX_AGE_HOURS,
  MIN_PRUNE_MAX_AGE_HOURS,
  pruneWorkerCache,
  readControlState,
  readDiskFreeMb,
  scrubDiagnosticsText,
  writeControlState,
} from './remote-control.mjs';
import {
  DEFAULT_UPDATE_CHECK_INTERVAL_MS,
  DEFAULT_UPDATE_RETRY_COOLDOWN_MS,
  defaultUpdateUrlForVersion,
  markUpdateVerified,
  performSelfUpdate,
  shouldAttemptAutoUpdate,
} from './updater.mjs';
import {
  canClaimJobSlot,
  computeFfmpegThreads,
  computeMaxConcurrentJobs,
  computeMaxConcurrentRenders,
  DEFAULT_CLAIM_RAM_USAGE_RATIO,
  DEFAULT_CONCURRENT_CLAIM_MIN_DISK_FREE_MB,
  DEFAULT_FIRST_RENDER_RAM_RATIO,
  DEFAULT_IDLE_AUTO_PRUNE_DISK_FREE_MB,
  DEFAULT_IDLE_HARD_MIN_DISK_FREE_MB,
  DEFAULT_LOW_DISK_AUTO_PRUNE_MB,
  DEFAULT_LOW_DISK_PRUNE_COOLDOWN_MS,
  DEFAULT_LOW_DISK_PRUNE_MAX_AGE_HOURS,
  DEFAULT_MAX_RAM_USAGE_RATIO,
  readMemoryPressure,
  RenderSemaphore,
  VoiceMutex,
} from './resources.mjs';

export const DEFAULT_BOOTSTRAP_HEARTBEAT_MS = 30_000;
export const DEFAULT_DETERMINISTIC_MAX_BACKOFF_MS = 300_000;
export const DEFAULT_BACKOFF_HEARTBEAT_CHUNK_MS = 30_000;
export const DEFAULT_AI_TOOL_REDETECT_INTERVAL_MS = 2 * 60 * 1000;
export const DEFAULT_WAKE_WATCH_INTERVAL_MS = 15_000;
export const DEFAULT_WAKE_JUMP_THRESHOLD_MS = 20_000;

/**
 * Keeps the worker showing Online in Panfluence during long first-time runtime bootstrap
 * (e.g., installing kokoro-js / Playwright / Chromium) by sending an immediate heartbeat
 * plus periodic heartbeats every `intervalMs` until `task()` finishes or throws.
 */
export async function runWithBootstrapHeartbeat({
  client,
  hostInfo,
  leaseTtlS = 180,
  maxConcurrentJobs = null,
  maxConcurrentRenders = 1,
  backgroundService = false,
  home = null,
  intervalMs = DEFAULT_BOOTSTRAP_HEARTBEAT_MS,
  readMemoryPressureFn = readMemoryPressure,
  log = () => {},
  task,
}) {
  const resolvedMaxJobs = computeMaxConcurrentJobs({
    totalMemBytes: hostInfo?.ram_gb ? hostInfo.ram_gb * (1024 ** 3) : undefined,
    cpuCount: hostInfo?.cpu_count || undefined,
    override: maxConcurrentJobs,
    minJobs: maxConcurrentRenders,
  });
  let stopped = false;
  let sending = false;

  const sendOnce = async () => {
    if (stopped || sending) return;
    sending = true;
    try {
      const memoryPressure = await readMemoryPressureFn().catch(() => null);
      if (stopped) return;
      const aiHealth = getAiAuthHealthSnapshot({ hostInfo });
      const payload = {
        machine_id: hostInfo.machine_id,
        hostname: hostInfo.hostname,
        os_platform: hostInfo.os_platform,
        arch: hostInfo.arch,
        cpu_count: hostInfo.cpu_count,
        ram_gb: hostInfo.ram_gb,
        gpu_info: hostInfo.gpu_info,
        has_claude: hostInfo.has_claude,
        has_codex: hostInfo.has_codex,
        claude_version: hostInfo.claude_version,
        codex_version: hostInfo.codex_version,
        worker_version: hostInfo.worker_version,
        active_job_id: null,
        lease_token: null,
        lease_ttl_s: leaseTtlS,
        max_concurrent_jobs: resolvedMaxJobs,
        max_concurrent_renders: maxConcurrentRenders,
        background_service: Boolean(backgroundService),
        active_jobs: 0,
        active_renders: 0,
        active_job_ids: [],
        ...aiHealth,
        ...(memoryPressure && Number.isFinite(memoryPressure.usedRatio)
          ? { ram_used_pct: Math.round(memoryPressure.usedRatio * 100) }
          : {}),
      };
      await client.heartbeat(payload, { retry: false });
      if (!stopped && home) {
        try {
          const hbFile = {
            ok: true,
            at: new Date().toISOString(),
            pid: process.pid,
            worker_version: hostInfo.worker_version,
            machine_id: hostInfo.machine_id,
            max_concurrent_jobs: resolvedMaxJobs,
            max_concurrent_renders: maxConcurrentRenders,
            background_service: Boolean(backgroundService),
            active_jobs: 0,
            active_renders: 0,
            ...aiHealth,
            ...(memoryPressure && Number.isFinite(memoryPressure.usedRatio)
              ? { ram_used_pct: Math.round(memoryPressure.usedRatio * 100) }
              : {}),
          };
          atomicWriteFile(heartbeatFilePath(home), JSON.stringify(hbFile, null, 2) + '\n', { mode: 0o600 });
        } catch {
          // non-fatal status file write
        }
      }
    } catch (err) {
      if (!stopped) {
        log(`Bootstrap heartbeat warning: ${err.message}`);
      }
    } finally {
      sending = false;
    }
  };

  void sendOnce();
  const safeIntervalMs = Math.max(10, Number(intervalMs) || DEFAULT_BOOTSTRAP_HEARTBEAT_MS);
  const timer = setInterval(() => {
    void sendOnce();
  }, safeIntervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  try {
    return await task();
  } finally {
    stopped = true;
    clearInterval(timer);
  }
}

export class WorkerRunner {
  constructor({
    client,
    runtime,
    hostInfo,
    pollMs = 5000,
    maxBackoffMs = 60_000,
    deterministicMaxBackoffMs = DEFAULT_DETERMINISTIC_MAX_BACKOFF_MS,
    backoffHeartbeatChunkMs = DEFAULT_BACKOFF_HEARTBEAT_CHUNK_MS,
    leaseTtlS = 180,
    once = false,
    dryRun = false,
    maxConcurrentJobs = null,
    maxConcurrentRenders = null,
    maxRamUsageRatio = DEFAULT_MAX_RAM_USAGE_RATIO,
    firstRenderRamUsageRatio = undefined,
    claimRamUsageRatio = undefined,
    renderRamPollMs = 2_000,
    backgroundService = process.env.PANFLUENCE_BACKGROUND_SERVICE === '1',
    home = null,
    ffmpegThreads = null,
    autoUpdate = true,
    entryPath = null,
    updateCheckIntervalMs = DEFAULT_UPDATE_CHECK_INTERVAL_MS,
    updateRetryCooldownMs = DEFAULT_UPDATE_RETRY_COOLDOWN_MS,
    wakeWatchIntervalMs = DEFAULT_WAKE_WATCH_INTERVAL_MS,
    wakeJumpThresholdMs = DEFAULT_WAKE_JUMP_THRESHOLD_MS,
    nowFn = () => Date.now(),
    performSelfUpdateFn = performSelfUpdate,
    markUpdateVerifiedFn = markUpdateVerified,
    env = process.env,
    readMemoryPressureFn = readMemoryPressure,
    readDiskFreeMbFn = null,
    pruneWorkerCacheFn = pruneWorkerCache,
    minDiskFreeMbForAdditional = DEFAULT_CONCURRENT_CLAIM_MIN_DISK_FREE_MB,
    idleAutoPruneDiskFreeMb = DEFAULT_IDLE_AUTO_PRUNE_DISK_FREE_MB,
    minDiskFreeMbForIdle = DEFAULT_IDLE_HARD_MIN_DISK_FREE_MB,
    lowDiskAutoPruneMb = DEFAULT_LOW_DISK_AUTO_PRUNE_MB,
    lowDiskPruneMaxAgeHours = DEFAULT_LOW_DISK_PRUNE_MAX_AGE_HOURS,
    lowDiskPruneCooldownMs = DEFAULT_LOW_DISK_PRUNE_COOLDOWN_MS,
    executeJobFn = executeJob,
    refreshMissingAiToolsFn = refreshMissingAiTools,
    aiToolRedetectIntervalMs = DEFAULT_AI_TOOL_REDETECT_INTERVAL_MS,
    usageTracker = null,
    wakeLock = null,
    claimsPaused = null,
    log = () => {},
  }) {
    this.client = client;
    this.runtime = runtime;
    this.hostInfo = hostInfo;
    this.pollMs = pollMs;
    this.maxBackoffMs = maxBackoffMs;
    this.deterministicMaxBackoffMs = deterministicMaxBackoffMs;
    this.backoffHeartbeatChunkMs = Math.max(50, Math.min(30_000, Number(backoffHeartbeatChunkMs) || DEFAULT_BACKOFF_HEARTBEAT_CHUNK_MS));
    this.leaseTtlS = leaseTtlS;
    this.once = once;
    this.dryRun = dryRun;
    this.maxConcurrentRenders = computeMaxConcurrentRenders({
      totalMemBytes: hostInfo?.ram_gb ? hostInfo.ram_gb * (1024 ** 3) : undefined,
      cpuCount: hostInfo?.cpu_count || undefined,
      override: maxConcurrentRenders,
    });
    this.maxConcurrentJobs = computeMaxConcurrentJobs({
      totalMemBytes: hostInfo?.ram_gb ? hostInfo.ram_gb * (1024 ** 3) : undefined,
      cpuCount: hostInfo?.cpu_count || undefined,
      override: maxConcurrentJobs,
      minJobs: this.maxConcurrentRenders,
    });
    this.maxRamUsageRatio = maxRamUsageRatio;
    this.firstRenderRamUsageRatio = firstRenderRamUsageRatio !== undefined
      ? firstRenderRamUsageRatio
      : (maxRamUsageRatio === DEFAULT_MAX_RAM_USAGE_RATIO ? DEFAULT_FIRST_RENDER_RAM_RATIO : maxRamUsageRatio);
    this.claimRamUsageRatio = claimRamUsageRatio !== undefined
      ? claimRamUsageRatio
      : Math.max(DEFAULT_CLAIM_RAM_USAGE_RATIO, this.firstRenderRamUsageRatio);
    this.backgroundService = Boolean(backgroundService);
    this.home = home || runtime?.home || panfluenceHome();
    this.ffmpegThreads = ffmpegThreads || computeFfmpegThreads(hostInfo?.cpu_count || undefined);
    this.autoUpdate = Boolean(autoUpdate);
    this.entryPath = entryPath;
    this.updateCheckIntervalMs = Math.max(50, Number(updateCheckIntervalMs) || DEFAULT_UPDATE_CHECK_INTERVAL_MS);
    this.updateRetryCooldownMs = Math.max(0, Number(updateRetryCooldownMs) || 0);
    this.wakeWatchIntervalMs = Math.max(25, Number(wakeWatchIntervalMs) || DEFAULT_WAKE_WATCH_INTERVAL_MS);
    this.wakeJumpThresholdMs = Math.max(25, Number(wakeJumpThresholdMs) || DEFAULT_WAKE_JUMP_THRESHOLD_MS);
    this.nowFn = nowFn;
    this.performSelfUpdateFn = performSelfUpdateFn;
    this.markUpdateVerifiedFn = markUpdateVerifiedFn;
    this.env = env;
    this.readMemoryPressureFn = readMemoryPressureFn;
    this.readDiskFreeMbFn = readDiskFreeMbFn;
    this.pruneWorkerCacheFn = pruneWorkerCacheFn;
    const parseNonNegInt = (raw, fallback) => (
      raw !== null && raw !== undefined && raw !== '' && typeof raw !== 'boolean' && Number.isFinite(Number(raw))
        ? Math.max(0, Math.round(Number(raw)))
        : fallback
    );
    this.minDiskFreeMbForAdditional = parseNonNegInt(minDiskFreeMbForAdditional, DEFAULT_CONCURRENT_CLAIM_MIN_DISK_FREE_MB);
    this.idleAutoPruneDiskFreeMb = parseNonNegInt(idleAutoPruneDiskFreeMb, DEFAULT_IDLE_AUTO_PRUNE_DISK_FREE_MB);
    this.minDiskFreeMbForIdle = parseNonNegInt(minDiskFreeMbForIdle, DEFAULT_IDLE_HARD_MIN_DISK_FREE_MB);
    this.lowDiskAutoPruneMb = parseNonNegInt(lowDiskAutoPruneMb, DEFAULT_LOW_DISK_AUTO_PRUNE_MB);
    this.lowDiskPruneMaxAgeHours = (
      lowDiskPruneMaxAgeHours !== null
      && lowDiskPruneMaxAgeHours !== undefined
      && lowDiskPruneMaxAgeHours !== ''
      && typeof lowDiskPruneMaxAgeHours !== 'boolean'
      && Number.isFinite(Number(lowDiskPruneMaxAgeHours))
      && Number(lowDiskPruneMaxAgeHours) > 0
    )
      ? Number(lowDiskPruneMaxAgeHours)
      : DEFAULT_LOW_DISK_PRUNE_MAX_AGE_HOURS;
    this.lowDiskPruneCooldownMs = parseNonNegInt(lowDiskPruneCooldownMs, DEFAULT_LOW_DISK_PRUNE_COOLDOWN_MS);
    this.executeJobFn = executeJobFn;
    this.refreshMissingAiToolsFn = refreshMissingAiToolsFn;
    this.aiToolRedetectIntervalMs = parseNonNegInt(aiToolRedetectIntervalMs, DEFAULT_AI_TOOL_REDETECT_INTERVAL_MS);
    this._lastAiToolRedetectAt = this.nowFn();
    this._aiToolRedetectPromise = null;
    this.log = log;
    this.usageTracker = usageTracker || (this.dryRun ? null : createAiUsageTracker({ hostInfo: this.hostInfo, nowFn: this.nowFn, env: this.env }));
    this.wakeLock = wakeLock || createWakeLock({ enabled: !this.dryRun, log: this.log });

    this.stopping = false;
    this.receivedStopSignal = null;
    this.updateRestartRequested = false;
    this.restartRequested = false;
    this.claimsPaused = typeof claimsPaused === 'boolean'
      ? claimsPaused
      : Boolean(readControlState(this.home).claims_paused);
    this._forceUpdating = false;
    this._restarting = false;
    this._latestUpdateMeta = null;
    this._processedCommandIds = new Map();
    this._inflightCommandIds = new Set();
    this._reackingCommandIds = new Set();
    this._commandQueuePromise = Promise.resolve();
    this._updateVerified = false;
    this._pendingUpdate = null;
    this._updating = false;
    this._updateCooldownUntil = 0;
    this._loggedPendingUpdateVersion = null;
    this._loggedRollbackSkipVersion = null;
    this._wakeTimer = null;
    this._lastWakeTickAt = 0;
    this._wakeReconnectNeeded = false;
    this._lastUpdateCheckAt = 0;
    this._sleepResolve = null;
    this._sleepTimer = null;
    this._heartbeatTimer = null;
    this._activeJobs = new Map();
    this._pendingResumeJobIds = new Set();
    this._fatalErr = null;
    this._lastRamLogAt = 0;
    this._lastDiskLogAt = 0;
    this._lastDiskLogReason = null;
    this._lastLowDiskPruneAt = 0;
    this._lastLowDiskPruneWasCritical = false;
    this._renderTelemetry = {
      frame: null,
      totalFrames: null,
      msPerFrame: null,
      gpuRenderer: null,
      hwEncoder: null,
      lastErrorSummary: null,
    };
    this._resumableBackoffMs = 0;
    this._resumableDelayUntil = 0;
    this._deterministicBackoffByJob = new Map();
    this._abortController = new AbortController();
    this.voiceMutex = new VoiceMutex({ log: this.log });
    this.renderSemaphore = new RenderSemaphore({
      maxConcurrentRenders: this.maxConcurrentRenders,
      readMemoryPressureFn: this.readMemoryPressureFn,
      maxRamUsageRatio: this.maxRamUsageRatio,
      firstRenderRamUsageRatio: this.firstRenderRamUsageRatio,
      ramPollMs: renderRamPollMs,
      log: this.log,
    });
  }

  stop(signal = 'SIGTERM') {
    if (this.stopping) return;
    this.stopping = true;
    this.receivedStopSignal = String(signal || 'SIGTERM');
    this.log(`Shutting down gracefully (${signal})...`);
    try { this._abortController.abort(); } catch {}
    if (this._activeJobs.size === 0) {
      this._stopLeaseHeartbeat();
      try { this.wakeLock?.releaseAll(); } catch {}
    }
    this._wake();
  }

  _wake() {
    if (this._sleepTimer) {
      clearTimeout(this._sleepTimer);
      this._sleepTimer = null;
    }
    if (this._sleepResolve) {
      const fn = this._sleepResolve;
      this._sleepResolve = null;
      fn();
    }
  }

  _sleep(ms) {
    if (this.stopping) return Promise.resolve();
    return new Promise((resolve) => {
      this._sleepResolve = resolve;
      this._sleepTimer = setTimeout(() => {
        this._sleepTimer = null;
        this._sleepResolve = null;
        resolve();
      }, ms);
    });
  }

  _currentActiveClaim() {
    const first = this._activeJobs.values().next();
    return first.done ? null : first.value.claim;
  }

  _jobsDir() {
    return this.runtime?.jobsDir || defaultJobsDir(this.home);
  }

  _readDiskFreeMb() {
    const target = this._jobsDir() || this.home;
    try {
      const raw = typeof this.readDiskFreeMbFn === 'function'
        ? this.readDiskFreeMbFn(target)
        : readDiskFreeMb(target);
      if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
    } catch {
      return null;
    }
  }

  _maybeAutoPruneLowDisk(diskFreeMb) {
    if (diskFreeMb === null) return null;
    const isIdle = this._activeJobs.size === 0;
    const isCriticalIdle = isIdle && diskFreeMb < this.idleAutoPruneDiskFreeMb;
    const triggerMb = Math.max(this.lowDiskAutoPruneMb, isIdle ? this.idleAutoPruneDiskFreeMb : 0);
    if (diskFreeMb >= triggerMb) return diskFreeMb;
    const now = this.nowFn();
    const crossingIntoCritical = isCriticalIdle && !this._lastLowDiskPruneWasCritical;
    if (!crossingIntoCritical && this._lastLowDiskPruneAt > 0 && (now - this._lastLowDiskPruneAt) < this.lowDiskPruneCooldownMs) {
      return diskFreeMb;
    }
    this._lastLowDiskPruneAt = now;
    this._lastLowDiskPruneWasCritical = isCriticalIdle;
    let pruned = { freed_mb: 0, removed_count: 0 };
    try {
      pruned = this.pruneWorkerCacheFn({
        home: this.home,
        jobsDir: this._jobsDir(),
        activeJobIds: new Set(this._activeJobs.keys()),
        maxAgeHours: this.lowDiskPruneMaxAgeHours,
        allowSubHour: true,
        nowMs: now,
      }) || pruned;
    } catch {
      // best-effort low-disk cache prune
    }
    const afterMb = this._readDiskFreeMb();
    const effectiveAfter = afterMb !== null ? afterMb : diskFreeMb;
    if ((pruned.removed_count || 0) > 0 || (isIdle && diskFreeMb < this.idleAutoPruneDiskFreeMb)) {
      const mins = Math.max(1, Math.round(this.lowDiskPruneMaxAgeHours * 60));
      this.log(
        `Low-disk self-defense (${diskFreeMb} MB free): auto-pruned ${pruned.removed_count || 0} stale entry(s), `
        + `freed ${pruned.freed_mb || 0} MB (maxAge=${mins}m, free now: ${effectiveAfter} MB).`,
      );
    }
    return effectiveAfter;
  }

  _writePidFile() {
    if (this.once || !this.home) return;
    try {
      mkdirSync(this.home, { recursive: true });
      const supPidRaw = String(this.env?.PANFLUENCE_SUPERVISOR_PID ?? '').trim();
      const supPid = /^\d+$/.test(supPidRaw) ? supPidRaw : null;
      const p = pidFilePath(this.home);
      if (supPid) {
        // Supervised by run-worker.sh: preserve the supervisor PID across child respawns.
        writeFileSync(p, `${supPid}\n`, 'utf8');
        return;
      }
      writeFileSync(p, `${process.pid}\n`, 'utf8');
    } catch {
      // non-fatal
    }
  }

  _cleanupPidFile() {
    if (this.once || !this.home) return;
    try {
      const supPidRaw = String(this.env?.PANFLUENCE_SUPERVISOR_PID ?? '').trim();
      if (/^\d+$/.test(supPidRaw)) {
        // Owned by run-worker.sh supervisor; never delete across exit(75)/rollback respawns.
        return;
      }
      const p = pidFilePath(this.home);
      if (existsSync(p) && readFileSync(p, 'utf8').trim() === String(process.pid)) {
        rmSync(p, { force: true });
      }
    } catch {
      // non-fatal
    }
  }

  _refreshUsageBestEffort({ force = false } = {}) {
    if (!this.usageTracker || typeof this.usageTracker.maybeRefresh !== 'function') return;
    try {
      Promise.resolve(this.usageTracker.maybeRefresh({ force })).catch(() => {});
    } catch {}
  }

  _heartbeatPayload(active = null, memoryPressure = null) {
    const aiHealth = getAiAuthHealthSnapshot({ hostInfo: this.hostInfo });
    const aiUsage = this.usageTracker?.getCached?.() || null;
    return {
      machine_id: this.hostInfo.machine_id,
      hostname: this.hostInfo.hostname,
      os_platform: this.hostInfo.os_platform,
      arch: this.hostInfo.arch,
      cpu_count: this.hostInfo.cpu_count,
      ram_gb: this.hostInfo.ram_gb,
      gpu_info: this.hostInfo.gpu_info,
      has_claude: this.hostInfo.has_claude,
      has_codex: this.hostInfo.has_codex,
      claude_version: this.hostInfo.claude_version,
      codex_version: this.hostInfo.codex_version,
      worker_version: this.hostInfo.worker_version,
      active_job_id: active ? active.job_id : null,
      active_job_ids: [...this._activeJobs.keys()],
      lease_token: active ? active.lease_token : null,
      lease_ttl_s: this.leaseTtlS,
      max_concurrent_jobs: this.maxConcurrentJobs,
      max_concurrent_renders: this.maxConcurrentRenders,
      background_service: this.backgroundService,
      active_jobs: this._activeJobs.size,
      active_renders: this.renderSemaphore.activeCount,
      claims_paused: Boolean(this.claimsPaused),
      ...aiHealth,
      ...(aiUsage ? { ai_usage: aiUsage } : {}),
      ...(memoryPressure && Number.isFinite(memoryPressure.usedRatio)
        ? { ram_used_pct: Math.round(memoryPressure.usedRatio * 100) }
        : {}),
      render_telemetry: (() => {
        const activeEntry = active ? this._activeJobs.get(active.job_id) : null;
        return buildRenderTelemetry({
          home: this.home,
          frame: activeEntry ? (activeEntry.frame ?? null) : null,
          totalFrames: activeEntry ? (activeEntry.totalFrames ?? null) : null,
          msPerFrame: activeEntry ? (activeEntry.msPerFrame ?? null) : null,
          gpuRenderer: this._renderTelemetry.gpuRenderer,
          hwEncoder: this._renderTelemetry.hwEncoder,
          lastErrorSummary: this._renderTelemetry.lastErrorSummary,
        });
      })(),
    };
  }

  _recordHeartbeatFile(memoryPressure = null) {
    try {
      const aiHealth = getAiAuthHealthSnapshot({ hostInfo: this.hostInfo });
      const payload = {
        ok: true,
        at: new Date().toISOString(),
        pid: process.pid,
        worker_version: this.hostInfo.worker_version,
        machine_id: this.hostInfo.machine_id,
        max_concurrent_jobs: this.maxConcurrentJobs,
        max_concurrent_renders: this.maxConcurrentRenders,
        background_service: this.backgroundService,
        active_jobs: this._activeJobs.size,
        active_renders: this.renderSemaphore.activeCount,
        ...aiHealth,
        ...(memoryPressure && Number.isFinite(memoryPressure.usedRatio)
          ? { ram_used_pct: Math.round(memoryPressure.usedRatio * 100) }
          : {}),
      };
      atomicWriteFile(heartbeatFilePath(this.home), JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
    } catch {
      // non-fatal status file write
    }
  }

  _observeHeartbeatUpdate(res) {
    if (!res || typeof res !== 'object' || !res.latest_worker_version) return;
    const rawVer = String(res.latest_worker_version).trim();
    if (rawVer) {
      let resolvedUrl = null;
      if (typeof res.worker_update_url === 'string' && res.worker_update_url.trim()) {
        resolvedUrl = res.worker_update_url.trim();
      } else {
        try { resolvedUrl = defaultUpdateUrlForVersion(rawVer); } catch {}
      }
      const rawShaMeta = res.worker_update_sha256;
      const resolvedSha = (rawShaMeta === undefined || rawShaMeta === null || rawShaMeta === '')
        ? null
        : (typeof rawShaMeta === 'string' ? rawShaMeta.trim() : rawShaMeta);
      this._latestUpdateMeta = { version: rawVer, url: resolvedUrl, sha256: resolvedSha };
    }
    if (this._updating || this.stopping) return;
    const currentVersion = this.hostInfo?.worker_version;
    const check = shouldAttemptAutoUpdate({
      enabled: this.autoUpdate,
      once: this.once,
      dryRun: this.dryRun,
      home: this.home,
      entryPath: this.entryPath,
      currentVersion,
      latestVersion: res.latest_worker_version,
      activeJobCount: 0,
      env: this.env,
    });
    if (!check.allowed) {
      if (check.reason === 'previously_rolled_back' && this._loggedRollbackSkipVersion !== res.latest_worker_version) {
        this._loggedRollbackSkipVersion = res.latest_worker_version;
        this.log(`Skipping auto-update to v${res.latest_worker_version} (previously rolled back after startup crash).`);
      }
      return;
    }
    if (this.nowFn() < this._updateCooldownUntil) return;
    const targetVersion = check.targetVersion;
    const updateUrl = typeof res.worker_update_url === 'string' && res.worker_update_url.trim()
      ? res.worker_update_url.trim()
      : defaultUpdateUrlForVersion(targetVersion);
    const rawSha = res.worker_update_sha256;
    const expectedSha256 = (rawSha === undefined || rawSha === null || rawSha === '')
      ? null
      : (typeof rawSha === 'string' ? rawSha.trim() : rawSha);
    this._pendingUpdate = { version: targetVersion, url: updateUrl, sha256: expectedSha256 };
    if (this._loggedPendingUpdateVersion !== targetVersion) {
      this._loggedPendingUpdateVersion = targetVersion;
      if (this._activeJobs.size > 0) {
        this.log(`Update v${targetVersion} available — waiting for ${this._activeJobs.size} active job(s) to finish before updating.`);
      } else {
        this.log(`Update v${targetVersion} available — preparing idle self-update.`);
      }
    }
    if (this._activeJobs.size === 0) {
      this._wake();
    }
  }

  async _applyPendingUpdate() {
    if (!this._pendingUpdate || this._updating || this.stopping) return false;
    // STRICT IDLE-ONLY GUARD: never swap while any job or lease is active.
    if (this._activeJobs.size > 0) return false;
    const pending = this._pendingUpdate;
    this._updating = true;
    try {
      await this.performSelfUpdateFn({
        home: this.home,
        currentVersion: this.hostInfo?.worker_version,
        targetVersion: pending.version,
        updateUrl: pending.url,
        expectedSha256: pending.sha256,
        activeJobCount: this._activeJobs.size,
        log: this.log,
      });
      this._pendingUpdate = null;
      return true;
    } catch (err) {
      this.log(`Auto-update to v${pending.version} failed (will retry later): ${err?.message || String(err)}`);
      this._pendingUpdate = null;
      this._loggedPendingUpdateVersion = null;
      this._updateCooldownUntil = this.nowFn() + this.updateRetryCooldownMs;
      return false;
    } finally {
      this._updating = false;
    }
  }

  async refreshMissingAiToolsIfNeeded({ force = false } = {}) {
    if (!this.hostInfo || this.dryRun || typeof this.refreshMissingAiToolsFn !== 'function') {
      return { refreshed: false, foundClaude: false, foundCodex: false };
    }
    const claudeMissing = !this.hostInfo.has_claude || this.hostInfo.claude_path === null || this.hostInfo.claude_path === '';
    const codexMissing = !this.hostInfo.has_codex || this.hostInfo.codex_path === null || this.hostInfo.codex_path === '';
    if (!claudeMissing && !codexMissing) {
      return { refreshed: false, foundClaude: false, foundCodex: false };
    }
    if (this._aiToolRedetectPromise) {
      return await this._aiToolRedetectPromise;
    }
    const now = this.nowFn();
    if (now < this._lastAiToolRedetectAt) {
      this._lastAiToolRedetectAt = now;
    }
    const elapsed = now - this._lastAiToolRedetectAt;
    if (!force && elapsed < this.aiToolRedetectIntervalMs) {
      return { refreshed: false, foundClaude: false, foundCodex: false };
    }
    this._lastAiToolRedetectAt = now;
    const promise = (async () => {
      try {
        const res = await this.refreshMissingAiToolsFn(this.hostInfo, { log: this.log });
        return res || { refreshed: false, foundClaude: false, foundCodex: false };
      } catch (err) {
        this.log(`AI CLI re-detection warning: ${err?.message || err}`);
        return { refreshed: false, foundClaude: false, foundCodex: false };
      } finally {
        if (this._aiToolRedetectPromise === promise) {
          this._aiToolRedetectPromise = null;
        }
      }
    })();
    this._aiToolRedetectPromise = promise;
    return await promise;
  }

  async _sendHeartbeat(active = null, { retry = true, memoryPressure = null } = {}) {
    // Non-blocking throttled refresh so lease/status heartbeats are never stalled by subprocess I/O.
    void this.refreshMissingAiToolsIfNeeded({ force: false });
    this._refreshUsageBestEffort({ force: false });
    const res = await this.client.heartbeat(this._heartbeatPayload(active, memoryPressure), { retry });
    this._recordHeartbeatFile(memoryPressure);
    this._lastUpdateCheckAt = this.nowFn();
    if (!this._updateVerified) {
      this._updateVerified = true;
      try {
        this.markUpdateVerifiedFn({
          home: this.home,
          currentVersion: this.hostInfo?.worker_version,
          log: this.log,
        });
      } catch {}
    }
    try {
      this._observeHeartbeatUpdate(res);
    } catch {}
    try {
      this._observeHeartbeatJobControl(active, res);
    } catch {}
    try {
      if (Array.isArray(res?.commands) && res.commands.length > 0) {
        this._enqueueRemoteCommands(res.commands);
      }
    } catch {}
    return res;
  }

  _abortSingleJob(jobId, { action = 'abort', preserveCheckpoint = undefined, releaseOnAbort = false, reason = null } = {}) {
    const entry = this._activeJobs.get(jobId);
    if (!entry) return false;
    const normalizedAction = String(action || 'abort').trim().toLowerCase();
    const keepCp = preserveCheckpoint === undefined ? normalizedAction !== 'cancel' : Boolean(preserveCheckpoint);
    const alreadyCancelled = entry.preserveCheckpoint === false || entry.abortReasonAction === 'cancel';
    if (!keepCp) {
      entry.preserveCheckpoint = false;
      entry.abortReasonAction = 'cancel';
      if (!alreadyCancelled) {
        entry.releaseOnAbort = Boolean(releaseOnAbort);
      }
    } else if (!alreadyCancelled) {
      entry.releaseOnAbort = Boolean(entry.releaseOnAbort || releaseOnAbort);
      if (!entry.abortReasonAction) {
        entry.abortReasonAction = normalizedAction;
      }
    }
    if (!entry.jobAbort.signal.aborted) {
      const msg = reason || `Job ${jobId} aborted (${normalizedAction})`;
      this.log(msg);
      try {
        entry.jobAbort.abort(new WorkerJobAbortedError(normalizedAction, msg, { preserveCheckpoint: keepCp }));
      } catch {}
    }
    return true;
  }

  _observeHeartbeatJobControl(active, res) {
    if (!active || !active.job_id || !res || typeof res !== 'object') return;
    const rawAction = typeof res.job_action === 'string' ? res.job_action.trim().toLowerCase() : '';
    const targetJobId = (typeof res.job_action_job_id === 'string' && res.job_action_job_id.trim())
      ? res.job_action_job_id.trim()
      : active.job_id;
    if (rawAction === 'abort' || rawAction === 'pause' || rawAction === 'cancel') {
      this._abortSingleJob(targetJobId, {
        action: rawAction,
        preserveCheckpoint: rawAction !== 'cancel',
        releaseOnAbort: false,
        reason: `Server heartbeat requested '${rawAction}' for job ${targetJobId}`,
      });
      return;
    }
    if (res.lease_renewed === false) {
      this._abortSingleJob(active.job_id, {
        action: 'abort',
        preserveCheckpoint: true,
        releaseOnAbort: false,
        reason: `Server heartbeat reported lease not renewed for job ${active.job_id}; aborting active execution while preserving checkpoint.`,
      });
    }
  }

  _recordProcessedCommand(id, ackPayload) {
    if (this._processedCommandIds.size >= 500) {
      const oldestKey = this._processedCommandIds.keys().next().value;
      if (oldestKey !== undefined) this._processedCommandIds.delete(oldestKey);
    }
    this._processedCommandIds.set(id, ackPayload);
  }

  async _sendCommandAck(ackPayload, { retry = false } = {}) {
    if (typeof this.client?.ackCommand !== 'function') return true;
    try {
      await this.client.ackCommand(ackPayload, { retry });
      return true;
    } catch (err) {
      this.log(`Remote command ACK warning (${ackPayload.command_id}): ${err?.message || String(err)}`);
      return false;
    }
  }

  _enqueueRemoteCommands(commands) {
    if (!Array.isArray(commands) || commands.length === 0) return;
    for (const rawCmd of commands) {
      if (!rawCmd || typeof rawCmd !== 'object') continue;
      const id = typeof rawCmd.id === 'string' ? rawCmd.id.trim() : '';
      if (!id) continue;
      if (this._inflightCommandIds.has(id)) continue;
      if (this._processedCommandIds.has(id)) {
        // Idempotent recovery: never re-run the command; re-ACK cached result without piling up concurrent POSTs.
        const cached = this._processedCommandIds.get(id);
        if (cached && !this._reackingCommandIds.has(id)) {
          this._reackingCommandIds.add(id);
          this._sendCommandAck(cached).catch(() => {}).finally(() => {
            this._reackingCommandIds.delete(id);
          });
        }
        continue;
      }
      this._inflightCommandIds.add(id);
      this._commandQueuePromise = this._commandQueuePromise
        .then(() => this._executeRemoteCommand({
          id,
          action: typeof rawCmd.action === 'string' ? rawCmd.action.trim() : '',
          params: rawCmd.params && typeof rawCmd.params === 'object' ? rawCmd.params : {},
        }))
        .catch((err) => {
          this.log(`Remote command execution error (${id}): ${err?.message || String(err)}`);
        })
        .finally(() => {
          this._inflightCommandIds.delete(id);
        });
    }
  }

  async _abortAllJobsForControl(reasonAction, message, { waitMs = 5000 } = {}) {
    const entries = [...this._activeJobs.values()];
    const abortedJobIds = [];
    for (const entry of entries) {
      const jid = entry.claim.job_id;
      if (this._abortSingleJob(jid, {
        action: reasonAction,
        preserveCheckpoint: true,
        releaseOnAbort: true,
        reason: message,
      })) {
        abortedJobIds.push(jid);
      }
    }
    if (entries.length > 0) {
      const allSettled = Promise.allSettled(entries.map((e) => e.promise));
      await Promise.race([
        allSettled,
        new Promise((resolve) => {
          const t = setTimeout(resolve, Math.max(100, waitMs));
          if (typeof t.unref === 'function') t.unref();
        }),
      ]);
    }
    return abortedJobIds;
  }

  _safeRemoveJobCheckpointDir(jobId) {
    try {
      if (!isSafeJobId(jobId)) return { ok: false, error: 'invalid_job_id', existed: false };
      const jobsRoot = this.runtime?.jobsDir || defaultJobsDir(this.home);
      const jobRoot = safeJobPath(jobsRoot, jobId);
      if (!isPathInsideRoot(jobRoot, jobsRoot) || path.resolve(jobRoot) === path.resolve(jobsRoot)) {
        return { ok: false, error: 'unsafe_job_path', existed: false };
      }
      let lstat = null;
      try { lstat = lstatSync(jobRoot); } catch {}
      if (lstat && lstat.isSymbolicLink()) {
        return { ok: false, error: 'symlink_refused', existed: true };
      }
      if (lstat) {
        const realRoot = realpathSync(jobsRoot);
        const realJob = realpathSync(jobRoot);
        if (!isPathInsideRoot(realJob, realRoot) || realJob === realRoot) {
          return { ok: false, error: 'unsafe_job_path', existed: true };
        }
        rmSync(realJob, { recursive: true, force: true });
        return { ok: true, existed: true };
      }
      return { ok: true, existed: false };
    } catch (err) {
      return { ok: false, error: scrubDiagnosticsText(String(err?.message || err)).slice(0, 200), existed: false };
    }
  }

  async _executeRemoteCommand(cmd) {
    if (this.stopping) return;
    const { id, action, params } = cmd;
    if (!isAllowedRemoteAction(action)) {
      this.log(`Rejected unsupported remote control action: '${String(action).slice(0, 64)}'`);
      const ack = { command_id: id, status: 'failed', result: { ok: false, error: 'unsupported_action' } };
      this._recordProcessedCommand(id, ack);
      await this._sendCommandAck(ack);
      return;
    }

    let ack;
    try {
      if (action === 'abort_job') {
        const jobId = typeof params.job_id === 'string' ? params.job_id : '';
        if (!isSafeJobId(jobId)) {
          ack = { command_id: id, status: 'failed', result: { ok: false, error: 'invalid_job_id' } };
        } else {
          const preserveCheckpoint = params.preserve_checkpoint !== false;
          const entry = this._activeJobs.get(jobId);
          const wasActive = this._abortSingleJob(jobId, {
            action: preserveCheckpoint ? 'abort' : 'cancel',
            preserveCheckpoint,
            releaseOnAbort: preserveCheckpoint,
            reason: `Remote control abort_job for ${jobId} (preserve_checkpoint=${preserveCheckpoint})`,
          });
          let settled = !wasActive;
          if (wasActive && entry?.promise) {
            await Promise.race([
              entry.promise.then(() => { settled = true; }).catch(() => { settled = true; }),
              new Promise((resolve) => {
                const t = setTimeout(resolve, 2500);
                if (typeof t.unref === 'function') t.unref();
              }),
            ]);
          }
          ack = {
            command_id: id,
            status: 'acked',
            result: {
              ok: true,
              action: 'abort_job',
              job_id: jobId,
              aborted: wasActive,
              settled,
              preserve_checkpoint: preserveCheckpoint,
            },
          };
        }
      } else if (action === 'pause_claims' || action === 'resume_claims') {
        this.claimsPaused = action === 'pause_claims';
        writeControlState(this.home, { claims_paused: this.claimsPaused });
        this.log(this.claimsPaused
          ? 'Remote control paused new job claims (worker remains online and heartbeating).'
          : 'Remote control resumed job claims.');
        if (!this.claimsPaused) {
          this._wake();
        }
        ack = {
          command_id: id,
          status: 'acked',
          result: { ok: true, action, claims_paused: this.claimsPaused },
        };
      } else if (action === 'clear_job_checkpoint') {
        const jobId = typeof params.job_id === 'string' ? params.job_id : '';
        if (!isSafeJobId(jobId)) {
          ack = { command_id: id, status: 'failed', result: { ok: false, error: 'invalid_job_id' } };
        } else {
          const jobsRoot = this.runtime?.jobsDir || defaultJobsDir(this.home);
          const jobRoot = safeJobPath(jobsRoot, jobId);
          let preLstat = null;
          try { preLstat = lstatSync(jobRoot); } catch {}
          if (!isPathInsideRoot(jobRoot, jobsRoot) || path.resolve(jobRoot) === path.resolve(jobsRoot)) {
            ack = { command_id: id, status: 'failed', result: { ok: false, error: 'unsafe_job_path' } };
          } else if (preLstat && preLstat.isSymbolicLink()) {
            ack = { command_id: id, status: 'failed', result: { ok: false, error: 'symlink_refused' } };
          } else {
            const existedBefore = Boolean(preLstat);
            const entry = this._activeJobs.get(jobId);
            const wasActive = this._abortSingleJob(jobId, {
              action: 'cancel',
              preserveCheckpoint: false,
              releaseOnAbort: true,
              reason: `Remote control clear_job_checkpoint aborting active job ${jobId}`,
            });
            if (wasActive && entry?.promise) {
              await Promise.race([
                entry.promise.catch(() => {}),
                new Promise((resolve) => {
                  const t = setTimeout(resolve, 9000);
                  if (typeof t.unref === 'function') t.unref();
                }),
              ]);
            }
            if (this._activeJobs.has(jobId)) {
              ack = {
                command_id: id,
                status: 'failed',
                result: { ok: false, action: 'clear_job_checkpoint', job_id: jobId, error: 'active_job_did_not_settle', was_active: wasActive },
              };
            } else {
              const rmRes = this._safeRemoveJobCheckpointDir(jobId);
              if (!rmRes.ok) {
                ack = {
                  command_id: id,
                  status: 'failed',
                  result: { ok: false, action: 'clear_job_checkpoint', job_id: jobId, error: rmRes.error },
                };
              } else {
                this._pendingResumeJobIds.delete(jobId);
                this._deterministicBackoffByJob.delete(jobId);
                ack = {
                  command_id: id,
                  status: 'acked',
                  result: {
                    ok: true,
                    action: 'clear_job_checkpoint',
                    job_id: jobId,
                    cleared: Boolean(existedBefore || rmRes.existed),
                    was_active: wasActive,
                  },
                };
              }
            }
          }
        }
      } else if (action === 'fetch_diagnostics') {
        const diagnostics = collectDiagnostics({
          home: this.home,
          hostInfo: this.hostInfo,
          activeJobs: [...this._activeJobs.values()],
          claimsPaused: this.claimsPaused,
          wakeLock: this.wakeLock,
          tailLines: params.tail_lines,
          nowFn: this.nowFn,
        });
        ack = {
          command_id: id,
          status: 'acked',
          result: { ok: true, action: 'fetch_diagnostics', diagnostics },
        };
      } else if (action === 'force_update') {
        if (this._forceUpdating || this._updating) {
          ack = { command_id: id, status: 'acked', result: { ok: true, action: 'force_update', updated: false, reason: 'already_updating' } };
        } else {
          let meta = this._pendingUpdate || this._latestUpdateMeta;
          if (!meta || !meta.version) {
            try {
              const fresh = await this.client.heartbeat(this._heartbeatPayload(this._currentActiveClaim()), { retry: false });
              this._observeHeartbeatUpdate(fresh);
              meta = this._pendingUpdate || this._latestUpdateMeta;
            } catch {}
          }
          const currentVersion = this.hostInfo?.worker_version;
          const targetVersion = meta?.version || null;
          const check = shouldAttemptAutoUpdate({
            enabled: true,
            once: this.once,
            dryRun: this.dryRun,
            home: this.home,
            entryPath: this.entryPath,
            currentVersion,
            latestVersion: targetVersion,
            activeJobCount: 0,
            env: this.env,
          });
          if (!check.allowed) {
            ack = {
              command_id: id,
              status: 'acked',
              result: {
                ok: true,
                action: 'force_update',
                updated: false,
                reason: check.reason,
                current_version: currentVersion || null,
                latest_version: targetVersion,
              },
            };
          } else {
            this._forceUpdating = true;
            this._updateCooldownUntil = 0;
            const abortedJobs = await this._abortAllJobsForControl(
              'abort',
              `Remote control force_update to v${check.targetVersion}: aborting active job while preserving checkpoint`,
            );
            if (this._activeJobs.size > 0) {
              this._forceUpdating = false;
              ack = {
                command_id: id,
                status: 'failed',
                result: { ok: false, action: 'force_update', error: 'active_jobs_did_not_settle', aborted_jobs: abortedJobs },
              };
            } else {
              this._pendingUpdate = {
                version: check.targetVersion,
                url: meta?.url || defaultUpdateUrlForVersion(check.targetVersion),
                sha256: meta?.sha256 || null,
              };
              const applied = await this._applyPendingUpdate();
              if (applied) {
                ack = {
                  command_id: id,
                  status: 'acked',
                  result: {
                    ok: true,
                    action: 'force_update',
                    updated: true,
                    from: currentVersion || null,
                    to: check.targetVersion,
                    aborted_jobs: abortedJobs,
                  },
                };
                this._recordProcessedCommand(id, ack);
                await this._sendCommandAck(ack, { retry: true });
                this.updateRestartRequested = true;
                this.stopping = true;
                try { this._abortController.abort(); } catch {}
                this._wake();
                return;
              }
              this._forceUpdating = false;
              ack = {
                command_id: id,
                status: 'failed',
                result: { ok: false, action: 'force_update', error: 'self_update_failed', aborted_jobs: abortedJobs },
              };
            }
          }
        }
      } else if (action === 'prune_cache') {
        const rawHours = params?.max_age_hours;
        const rawHoursInvalid = rawHours !== undefined
          && rawHours !== null
          && (
            (typeof rawHours !== 'number' && typeof rawHours !== 'string')
            || (typeof rawHours === 'string' && rawHours.trim() === '')
            || !Number.isInteger(Number(rawHours))
            || Number(rawHours) < MIN_PRUNE_MAX_AGE_HOURS
            || Number(rawHours) > MAX_PRUNE_MAX_AGE_HOURS
          );
        if (rawHoursInvalid) {
          ack = { command_id: id, status: 'failed', result: { ok: false, action: 'prune_cache', error: 'invalid_max_age_hours' } };
        } else {
          const maxAgeHours = rawHours === undefined || rawHours === null ? DEFAULT_PRUNE_MAX_AGE_HOURS : Number(rawHours);
          const pruned = pruneWorkerCache({
            home: this.home,
            jobsDir: this.runtime?.jobsDir || defaultJobsDir(this.home),
            activeJobIds: new Set(this._activeJobs.keys()),
            maxAgeHours,
          });
          this.log(`Remote control prune_cache: removed ${pruned.removed_count} stale entries, freed ${pruned.freed_mb} MB (max_age_hours=${maxAgeHours}).`);
          ack = {
            command_id: id,
            status: 'acked',
            result: {
              ok: true,
              action: 'prune_cache',
              freed_mb: pruned.freed_mb,
              removed_count: pruned.removed_count,
            },
          };
        }
      } else if (action === 'restart') {
        this._restarting = true;
        const abortedJobs = await this._abortAllJobsForControl(
          'abort',
          'Remote control restart: aborting active job while preserving checkpoint',
        );
        ack = {
          command_id: id,
          status: 'acked',
          result: { ok: true, action: 'restart', restarting: true, aborted_jobs: abortedJobs },
        };
        this._recordProcessedCommand(id, ack);
        await this._sendCommandAck(ack, { retry: true });
        this.restartRequested = true;
        this.stopping = true;
        try { this._abortController.abort(); } catch {}
        this._wake();
        return;
      }
    } catch (err) {
      if (!this.stopping) {
        if (action === 'force_update') this._forceUpdating = false;
        if (action === 'restart') this._restarting = false;
      }
      ack = {
        command_id: id,
        status: 'failed',
        result: { ok: false, action, error: scrubDiagnosticsText(String(err?.message || err)).slice(0, 400) },
      };
    }

    if (ack) {
      this._recordProcessedCommand(id, ack);
      await this._sendCommandAck(ack);
    }
  }

  _ensureLeaseHeartbeat() {
    if (this._heartbeatTimer) return;
    const intervalMs = Math.min(this.backoffHeartbeatChunkMs, Math.max(5_000, Math.floor(this.leaseTtlS * 1000 / 3)));
    this._heartbeatTimer = setInterval(() => {
      if (this._activeJobs.size === 0) return;
      for (const entry of this._activeJobs.values()) {
        const claim = entry.claim;
        this._sendHeartbeat(claim)
          .then((res) => {
            if (res && res.lease_renewed === false) {
              this.log(`Lease heartbeat noticed lease expired for ${claim.job_id}; will re-claim from checkpoint.`);
            }
          })
          .catch((err) => {
            if (err instanceof WorkerApiError && err.fatal) {
              if (!this._fatalErr) this._fatalErr = err;
              this.stopping = true;
              try { this._abortController.abort(); } catch {}
              this._wake();
            }
            this.log(`Lease heartbeat warning: ${err.message}`);
          });
      }
    }, intervalMs);
    if (typeof this._heartbeatTimer.unref === 'function') {
      this._heartbeatTimer.unref();
    }
  }

  _stopLeaseHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _startWakeWatcher() {
    if (this.once || this._wakeTimer) return;
    this._lastWakeTickAt = this.nowFn();
    this._wakeTimer = setInterval(() => {
      const now = this.nowFn();
      const gap = now - this._lastWakeTickAt;
      this._lastWakeTickAt = now;
      if (gap >= this.wakeWatchIntervalMs + this.wakeJumpThresholdMs) {
        const sleptSec = Math.max(1, Math.round(gap / 1000));
        this.log(`Detected system wake after ~${sleptSec}s sleep — reconnecting immediately and re-checking for updates.`);
        this._wakeReconnectNeeded = true;
        this._updateCooldownUntil = 0;
        this._wake();
      } else if (
        this._activeJobs.size === 0
        && !this._pendingUpdate
        && this._lastUpdateCheckAt > 0
        && (now - this._lastUpdateCheckAt) >= this.updateCheckIntervalMs
      ) {
        // Periodic 10-minute idle update check wakeup
        this._wakeReconnectNeeded = true;
        this._wake();
      }
    }, this.wakeWatchIntervalMs);
    if (typeof this._wakeTimer.unref === 'function') {
      this._wakeTimer.unref();
    }
  }

  _stopWakeWatcher() {
    if (this._wakeTimer) {
      clearInterval(this._wakeTimer);
      this._wakeTimer = null;
    }
  }

  _isJobDeterministicBackedOff(jobId, now = Date.now()) {
    const entry = this._deterministicBackoffByJob.get(jobId);
    return Boolean(entry && entry.delayUntil > now);
  }

  _abortableWaitUntil(untilMs, signal = this._abortController.signal) {
    const waitMs = untilMs - Date.now();
    if (waitMs <= 0) return Promise.resolve();
    if (signal.aborted) {
      return Promise.reject(abortErrorFromSignal(signal, 'Worker shutdown aborted deterministic backoff wait'));
    }
    return new Promise((resolve, reject) => {
      let timer = null;
      const onAbort = () => {
        if (timer) clearTimeout(timer);
        reject(abortErrorFromSignal(signal, 'Worker shutdown aborted deterministic backoff wait'));
      };
      timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, waitMs);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async _sleepWithHeartbeats(untilMs) {
    const hbIntervalMs = Math.min(this.backoffHeartbeatChunkMs, Math.max(5_000, Math.floor((this.leaseTtlS * 1000) / 3)));
    const jitterTolMs = Math.min(50, Math.floor(hbIntervalMs / 4));
    let nextHeartbeatAt = Date.now() + hbIntervalMs;
    while (!this.stopping && !this._fatalErr && !(this._pendingUpdate && this._activeJobs.size === 0)) {
      const now = Date.now();
      const remaining = untilMs - now;
      if (remaining <= 0) break;
      const untilHb = Math.max(1, nextHeartbeatAt - now);
      await this._sleep(Math.min(remaining, untilHb));
      if (this.stopping || this._fatalErr || (this._pendingUpdate && this._activeJobs.size === 0)) break;
      const after = Date.now();
      if (untilMs > after && after >= nextHeartbeatAt - jitterTolMs) {
        nextHeartbeatAt = after + hbIntervalMs;
        if (this._activeJobs.size === 0) {
          const mem = await this.readMemoryPressureFn().catch(() => null);
          await this._sendHeartbeat(null, { retry: false, memoryPressure: mem }).catch(() => {});
        }
      }
    }
  }

  _pickPreferredJobId() {
    const now = Date.now();
    for (const id of this._pendingResumeJobIds) {
      if (!this._activeJobs.has(id) && !this._isJobDeterministicBackedOff(id, now)) return id;
    }
    const resumable = listResumableJobIds(this.runtime?.jobsDir);
    for (const id of resumable) {
      if (!this._activeJobs.has(id) && !this._isJobDeterministicBackedOff(id, now)) return id;
    }
    return null;
  }

  _launchClaim(claim) {
    // R2 fix #2: Register active job entry BEFORE invoking executeJobFn synchronously
    // so sync throws or sync stop() calls cannot leak a slot or cancel active lease heartbeats.
    const jobAbort = new AbortController();
    const linked = linkAbortSignals(this._abortController.signal, jobAbort.signal);
    const entry = {
      claim,
      jobAbort,
      signal: linked.signal,
      cleanupSignal: linked.cleanup,
      promise: null,
      startedAt: this.nowFn(),
      stage: 'claimed',
      progressPct: 0,
      frame: null,
      totalFrames: null,
      preserveCheckpoint: true,
      releaseOnAbort: false,
      abortReasonAction: null,
      completed: false,
    };
    this._activeJobs.set(claim.job_id, entry);
    try { this.wakeLock?.acquire(); } catch {}
    this._ensureLeaseHeartbeat();

    const runPromise = (async () => {
      try {
        const detEntry = this._deterministicBackoffByJob.get(claim.job_id);
        if (detEntry && detEntry.delayUntil > Date.now()) {
          const waitS = Math.max(1, Math.round((detEntry.delayUntil - Date.now()) / 1000));
          this.log(`Job ${claim.job_id} cooling down ${waitS}s after repeated deterministic QualityGateError (lease heartbeat active).`);
          await this._abortableWaitUntil(detEntry.delayUntil, entry.signal);
        }
        if (entry.signal.aborted) {
          throw abortErrorFromSignal(entry.signal, 'Job aborted before start');
        }
        if (this.stopping || this._fatalErr) {
          throw new WorkerInterruptedError('Worker stopping; skipping job retry after cooldown');
        }
        await this.executeJobFn({
          beforeAuthoring: async () => {
            await this.refreshMissingAiToolsIfNeeded({ force: true });
          },
          client: this.client,
          claim,
          runtime: this.runtime,
          hostInfo: this.hostInfo,
          dryRun: this.dryRun,
          ffmpegThreads: this.ffmpegThreads,
          voiceMutex: this.voiceMutex,
          renderSemaphore: this.renderSemaphore,
          signal: entry.signal,
          onStateChange: (patch) => {
            if (!patch || typeof patch !== 'object') return;
            if (typeof patch.stage === 'string') {
              entry.stage = patch.stage;
              if (patch.stage !== 'rendering') {
                entry.frame = null;
                entry.totalFrames = null;
                entry.msPerFrame = null;
              }
            }
            if (Number.isFinite(Number(patch.progress_pct))) entry.progressPct = Number(patch.progress_pct);
            if (patch.frame !== undefined) {
              entry.frame = patch.frame;
              this._renderTelemetry.frame = patch.frame;
            }
            if (patch.total_frames !== undefined) {
              entry.totalFrames = patch.total_frames;
              this._renderTelemetry.totalFrames = patch.total_frames;
            }
            if (patch.ms_per_frame !== undefined) {
              entry.msPerFrame = patch.ms_per_frame;
              this._renderTelemetry.msPerFrame = patch.ms_per_frame;
            }
            if (patch.gpu_renderer !== undefined && patch.gpu_renderer !== null) {
              this._renderTelemetry.gpuRenderer = patch.gpu_renderer;
            }
            if (patch.hw_encoder !== undefined && patch.hw_encoder !== null) {
              this._renderTelemetry.hwEncoder = patch.hw_encoder;
            }
            if (patch.last_error_summary !== undefined && patch.last_error_summary !== null) {
              this._renderTelemetry.lastErrorSummary = patch.last_error_summary;
            }
          },
          log: this.log,
        });
        entry.completed = true;
        this._renderTelemetry.frame = null;
        this._renderTelemetry.totalFrames = null;
        this._renderTelemetry.msPerFrame = null;
        this._pendingResumeJobIds.delete(claim.job_id);
        this._deterministicBackoffByJob.delete(claim.job_id);
        this._resumableBackoffMs = 0;
        this._resumableDelayUntil = 0;
      } catch (rawJobErr) {
        let jobErr = rawJobErr;
        if (
          entry.jobAbort.signal.aborted
          && !(rawJobErr instanceof WorkerJobAbortedError)
          && (entry.jobAbort.signal.reason instanceof WorkerJobAbortedError || entry.jobAbort.signal.reason?.isRemoteJobAbort)
        ) {
          jobErr = abortErrorFromSignal(entry.jobAbort.signal, rawJobErr?.message || 'Job aborted remotely');
        }
        if (jobErr instanceof WorkerJobAbortedError || jobErr?.isRemoteJobAbort || entry.preserveCheckpoint === false) {
          if (entry.preserveCheckpoint === false || jobErr?.action === 'cancel' || jobErr?.preserveCheckpoint === false) {
            this._safeRemoveJobCheckpointDir(claim.job_id);
            this._pendingResumeJobIds.delete(claim.job_id);
            this._deterministicBackoffByJob.delete(claim.job_id);
            this._resumableBackoffMs = 0;
            this._resumableDelayUntil = 0;
            this.log(`Job ${claim.job_id} aborted/cancelled remotely (checkpoint removed); will not re-claim.`);
          } else if (jobErr.action === 'pause') {
            this._pendingResumeJobIds.delete(claim.job_id);
            this._deterministicBackoffByJob.delete(claim.job_id);
            this.log(`Job ${claim.job_id} paused remotely; checkpoint preserved on disk.`);
          } else {
            this._pendingResumeJobIds.add(claim.job_id);
            this.log(`Job ${claim.job_id} aborted remotely (${jobErr.action}); checkpoint preserved on disk.`);
          }
        } else if (isJobCancelledError(jobErr)) {
          this._safeRemoveJobCheckpointDir(claim.job_id);
          this._pendingResumeJobIds.delete(claim.job_id);
          this._deterministicBackoffByJob.delete(claim.job_id);
          this._resumableBackoffMs = 0;
          this._resumableDelayUntil = 0;
          this.log(`Job ${claim.job_id} was cancelled; continuing worker loop.`);
        } else if (isLeaseExpiredError(jobErr) || isResumableJobError(jobErr) || jobErr?.isWorkerPause || jobErr?.isRecoverable) {
          if (jobErr instanceof WorkerApiError && jobErr.fatal) {
            if (!this._fatalErr) this._fatalErr = jobErr;
            this.stopping = true;
            try { this._abortController.abort(); } catch {}
            return;
          }
          this._pendingResumeJobIds.add(claim.job_id);
          this.log(`Job ${claim.job_id} interrupted (${jobErr.message}); checkpoint kept, will auto-reclaim.`);
          if (this.once) {
            if (!this._fatalErr) this._fatalErr = jobErr;
          } else if (jobErr?.isDeterministicQualityGate) {
            // Per-job escalating backoff up to 5 min (deterministicMaxBackoffMs): isolated from sibling jobs & normal resumable errors.
            const prev = this._deterministicBackoffByJob.get(claim.job_id);
            const capMs = Math.max(this.maxBackoffMs, this.deterministicMaxBackoffMs);
            const floorMs = Math.max(50, Math.min(capMs, Number(jobErr.retryBackoffMs) || 60_000));
            const nextDelay = prev
              ? Math.min(capMs, Math.max(floorMs, prev.backoffMs * 2))
              : floorMs;
            this._deterministicBackoffByJob.set(claim.job_id, {
              backoffMs: nextDelay,
              delayUntil: Date.now() + nextDelay,
            });
          } else {
            // R2 fix #5: Bounded backoff on repeated resumable errors prevents 0ms /claim spin-loop.
            const nextDelay = this._resumableBackoffMs
              ? Math.min(this.maxBackoffMs, this._resumableBackoffMs * 2)
              : Math.min(this.pollMs, 2_000);
            this._resumableBackoffMs = Math.max(50, nextDelay);
            this._resumableDelayUntil = Date.now() + this._resumableBackoffMs;
          }
        } else {
          // Terminal non-recoverable failure (e.g., HTTP 422 policy_rejected): clean up per-job resume/backoff state.
          this._pendingResumeJobIds.delete(claim.job_id);
          this._deterministicBackoffByJob.delete(claim.job_id);
          // R2 fix #1: In daemon mode, never overwrite or null a sibling job's fatal auth error.
          if (this.once) {
            if (!this._fatalErr) this._fatalErr = jobErr;
            this.stopping = true;
          } else {
            this.log(`Job ${claim.job_id} failed: ${jobErr.message}`);
          }
        }
      } finally {
        try { entry.cleanupSignal(); } catch {}
        if (!entry.completed && entry.releaseOnAbort && typeof this.client?.releaseJob === 'function') {
          await this.client.releaseJob(claim.job_id, {
            leaseToken: claim.lease_token,
            reason: entry.abortReasonAction || 'abort',
          }).catch(() => {});
        }
        this._activeJobs.delete(claim.job_id);
        this._lastLowDiskPruneAt = 0;
        this._lastLowDiskPruneWasCritical = false;
        let anyRendering = false;
        for (const other of this._activeJobs.values()) {
          if (other?.stage === 'rendering' && other.frame !== undefined && other.frame !== null) {
            anyRendering = true;
            break;
          }
        }
        if (!anyRendering) {
          this._renderTelemetry.frame = null;
          this._renderTelemetry.totalFrames = null;
          this._renderTelemetry.msPerFrame = null;
        }
        try { this.wakeLock?.release(); } catch {}
        if (this._activeJobs.size === 0) {
          this._stopLeaseHeartbeat();
        }
        this._refreshUsageBestEffort({ force: true });
        // R2 fix #3: Never clobber active_job_id to null while a sibling job is still active.
        if (!this._forceUpdating && !this._restarting) {
          await this._sendHeartbeat(this._currentActiveClaim(), { retry: false }).catch(() => {});
        }
        this._wake();
      }
    })();

    entry.promise = runPromise;
    return runPromise;
  }

  async run() {
    let backoffMs = this.pollMs;
    let hadTransientError = false;
    this._writePidFile();
    this._startWakeWatcher();
    this._refreshUsageBestEffort({ force: true });

    try {
      const startupResumable = listResumableJobIds(this.runtime?.jobsDir);
      if (startupResumable.length) {
        this.log(`Found ${startupResumable.length} local checkpoint(s) on startup (${startupResumable.join(', ')}); will auto-resume.`);
      }
      const sweptStale = sweepStaleJobDirs(this.runtime?.jobsDir, { activeJobIds: new Set(startupResumable) });
      if (sweptStale.length) {
        this.log(`Swept ${sweptStale.length} stale non-active job dir(s) on startup (${sweptStale.join(', ')}).`);
      }

      const initialMem = await this.readMemoryPressureFn().catch(() => null);
      try {
        await this._sendHeartbeat(null, { memoryPressure: initialMem });
      } catch (err) {
        if (err instanceof WorkerApiError && err.fatal) {
          throw err;
        }
        hadTransientError = true;
        this.log(`Initial heartbeat failed (will retry): ${err.message}`);
      }

      while (!this.stopping) {
        if (this._fatalErr) break;
        try {
          if (this._wakeReconnectNeeded || hadTransientError) {
            const wasWake = this._wakeReconnectNeeded;
            this._wakeReconnectNeeded = false;
            if (wasWake) {
              backoffMs = this.pollMs;
              await this.refreshMissingAiToolsIfNeeded({ force: true });
            }
            const wakeMem = await this.readMemoryPressureFn().catch(() => null);
            try {
              await this._sendHeartbeat(this._currentActiveClaim(), { retry: false, memoryPressure: wakeMem });
              if (hadTransientError) {
                this.log('Connection restored — worker is back online.');
                hadTransientError = false;
                backoffMs = this.pollMs;
              }
            } catch (hbErr) {
              if (hbErr instanceof WorkerApiError && hbErr.fatal) {
                throw hbErr;
              }
              hadTransientError = true;
              this.log(`Reconnect heartbeat failed (will retry in ${backoffMs}ms): ${hbErr.message}`);
              if (this.once) throw hbErr;
              await this._sleep(backoffMs);
              backoffMs = Math.min(this.maxBackoffMs, Math.round(backoffMs * 2));
              continue;
            }
          }

          if (this._forceUpdating || this._restarting) {
            await this._sleep(this.pollMs);
            continue;
          }

          if (this._pendingUpdate && !this._updating) {
            if (this._activeJobs.size === 0) {
              const applied = await this._applyPendingUpdate();
              if (applied) {
                this.updateRestartRequested = true;
                this.stopping = true;
                break;
              }
            } else {
              // Pause claiming new jobs while draining in-flight job(s) before swapping.
              await this._sleep(this.pollMs);
              continue;
            }
          }

          if (this.claimsPaused) {
            if (this.once && this._activeJobs.size === 0) break;
            if (this._activeJobs.size === 0) {
              const pausedMem = await this.readMemoryPressureFn().catch(() => null);
              await this._sendHeartbeat(null, { retry: false, memoryPressure: pausedMem }).catch(() => {});
            }
            if (this.stopping || !this.claimsPaused || this._forceUpdating || this._restarting) continue;
            await this._sleep(this.pollMs);
            continue;
          }

          if (this._resumableDelayUntil > Date.now()) {
            await this._sleepWithHeartbeats(this._resumableDelayUntil);
            if (this.stopping || this._fatalErr) break;
            if (this._pendingUpdate && !this._updating) continue;
          }

          const mem = await this.readMemoryPressureFn().catch(() => null);
          const rawDiskFreeMb = this._readDiskFreeMb();
          const diskFreeMb = this._maybeAutoPruneLowDisk(rawDiskFreeMb);
          const slot = canClaimJobSlot({
            activeCount: this._activeJobs.size,
            maxConcurrentJobs: this.maxConcurrentJobs,
            activeRenderCount: this.renderSemaphore.activeCount,
            memoryPressure: mem,
            diskFreeMb,
            maxRamUsageRatio: this.claimRamUsageRatio,
            minDiskFreeMbForAdditional: this.minDiskFreeMbForAdditional,
            minDiskFreeMbForIdle: this.minDiskFreeMbForIdle,
          });

          if (!slot.allowed) {
            if (slot.reason === 'ram_ceiling') {
              const now = this.nowFn();
              if (now - this._lastRamLogAt >= 15_000) {
                this._lastRamLogAt = now;
                const pct = Math.round(slot.usedRatio * 100);
                const capPct = Math.round(slot.maxRamUsageRatio * 100);
                this.log(`Memory at ${pct}% (>= ${capPct}% OOM safety ceiling; active=${slot.activeCount}/${slot.maxConcurrentJobs}); leaving RAM headroom before claiming next job.`);
              }
            } else if (slot.reason === 'low_disk_concurrent') {
              const now = this.nowFn();
              if (this._lastDiskLogReason !== 'low_disk_concurrent' || this._lastDiskLogAt === 0 || (now - this._lastDiskLogAt) >= 15_000) {
                this._lastDiskLogAt = now;
                this._lastDiskLogReason = 'low_disk_concurrent';
                const jobWord = slot.activeCount === 1 ? 'job' : 'jobs';
                this.log(`Holding at ${slot.activeCount} concurrent ${jobWord}: disk free ${slot.diskFreeMb} MB < ${slot.requiredDiskFreeMb} MB (deferring additional job claim to prevent ENOSPC).`);
              }
            } else if (slot.reason === 'disk_full') {
              const now = this.nowFn();
              if (this._lastDiskLogReason !== 'disk_full' || this._lastDiskLogAt === 0 || (now - this._lastDiskLogAt) >= 15_000) {
                this._lastDiskLogAt = now;
                this._lastDiskLogReason = 'disk_full';
                this.log(`Disk-full safety floor: disk free ${slot.diskFreeMb} MB < ${slot.requiredDiskFreeMb} MB after auto-prune; skipping job claim until disk space is freed.`);
              }
            } else if (slot.reason === 'render_ram_pressure' || slot.reason === 'low_available_ram') {
              const now = this.nowFn();
              if (now - this._lastRamLogAt >= 15_000) {
                this._lastRamLogAt = now;
                const availGb = (slot.availableBytes / (1024 ** 3)).toFixed(2);
                const reqGb = (slot.requiredAvailableBytes / (1024 ** 3)).toFixed(1);
                const ctx = slot.reason === 'render_ram_pressure' ? 'Stage 4 render active, ' : '';
                this.log(`Live RAM guard: ${availGb} GiB available (< ${reqGb} GiB required; ${ctx}active=${slot.activeCount}/${slot.maxConcurrentJobs}); deferring additional job claim until memory frees up.`);
              }
            }
            if (this.once && this._activeJobs.size === 0) break;
            // R2 fix #3: Only send idle heartbeat when truly idle (when active, _ensureLeaseHeartbeat renews leases without clobbering active_job_id).
            if (this._activeJobs.size === 0) {
              await this._sendHeartbeat(null, { retry: false, memoryPressure: mem }).catch(() => {});
            }
            await this._sleep(this.pollMs);
            continue;
          }

          if (this.stopping || this._forceUpdating || this._restarting || this._updating || this.claimsPaused || (this._pendingUpdate && !this._updating)) {
            continue;
          }

          const preferredJobId = this._pickPreferredJobId();
          const claimPayload = {
            lease_ttl_s: this.leaseTtlS,
            worker_version: this.hostInfo.worker_version,
          };
          if (preferredJobId) {
            claimPayload.preferred_job_id = preferredJobId;
          }
          const res = await this.client.claim(claimPayload);
          const claim = res?.job || null;
          if (!claim) {
            if (this.once) break;
            await this._sendHeartbeat(this._currentActiveClaim(), { retry: false, memoryPressure: mem }).catch(() => {});
            if (this.stopping || this._forceUpdating || this._restarting || this.claimsPaused || (this._pendingUpdate && !this._updating)) continue;
            await this._sleep(backoffMs);
            backoffMs = Math.min(this.maxBackoffMs, Math.round(backoffMs * 1.5));
            continue;
          }

          if (this.stopping || this._forceUpdating || this._restarting || this._updating || this.claimsPaused) {
            if (typeof this.client?.releaseJob === 'function') {
              await this.client.releaseJob(claim.job_id, {
                leaseToken: claim.lease_token,
                reason: this._forceUpdating ? 'force_update' : (this._restarting ? 'restart' : (this.claimsPaused ? 'claims_paused' : 'shutdown')),
              }).catch(() => {});
            }
            continue;
          }

          if (this._activeJobs.has(claim.job_id)) {
            await this._sleep(this.pollMs);
            continue;
          }
          backoffMs = this.pollMs;
          const jobPromise = this._launchClaim(claim);
          if (this.once) {
            await jobPromise;
            break;
          }
          if (this._activeJobs.size >= this.maxConcurrentJobs) {
            await this._sleep(this.pollMs);
          }
        } catch (err) {
          if (err instanceof WorkerApiError && err.fatal) {
            this.log(`Fatal auth error: ${err.message}`);
            if (!this._fatalErr) this._fatalErr = err;
            this.stopping = true;
            try { this._abortController.abort(); } catch {}
            break;
          }
          hadTransientError = true;
          this.log(`Worker loop error (backing off ${backoffMs}ms): ${err.message}`);
          if (this.once) throw err;
          await this._sleep(backoffMs);
          backoffMs = Math.min(this.maxBackoffMs, Math.round(backoffMs * 2));
        }
      }

      if (this._activeJobs.size > 0) {
        await Promise.allSettled([...this._activeJobs.values()].map((e) => e.promise));
      }
      this._stopLeaseHeartbeat();
      if (this._fatalErr) {
        const err = this._fatalErr;
        this._fatalErr = null;
        throw err;
      }
    } finally {
      try { this._abortController.abort(); } catch {}
      try { this.voiceMutex.destroy(); } catch {}
      try { this.renderSemaphore.destroy(); } catch {}
      try { this.wakeLock?.releaseAll(); } catch {}
      this._stopWakeWatcher();
      this._stopLeaseHeartbeat();
      this._cleanupPidFile();
    }
  }
}
