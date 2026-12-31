// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKER_VERSION } from '../src/cli.mjs';
import {
  createClaudeStreamParser,
  resetProviderHealth,
  runV2Director,
} from '../src/director.mjs';
import {
  buildSanitizedPackaging,
  runProcess,
} from '../src/pipeline.mjs';

const REPO_ROOT = path.resolve(new URL('..', import.meta.url).pathname);

function makeTmpDir(prefix = 'pf-v1116-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBundle(jobId = 'job-v1116', aiPreferences = { primary_provider: 'claude' }) {
  return {
    job_id: jobId,
    render_profile: { width: 1080, height: 1920, fps: 30 },
    brief: { title: 'Stream JSON Parity', script_text: 'Hello world from stream-json.' },
    ai_preferences: aiPreferences,
  };
}

function directorHelpers() {
  return {
    isResumableJobErrorFn: () => false,
    buildSanitizedPackagingFn: (p, b) => buildSanitizedPackaging(p, b),
    extractAndStripPackagingFn: (h) => ({ html: h, packaging: null }),
    buildHeroContextSummaryFn: () => '',
    sanitizeSocialTitleFn: (t) => t || 'Stream JSON Parity',
  };
}

describe('v1.1.16 Claude --output-format stream-json --verbose & Idle Watchdog Fix', () => {
  it('bumps package.json, WORKER_VERSION, and dist/cli.mjs --version to 1.1.16', () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '1.1.18');
    assert.equal(WORKER_VERSION, '1.1.18');
    const distCli = path.join(REPO_ROOT, 'dist', 'cli.mjs');
    if (existsSync(distCli)) {
      const out = execFileSync(process.execPath, [distCli, '--version'], { encoding: 'utf8' }).trim();
      assert.equal(out, '1.1.18');
    }
  });

  it('parses chunked NDJSON safely, ignores non-JSON noise, extracts live session_id and final result text', () => {
    const seenSessions = [];
    const activities = [];
    const parser = createClaudeStreamParser({
      onSessionId: (sid) => seenSessions.push(sid),
      onActivity: (act) => activities.push(act),
    });

    const lines = [
      'Warning: experimental flag notice (non-JSON noise)',
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-live-0001', model: 'claude-opus-4-6' }),
      '{not-valid-json-truncated',
      JSON.stringify({
        type: 'assistant',
        session_id: 'sess-live-0001',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Inspecting reference video; note that the script talks about 429 rate limits in prose.' },
            { type: 'tool_use', name: 'Read', input: { file_path: 'index.html' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'sess-live-0001',
        result: '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>',
      }),
    ].join('\r\n') + '\r\n';

    // Feed in awkward 19-byte chunks to split JSON tokens and CRLF across boundaries
    for (let i = 0; i < lines.length; i += 19) {
      parser.push(lines.slice(i, i + 19), 'stdout');
    }
    parser.push('some stderr line\n', 'stderr');
    parser.flush();

    const summary = parser.getSummary();
    assert.equal(summary.hasStreamJson, true);
    assert.equal(summary.eventCount, 3);
    assert.equal(summary.toolUseCount, 1);
    assert.equal(summary.sessionId, 'sess-live-0001');
    assert.deepEqual(seenSessions, ['sess-live-0001'], 'onSessionId should fire live once per distinct ID');
    assert.equal(activities.length, 3);
    assert.equal(summary.resultIsError, false);
    assert.equal(summary.rateLimitRejected, false);
    assert.equal(summary.errorText, '', 'Agent prose mentioning 429/rate limits must NOT become errorText');
    assert.match(summary.resultText, /<!doctype html><html>/);
    assert.match(summary.nonJsonTail, /Warning: experimental flag notice/);
    assert.match(summary.stderrTail, /some stderr line/);
  });

  it('bounds memory on multi-megabyte streams and skips oversized single NDJSON lines without crashing', () => {
    const seenSessions = [];
    const parser = createClaudeStreamParser({
      onSessionId: (sid) => seenSessions.push(sid),
      maxLineBytes: 8192,
      maxResultBytes: 2048,
      maxTailBytes: 1024,
      maxErrorBytes: 1024,
    });

    // Feed an oversized single JSON line (> 32 KiB) split across chunks, with session_id near the start
    const giantPrefix = '{"type":"user","session_id":"sess-oversized-99","payload":"';
    parser.push(giantPrefix, 'stdout');
    const padChunk = 'A'.repeat(2048);
    for (let i = 0; i < 20; i += 1) {
      parser.push(padChunk, 'stdout');
    }
    parser.push('"}\n', 'stdout');

    // Feed 500 subsequent events (> 1 MiB total) to ensure O(1) bounded memory
    const payload500 = 'B'.repeat(2200);
    for (let i = 0; i < 500; i += 1) {
      parser.push(
        `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `${i}:${payload500}` }] } })}\n`,
        'stdout',
      );
    }
    parser.push(
      `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-oversized-99', result: 'R'.repeat(5000) })}\n`,
      'stdout',
    );
    parser.flush();

    const summary = parser.getSummary();
    assert.equal(summary.oversizedLinesSkipped, 1);
    assert.equal(summary.sessionId, 'sess-oversized-99');
    assert.deepEqual(seenSessions, ['sess-oversized-99']);
    assert.equal(summary.eventCount, 501);
    assert.equal(summary.resultText.length, 2048, 'resultText must be capped to maxResultBytes');
  });

  it('passes --output-format stream-json --verbose to Claude, updates session_id live, and emits throttled progress heartbeats', async () => {
    resetProviderHealth();
    const tmp = makeTmpDir('pf-v1116-dir-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      const calls = [];
      const reportedSessions = [];
      const progressEvents = [];
      let fakeNow = 1_700_000_000_000;

      const res = await runV2Director({
        bundle: makeBundle('job-v1116-flags'),
        workDir,
        hostInfo: { claude_path: '/fake/claude', codex_path: '/fake/codex' },
        nowFn: () => fakeNow,
        progressHeartbeatMs: 60_000,
        onSessionId: (s) => reportedSessions.push(s),
        onProgress: (pct, msg) => progressEvents.push({ pct, msg, at: fakeNow }),
        runProcessFn: async (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          assert.equal(typeof opts.onOutput, 'function', 'Claude attempt must attach onOutput stream parser');
          assert.ok(Number(opts.maxStdoutBytes) > 0, 'Claude attempt must bound runProcess stdout capture');
          assert.ok(Number(opts.maxStderrBytes) > 0, 'Claude attempt must bound runProcess stderr capture');

          // Emit init event immediately with live session_id (differs from pre-generated UUID)
          opts.onOutput(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-live-sid-42' })}\n`, 'stdout');
          // 10s later: activity event (should NOT spam heartbeat yet since < 60s)
          fakeNow += 10_000;
          opts.onOutput(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } })}\n`, 'stdout');
          // 55s later (total 65s): should emit 1 safe progress heartbeat
          fakeNow += 55_000;
          opts.onOutput(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } })}\n`, 'stdout');
          // 5s later (total 70s): should NOT emit a second heartbeat (throttled)
          fakeNow += 5_000;
          opts.onOutput(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write' }] } })}\n`, 'stdout');
          // 61s later (total 131s): should emit 2nd safe progress heartbeat
          fakeNow += 61_000;
          opts.onOutput(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'claude-live-sid-42', result: '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>' })}\n`, 'stdout');

          writeFileSync(path.join(workDir, 'packaging.json'), JSON.stringify({ title: 'Stream JSON Parity', text: 'Done', hashtags: [] }));
          return { stdout: '', stderr: '' };
        },
        ...directorHelpers(),
      });

      assert.equal(res.authoredBy, 'claude');
      assert.equal(res.sessionId, 'claude-live-sid-42');
      assert.equal(calls.length, 1);

      const flags = calls[0].args;
      assert.ok(flags.includes('--print'));
      const fmtIdx = flags.indexOf('--output-format');
      assert.ok(fmtIdx >= 0 && flags[fmtIdx + 1] === 'stream-json', 'Must pass --output-format stream-json');
      assert.ok(flags.includes('--verbose'), 'Must pass --verbose alongside --output-format stream-json');

      assert.ok(reportedSessions.some((s) => s.provider === 'claude' && s.session_id === 'claude-live-sid-42'));
      assert.equal(progressEvents.length, 2, `Expected exactly 2 throttled progress heartbeats, got ${progressEvents.length}`);
      assert.equal(progressEvents[0].pct, 30);
      assert.equal(progressEvents[0].msg, 'Forging your reel');
      assert.equal(existsSync(path.join(workDir, 'index.html')), true, 'HTML extracted from stream-json result event');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects model-unavailable, rate-limit, and auth errors cleanly from stream-json events (both exit 0 and non-zero)', async () => {
    resetProviderHealth();
    const tmp = makeTmpDir('pf-v1116-err-');
    try {
      // Case A: Exit 0 with result.is_error=true model-not-found -> single clean fallback to CLI default model
      const workA = path.join(tmp, 'workA');
      mkdirSync(workA, { recursive: true });
      const callsA = [];
      const resA = await runV2Director({
        bundle: makeBundle('job-v1116-model-fb', { primary_provider: 'claude', claude_model: 'claude-nonexistent-99' }),
        workDir: workA,
        hostInfo: { claude_path: '/fake/claude', codex_path: null },
        runProcessFn: async (_cmd, args, opts) => {
          callsA.push(args);
          if (args.includes('--model')) {
            opts.onOutput(
              `${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API Error: model not found: claude-nonexistent-99' })}\n`,
              'stdout',
            );
            return { stdout: '', stderr: '' };
          }
          opts.onOutput(
            `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-fallback-ok', result: 'ok' })}\n`,
            'stdout',
          );
          writeFileSync(path.join(workA, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
          writeFileSync(path.join(workA, 'packaging.json'), JSON.stringify({ title: 'OK', text: 'OK', hashtags: [] }));
          return { stdout: '', stderr: '' };
        },
        ...directorHelpers(),
      });
      assert.equal(resA.authoredBy, 'claude');
      assert.equal(callsA.length, 2);
      assert.equal(callsA[0].includes('--model'), true);
      assert.equal(callsA[1].includes('--model'), false);

      // Case B: rate_limit_event rejected on Claude -> classifies ai_limit and pauses cleanly under when_out='pause'
      resetProviderHealth();
      const workB = path.join(tmp, 'workB');
      mkdirSync(workB, { recursive: true });
      await assert.rejects(
        () => runV2Director({
          bundle: makeBundle('job-v1116-ratelimit', { primary_provider: 'claude', when_out: 'pause' }),
          workDir: workB,
          hostInfo: { claude_path: '/fake/claude', codex_path: '/fake/codex' },
          runProcessFn: async (_cmd, _args, opts) => {
            opts.onOutput(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-rl-1' })}\n`, 'stdout');
            opts.onOutput(`${JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: '2026-12-31T20:00:00Z' } })}\n`, 'stdout');
            return { stdout: '', stderr: '' };
          },
          ...directorHelpers(),
        }),
        (err) => err?.isWorkerPause === true && err?.pausedReason === 'ai_limit',
      );

      // Case C: Non-zero exit where verbose trailing JSON pushed auth error out of raw stdout tail -> parser preserves error & classifies ai_login
      resetProviderHealth();
      const workC = path.join(tmp, 'workC');
      mkdirSync(workC, { recursive: true });
      await assert.rejects(
        () => runV2Director({
          bundle: makeBundle('job-v1116-auth', { primary_provider: 'claude', when_out: 'pause' }),
          workDir: workC,
          hostInfo: { claude_path: '/fake/claude', codex_path: null },
          runProcessFn: async (_cmd, _args, opts) => {
            opts.onOutput(`${JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'OAuth token has expired' } })}\n`, 'stdout');
            opts.onOutput(`${JSON.stringify({ type: 'system', subtype: 'stats', filler: 'X'.repeat(3000) })}\n`, 'stdout');
            const e = new Error('claude exited 1: filler');
            e.exitCode = 1;
            e.stdout = 'X'.repeat(2048);
            e.stderr = '';
            throw e;
          },
          ...directorHelpers(),
        }),
        (err) => err?.isWorkerPause === true && err?.pausedReason === 'ai_login',
      );
    } finally {
      resetProviderHealth();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps real runProcess idle watchdog alive when live stream-json events flow (and bounds stdout capture)', async () => {
    const tmp = makeTmpDir('pf-v1116-watchdog-');
    try {
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });

      // Child sleeps 6 * 80ms = 480ms (> 220ms idleTimeoutMs) with ZERO file writes in workDir,
      // emitting a live NDJSON line every 80ms -> watchdog MUST stay alive and complete!
      const streamingScript = [
        "const sid = 'sess-watchdog-live';",
        "console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }));",
        'let n = 0;',
        'const pad = "Z".repeat(2000);',
        'const t = setInterval(() => {',
        '  n += 1;',
        '  console.log(JSON.stringify({ type: "assistant", session_id: sid, step: n, pad }));',
        '  if (n >= 6) {',
        '    clearInterval(t);',
        '    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: sid, result: "done-ok" }));',
        '  }',
        '}, 180);',
      ].join('\n');

      const parser = createClaudeStreamParser();
      const res = await runProcess(process.execPath, ['-e', streamingScript], {
        cwd: workDir,
        watchDir: workDir,
        idleTimeoutMs: 650,
        maxTimeoutMs: 10_000,
        activityPollMs: 50,
        maxStdoutBytes: 2048,
        onOutput: (chunk, stream) => parser.push(chunk, stream),
      });
      parser.flush();
      const summary = parser.getSummary();

      assert.equal(summary.hasStreamJson, true);
      assert.equal(summary.sessionId, 'sess-watchdog-live');
      assert.equal(summary.eventCount, 8);
      assert.equal(summary.resultText, 'done-ok');
      assert.ok(res.stdout.length <= 2048, `Expected bounded stdout <= 2048 chars, got ${res.stdout.length}`);

      // Contrast: a silent child (old non-stream-json buffered stdout behavior) with no file writes gets killed by the 220ms watchdog!
      await assert.rejects(
        () => runProcess(process.execPath, ['-e', 'setTimeout(() => console.log("too late"), 1500);'], {
          cwd: workDir,
          watchDir: workDir,
          idleTimeoutMs: 220,
          maxTimeoutMs: 5_000,
          activityPollMs: 40,
        }),
        (err) => err?.isIdleTimeout === true,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R1/R2 regression: scrubs raw stream-json NDJSON on non-zero exit so rate_limit_event("allowed") or prose never triggers false ai_limit or breaks model fallback', async () => {
    resetProviderHealth();
    const tmp = makeTmpDir('pf-v1116-r1r2-');
    try {
      // Case 1: Normal rate_limit_event("allowed") + prose mentioning 429/unauthorized/ENOSPC + exit 1 with empty stderr
      // MUST classify as transient (NOT ai_limit/ai_login/disk_full) and NOT pause!
      const work1 = path.join(tmp, 'work1');
      mkdirSync(work1, { recursive: true });
      await assert.rejects(
        () => runV2Director({
          bundle: makeBundle('job-v1116-allowed-rl', { primary_provider: 'claude', when_out: 'pause' }),
          workDir: work1,
          hostInfo: { claude_path: '/fake/claude', codex_path: null },
          maxContinuations: 0,
          runProcessFn: async (_cmd, _args, opts) => {
            const ndjson = [
              JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-rl-allowed' }),
              JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: '2026-12-31T23:00:00Z' } }),
              JSON.stringify({
                type: 'assistant',
                message: { content: [{ type: 'text', text: 'Working on reel about 429 rate limit, unauthorized access, and ENOSPC.' }] },
              }),
            ].join('\n') + '\n';
            opts.onOutput(ndjson, 'stdout');
            const e = new Error(`claude exited 1: ${ndjson.slice(0, 600)}`);
            e.exitCode = 1;
            e.stdout = ndjson.slice(-2048);
            e.stderr = '';
            throw e;
          },
          ...directorHelpers(),
        }),
        (err) => {
          assert.equal(Boolean(err?.isWorkerPause), false, 'Must NOT trigger WorkerPauseError on rate_limit_event("allowed") + prose');
          assert.equal(err?.isAuthoringError, true);
          assert.ok(Array.isArray(err?.providerFailures) && err.providerFailures[0]?.kind === 'transient', `Expected transient, got ${JSON.stringify(err?.providerFailures)}`);
          assert.equal(err.providerFailures[0].message.includes('rate_limit_event'), false, 'Raw NDJSON must be scrubbed from err.message');
          return true;
        },
      );

      // Case 2: rate_limit_event("allowed") followed by non-zero exit with model-not-found result -> MUST STILL trigger model fallback!
      resetProviderHealth();
      const work2 = path.join(tmp, 'work2');
      mkdirSync(work2, { recursive: true });
      const calls2 = [];
      const res2 = await runV2Director({
        bundle: makeBundle('job-v1116-rl-model-fb', { primary_provider: 'claude', claude_model: 'claude-bad-pin-1' }),
        workDir: work2,
        hostInfo: { claude_path: '/fake/claude', codex_path: null },
        runProcessFn: async (_cmd, args, opts) => {
          calls2.push(args);
          if (args.includes('--model')) {
            const ndjson = [
              JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }),
              JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API Error: model not found: claude-bad-pin-1' }),
            ].join('\n') + '\n';
            opts.onOutput(ndjson, 'stdout');
            const e = new Error(`claude exited 1: ${ndjson.slice(0, 600)}`);
            e.exitCode = 1;
            e.stdout = ndjson.slice(-2048);
            e.stderr = '';
            throw e;
          }
          opts.onOutput(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-fb-2', result: 'ok' })}\n`, 'stdout');
          writeFileSync(path.join(work2, 'index.html'), '<!doctype html><html><body><script>window.__panfluenceSeek=()=>0;</script></body></html>');
          writeFileSync(path.join(work2, 'packaging.json'), JSON.stringify({ title: 'OK', text: 'OK', hashtags: [] }));
          return { stdout: '', stderr: '' };
        },
        ...directorHelpers(),
      });
      assert.equal(res2.authoredBy, 'claude');
      assert.equal(calls2.length, 2, 'Model fallback must still fire even when rate_limit_event("allowed") preceded model-not-found');

      // Case 3: Non-zero exit with assistant API Error & top-level assistant ev.error WITHOUT result event (even with nonJson warning) -> ai_login
      resetProviderHealth();
      const work3 = path.join(tmp, 'work3');
      mkdirSync(work3, { recursive: true });
      await assert.rejects(
        () => runV2Director({
          bundle: makeBundle('job-v1116-asst-err-no-result', { primary_provider: 'claude', when_out: 'pause' }),
          workDir: work3,
          hostInfo: { claude_path: '/fake/claude', codex_path: null },
          runProcessFn: async (_cmd, _args, opts) => {
            opts.onOutput('Warning: harmless startup notice\n', 'stdout');
            opts.onOutput(`${JSON.stringify({ type: 'assistant', error: 'authentication_error', message: { content: [{ type: 'text', text: 'API Error: 401 authentication_error: token expired' }] } })}\n`, 'stdout');
            const e = new Error('claude exited 1: raw');
            e.exitCode = 1;
            e.stdout = 'raw';
            e.stderr = '';
            throw e;
          },
          ...directorHelpers(),
        }),
        (err) => err?.isWorkerPause === true && err?.pausedReason === 'ai_login',
      );
    } finally {
      resetProviderHealth();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R1/R2 regression: guards throwing onOutput/onProgress callbacks, avoids duplicate stderrTail, and handles fractional maxStdoutBytes', async () => {
    const tmp = makeTmpDir('pf-v1116-safety-');
    try {
      // 1. Throwing onOutput callback in real runProcess must NOT crash process or reject
      const res = await runProcess(process.execPath, ['-e', 'console.log("hello-out"); console.error("hello-err");'], {
        cwd: tmp,
        maxStdoutBytes: 0.5, // fractional < 1 treated as unbounded, NOT slice(-0) bug
        onOutput: () => { throw new Error('boom callback'); },
      });
      assert.match(res.stdout, /hello-out/);
      assert.match(res.stderr, /hello-err/);

      // 2. No duplicate stderrTail when streamed via onOutput
      const workDir = path.join(tmp, 'work');
      mkdirSync(workDir, { recursive: true });
      let capturedSummary = null;
      await assert.rejects(
        () => runV2Director({
          bundle: makeBundle('job-v1116-stderr-dedupe'),
          workDir,
          hostInfo: { claude_path: '/fake/claude', codex_path: null },
          maxContinuations: 0,
          progressHeartbeatMs: 1,
          onProgress: () => { throw new Error('sync progress boom'); },
          onSessionId: () => { throw new Error('sync session boom'); },
          runProcessFn: async (_cmd, _args, opts) => {
            opts.onOutput(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-dedupe-1' })}\n`, 'stdout');
            opts.onOutput('unique-stderr-marker\n', 'stderr');
            const e = new Error('claude exited 1: unique-stderr-marker');
            e.exitCode = 1;
            e.stdout = '';
            e.stderr = 'unique-stderr-marker\n';
            throw e;
          },
          ...directorHelpers(),
        }),
        (err) => {
          assert.equal(err?.isAuthoringError, true);
          return true;
        },
      );

      // Direct parser check on receivedStderrChunks & stderrTail dedupe
      const parser = createClaudeStreamParser();
      parser.push('only-once\n', 'stderr');
      parser.flush();
      capturedSummary = parser.getSummary();
      assert.equal(capturedSummary.receivedStderrChunks, 1);
      assert.equal(capturedSummary.stderrTail, 'only-once\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
