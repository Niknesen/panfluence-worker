// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { spawn } from 'node:child_process';

// Windows PowerShell script: holds ES_CONTINUOUS | ES_SYSTEM_REQUIRED (0x80000001 = 2147483649)
// while stdin stays open, then restores ES_CONTINUOUS (0x80000000 = 2147483648) cleanly on EOF/exit.
// Uses decimal uint32 literals so Windows PowerShell 5.1 never parses >= 0x80000000 as negative Int32.
export const WIN_WAKE_LOCK_PS = [
  "$sig = '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);';",
  '$k32 = Add-Type -MemberDefinition $sig -Name "PanfluenceWakeLock" -Namespace "Win32" -PassThru;',
  'try {',
  '  [void]$k32::SetThreadExecutionState([uint32]2147483649);',
  '  [void][Console]::In.ReadLine();',
  '} finally {',
  '  try { [void]$k32::SetThreadExecutionState([uint32]2147483648); } catch {}',
  '}',
].join(' ');

/**
 * Tiny, zero-dependency, fail-open, refcounted OS sleep inhibitor.
 * Held ONLY while activeJobs > 0; released cleanly when idle or on shutdown.
 *
 * - macOS:   /usr/bin/caffeinate -i -m -s -w <pid> (prevent idle, disk, and AC system sleep; auto-releases if node dies; display may still dim)
 * - Windows: hidden PowerShell calling SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
 *            blocked on stdin EOF (auto-releases cleanly if node exits or crashes)
 * - Linux:   best-effort systemd-inhibit --what=idle:sleep --mode=block cat (no-op if unavailable)
 */
export function createWakeLock({
  platform = process.platform,
  pid = process.pid,
  spawnFn = spawn,
  enabled = true,
  log = () => {},
} = {}) {
  let refCount = 0;
  let child = null;

  function spawnInhibitor() {
    if (!enabled || child) return;
    let cmd = null;
    let args = null;
    let stdio = 'ignore';

    if (platform === 'darwin') {
      cmd = '/usr/bin/caffeinate';
      args = ['-i', '-m', '-s', '-w', String(pid)];
      stdio = 'ignore';
    } else if (platform === 'win32') {
      cmd = 'powershell.exe';
      args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', WIN_WAKE_LOCK_PS];
      stdio = ['pipe', 'ignore', 'ignore'];
    } else if (platform === 'linux') {
      cmd = 'systemd-inhibit';
      args = [
        '--what=idle:sleep',
        '--who=panfluence-worker',
        '--why=Rendering active Panfluence reel',
        '--mode=block',
        'cat',
      ];
      stdio = ['pipe', 'ignore', 'ignore'];
    } else {
      return;
    }

    try {
      const proc = spawnFn(cmd, args, {
        stdio,
        windowsHide: true,
      });
      if (!proc) return;
      child = proc;
      proc.stdin?.on?.('error', () => {});
      proc.on?.('error', () => {
        if (child === proc) child = null;
      });
      proc.on?.('exit', () => {
        if (child === proc) child = null;
      });
      proc.unref?.();
    } catch (err) {
      child = null;
      try {
        log(`Wake-lock unavailable (fail-open): ${err?.message || String(err)}`);
      } catch {}
    }
  }

  function stopInhibitor() {
    const proc = child;
    child = null;
    if (!proc) return;
    try {
      if (proc.stdin && typeof proc.stdin.end === 'function') {
        try {
          proc.stdin.end();
        } catch {
          try { proc.stdin.destroy?.(); } catch {}
        }
        // Per-child local fallback SIGTERM timer (cleared on that exact child's exit)
        const fallbackTimer = setTimeout(() => {
          try { proc.kill?.('SIGTERM'); } catch {}
        }, 500);
        fallbackTimer?.unref?.();
        proc.once?.('exit', () => clearTimeout(fallbackTimer));
      } else {
        proc.kill?.('SIGTERM');
      }
    } catch {
      // fail-open
    }
  }

  return {
    get activeCount() {
      return refCount;
    },
    get isHeld() {
      return refCount > 0 && child !== null;
    },
    acquire() {
      refCount += 1;
      if (refCount === 1) {
        spawnInhibitor();
      }
      return refCount;
    },
    release() {
      if (refCount <= 0) return 0;
      refCount -= 1;
      if (refCount === 0) {
        stopInhibitor();
      }
      return refCount;
    },
    releaseAll() {
      refCount = 0;
      stopInhibitor();
      return 0;
    },
  };
}
