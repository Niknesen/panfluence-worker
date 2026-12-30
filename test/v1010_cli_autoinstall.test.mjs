import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { WORKER_VERSION } from '../src/cli.mjs';
import {
  AI_CLI_INSTALL_PROMPT,
  AI_CLI_NEED_PLAN_NOTE,
  defaultInteractivePrompt,
  ensureInteractiveAiAuth,
  sanitizeInteractiveChildEnv,
} from '../src/platform.mjs';

describe('F616 v1.0.10: 1-Command Interactive AI CLI Auto-Install + Login', () => {
  it('bumps package.json and WORKER_VERSION to 1.0.10', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.version, '1.0.10');
    assert.equal(WORKER_VERSION, '1.0.10');
    assert.equal(
      AI_CLI_INSTALL_PROMPT,
      'No AI CLI found. Which plan do you have? [1] Claude  [2] ChatGPT  [3] Skip: ',
    );
    assert.equal(AI_CLI_NEED_PLAN_NOTE, 'Need a plan? claude.ai/upgrade or chatgpt.com');
  });

  it('never prompts or installs in non-interactive / CI mode when neither CLI is installed', async () => {
    const hostInfo = { has_claude: false, has_codex: false };
    let prompted = false;
    let ran = false;
    const logs = [];

    const res = await ensureInteractiveAiAuth({
      hostInfo,
      isInteractive: false,
      promptFn: async () => { prompted = true; return '1'; },
      runInteractiveFn: async () => { ran = true; return 0; },
      log: (m) => logs.push(m),
    });

    assert.equal(prompted, false);
    assert.equal(ran, false);
    assert.equal(res.prompted, false);
    assert.equal(res.attempted, false);
    assert.equal(res.installed, false);
    assert.equal(res.status, 'missing');
    assert.equal(hostInfo.has_claude, false);
    assert.equal(hostInfo.has_codex, false);
    assert.ok(logs.some((l) => l.includes('claude.ai/upgrade or chatgpt.com')));
  });

  it('choice 1 installs @anthropic-ai/claude-code via npm, runs claude auth login, and updates hostInfo', async () => {
    const hostInfo = { has_claude: false, has_codex: false, claude_path: null, claude_version: null };
    const ranCmds = [];
    const logs = [];
    let claudeInstalled = false;
    let seenPrompt = '';

    const res = await ensureInteractiveAiAuth({
      hostInfo,
      platform: 'darwin',
      isInteractive: true,
      promptFn: async (q) => {
        seenPrompt = q;
        return '1';
      },
      detectCommandFn: async (cmd) => {
        if (cmd === 'npm') return '/opt/homebrew/bin/npm';
        if (cmd === 'claude' && claudeInstalled) return '/opt/homebrew/bin/claude';
        return null;
      },
      runInteractiveFn: async (cmd, args) => {
        ranCmds.push([cmd, ...args]);
        if (cmd.endsWith('npm') && args[0] === 'install') {
          claudeInstalled = true;
        }
        return 0;
      },
      execFileFn: async (_cmd, args) => {
        if (args.includes('--version')) return { stdout: '2.1.42 (Claude Code)\n', stderr: '' };
        if (args.includes('status')) return { stdout: JSON.stringify({ loggedIn: true }), stderr: '' };
        return { stdout: '', stderr: '' };
      },
      log: (m) => logs.push(m),
    });

    assert.equal(seenPrompt, AI_CLI_INSTALL_PROMPT);
    assert.deepEqual(ranCmds, [
      ['/opt/homebrew/bin/npm', 'install', '-g', '@anthropic-ai/claude-code'],
      ['/opt/homebrew/bin/claude', 'auth', 'login'],
    ]);
    assert.equal(res.prompted, true);
    assert.equal(res.attempted, true);
    assert.equal(res.installed, true);
    assert.equal(res.provider, 'claude');
    assert.equal(res.loggedIn, true);
    assert.equal(res.status, 'ok');
    assert.equal(hostInfo.has_claude, true);
    assert.equal(hostInfo.claude_path, '/opt/homebrew/bin/claude');
    assert.equal(hostInfo.claude_version, '2.1.42 (Claude Code)');
    assert.equal(hostInfo.claude_auth_status, 'ok');
    assert.equal(hostInfo.claude_auth_issue, false);
  });

  it('choice 2 installs @openai/codex via npm, runs codex login, and updates hostInfo', async () => {
    const hostInfo = { has_claude: false, has_codex: false, codex_path: null, codex_version: null };
    const ranCmds = [];
    let codexInstalled = false;

    const res = await ensureInteractiveAiAuth({
      hostInfo,
      platform: 'linux',
      isInteractive: true,
      promptFn: async () => '2',
      detectCommandFn: async (cmd) => {
        if (cmd === 'npm') return '/usr/local/bin/npm';
        if (cmd === 'codex' && codexInstalled) return '/usr/local/bin/codex';
        return null;
      },
      runInteractiveFn: async (cmd, args) => {
        ranCmds.push([cmd, ...args]);
        if (cmd.endsWith('npm') && args[0] === 'install') {
          codexInstalled = true;
        }
        return 0;
      },
      execFileFn: async (_cmd, args) => {
        if (args.includes('--version')) return { stdout: 'codex-cli 0.34.0\n', stderr: '' };
        if (args.includes('status')) return { stdout: 'Logged in using ChatGPT\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });

    assert.deepEqual(ranCmds, [
      ['/usr/local/bin/npm', 'install', '-g', '@openai/codex'],
      ['/usr/local/bin/codex', 'login'],
    ]);
    assert.equal(res.prompted, true);
    assert.equal(res.attempted, true);
    assert.equal(res.installed, true);
    assert.equal(res.provider, 'codex');
    assert.equal(res.loggedIn, true);
    assert.equal(res.status, 'ok');
    assert.equal(hostInfo.has_codex, true);
    assert.equal(hostInfo.codex_path, '/usr/local/bin/codex');
    assert.equal(hostInfo.codex_version, 'codex-cli 0.34.0');
    assert.equal(hostInfo.codex_auth_status, 'ok');
    assert.equal(hostInfo.codex_auth_issue, false);
  });

  it('handles npm install permission failure cleanly with helpful fallback without running login', async () => {
    const hostInfo = { has_claude: false, has_codex: false };
    const ranCmds = [];
    const logs = [];

    const res = await ensureInteractiveAiAuth({
      hostInfo,
      platform: 'darwin',
      isInteractive: true,
      promptFn: async () => '1',
      detectCommandFn: async (cmd) => (cmd === 'npm' ? '/usr/local/bin/npm' : null),
      runInteractiveFn: async (cmd, args) => {
        ranCmds.push([cmd, ...args]);
        return 243; // EACCES npm failure
      },
      log: (m) => logs.push(m),
    });

    assert.deepEqual(ranCmds, [['/usr/local/bin/npm', 'install', '-g', '@anthropic-ai/claude-code']]);
    assert.equal(res.prompted, true);
    assert.equal(res.attempted, true);
    assert.equal(res.installed, false);
    assert.equal(res.loggedIn, false);
    assert.equal(res.status, 'missing');
    assert.equal(hostInfo.has_claude, false);
    assert.ok(logs.some((l) => l.includes('sudo npm install -g @anthropic-ai/claude-code')));
    assert.ok(logs.some((l) => l.includes('claude auth login')));
  });

  it('skips cleanly on choice 3, empty Enter, and real EOF without running npm and prints plan hint', async () => {
    for (const answer of ['3', '', 'n']) {
      const hostInfo = { has_claude: false, has_codex: false };
      let ran = false;
      const logs = [];
      const res = await ensureInteractiveAiAuth({
        hostInfo,
        isInteractive: true,
        promptFn: async () => answer,
        runInteractiveFn: async () => { ran = true; return 0; },
        log: (m) => logs.push(m),
      });
      assert.equal(ran, false, `must not run npm on answer=${JSON.stringify(answer)}`);
      assert.equal(res.prompted, true);
      assert.equal(res.attempted, false);
      assert.equal(res.installed, false);
      assert.equal(res.status, 'missing');
      assert.ok(logs.includes(AI_CLI_NEED_PLAN_NOTE));
    }

    // Real EOF stream through defaultInteractivePrompt settles immediately and skips cleanly
    const eofIn = new PassThrough();
    const eofOut = new PassThrough();
    const logs = [];
    const eofPromise = ensureInteractiveAiAuth({
      hostInfo: { has_claude: false, has_codex: false },
      isInteractive: true,
      promptFn: (q) => defaultInteractivePrompt(q, { input: eofIn, output: eofOut }),
      runInteractiveFn: async () => { throw new Error('must not run on EOF'); },
      log: (m) => logs.push(m),
    });
    eofIn.end();
    const eofRes = await eofPromise;
    assert.equal(eofRes.prompted, true);
    assert.equal(eofRes.attempted, false);
    assert.equal(eofRes.status, 'missing');
    assert.ok(logs.includes(AI_CLI_NEED_PLAN_NOTE));
  });

  it('does NOT show install prompt when claude or codex is already installed', async () => {
    let prompted = false;
    const res = await ensureInteractiveAiAuth({
      hostInfo: { has_claude: true, claude_auth_issue: false, has_codex: false },
      isInteractive: true,
      promptFn: async () => { prompted = true; return '1'; },
    });
    assert.equal(prompted, false);
    assert.equal(res.status, 'ok');
    assert.equal(res.provider, 'claude');
  });

  it('R2: resolves Windows npm prefix -g / %APPDATA%\\npm and npm.cmd fallback, strips worker tokens case-insensitively, and marks cancelled login with unknown probe as ai_login', async () => {
    // 1. Case-insensitive stripping of worker tokens for interactive child env
    const sanitized = sanitizeInteractiveChildEnv({
      PATH: '/usr/bin',
      PANFLUENCE_WORKER_TOKEN: 'secret1',
      panfluence_worker_token: 'secret2',
      Panfluence_Token: 'secret3',
      OTHER_VAR: 'keep',
    });
    assert.equal(sanitized.OTHER_VAR, 'keep');
    assert.equal('PANFLUENCE_WORKER_TOKEN' in sanitized, false);
    assert.equal('panfluence_worker_token' in sanitized, false);
    assert.equal('Panfluence_Token' in sanitized, false);

    // 2. Windows: detectCommand returns null -> uses npm.cmd fallback & resolves %APPDATA%\npm\claude.cmd via npm prefix -g
    const winHost = { has_claude: false, has_codex: false };
    const winRan = [];
    const winRes = await ensureInteractiveAiAuth({
      hostInfo: winHost,
      platform: 'win32',
      isInteractive: true,
      env: { APPDATA: 'C:\\Users\\Partner\\AppData\\Roaming' },
      promptFn: async () => '1',
      detectCommandFn: async () => null,
      existsSyncFn: (p) => p === 'C:\\Users\\Partner\\AppData\\Roaming\\npm\\claude.cmd',
      runInteractiveFn: async (cmd, args) => {
        winRan.push([cmd, ...args]);
        return 0;
      },
      execFileFn: async (_cmd, args) => {
        const joined = args.join(' ');
        if (joined.includes('prefix')) return { stdout: 'C:\\Users\\Partner\\AppData\\Roaming\\npm\r\n', stderr: '' };
        if (joined.includes('--version')) return { stdout: '2.1.42\n', stderr: '' };
        if (joined.includes('status')) return { stdout: JSON.stringify({ loggedIn: true }), stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });
    assert.deepEqual(winRan, [
      ['npm.cmd', 'install', '-g', '@anthropic-ai/claude-code'],
      ['C:\\Users\\Partner\\AppData\\Roaming\\npm\\claude.cmd', 'auth', 'login'],
    ]);
    assert.equal(winRes.installed, true);
    assert.equal(winRes.loggedIn, true);
    assert.equal(winHost.has_claude, true);
    assert.equal(winHost.claude_path, 'C:\\Users\\Partner\\AppData\\Roaming\\npm\\claude.cmd');

    // 3. Custom POSIX npm prefix -g (~/.npm-global/bin/codex) + cancelled login (exit 1) with 'unknown' auth probe -> ai_login (never falsely ready!)
    const posixHost = { has_claude: false, has_codex: false };
    const posixLogs = [];
    const posixRes = await ensureInteractiveAiAuth({
      hostInfo: posixHost,
      platform: 'darwin',
      isInteractive: true,
      promptFn: async () => '2',
      detectCommandFn: async (cmd) => (cmd === 'npm' ? '/opt/homebrew/bin/npm' : null),
      existsSyncFn: (p) => p === '/Users/alice/.npm-global/bin/codex',
      runInteractiveFn: async (cmd, args) => (cmd.endsWith('npm') ? 0 : 1), // login cancelled by user!
      execFileFn: async (_cmd, args) => {
        if (args.includes('prefix')) return { stdout: '/Users/alice/.npm-global\n', stderr: '' };
        if (args.includes('--version')) return { stdout: 'codex-cli 0.34.0\n', stderr: '' };
        throw new Error('timeout'); // causes probeCodexAuthStatus to return status: 'unknown'
      },
      log: (m) => posixLogs.push(m),
    });
    assert.equal(posixRes.installed, true);
    assert.equal(posixRes.loggedIn, false);
    assert.equal(posixRes.status, 'ai_login');
    assert.equal(posixHost.has_codex, true);
    assert.equal(posixHost.codex_path, '/Users/alice/.npm-global/bin/codex');
    assert.equal(posixHost.codex_auth_status, 'ai_login');
    assert.equal(posixHost.codex_auth_issue, true);
    assert.ok(posixLogs.some((l) => l.includes('codex login')));
  });
});
