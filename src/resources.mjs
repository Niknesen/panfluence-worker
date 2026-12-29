import { execFile as execFileCb } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

export const DEFAULT_MAX_RAM_USAGE_RATIO = 0.80;
export const MIN_CONCURRENT_RENDERS = 1;
export const MAX_CONCURRENT_RENDERS = 4;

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
 * Parse macOS `vm_stat` output for real available memory:
 *   available = (free + inactive + speculative + purgeable) * pageSize
 * Raw os.freemem() severely underreports on macOS because macOS caches file buffers in inactive/purgeable pages.
 */
export function parseMacVmStat(stdout, totalMemBytes) {
  const totalBytes = Number(totalMemBytes || 0);
  if (!totalBytes || totalBytes <= 0) return null;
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
  const speculative = extractPages('Pages speculative');
  const purgeable = extractPages('Pages purgeable');
  const totalAvailPages = free + inactive + speculative + purgeable;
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
  if (!totalBytes || totalBytes <= 0) return null;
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
 *  - macOS: `vm_stat` (free + inactive + speculative + purgeable) with os.freemem() fallback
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
 * 80% RAM ceiling guard + concurrency slot check.
 * Leaves >= 20% spare RAM headroom so the user's PC never freezes or shuts off under heavy rendering.
 */
export function canStartRenderSlot({
  activeCount = 0,
  maxConcurrentRenders = 1,
  memoryPressure = null,
  maxRamUsageRatio = DEFAULT_MAX_RAM_USAGE_RATIO,
} = {}) {
  const active = Math.max(0, Number(activeCount || 0));
  const cap = Math.max(1, Number(maxConcurrentRenders || 1));
  const usedRatio = memoryPressure && Number.isFinite(memoryPressure.usedRatio) ? memoryPressure.usedRatio : 0;

  if (active >= cap) {
    return {
      allowed: false,
      reason: 'concurrency_cap',
      activeCount: active,
      maxConcurrentRenders: cap,
      usedRatio,
      maxRamUsageRatio,
    };
  }

  if (memoryPressure && Number.isFinite(memoryPressure.usedRatio) && memoryPressure.usedRatio >= maxRamUsageRatio) {
    return {
      allowed: false,
      reason: 'ram_ceiling',
      activeCount: active,
      maxConcurrentRenders: cap,
      usedRatio,
      maxRamUsageRatio,
    };
  }

  return {
    allowed: true,
    reason: null,
    activeCount: active,
    maxConcurrentRenders: cap,
    usedRatio,
    maxRamUsageRatio,
  };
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
