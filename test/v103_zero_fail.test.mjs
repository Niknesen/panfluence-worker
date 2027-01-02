import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { WORKER_VERSION } from "../src/cli.mjs";
import { WorkerApiError } from "../src/client.mjs";
import {
  classifyProviderFailure,
  DIRECTOR_IDLE_TIMEOUT_MS,
  DIRECTOR_MAX_TIMEOUT_MS,
  getDegradedProvider,
  MAX_DIRECTOR_CONTINUATIONS,
  PAUSED_MESSAGES,
  PROVIDER_DEGRADED_TTL_MS,
  resetProviderHealth,
  runV2Director,
  WorkerPauseError,
} from "../src/director.mjs";
import {
  buildHeroContextSummary,
  buildSanitizedPackaging,
  classifyWorkerError,
  DEFAULT_PAUSE_DELAYS_MS,
  executeJob,
  extractAndStripPackaging,
  isResumableJobError,
  runProcess,
  sanitizeSocialTitle,
} from "../src/pipeline.mjs";
import { WorkerRunner } from "../src/runner.mjs";

const VALID_HTML = `<!doctype html><html><body><script>window.__panfluenceSeek=function(){};</script></body></html>`;

function mkBundle(jobId = "job_f592_test") {
  return {
    bundle_version: 2,
    job_id: jobId,
    render_profile: { width: 1080, height: 1920, fps: 30 },
    brief: { title: "Zero Fail Launch", script_text: "Made with Panfluence." },
    assets: [],
    template_assets: [],
    audio_assets: [],
  };
}

function directorHelpers() {
  return {
    isResumableJobErrorFn: isResumableJobError,
    buildSanitizedPackagingFn: buildSanitizedPackaging,
    extractAndStripPackagingFn: extractAndStripPackaging,
    buildHeroContextSummaryFn: buildHeroContextSummary,
    sanitizeSocialTitleFn: sanitizeSocialTitle,
  };
}

function mkMockClient(bundle, { onProgress, onFail } = {}) {
  return {
    getBundle: async () => bundle,
    downloadFile: async () => 0,
    reportProgress: async (jobId, payload) => {
      onProgress?.(jobId, payload);
      return { ok: true };
    },
    getUploadUrls: async () => ({
      uploads: {
        "reel.mp4": { url: "https://upload.example/reel.mp4", content_type: "video/mp4", headers: {} },
        "poster.jpg": { url: "https://upload.example/poster.jpg", content_type: "image/jpeg", headers: {} },
        "packaging.json": { url: "https://upload.example/packaging.json", content_type: "application/json", headers: {} },
      },
    }),
    uploadFile: async () => {},
    completeJob: async () => ({ status: "needs_review" }),
    failJob: async (jobId, payload) => {
      onFail?.(jobId, payload);
      return { ok: true, status: "failed", requeued: false };
    },
  };
}

