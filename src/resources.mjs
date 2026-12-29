import { execFile as execFileCb } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

export const DEFAULT_MAX_RAM_USAGE_RATIO = 0.80;
export const DEFAULT_FIRST_RENDER_RAM_RATIO = 0.92;
export const MIN_RAM_PCT = 50;
export const MAX_RAM_PCT = 98;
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
