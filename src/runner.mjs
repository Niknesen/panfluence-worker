import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { atomicWriteFile, listResumableJobIds } from './checkpoint.mjs';
import {
  isJobCancelledError,
  isLeaseExpiredError,
  WorkerApiError,
} from './client.mjs';
import { getAiAuthHealthSnapshot } from './director.mjs';
import { executeJob, isResumableJobError, WorkerInterruptedError } from './pipeline.mjs';
import { heartbeatFilePath, panfluenceHome, pidFilePath } from './platform.mjs';
import {
  canClaimJobSlot,
  computeFfmpegThreads,
  computeMaxConcurrentJobs,
  computeMaxConcurrentRenders,
  DEFAULT_CLAIM_RAM_USAGE_RATIO,
  DEFAULT_FIRST_RENDER_RAM_RATIO,
  DEFAULT_MAX_RAM_USAGE_RATIO,
  readMemoryPressure,
  RenderSemaphore,
  VoiceMutex,
} from './resources.mjs';

export const DEFAULT_BOOTSTRAP_HEARTBEAT_MS = 30_000;
export const DEFAULT_DETERMINISTIC_MAX_BACKOFF_MS = 300_000;
export const DEFAULT_BACKOFF_HEARTBEAT_CHUNK_MS = 30_000;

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
    readMemoryPressureFn = readMemoryPressure,
    executeJobFn = executeJob,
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
    this.readMemoryPressureFn = readMemoryPressureFn;
    this.executeJobFn = executeJobFn;
    this.log = log;

    this.stopping = false;
    this._sleepResolve = null;
    this._sleepTimer = null;
    this._heartbeatTimer = null;
    this._activeJobs = new Map();
    this._pendingResumeJobIds = new Set();
    this._fatalErr = null;
    this._lastRamLogAt = 0;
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
    this.log(`Shutting down gracefully (${signal})...`);
    try { this._abortController.abort(); } catch {}
    if (this._activeJobs.size === 0) {
      this._stopLeaseHeartbeat();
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

  _writePidFile() {
    if (this.once || !this.home) return;
    try {
      mkdirSync(this.home, { recursive: true });
      writeFileSync(pidFilePath(this.home), `${process.pid}\n`, 'utf8');
    } catch {
      // non-fatal
    }
  }

  _cleanupPidFile() {
    if (this.once || !this.home) return;
    try {
      const p = pidFilePath(this.home);
      if (existsSync(p) && readFileSync(p, 'utf8').trim() === String(process.pid)) {
        rmSync(p, { force: true });
      }
    } catch {
      // non-fatal
    }
  }

  _heartbeatPayload(active = null, memoryPressure = null) {
    const aiHealth = getAiAuthHealthSnapshot({ hostInfo: this.hostInfo });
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
      ...aiHealth,
      ...(memoryPressure && Number.isFinite(memoryPressure.usedRatio)
        ? { ram_used_pct: Math.round(memoryPressure.usedRatio * 100) }
        : {}),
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

  async _sendHeartbeat(active = null, { retry = true, memoryPressure = null } = {}) {
    const res = await this.client.heartbeat(this._heartbeatPayload(active, memoryPressure), { retry });
    this._recordHeartbeatFile(memoryPressure);
    return res;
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

  _isJobDeterministicBackedOff(jobId, now = Date.now()) {
    const entry = this._deterministicBackoffByJob.get(jobId);
    return Boolean(entry && entry.delayUntil > now);
  }

  _abortableWaitUntil(untilMs) {
    const waitMs = untilMs - Date.now();
    if (waitMs <= 0) return Promise.resolve();
    const signal = this._abortController.signal;
    if (signal.aborted) {
      return Promise.reject(new WorkerInterruptedError('Worker shutdown aborted deterministic backoff wait'));
    }
    return new Promise((resolve, reject) => {
      let timer = null;
      const onAbort = () => {
        if (timer) clearTimeout(timer);
        reject(new WorkerInterruptedError('Worker shutdown aborted deterministic backoff wait'));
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
    while (!this.stopping && !this._fatalErr) {
      const now = Date.now();
      const remaining = untilMs - now;
      if (remaining <= 0) break;
      const untilHb = Math.max(1, nextHeartbeatAt - now);
      await this._sleep(Math.min(remaining, untilHb));
      if (this.stopping || this._fatalErr) break;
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
    const entry = { claim, promise: null };
    this._activeJobs.set(claim.job_id, entry);
    this._ensureLeaseHeartbeat();

    const runPromise = (async () => {
      try {
        const detEntry = this._deterministicBackoffByJob.get(claim.job_id);
        if (detEntry && detEntry.delayUntil > Date.now()) {
          const waitS = Math.max(1, Math.round((detEntry.delayUntil - Date.now()) / 1000));
          this.log(`Job ${claim.job_id} cooling down ${waitS}s after repeated deterministic QualityGateError (lease heartbeat active).`);
          await this._abortableWaitUntil(detEntry.delayUntil);
        }
        if (this.stopping || this._fatalErr) {
          throw new WorkerInterruptedError('Worker stopping; skipping job retry after cooldown');
        }
        await this.executeJobFn({
          client: this.client,
          claim,
          runtime: this.runtime,
          hostInfo: this.hostInfo,
          dryRun: this.dryRun,
          ffmpegThreads: this.ffmpegThreads,
          voiceMutex: this.voiceMutex,
          renderSemaphore: this.renderSemaphore,
          signal: this._abortController.signal,
          log: this.log,
        });
        this._pendingResumeJobIds.delete(claim.job_id);
        this._deterministicBackoffByJob.delete(claim.job_id);
        this._resumableBackoffMs = 0;
        this._resumableDelayUntil = 0;
      } catch (jobErr) {
        if (isJobCancelledError(jobErr)) {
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
        this._activeJobs.delete(claim.job_id);
        if (this._activeJobs.size === 0) {
          this._stopLeaseHeartbeat();
        }
        // R2 fix #3: Never clobber active_job_id to null while a sibling job is still active.
        await this._sendHeartbeat(this._currentActiveClaim(), { retry: false }).catch(() => {});
        this._wake();
      }
    })();

    entry.promise = runPromise;
    return runPromise;
  }

  async run() {
    let backoffMs = this.pollMs;
    this._writePidFile();

    try {
      const startupResumable = listResumableJobIds(this.runtime?.jobsDir);
      if (startupResumable.length) {
        this.log(`Found ${startupResumable.length} local checkpoint(s) on startup (${startupResumable.join(', ')}); will auto-resume.`);
      }

      const initialMem = await this.readMemoryPressureFn().catch(() => null);
      try {
        await this._sendHeartbeat(null, { memoryPressure: initialMem });
      } catch (err) {
        if (err instanceof WorkerApiError && err.fatal) {
          throw err;
        }
        this.log(`Initial heartbeat failed (will retry): ${err.message}`);
      }

      while (!this.stopping) {
        if (this._fatalErr) break;
        try {
          if (this._resumableDelayUntil > Date.now()) {
            await this._sleepWithHeartbeats(this._resumableDelayUntil);
            if (this.stopping || this._fatalErr) break;
          }

          const mem = await this.readMemoryPressureFn().catch(() => null);
          const slot = canClaimJobSlot({
            activeCount: this._activeJobs.size,
            maxConcurrentJobs: this.maxConcurrentJobs,
            memoryPressure: mem,
            maxRamUsageRatio: this.claimRamUsageRatio,
          });

          if (!slot.allowed) {
            if (slot.reason === 'ram_ceiling') {
              const now = Date.now();
              if (now - this._lastRamLogAt >= 15_000) {
                this._lastRamLogAt = now;
                const pct = Math.round(slot.usedRatio * 100);
                const capPct = Math.round(slot.maxRamUsageRatio * 100);
                this.log(`Memory at ${pct}% (>= ${capPct}% OOM safety ceiling; active=${slot.activeCount}/${slot.maxConcurrentJobs}); leaving RAM headroom before claiming next job.`);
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
            await this._sleep(backoffMs);
            backoffMs = Math.min(this.maxBackoffMs, Math.round(backoffMs * 1.5));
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
      this._stopLeaseHeartbeat();
      this._cleanupPidFile();
    }
  }
}
