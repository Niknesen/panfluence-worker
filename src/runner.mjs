import { listResumableJobIds } from './checkpoint.mjs';
import {
  isJobCancelledError,
  isLeaseExpiredError,
  WorkerApiError,
} from './client.mjs';
import { executeJob, isResumableJobError } from './pipeline.mjs';

export class WorkerRunner {
  constructor({
    client,
    runtime,
    hostInfo,
    pollMs = 5000,
    maxBackoffMs = 60_000,
    leaseTtlS = 180,
    once = false,
    dryRun = false,
    executeJobFn = executeJob,
    log = () => {},
  }) {
    this.client = client;
    this.runtime = runtime;
    this.hostInfo = hostInfo;
    this.pollMs = pollMs;
    this.maxBackoffMs = maxBackoffMs;
    this.leaseTtlS = leaseTtlS;
    this.once = once;
    this.dryRun = dryRun;
    this.executeJobFn = executeJobFn;
    this.log = log;

    this.stopping = false;
    this._sleepResolve = null;
    this._sleepTimer = null;
    this._heartbeatTimer = null;
    this._activeJob = null;
    this._pendingResumeJobId = null;
  }

  stop(signal = 'SIGTERM') {
    if (this.stopping) return;
    this.stopping = true;
    this.log(`Shutting down gracefully (${signal})...`);
    if (!this._activeJob) {
      this._stopLeaseHeartbeat();
    }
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

  _heartbeatPayload(active = null) {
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
      lease_token: active ? active.lease_token : null,
      lease_ttl_s: this.leaseTtlS,
    };
  }

  _startLeaseHeartbeat(claim) {
    this._stopLeaseHeartbeat();
    const intervalMs = Math.max(5_000, Math.floor((claim.lease_ttl_s || this.leaseTtlS) * 1000 / 3));
    this._heartbeatTimer = setInterval(() => {
      if (!this._activeJob) return;
      this.client.heartbeat(this._heartbeatPayload(claim))
        .then((res) => {
          if (res && res.lease_renewed === false) {
            this.log(`Lease heartbeat noticed lease expired for ${claim.job_id}; will re-claim from checkpoint.`);
          }
        })
        .catch((err) => {
          this.log(`Lease heartbeat warning: ${err.message}`);
        });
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

  _pickPreferredJobId() {
    if (this._pendingResumeJobId) return this._pendingResumeJobId;
    const resumable = listResumableJobIds(this.runtime?.jobsDir);
    return resumable.length ? resumable[0] : null;
  }

  async run() {
    let backoffMs = this.pollMs;
    const startupResumable = listResumableJobIds(this.runtime?.jobsDir);
    if (startupResumable.length) {
      this.log(`Found ${startupResumable.length} local checkpoint(s) on startup (${startupResumable.join(', ')}); will auto-resume.`);
    }

    try {
      await this.client.heartbeat(this._heartbeatPayload(null));
    } catch (err) {
      if (err instanceof WorkerApiError && err.fatal) {
        throw err;
      }
      this.log(`Initial heartbeat failed (will retry): ${err.message}`);
    }

    while (!this.stopping) {
      try {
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
          await this.client.heartbeat(this._heartbeatPayload(null), { retry: false }).catch(() => {});
          await this._sleep(backoffMs);
          backoffMs = Math.min(this.maxBackoffMs, Math.round(backoffMs * 1.5));
          continue;
        }

        backoffMs = this.pollMs;
        this._activeJob = claim;
        this._startLeaseHeartbeat(claim);
        try {
          await this.executeJobFn({
            client: this.client,
            claim,
            runtime: this.runtime,
            hostInfo: this.hostInfo,
            dryRun: this.dryRun,
            log: this.log,
          });
          if (this._pendingResumeJobId === claim.job_id) {
            this._pendingResumeJobId = null;
          }
        } catch (jobErr) {
          if (isJobCancelledError(jobErr)) {
            if (this._pendingResumeJobId === claim.job_id) {
              this._pendingResumeJobId = null;
            }
            this.log(`Job ${claim.job_id} was cancelled; continuing worker loop.`);
          } else if (isLeaseExpiredError(jobErr) || isResumableJobError(jobErr)) {
            if (jobErr instanceof WorkerApiError && jobErr.fatal) {
              throw jobErr;
            }
            this._pendingResumeJobId = claim.job_id;
            this.log(`Job ${claim.job_id} interrupted (${jobErr.message}); checkpoint kept, will auto-reclaim.`);
            if (this.stopping) break;
            if (this.once) throw jobErr;
            await this._sleep(Math.min(backoffMs, 2_000));
            backoffMs = Math.min(this.maxBackoffMs, Math.round(backoffMs * 2));
            continue;
          } else {
            throw jobErr;
          }
        } finally {
          this._stopLeaseHeartbeat();
          this._activeJob = null;
          await this.client.heartbeat(this._heartbeatPayload(null)).catch(() => {});
        }
        if (this.once) break;
      } catch (err) {
        if (err instanceof WorkerApiError && err.fatal) {
          this.log(`Fatal auth error: ${err.message}`);
          throw err;
        }
        this.log(`Worker loop error (backing off ${backoffMs}ms): ${err.message}`);
        if (this.once) throw err;
        await this._sleep(backoffMs);
        backoffMs = Math.min(this.maxBackoffMs, Math.round(backoffMs * 2));
      }
    }
    this._stopLeaseHeartbeat();
  }
}
