// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import assert from 'node:assert/strict';
import { execFile as execFileCb, execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  acquireSingleInstanceLock,
  ALREADY_RUNNING_EXIT_CODE,
  buildExtraArgsFromConfig,
  getAutoStartStatus,
  installAutoStart,
  linuxSystemdUnitPath,
  macPlistPath,
  reconcileAutoStartService,
  renderLinuxSystemdUnit,
  renderMacPlist,
  renderRunWorkerSh,
  renderWindowsLauncherCmd,
  renderWindowsLauncherVbs,
  renderWindowsTaskXml,
  resolveWindowsUserId,
  runWorkerCmdPath,
  runWorkerCmdV2Path,
  runWorkerShPath,
  saveWorkerConfig,
  uninstallAutoStart,
  WINDOWS_TASK_NAME,
  windowsInstancePipePath,
  windowsTaskSyncStatePath,
  windowsTaskVbsPath,
  windowsTaskXmlPath,
} from '../src/autostart.mjs';
import { WORKER_VERSION } from '../src/cli.mjs';
import { heartbeatFilePath, pidFilePath } from '../src/platform.mjs';
import { WorkerRunner } from '../src/runner.mjs';
import { ensureRollbackScript, maybeRollbackFailedUpdate, stagedAppDir, stagedAppPrevDir, updateStatePath } from '../src/updater.mjs';

const execFileAsync = promisify(execFileCb);