describe("F592 v1.0.3: Zero-Fail Self-Healing Local Worker", () => {
  it("exports v1.0.3 constants (8m idle watchdog, 45m outer ceiling, 3 continuations, 10m provider cooldown, 60/120/300s pause backoff)", () => {
    assert.equal(WORKER_VERSION, '1.1.21');
    assert.equal(DIRECTOR_IDLE_TIMEOUT_MS, 8 * 60_000);
    assert.equal(DIRECTOR_MAX_TIMEOUT_MS, 45 * 60_000);
    assert.equal(MAX_DIRECTOR_CONTINUATIONS, 3);
    assert.equal(PROVIDER_DEGRADED_TTL_MS, 10 * 60_000);
    assert.deepEqual([...DEFAULT_PAUSE_DELAYS_MS], [60_000, 120_000, 300_000]);
  });

  it("classifies ai_login, ai_limit, disk_full, and transient errors accurately", () => {
    assert.equal(classifyProviderFailure(new Error("Failed to authenticate. Please run claude auth login")), "ai_login");
    assert.equal(classifyProviderFailure(new Error("You are not logged in; unauthorized invalid_grant")), "ai_login");
    assert.equal(classifyProviderFailure(new Error("OAuth login reached its time limit")), "ai_login");
    assert.equal(classifyProviderFailure(new Error("HTTP 429 Too Many Requests: 5-hour usage limit reached, try again later")), "ai_limit");
    assert.equal(classifyProviderFailure(new Error("Quota exceeded — credits exhausted")), "ai_limit");
    const enospc = Object.assign(new Error("write failed"), { code: "ENOSPC" });
    assert.equal(classifyProviderFailure(enospc), "disk_full");
    assert.equal(classifyProviderFailure(new Error("No space left on device")), "disk_full");
    assert.equal(classifyProviderFailure(new Error("Chromium Target closed unexpectedly")), "transient");
    assert.equal(classifyWorkerError(new Error("ffmpeg exited 1: broken pipe")).kind, "transient");
  });

  it("Claude auth expired + Codex healthy -> switches immediately to Codex, succeeds, and remembers Claude degraded for 10 min", async () => {
    resetProviderHealth();
    const tmp1 = mkdtempSync(path.join(os.tmpdir(), "pf-f592-failover1-"));
    const tmp2 = mkdtempSync(path.join(os.tmpdir(), "pf-f592-failover2-"));
    try {
      let fakeNow = 1_700_000_000_000;
      const run1Calls = [];
      const res1 = await runV2Director({
        bundle: mkBundle("job_f592_fo1"),
        workDir: tmp1,
        hostInfo: { claude_path: "/bin/claude", codex_path: "/bin/codex" },
        nowFn: () => fakeNow,
        runProcessFn: async (cmd) => {
          const bin = path.basename(cmd);
          run1Calls.push(bin);
          if (bin === "claude") {
            throw new Error("claude exited 1: Failed to authenticate. Run `claude auth login`");
          }
          writeFileSync(path.join(tmp1, "index.html"), VALID_HTML, "utf8");
          return { stdout: "", stderr: "" };
        },
        ...directorHelpers(),
      });
      assert.equal(res1.authoredBy, "codex");
      assert.deepEqual(run1Calls, ["claude", "codex"]);
      assert.equal(getDegradedProvider("claude", fakeNow)?.reason, "ai_login");

      // 2 minutes later: subsequent run MUST start directly on Codex without touching degraded Claude
      fakeNow += 2 * 60_000;
      const run2Calls = [];
      const res2 = await runV2Director({
        bundle: mkBundle("job_f592_fo2"),
        workDir: tmp2,
        hostInfo: { claude_path: "/bin/claude", codex_path: "/bin/codex" },
        nowFn: () => fakeNow,
        runProcessFn: async (cmd) => {
          const bin = path.basename(cmd);
          run2Calls.push(bin);
          writeFileSync(path.join(tmp2, "index.html"), VALID_HTML, "utf8");
          return { stdout: "", stderr: "" };
        },
        ...directorHelpers(),
      });
      assert.equal(res2.authoredBy, "codex");
      assert.deepEqual(run2Calls, ["codex"], "degraded Claude must be skipped for 10 min while Codex is healthy");

      // After 10 min TTL expires, Claude is eligible again
      fakeNow += PROVIDER_DEGRADED_TTL_MS + 1000;
      assert.equal(getDegradedProvider("claude", fakeNow), null);
    } finally {
      resetProviderHealth();
      rmSync(tmp1, { recursive: true, force: true });
      rmSync(tmp2, { recursive: true, force: true });
    }
  });

  it("both Claude & Codex auth expired -> pauses with paused_reason=ai_login, NEVER calls /fail, probes 60->120->300s, and auto-resumes from checkpoint", async () => {
    resetProviderHealth();
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pf-f592-both-expired-"));
    try {
      const progressEvents = [];
      const failCalls = [];
      const sleepWaits = [];
      const logs = [];
      let voiceCalls = 0;
      let authorAttempts = 0;

      const bundle = mkBundle("job_f592_both_expired");
      const client = mkMockClient(bundle, {
        onProgress: (_id, p) => progressEvents.push(p),
        onFail: (_id, p) => failCalls.push(p),
      });

      const done = await executeJob({
        client,
        claim: { job_id: bundle.job_id, lease_token: "lt_pause_1" },
        runtime: { jobsDir: tmp },
        hostInfo: { claude_path: "/bin/claude", codex_path: "/bin/codex" },
        pauseDelaysMs: [60_000, 120_000, 300_000],
        sleepFn: async (ms) => {
          sleepWaits.push(ms);
        },
        log: (m) => logs.push(m),
        voiceFn: async ({ workDir }) => {
          voiceCalls += 1;
          const audioPath = path.join(workDir, "voice.wav");
          writeFileSync(audioPath, Buffer.from("RIFF0000WAVE"));
          return { audioPath, engine: "test", voiceId: "af_heart", durationS: 5, language: "en" };
        },
        authorFn: async ({ workDir, bundle: b, hostInfo }) => {
          authorAttempts += 1;
          if (authorAttempts <= 3) {
            return await runV2Director({
              bundle: b,
              workDir,
              hostInfo,
              runProcessFn: async (cmd) => {
                throw new Error(`${path.basename(cmd)} exited 1: Traceback (most recent call last): Failed to authenticate, run auth login`);
              },
              ...directorHelpers(),
            });
          }
          const htmlPath = path.join(workDir, "index.html");
          const pkgPath = path.join(workDir, "packaging.json");
          const mixPath = path.join(workDir, "mix_manifest.json");
          writeFileSync(htmlPath, VALID_HTML, "utf8");
          writeFileSync(pkgPath, JSON.stringify({ version: 1, title: "Ready", text: "Made with Panfluence.", hashtags: [] }));
          writeFileSync(mixPath, JSON.stringify({ version: 1, music: null, sfx: [] }));
          return { htmlPath, pkgPath, mixPath, mixManifest: { version: 1, music: null, sfx: [] }, authoredBy: "claude", sessionId: "s_ok" };
        },
        renderFn: async ({ outDir }) => {
          const reelPath = path.join(outDir, "reel.mp4");
          const posterPath = path.join(outDir, "poster.jpg");
          writeFileSync(reelPath, Buffer.from("mp4bytes"));
          writeFileSync(posterPath, Buffer.from("jpgbytes"));
          return { reelPath, posterPath, fps: 30, width: 1080, height: 1920, durationS: 5, totalFrames: 150 };
        },
      });

      assert.equal(done.status, "needs_review");
      assert.equal(failCalls.length, 0, "MUST NEVER call /fail when AI login expired");
      assert.equal(voiceCalls, 1, "Voice stage MUST NOT re-run after pause/resume (checkpoint preserved)");
      assert.deepEqual(sleepWaits, [60_000, 120_000, 300_000], "Probe backoff must follow 60s -> 120s -> 300s");

      const pausedEvents = progressEvents.filter((e) => e.pausedReason === "ai_login");
      assert.equal(pausedEvents.length, 3);
      for (const ev of pausedEvents) {
        assert.equal(ev.stage, "paused");
        assert.equal(ev.message, PAUSED_MESSAGES.ai_login);
        assert.doesNotMatch(ev.message, /Traceback|exited 1|auth login/i, "Zero raw CLI tracebacks in user-facing progress");
      }
      assert.ok(logs.some((l) => /Traceback|Failed to authenticate/i.test(l)), "Detailed diagnostic kept strictly in worker log");
    } finally {
      resetProviderHealth();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("all providers rate-limited -> pauses with paused_reason=ai_limit (NEVER /fail); ENOSPC -> pauses with disk_full (NEVER /fail)", async () => {
    resetProviderHealth();
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pf-f592-limit-disk-"));
    try {
      const limitProgress = [];
      const limitFails = [];
      let limitTry = 0;
      const b1 = mkBundle("job_f592_limit");
      const r1 = await executeJob({
        client: mkMockClient(b1, { onProgress: (_id, p) => limitProgress.push(p), onFail: (_id, p) => limitFails.push(p) }),
        claim: { job_id: b1.job_id, lease_token: "lt_lim" },
        runtime: { jobsDir: tmp },
        hostInfo: { claude_path: "/bin/claude", codex_path: "/bin/codex" },
        pauseDelaysMs: [10],
        sleepFn: async () => {},
        voiceFn: async () => ({ audioPath: null, engine: "none", voiceId: "" }),
        authorFn: async ({ workDir, bundle, hostInfo }) => {
          limitTry += 1;
          if (limitTry === 1) {
            return await runV2Director({
              bundle,
              workDir,
              hostInfo,
              runProcessFn: async () => {
                throw new Error("429 Too Many Requests: 5-hour usage limit reached");
              },
              ...directorHelpers(),
            });
          }
          const htmlPath = path.join(workDir, "index.html");
          const pkgPath = path.join(workDir, "packaging.json");
          writeFileSync(htmlPath, VALID_HTML, "utf8");
          writeFileSync(pkgPath, JSON.stringify({ version: 1, title: "OK", text: "Made with Panfluence.", hashtags: [] }));
          return { htmlPath, pkgPath, mixPath: null, mixManifest: null, authoredBy: "codex", sessionId: null };
        },
        renderFn: async ({ outDir }) => {
          const reelPath = path.join(outDir, "reel.mp4");
          writeFileSync(reelPath, Buffer.from("mp4"));
          return { reelPath, posterPath: null, fps: 30, width: 1080, height: 1920, durationS: 4, totalFrames: 120 };
        },
      });
      assert.equal(r1.status, "needs_review");
      assert.equal(limitFails.length, 0);
      assert.ok(limitProgress.some((e) => e.pausedReason === "ai_limit" && e.message === PAUSED_MESSAGES.ai_limit));

      const diskProgress = [];
      const diskFails = [];
      let renderTry = 0;
      const b2 = mkBundle("job_f592_disk");
      const r2 = await executeJob({
        client: mkMockClient(b2, { onProgress: (_id, p) => diskProgress.push(p), onFail: (_id, p) => diskFails.push(p) }),
        claim: { job_id: b2.job_id, lease_token: "lt_disk" },
        runtime: { jobsDir: tmp },
        hostInfo: {},
        dryRun: true,
        pauseDelaysMs: [10],
        sleepFn: async () => {},
        voiceFn: async () => ({ audioPath: null, engine: "none", voiceId: "" }),
        renderFn: async ({ outDir }) => {
          renderTry += 1;
          if (renderTry === 1) {
            const err = new Error("ENOSPC: no space left on device, write");
            err.code = "ENOSPC";
            throw err;
          }
          const reelPath = path.join(outDir, "reel.mp4");
          writeFileSync(reelPath, Buffer.from("mp4"));
          return { reelPath, posterPath: null, fps: 30, width: 1080, height: 1920, durationS: 4, totalFrames: 120 };
        },
      });
      assert.equal(r2.status, "needs_review");
      assert.equal(diskFails.length, 0);
      assert.ok(diskProgress.some((e) => e.pausedReason === "disk_full" && e.message === PAUSED_MESSAGES.disk_full));
    } finally {
      resetProviderHealth();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("activity/idle watchdog keeps actively outputting OR file-editing process alive PAST idleTimeoutMs, and kills truly silent stalled process", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pf-f592-watchdog-"));
    try {
      const activeScript = `
        let count = 0;
        const iv = setInterval(() => {
          count += 1;
          process.stdout.write("tick-" + count + "\\n");
          if (count >= 7) { clearInterval(iv); process.exit(0); }
        }, 90);
      `;
      const out1 = await runProcess(process.execPath, ["-e", activeScript], {
        cwd: tmp,
        watchDir: tmp,
        idleTimeoutMs: 260,
        maxTimeoutMs: 4000,
        activityPollMs: 50,
      });
      assert.ok(out1.stdout.includes("tick-7"), "Active output must continuously reset idle watchdog");

      const fileEditScript = `
        const fs = require("node:fs");
        let n = 0;
        const iv = setInterval(() => {
          n += 1;
          fs.writeFileSync("scene_" + n + ".txt", "frame-" + n);
          if (n >= 6) { clearInterval(iv); process.exit(0); }
        }, 95);
      `;
      const out2 = await runProcess(process.execPath, ["-e", fileEditScript], {
        cwd: tmp,
        watchDir: tmp,
        idleTimeoutMs: 280,
        maxTimeoutMs: 4000,
        activityPollMs: 50,
      });
      assert.equal(out2.stdout, "");
      assert.ok(existsSync(path.join(tmp, "scene_6.txt")), "Active workDir file mtime updates must reset idle watchdog");

      const t0 = Date.now();
      await assert.rejects(
        () => runProcess(process.execPath, ["-e", "setTimeout(() => {}, 10000);"], {
          cwd: tmp,
          watchDir: tmp,
          idleTimeoutMs: 220,
          maxTimeoutMs: 5000,
          activityPollMs: 50,
        }),
        (err) => {
          assert.equal(err.isProcessTimeout, true);
          assert.equal(err.isIdleTimeout, true);
          return true;
        },
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1500, `Expected stalled process killed near 220ms idle, took ${elapsed}ms`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("seamless auto-continue resumes exact same Claude/Codex session up to 3 passes until valid index.html is written", async () => {
    resetProviderHealth();
    const tmpClaude = mkdtempSync(path.join(os.tmpdir(), "pf-f592-cont-claude-"));
    const tmpCodex = mkdtempSync(path.join(os.tmpdir(), "pf-f592-cont-codex-"));
    try {
      const claudeCalls = [];
      let claudeStep = 0;
      const cRes = await runV2Director({
        bundle: mkBundle("job_f592_cont_c"),
        workDir: tmpClaude,
        hostInfo: { claude_path: "/bin/claude", codex_path: null },
        runProcessFn: async (_cmd, args) => {
          claudeStep += 1;
          claudeCalls.push([...args]);
          if (claudeStep === 1) {
            writeFileSync(path.join(tmpClaude, "draft_notes.txt"), "scene plan", "utf8");
            return { stdout: "Working on scenes...", stderr: "" };
          }
          if (claudeStep === 2) {
            writeFileSync(path.join(tmpClaude, "index.html"), "<!doctype html><html><body>partial", "utf8");
            return { stdout: "Almost done...", stderr: "" };
          }
          assert.ok(existsSync(path.join(tmpClaude, "draft_notes.txt")), "Partial work must NOT be deleted between continuations");
          writeFileSync(path.join(tmpClaude, "index.html"), VALID_HTML, "utf8");
          writeFileSync(path.join(tmpClaude, "packaging.json"), JSON.stringify({ title: "Continued Reel" }), "utf8");
          return { stdout: "Done!", stderr: "" };
        },
        ...directorHelpers(),
      });
      assert.equal(cRes.authoredBy, "claude");
      assert.equal(claudeCalls.length, 3, "Initial + 2 auto-continue passes");
      const sidIdx = claudeCalls[0].indexOf("--session-id");
      assert.ok(sidIdx >= 0);
      const origSid = claudeCalls[0][sidIdx + 1];
      assert.equal(claudeCalls[1].includes("--resume"), true);
      assert.equal(claudeCalls[1][claudeCalls[1].indexOf("--resume") + 1], origSid);
      assert.equal(claudeCalls[2][claudeCalls[2].indexOf("--resume") + 1], origSid);

      const codexCalls = [];
      let codexStep = 0;
      const xRes = await runV2Director({
        bundle: mkBundle("job_f592_cont_x"),
        workDir: tmpCodex,
        hostInfo: { claude_path: null, codex_path: "/bin/codex" },
        runProcessFn: async (_cmd, args, opts) => {
          codexStep += 1;
          codexCalls.push([...args]);
          if (codexStep === 1) {
            opts.onOutput?.("session id: codex_sess_abc12345\n", "stderr");
            return { stdout: "step 1 done", stderr: "session id: codex_sess_abc12345\n" };
          }
          writeFileSync(path.join(tmpCodex, "index.html"), VALID_HTML, "utf8");
          writeFileSync(path.join(tmpCodex, "packaging.json"), JSON.stringify({ title: "Continued Codex" }), "utf8");
          return { stdout: "finalized", stderr: "" };
        },
        ...directorHelpers(),
      });
      assert.equal(xRes.authoredBy, "codex");
      assert.equal(codexCalls.length, 2);
      assert.equal(codexCalls[1][0], "exec");
      assert.equal(codexCalls[1][1], "resume");
      assert.ok(codexCalls[1].includes("codex_sess_abc12345"));
    } finally {
      resetProviderHealth();
      rmSync(tmpClaude, { recursive: true, force: true });
      rmSync(tmpCodex, { recursive: true, force: true });
    }
  });

  it("transient Chromium/ffmpeg/upload error retries with backoff from saved checkpoint (never repeats voice/author, never calls /fail)", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pf-f592-transient-"));
    try {
      const failCalls = [];
      const backoffWaits = [];
      let voiceRuns = 0;
      let authorRuns = 0;
      let renderRuns = 0;
      const bundle = mkBundle("job_f592_transient");

      const done = await executeJob({
        client: mkMockClient(bundle, { onFail: (_id, p) => failCalls.push(p) }),
        claim: { job_id: bundle.job_id, lease_token: "lt_tr" },
        runtime: { jobsDir: tmp },
        hostInfo: {},
        dryRun: true,
        transientDelaysMs: [100, 200, 400],
        sleepFn: async (ms) => { backoffWaits.push(ms); },
        voiceFn: async ({ workDir }) => {
          voiceRuns += 1;
          const audioPath = path.join(workDir, "voice.wav");
          writeFileSync(audioPath, Buffer.from("RIFF0000WAVE"));
          return { audioPath, engine: "test", voiceId: "af_heart", durationS: 4, language: "en" };
        },
        authorFn: async ({ workDir }) => {
          authorRuns += 1;
          const htmlPath = path.join(workDir, "index.html");
          const pkgPath = path.join(workDir, "packaging.json");
          writeFileSync(htmlPath, VALID_HTML, "utf8");
          writeFileSync(pkgPath, JSON.stringify({ version: 1, title: "OK", text: "Made with Panfluence.", hashtags: [] }));
          return { htmlPath, pkgPath, mixPath: null, mixManifest: null, authoredBy: "dry-run", sessionId: null };
        },
        renderFn: async ({ outDir }) => {
          renderRuns += 1;
          if (renderRuns <= 2) {
            throw new Error("Chromium page crashed: Target closed");
          }
          const reelPath = path.join(outDir, "reel.mp4");
          writeFileSync(reelPath, Buffer.from("mp4bytes"));
          return { reelPath, posterPath: null, fps: 30, width: 1080, height: 1920, durationS: 4, totalFrames: 120 };
        },
      });

      assert.equal(done.status, "needs_review");
      assert.equal(failCalls.length, 0, "Transient render error MUST NEVER call /fail");
      assert.equal(voiceRuns, 1, "Completed voice checkpoint must NOT be re-run");
      assert.equal(authorRuns, 1, "Completed author checkpoint must NOT be re-run");
      assert.equal(renderRuns, 3, "Render retried twice and succeeded on attempt 3");
      assert.deepEqual(backoffWaits, [100, 200], "Exponential backoff delays applied");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("WorkerRunner.stop() immediately aborts a paused job sleep without calling /fail and preserves local checkpoint", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pf-f592-stop-pause-"));
    try {
      const bundle = mkBundle("job_f592_stop_pause");
      const failCalls = [];
      let claimedOnce = false;
      const client = {
        ...mkMockClient(bundle, { onFail: (_id, p) => failCalls.push(p) }),
        heartbeat: async () => ({ ok: true, lease_renewed: true }),
        claim: async () => {
          if (claimedOnce) return { job: null };
          claimedOnce = true;
          return { job: { job_id: bundle.job_id, lease_token: "lt_stop_pause" } };
        },
      };

      const runner = new WorkerRunner({
        client,
        runtime: { jobsDir: tmp, home: tmp },
        hostInfo: { machine_id: "m1", hostname: "h1", os_platform: "darwin", arch: "arm64", worker_version: WORKER_VERSION },
        pollMs: 20,
        home: tmp,
        readMemoryPressureFn: async () => ({ usedRatio: 0.3 }),
        executeJobFn: (opts) => executeJob({
          ...opts,
          pauseDelaysMs: [300_000],
          voiceFn: async ({ workDir }) => {
            const p = path.join(workDir, "voice.wav");
            writeFileSync(p, Buffer.from("RIFF0000WAVE"));
            return { audioPath: p, engine: "test", voiceId: "v", durationS: 3, language: "en" };
          },
          authorFn: async () => {
            setTimeout(() => runner.stop("SIGTERM"), 30);
            throw new WorkerPauseError("ai_login", PAUSED_MESSAGES.ai_login);
          },
        }),
      });

      const t0 = Date.now();
      await runner.run();
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 2000, `stop() should wake paused job immediately, took ${elapsed}ms`);
      assert.equal(failCalls.length, 0, "stop() while paused MUST NEVER call /fail");
      assert.ok(existsSync(path.join(tmp, bundle.job_id, "checkpoint.json")), "checkpoint.json preserved on stop");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("R2 regressions: API/storage 401/429 & TTS errors are transient (never ai_login/ai_limit), pause probes do not flicker non-paused progress, disk_full clears drafts, and idle timeout auto-continues", async () => {
    resetProviderHealth();
    // 1. Panfluence API HTTP 429, GCS storage 401, and Edge-TTS 429 MUST classify as transient, NEVER ai_login / ai_limit
    const api429 = new WorkerApiError("POST /claim failed (HTTP 429): Too Many Requests", { status: 429 });
    const gcs401 = new WorkerApiError("Asset download failed (HTTP 401): Unauthorized token expired", { status: 401, storage: true, fatal: false });
    const tts429 = new Error("Edge-TTS HTTP 429 Too Many Requests: try again later");
    assert.equal(classifyWorkerError(api429).kind, "transient");
    assert.equal(classifyWorkerError(gcs401).kind, "transient");
    assert.equal(classifyWorkerError(tts429).kind, "transient");
    // Global ENOSPC still maps to disk_full across any stage
    assert.equal(classifyWorkerError(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })).kind, "disk_full");

    const tmp = mkdtempSync(path.join(os.tmpdir(), "pf-f592-r2-"));
    try {
      // 2. Pause recovery probes MUST NOT emit non-paused stage-entry reportProgress (no Dashboard flicker / no paused_at reset)
      const progressEvents = [];
      let authorTry = 0;
      const b = mkBundle("job_f592_r2_no_flicker");
      const done = await executeJob({
        client: mkMockClient(b, { onProgress: (_id, p) => progressEvents.push(p) }),
        claim: { job_id: b.job_id, lease_token: "lt_nf" },
        runtime: { jobsDir: tmp },
        hostInfo: {},
        pauseDelaysMs: [10, 10],
        sleepFn: async () => {},
        voiceFn: async () => ({ audioPath: null, engine: "none", voiceId: "" }),
        authorFn: async ({ workDir }) => {
          authorTry += 1;
          if (authorTry <= 2) {
            throw new WorkerPauseError("ai_login", PAUSED_MESSAGES.ai_login);
          }
          const htmlPath = path.join(workDir, "index.html");
          const pkgPath = path.join(workDir, "packaging.json");
          writeFileSync(htmlPath, VALID_HTML, "utf8");
          writeFileSync(pkgPath, JSON.stringify({ version: 1, title: "OK", text: "Made with Panfluence.", hashtags: [] }));
          return { htmlPath, pkgPath, mixPath: null, mixManifest: null, authoredBy: "codex", sessionId: null };
        },
        renderFn: async ({ outDir }) => {
          const reelPath = path.join(outDir, "reel.mp4");
          writeFileSync(reelPath, Buffer.from("mp4"));
          return { reelPath, posterPath: null, fps: 30, width: 1080, height: 1920, durationS: 4, totalFrames: 120 };
        },
      });
      assert.equal(done.status, "needs_review");
      const firstPauseIdx = progressEvents.findIndex((e) => e.pausedReason === "ai_login");
      const secondPauseIdx = progressEvents.findIndex((e, i) => i > firstPauseIdx && e.pausedReason === "ai_login");
      assert.ok(firstPauseIdx >= 0 && secondPauseIdx > firstPauseIdx);
      const between = progressEvents.slice(firstPauseIdx + 1, secondPauseIdx);
      assert.equal(between.length, 0, `No non-paused flicker events allowed between probes, got: ${JSON.stringify(between)}`);

      // 3. disk_full inside Director clears partial draft outputs before pausing
      const diskWork = path.join(tmp, "disk-work");
      await assert.rejects(
        () => runV2Director({
          bundle: mkBundle("job_f592_r2_disk"),
          workDir: diskWork,
          hostInfo: { claude_path: "/bin/claude", codex_path: null },
          runProcessFn: async () => {
            writeFileSync(path.join(diskWork, "index.html"), VALID_HTML, "utf8");
            const e = new Error("ENOSPC: no space left on device");
            e.code = "ENOSPC";
            throw e;
          },
          ...directorHelpers(),
        }),
        (err) => err instanceof WorkerPauseError && err.pausedReason === "disk_full",
      );
      assert.equal(existsSync(path.join(diskWork, "index.html")), false, "disk_full must clear half-written draft index.html");

      // 4. Initial idle timeout with activeSessionId auto-continues via --resume
      const contWork = path.join(tmp, "cont-idle-work");
      let idleCalls = 0;
      const idleRes = await runV2Director({
        bundle: mkBundle("job_f592_r2_idle_cont"),
        workDir: contWork,
        hostInfo: { claude_path: "/bin/claude", codex_path: null },
        runProcessFn: async (_cmd, args) => {
          idleCalls += 1;
          if (idleCalls === 1) {
            const e = new Error("Process stalled with no output");
            e.isProcessTimeout = true;
            e.isIdleTimeout = true;
            throw e;
          }
          assert.ok(args.includes("--resume"), "must auto-continue session after initial idle timeout");
          writeFileSync(path.join(contWork, "index.html"), VALID_HTML, "utf8");
          writeFileSync(path.join(contWork, "packaging.json"), JSON.stringify({ title: "Resumed" }), "utf8");
          return { stdout: "", stderr: "" };
        },
        ...directorHelpers(),
      });
      assert.equal(idleRes.authoredBy, "claude");
      assert.equal(idleCalls, 2);
    } finally {
      resetProviderHealth();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