function tmpDir(prefix = 'pf-v1121-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('v1.1.21 F665: Forever-Hooked Local Worker Autostart & Self-Healing Reconciliation', () => {
  it('bumps package.json, WORKER_VERSION, and dist/cli.mjs --version to 1.1.21', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.1.21');
    assert.equal(WORKER_VERSION, '1.1.21');
    const distCli = new URL('../dist/cli.mjs', import.meta.url).pathname;
    if (existsSync(distCli)) {
      const out = execFileSync(process.execPath, [distCli, '--version'], { encoding: 'utf8' }).trim();
      assert.equal(out, '1.1.21');
    }
  });

  it('hardens macOS LaunchAgent plist to unconditional KeepAlive=true and ProcessType=Standard (zero NetworkState / SuccessfulExit / Background)', () => {
    const plist = renderMacPlist({
      nodePath: '/opt/homebrew/bin/node',
      runWorkerSh: '/Users/nick/.panfluence/run-worker.sh',
      cfgPath: '/Users/nick/.panfluence/config.json',
      homedir: '/Users/nick',
    });
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
    assert.match(plist, /<key>ProcessType<\/key>\s*<string>Standard<\/string>/);
    assert.doesNotMatch(plist, /<key>NetworkState<\/key>/);
    assert.doesNotMatch(plist, /<key>SuccessfulExit<\/key>/);
    assert.doesNotMatch(plist, /<string>Background<\/string>/);
    assert.doesNotMatch(plist, /<key>AbandonProcessGroup<\/key>/);
  });

  it('hardens Linux systemd unit to Restart=always + StartLimitIntervalSec=0 in [Unit]', () => {
    const unit = renderLinuxSystemdUnit({
      nodePath: '/usr/bin/node',
      runWorkerSh: '/home/nick/.panfluence/run-worker.sh',
      cfgPath: '/home/nick/.panfluence/config.json',
    });
    const unitSection = unit.split('[Service]')[0];
    const serviceSection = unit.split('[Service]')[1];
    assert.match(unitSection, /^StartLimitIntervalSec=0$/m);
    assert.match(serviceSection, /^Restart=always$/m);
    assert.match(serviceSection, /^RestartSec=10$/m);
    assert.doesNotMatch(unit, /Restart=on-failure/);
  });

  it('hardens Windows run-worker.cmd (RC=0 loops, RC=76 exits duplicate, tracks PANFLUENCE_WIN_RUNNER) and builds UTF-16LE zero-UAC Task Scheduler XML with <UserId>', () => {
    const cmd = renderWindowsLauncherCmd({
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      entryPath: 'C:\\Users\\Nick!1\\.panfluence\\worker-app\\bin\\panfluence-worker.mjs',
      cfgPath: 'C:\\Users\\Nick!1\\.panfluence\\config.json',
      logFile: 'C:\\Users\\Nick!1\\.panfluence\\worker.log',
      home: 'C:\\Users\\Nick!1\\.panfluence',
    });
    assert.doesNotMatch(cmd, /if "%PF_RC%"=="0" goto :eof/i);
    assert.match(cmd, /set "PANFLUENCE_WIN_RUNNER=%~f0"/);
    assert.match(cmd, /if exist "C:\\Users\\Nick!1\\\.panfluence[\\/]\.stop" goto :eof/);
    assert.match(cmd, new RegExp(`if "%PF_RC%"=="${ALREADY_RUNNING_EXIT_CODE}" goto :eof`));
    assert.match(cmd, /if "%PF_RC%"=="75" goto :quick_restart/);
    assert.match(cmd, /if "%PF_RC%"=="0" goto :wait_restart/);

    const vbsAsync = renderWindowsLauncherVbs({ cmdPath: 'C:\\Users\\Nick\\.panfluence\\run-worker.cmd' });
    assert.match(vbsAsync, /, 0, False/);
    const vbsSync = renderWindowsLauncherVbs({ cmdPath: 'C:\\Users\\Nick\\.panfluence\\run-worker.cmd', wait: true });
    assert.match(vbsSync, /, 0, True/);

    // Verify UTF-16 declaration + XML-escaped non-ASCII <UserId> in BOTH <LogonTrigger> and <Principal>
    const xml = renderWindowsTaskXml({
      vbsPath: 'C:\\Users\\Ник\\.panfluence\\panfluence-worker-task.vbs',
      userId: 'DESKTOP-PC\\Ник & Co',
    });
    assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-16"\?>/);
    const logonPart = xml.split('<Principals>')[0];
    const principalPart = xml.split('<Principals>')[1].split('</Principals>')[0];
    assert.match(logonPart, /<LogonTrigger>[\s\S]*<UserId>DESKTOP-PC\\Ник &amp; Co<\/UserId>[\s\S]*<\/LogonTrigger>/);
    assert.match(principalPart, /<Principal id="Author">[\s\S]*<UserId>DESKTOP-PC\\Ник &amp; Co<\/UserId>[\s\S]*<RunLevel>LeastPrivilege<\/RunLevel>/);
    assert.match(xml, /<Interval>PT5M<\/Interval>/);
    assert.match(xml, /<StopAtDurationEnd>false<\/StopAtDurationEnd>/);
    assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
    assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
    assert.match(xml, /<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
    assert.match(xml, /<RunOnlyIfNetworkAvailable>false<\/RunOnlyIfNetworkAvailable>/);
    assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
    assert.match(xml, /<RestartOnFailure>[\s\S]*<Interval>PT1M<\/Interval>[\s\S]*<Count>999<\/Count>/);
    assert.match(xml, /<Command>wscript\.exe<\/Command>/);
    assert.match(xml, /panfluence-worker-task\.vbs/);

    assert.equal(resolveWindowsUserId({ env: { USERDOMAIN: 'MYPC', USERNAME: 'Alice' } }), 'MYPC\\Alice');
    assert.equal(resolveWindowsUserId({ env: { USERNAME: 'Bob' } }), 'Bob');
  });

  it('installAutoStart on win32 writes UTF-16 LE BOM XML + registers task + runs it, falls back to /SC ONLOGON if /XML fails, and uninstallAutoStart removes all Windows artifacts', async () => {
    const root = tmpDir('pf-win-xml-');
    try {
      const home = path.join(root, '.panfluence');
      const appData = path.join(root, 'AppData', 'Roaming');
      const calls = [];
      const res = await installAutoStart({
        token: 'pflw_win_xml_test_token',
        home,
        homedir: root,
        appData,
        platform: 'win32',
        stageApp: false,
        createDesktopLauncher: false,
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryPath: 'C:\\Users\\Test\\.panfluence\\worker-app\\bin\\panfluence-worker.mjs',
        execFileFn: async (cmd, args) => {
          calls.push([cmd, ...args]);
          return { stdout: 'SUCCESS', stderr: '' };
        },
        spawnFn: () => ({ unref() {} }),
      });
      assert.equal(res.ok, true);
      assert.equal(res.method, 'schtasks');
      assert.equal(res.active, true);
      assert.ok(existsSync(windowsTaskXmlPath(home)));
      assert.ok(existsSync(windowsTaskVbsPath(home)));
      assert.ok(existsSync(windowsTaskSyncStatePath(home)));

      // Verify exact UTF-16 LE BOM bytes (0xFF 0xFE) on disk
      const rawXmlBuf = readFileSync(windowsTaskXmlPath(home));
      assert.equal(rawXmlBuf[0], 0xff);
      assert.equal(rawXmlBuf[1], 0xfe);
      const decodedXml = rawXmlBuf.subarray(2).toString('utf16le');
      assert.match(decodedXml, /^<\?xml version="1\.0" encoding="UTF-16"\?>/);
      assert.match(decodedXml, /<UserId>[^<]+<\/UserId>/);

      assert.ok(calls.some((c) => c[0] === 'schtasks.exe' && c.includes('/Create') && c.includes('/XML') && c.includes(windowsTaskXmlPath(home))));
      assert.ok(calls.some((c) => c[0] === 'schtasks.exe' && c.includes('/Run') && c.includes(WINDOWS_TASK_NAME)));

      // Fresh install reconcile must be a clean no-op (no unnecessary run-worker-v2.cmd or schtasks re-run)
      const reconcileCalls = [];
      const freshRec = await reconcileAutoStartService({
        home,
        homedir: root,
        appData,
        platform: 'win32',
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryPath: 'C:\\Users\\Test\\.panfluence\\worker-app\\bin\\panfluence-worker.mjs',
        backgroundService: true,
        execFileFn: async (cmd, args) => {
          reconcileCalls.push([cmd, ...args]);
          return { stdout: 'SUCCESS', stderr: '' };
        },
      });
      assert.equal(freshRec.reconciled, false);
      assert.equal(existsSync(runWorkerCmdV2Path(home)), false);
      assert.equal(reconcileCalls.length, 0);

      // Fallback to /SC ONLOGON when /XML is rejected
      const fallbackCalls = [];
      const resFb = await installAutoStart({
        token: 'pflw_win_xml_test_token',
        home,
        homedir: root,
        appData,
        platform: 'win32',
        stageApp: false,
        createDesktopLauncher: false,
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryPath: 'C:\\Users\\Test\\.panfluence\\worker-app\\bin\\panfluence-worker.mjs',
        execFileFn: async (cmd, args) => {
          fallbackCalls.push([cmd, ...args]);
          if (args.includes('/XML')) throw new Error('XML schema unsupported');
          return { stdout: 'SUCCESS', stderr: '' };
        },
        spawnFn: () => ({ unref() {} }),
      });
      assert.equal(resFb.ok, true);
      assert.equal(resFb.method, 'schtasks');
      assert.equal(existsSync(windowsTaskSyncStatePath(home)), false, 'Sync stamp must NOT exist when /XML registration failed');
      assert.ok(fallbackCalls.some((c) => c[0] === 'schtasks.exe' && c.includes('/SC') && c.includes('ONLOGON')));

      const un = await uninstallAutoStart({
        home,
        homedir: root,
        appData,
        platform: 'win32',
        execFileFn: async () => ({ stdout: '', stderr: '' }),
      });
      assert.equal(un.ok, true);
      assert.equal(existsSync(windowsTaskXmlPath(home)), false);
      assert.equal(existsSync(windowsTaskVbsPath(home)), false);
      assert.equal(existsSync(windowsTaskSyncStatePath(home)), false);
      assert.equal(existsSync(runWorkerCmdV2Path(home)), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reconcileAutoStartService self-heals stale macOS LaunchAgent plist & run-worker.sh IN PLACE without calling launchctl bootout, and is idempotent', async () => {
    const root = tmpDir('pf-reconcile-mac-');
    try {
      const home = path.join(root, '.panfluence');
      const appBin = path.join(stagedAppDir(home), 'bin');
      mkdirSync(appBin, { recursive: true });
      const entryPath = path.join(appBin, 'panfluence-worker.mjs');
      writeFileSync(entryPath, '#!/usr/bin/env node\n', { mode: 0o755 });

      const saved = saveWorkerConfig({
        token: 'pflw_mac_reconcile_secret_9999',
        apiUrl: 'https://panfluence.com',
        maxJobs: 2,
        maxRenders: 1,
        maxRamPct: 85,
      }, { home, platform: 'darwin' });

      const plistFile = macPlistPath(root);
      mkdirSync(path.dirname(plistFile), { recursive: true });
      writeFileSync(plistFile, [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0"><dict>',
        '  <key>Label</key><string>com.panfluence.worker</string>',
        '  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/><key>NetworkState</key><true/></dict>',
        '  <key>ProcessType</key><string>Background</string>',
        '</dict></plist>',
      ].join('\n'));
      writeFileSync(runWorkerShPath(home), '#!/bin/sh\necho stale\n', { mode: 0o700 });

      const execCalls = [];
      const logs = [];
      const first = await reconcileAutoStartService({
        home,
        configPath: saved.path,
        homedir: root,
        platform: 'darwin',
        nodePath: '/opt/homebrew/bin/node',
        entryPath,
        backgroundService: true,
        execFileFn: async (cmd, args) => {
          execCalls.push([cmd, ...args]);
          return { stdout: '', stderr: '' };
        },
        log: (m) => logs.push(m),
      });
      assert.equal(first.reconciled, true);
      assert.deepEqual(first.changed.sort(), ['com.panfluence.worker.plist', 'run-worker.sh']);
      assert.equal(execCalls.length, 0, 'MUST NOT run launchctl bootout/kill during live startup reconciliation');
      assert.ok(logs.some((l) => /Self-healed macOS LaunchAgent/.test(l)));

      const healedPlist = readFileSync(plistFile, 'utf8');
      assert.match(healedPlist, /<key>KeepAlive<\/key>\s*<true\/>/);
      assert.match(healedPlist, /<key>ProcessType<\/key>\s*<string>Standard<\/string>/);
      assert.doesNotMatch(healedPlist, /NetworkState|SuccessfulExit|Background/);
      assert.equal(healedPlist.includes('pflw_mac_reconcile_secret_9999'), false);

      const healedSh = readFileSync(runWorkerShPath(home), 'utf8');
      assert.match(healedSh, /--max-jobs=2/);
      assert.match(healedSh, /--max-renders=1/);
      assert.match(healedSh, /--max-ram-pct=85/);
      assert.match(healedSh, /PANFLUENCE_DETACHED_SUPERVISOR/);
      assert.match(healedSh, new RegExp(`"\\$RC" -eq ${ALREADY_RUNNING_EXIT_CODE}`));

      const second = await reconcileAutoStartService({
        home,
        configPath: saved.path,
        homedir: root,
        platform: 'darwin',
        nodePath: '/opt/homebrew/bin/node',
        entryPath,
        backgroundService: true,
        execFileFn: async (cmd, args) => {
          execCalls.push([cmd, ...args]);
          return { stdout: '', stderr: '' };
        },
      });
      assert.equal(second.reconciled, false);
      assert.deepEqual(second.changed, []);
      assert.equal(execCalls.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reconcileAutoStartService self-heals stale Linux systemd unit in place and calls systemctl --user daemon-reload (never stop/restart)', async () => {
    const root = tmpDir('pf-reconcile-linux-');
    try {
      const home = path.join(root, '.panfluence');
      const xdg = path.join(root, '.config');
      const saved = saveWorkerConfig({
        token: 'pflw_linux_reconcile_secret',
        apiUrl: 'https://panfluence.com',
      }, { home, platform: 'linux' });

      const unitFile = linuxSystemdUnitPath(xdg, root);
      mkdirSync(path.dirname(unitFile), { recursive: true });
      writeFileSync(unitFile, '[Unit]\nDescription=Old\n[Service]\nRestart=on-failure\n');

      const calls = [];
      const first = await reconcileAutoStartService({
        home,
        configPath: saved.path,
        homedir: root,
        xdgConfigHome: xdg,
        platform: 'linux',
        nodePath: '/usr/bin/node',
        entryPath: path.join(stagedAppDir(home), 'bin', 'panfluence-worker.mjs'),
        backgroundService: true,
        execFileFn: async (cmd, args) => {
          calls.push([cmd, ...args]);
          return { stdout: '', stderr: '' };
        },
      });
      assert.equal(first.reconciled, true);
      assert.equal(first.daemonReloaded, true);
      assert.deepEqual(calls, [['systemctl', '--user', 'daemon-reload']]);

      const healedUnit = readFileSync(unitFile, 'utf8');
      assert.match(healedUnit, /^StartLimitIntervalSec=0$/m);
      assert.match(healedUnit, /^Restart=always$/m);
      assert.doesNotMatch(healedUnit, /Restart=on-failure/);

      const second = await reconcileAutoStartService({
        home,
        configPath: saved.path,
        homedir: root,
        xdgConfigHome: xdg,
        platform: 'linux',
        nodePath: '/usr/bin/node',
        entryPath: path.join(stagedAppDir(home), 'bin', 'panfluence-worker.mjs'),
        backgroundService: true,
        execFileFn: async (cmd, args) => {
          calls.push([cmd, ...args]);
          return { stdout: '', stderr: '' };
        },
      });
      assert.equal(second.reconciled, false);
      assert.equal(calls.length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reconcileAutoStartService on Windows NEVER overwrites active legacy run-worker.cmd (uses run-worker-v2.cmd), writes UTF-16LE XML with <UserId>, and retries schtasks after transient failure', async () => {
    const root = tmpDir('pf-reconcile-win-');
    try {
      const home = path.join(root, '.panfluence');
      const appData = path.join(root, 'AppData', 'Roaming');
      const saved = saveWorkerConfig({
        token: 'pflw_win_reconcile_secret',
        apiUrl: 'https://panfluence.com',
      }, { home, platform: 'win32' });

      const legacyBody = '@echo off\r\nREM legacy v1.1.20 script\r\nif "%PF_RC%"=="0" goto :eof\r\n';
      writeFileSync(runWorkerCmdPath(home), legacyBody);

      // Boot 1: simulate transient schtasks /Create failure -> files written, sync stamp NOT persisted
      let failCreate = true;
      const calls = [];
      const boot1 = await reconcileAutoStartService({
        home,
        configPath: saved.path,
        homedir: root,
        appData,
        platform: 'win32',
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryPath: 'C:\\Users\\Nick\\.panfluence\\worker-app\\bin\\panfluence-worker.mjs',
        backgroundService: true,
        winUserId: 'DESKTOP-NICK\\Nick',
        execFileFn: async (cmd, args) => {
          calls.push([cmd, ...args]);
          if (failCreate && args.includes('/Create')) throw new Error('Transient Task Scheduler busy');
          return { stdout: 'SUCCESS', stderr: '' };
        },
      });
      assert.equal(boot1.reconciled, true);
      assert.equal(boot1.taskUpdated, false);
      // CRITICAL: legacy run-worker.cmd MUST remain byte-for-byte untouched so active cmd.exe never seeks mid-line!
      assert.equal(readFileSync(runWorkerCmdPath(home), 'utf8'), legacyBody);
      assert.ok(existsSync(runWorkerCmdV2Path(home)));
      assert.equal(existsSync(windowsTaskSyncStatePath(home)), false);

      const v2Cmd = readFileSync(runWorkerCmdV2Path(home), 'utf8');
      assert.doesNotMatch(v2Cmd, /if "%PF_RC%"=="0" goto :eof/i);
      assert.match(v2Cmd, /if "%PF_RC%"=="0" goto :wait_restart/);
      assert.match(v2Cmd, new RegExp(`if "%PF_RC%"=="${ALREADY_RUNNING_EXIT_CODE}" goto :eof`));
      assert.ok(readFileSync(windowsTaskVbsPath(home), 'utf8').includes('run-worker-v2.cmd'));

      const xmlBuf = readFileSync(windowsTaskXmlPath(home));
      assert.equal(xmlBuf[0], 0xff);
      assert.equal(xmlBuf[1], 0xfe);
      assert.match(xmlBuf.subarray(2).toString('utf16le'), /<UserId>DESKTOP-NICK\\Nick<\/UserId>/);

      // Boot 2: schtasks succeeds -> retries automatically because sync stamp was missing!
      failCreate = false;
      const boot2 = await reconcileAutoStartService({
        home,
        configPath: saved.path,
        homedir: root,
        appData,
        platform: 'win32',
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryPath: 'C:\\Users\\Nick\\.panfluence\\worker-app\\bin\\panfluence-worker.mjs',
        backgroundService: true,
        winUserId: 'DESKTOP-NICK\\Nick',
        execFileFn: async (cmd, args) => {
          calls.push([cmd, ...args]);
          return { stdout: 'SUCCESS', stderr: '' };
        },
      });
      assert.equal(boot2.reconciled, true);
      assert.equal(boot2.taskUpdated, true);
      assert.ok(existsSync(windowsTaskSyncStatePath(home)));
      assert.equal(calls.some((c) => c.includes('/End') || c[0] === 'taskkill.exe'), false, 'MUST NOT stop or kill active Windows worker during reconcile');

      // Boot 3: fully synced -> clean idempotent no-op (zero schtasks calls)
      const callsBeforeBoot3 = calls.length;
      const boot3 = await reconcileAutoStartService({
        home,
        configPath: saved.path,
        homedir: root,
        appData,
        platform: 'win32',
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryPath: 'C:\\Users\\Nick\\.panfluence\\worker-app\\bin\\panfluence-worker.mjs',
        backgroundService: true,
        env: { PANFLUENCE_WIN_RUNNER: runWorkerCmdV2Path(home) },
        winUserId: 'DESKTOP-NICK\\Nick',
        execFileFn: async (cmd, args) => {
          calls.push([cmd, ...args]);
          return { stdout: 'SUCCESS', stderr: '' };
        },
      });
      assert.equal(boot3.reconciled, false);
      assert.deepEqual(boot3.changed, []);
      assert.equal(calls.length, callsBeforeBoot3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('acquireSingleInstanceLock blocks duplicate workers (live PID+fresh heartbeat or Windows pipe EADDRINUSE) while allowing stale reboot PIDs and own supervisor PID', async () => {
    const root = tmpDir('pf-single-inst-');
    try {
      const home = path.join(root, '.panfluence');
      mkdirSync(home, { recursive: true });
      const now = Date.now();

      // 1. Active live PID with fresh heartbeat -> BLOCKED (catches legacy v1.1.20 + PT5M watchdog race!)
      writeFileSync(pidFilePath(home), '42424\n');
      writeFileSync(heartbeatFilePath(home), JSON.stringify({ ok: true, at: new Date(now - 5_000).toISOString() }));
      const blockedPid = await acquireSingleInstanceLock({
        home,
        platform: 'darwin',
        currentPid: 99999,
        nowFn: () => now,
        killFn: (pid) => { if (pid !== 42424) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); },
      });
      assert.equal(blockedPid.acquired, false);
      assert.equal(blockedPid.existingPid, 42424);
      assert.equal(blockedPid.reason, 'pid_active');

      // 2. Own PANFLUENCE_SUPERVISOR_PID must NEVER self-block under run-worker.sh
      const ownSup = await acquireSingleInstanceLock({
        home,
        platform: 'darwin',
        currentPid: 99999,
        env: { PANFLUENCE_SUPERVISOR_PID: '42424' },
        nowFn: () => now,
        killFn: () => {},
      });
      assert.equal(ownSup.acquired, true);

      // 3. Stale PID after reboot (old heartbeat AND old worker.pid mtime) -> ALLOWED (zero PID-reuse false positive!)
      const oldTime = new Date(now - 300_000);
      writeFileSync(heartbeatFilePath(home), JSON.stringify({ ok: true, at: oldTime.toISOString() }));
      utimesSync(pidFilePath(home), oldTime, oldTime);
      const staleOk = await acquireSingleInstanceLock({
        home,
        platform: 'darwin',
        currentPid: 99999,
        nowFn: () => now,
        killFn: () => {},
      });
      assert.equal(staleOk.acquired, true);

      // 4. Windows kernel named pipe enforcement (EADDRINUSE -> blocked; listening -> acquired + release closes server)
      assert.match(windowsInstancePipePath(home), /^\\\\\.\\pipe\\panfluence-worker-[0-9a-f]{16}$/);
      const blockedPipe = await acquireSingleInstanceLock({
        home,
        platform: 'win32',
        currentPid: 99999,
        nowFn: () => now,
        killFn: () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); },
        createServerFn: () => {
          const ev = new EventEmitter();
          ev.unref = () => {};
          ev.close = () => {};
          ev.listen = () => queueMicrotask(() => ev.emit('error', Object.assign(new Error('in use'), { code: 'EADDRINUSE' })));
          return ev;
        },
      });
      assert.equal(blockedPipe.acquired, false);
      assert.equal(blockedPipe.reason, 'pipe_in_use');

      let closed = false;
      const acquiredPipe = await acquireSingleInstanceLock({
        home,
        platform: 'win32',
        currentPid: 99999,
        nowFn: () => now,
        killFn: () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); },
        createServerFn: () => {
          const ev = new EventEmitter();
          ev.unref = () => {};
          ev.close = () => { closed = true; };
          ev.listen = () => queueMicrotask(() => ev.emit('listening'));
          return ev;
        },
      });
      assert.equal(acquiredPipe.acquired, true);
      assert.equal(acquiredPipe.reason, 'pipe_acquired');
      acquiredPipe.release();
      assert.equal(closed, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reconcileAutoStartService refuses to overwrite installed service files during non-background dev checkout runs', async () => {
    const root = tmpDir('pf-reconcile-guard-');
    try {
      const home = path.join(root, '.panfluence');
      const saved = saveWorkerConfig({
        token: 'pflw_guard_test',
        apiUrl: 'https://panfluence.com',
      }, { home, platform: 'darwin' });
      const plistFile = macPlistPath(root);
      mkdirSync(path.dirname(plistFile), { recursive: true });
      writeFileSync(plistFile, 'ORIGINAL_PLIST');

      const res = await reconcileAutoStartService({
        home,
        configPath: saved.path,
        homedir: root,
        platform: 'darwin',
        entryPath: '/tmp/some-dev-checkout/bin/panfluence-worker.mjs',
        backgroundService: false,
      });
      assert.equal(res.reconciled, false);
      assert.equal(res.reason, 'not_background_service');
      assert.equal(readFileSync(plistFile, 'utf8'), 'ORIGINAL_PLIST');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('getAutoStartStatus on macOS accurately detects dead LaunchAgent (- 0 com.panfluence.worker without PID) vs running PID', async () => {
    const root = tmpDir('pf-mac-status-');
    try {
      const home = path.join(root, '.panfluence');
      const plistFile = macPlistPath(root);
      mkdirSync(path.dirname(plistFile), { recursive: true });
      writeFileSync(plistFile, '<plist/>');

      const dead = await getAutoStartStatus({
        home,
        homedir: root,
        platform: 'darwin',
        execFileFn: async () => ({
          stdout: '{\n\t"LimitLoadToSessionType" = "Aqua";\n\t"Label" = "com.panfluence.worker";\n\t"LastExitStatus" = 0;\n};\n',
          stderr: '',
        }),
      });
      assert.equal(dead.installed, true);
      assert.equal(dead.active, false, 'Dead LaunchAgent without PID MUST report active=false');

      const live = await getAutoStartStatus({
        home,
        homedir: root,
        platform: 'darwin',
        execFileFn: async () => ({
          stdout: '{\n\t"Label" = "com.panfluence.worker";\n\t"PID" = 48123;\n\t"LastExitStatus" = 0;\n};\n',
          stderr: '',
        }),
      });
      assert.equal(live.installed, true);
      assert.equal(live.active, true, 'Running LaunchAgent with PID MUST report active=true');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('detached POSIX run-worker.sh (PANFLUENCE_DETACHED_SUPERVISOR=1) survives crash/exit-0, exits cleanly on RC=76, and terminates cleanly on SIGTERM', async () => {
    if (process.platform === 'win32') return;
    const home = tmpDir('pf-detached-sh-');
    try {
      const counterFile = path.join(home, 'runs.txt');
      const fakeWorker = path.join(home, 'fake-worker.mjs');
      writeFileSync(
        fakeWorker,
        `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(counterFile)}, 'boot\\n');
process.exit(0);
`,
        { mode: 0o755 },
      );
      const cfgPath = path.join(home, 'config.json');
      writeFileSync(cfgPath, '{"token":"t"}\n');
      const rollbackScript = ensureRollbackScript({ home });
      const shBody = renderRunWorkerSh({
        nodePath: process.execPath,
        entryPath: fakeWorker,
        cfgPath,
        home,
        rollbackScript,
      }).replace(/sleep 10 &/g, 'sleep 0.15 &');
      const shPath = path.join(home, 'run-worker.sh');
      writeFileSync(shPath, shBody, { mode: 0o700 });
      chmodSync(shPath, 0o700);

      const child = spawn('/bin/sh', [shPath], {
        env: { ...process.env, PANFLUENCE_DETACHED_SUPERVISOR: '1' },
        stdio: 'ignore',
      });
      const deadline = Date.now() + 8_000;
      let bootCount = 0;
      while (Date.now() < deadline) {
        if (existsSync(counterFile)) {
          bootCount = readFileSync(counterFile, 'utf8').trim().split('\n').filter(Boolean).length;
          if (bootCount >= 2) break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.ok(bootCount >= 2, `Expected detached supervisor to auto-restart after exit 0 (got ${bootCount} boots)`);

      const exitCode = await new Promise((resolve) => {
        child.once('exit', (code) => resolve(code));
        child.kill('SIGTERM');
      });
      assert.equal(exitCode, 0, 'Explicit SIGTERM to supervisor must exit cleanly with code 0');

      // Also verify RC=76 (ALREADY_RUNNING_EXIT_CODE) terminates immediately without looping even in detached mode
      writeFileSync(fakeWorker, `#!/usr/bin/env node\nprocess.exit(${ALREADY_RUNNING_EXIT_CODE});\n`, { mode: 0o755 });
      await execFileAsync('/bin/sh', [shPath], {
        env: { ...process.env, PANFLUENCE_DETACHED_SUPERVISOR: '1' },
        timeout: 5_000,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('update-rollback.mjs and maybeRollbackFailedUpdate exempt ALREADY_RUNNING_EXIT_CODE (76) during unverified update boot window', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "pf-v1121-rb76-"));
    try {
      const appDir = stagedAppDir(home);
      const prevDir = stagedAppPrevDir(home);
      mkdirSync(path.join(appDir, 'bin'), { recursive: true });
      mkdirSync(path.join(prevDir, 'bin'), { recursive: true });
      writeFileSync(path.join(appDir, 'bin', 'panfluence-worker.mjs'), '// v1.1.21\n');
      writeFileSync(path.join(prevDir, 'bin', 'panfluence-worker.mjs'), '// v1.1.20\n');
      writeFileSync(updateStatePath(home), JSON.stringify({
        targetVersion: '1.1.21',
        previousVersion: '1.1.20',
        verified: false,
        rolledBack: false,
        appliedAt: new Date().toISOString(),
      }));

      // 1) In-process helper must exempt exit code 76
      const res76 = maybeRollbackFailedUpdate({
        home,
        exitCode: ALREADY_RUNNING_EXIT_CODE,
        elapsedMs: 100,
      });
      assert.equal(res76.rolledBack, false);
      assert.equal(res76.reason, 'clean_or_signal_exit');
      assert.match(readFileSync(path.join(appDir, 'bin', 'panfluence-worker.mjs'), 'utf8'), /v1\.1\.21/);

      // 2) Standalone update-rollback.mjs script (invoked by legacy v1.1.20 wrappers) must also exempt exit code 76
      const rollbackScript = ensureRollbackScript({ home });
      let scriptExit = 0;
      try {
        await execFileAsync(process.execPath, [
          rollbackScript,
          '--check-crash',
          '--home', home,
          '--exit-code', String(ALREADY_RUNNING_EXIT_CODE),
          '--elapsed-ms', '100',
        ], { timeout: 5_000 });
      } catch (err) {
        scriptExit = err?.code ?? -1;
      }
      assert.equal(scriptExit, 1, 'update-rollback.mjs must exit 1 (no rollback) for RC=76');
      assert.match(readFileSync(path.join(appDir, 'bin', 'panfluence-worker.mjs'), 'utf8'), /v1\.1\.21/);
      const stAfter76 = JSON.parse(readFileSync(updateStatePath(home), 'utf8'));
      assert.equal(stAfter76.rolledBack, false);

      // 3) Real crash (RC=1) within window must STILL roll back as expected
      const resCrash = maybeRollbackFailedUpdate({
        home,
        exitCode: 1,
        elapsedMs: 100,
      });
      assert.equal(resCrash.rolledBack, true);
      assert.match(readFileSync(path.join(appDir, 'bin', 'panfluence-worker.mjs'), 'utf8'), /v1\.1\.20/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('WorkerRunner tracks receivedStopSignal on stop() and buildExtraArgsFromConfig matches saved flags', () => {
    const runner = new WorkerRunner({
      client: { heartbeat: async () => ({ ok: true }), claim: async () => ({ job: null }) },
      runtime: { jobsDir: os.tmpdir() },
      hostInfo: { machine_id: 'm_test', hostname: 'h', os_platform: 'darwin', arch: 'arm64', worker_version: WORKER_VERSION },
      once: true,
      dryRun: true,
      log: () => {},
    });
    assert.equal(runner.receivedStopSignal, null);
    runner.stop('SIGTERM');
    assert.equal(runner.receivedStopSignal, 'SIGTERM');
    assert.equal(runner.stopping, true);

    assert.deepEqual(
      buildExtraArgsFromConfig({ bootstrap: false, autoUpdate: false, maxJobs: 3, maxRenders: 2, maxRamPct: 88 }),
      ['--no-bootstrap', '--no-auto-update', '--max-jobs=3', '--max-renders=2', '--max-ram-pct=88'],
    );
    assert.deepEqual(buildExtraArgsFromConfig({ bootstrap: true, autoUpdate: true }), []);
  });
});
