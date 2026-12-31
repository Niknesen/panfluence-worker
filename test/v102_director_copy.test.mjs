import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DIRECTOR_TIMEOUT_MS,
  formatProviderFailures,
  resetProviderHealth,
  runV2Director,
} from "../src/director.mjs";
import {
  executeJob,
  buildSanitizedPackaging,
  extractAndStripPackaging,
  buildHeroContextSummary,
  sanitizeSocialTitle,
  isResumableJobError,
} from "../src/pipeline.mjs";
import { WORKER_VERSION } from "../src/cli.mjs";

const VALID_HTML = `<!doctype html><html><head><title>Reel</title></head><body><script>window.__panfluenceSeek = () => {};</script></body></html>`;

function mkBundle(jobId = "job_v102_test") {
  return {
    bundle_version: 2,
    job_id: jobId,
    render_profile: { width: 1080, height: 1920, fps: 30 },
    brief: {
      topic: "Morning studio routine",
      script_text: "Good reels take craft and rhythm.",
      language: "en",
    },
    template: null,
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

describe("v1.0.2 Director timeout, salvage, failure visibility, live progress, and clean studio copy", () => {
  it("bumps WORKER_VERSION to 1.0.2 and DIRECTOR_TIMEOUT_MS to 1_500_000 (25 min)", () => {
    assert.equal(WORKER_VERSION, '1.1.11');
    assert.equal(DIRECTOR_TIMEOUT_MS, 2_700_000);
  });

  it("passes timeoutMs = 2_700_000 (45m outer ceiling) to Claude and Codex (resume + fresh)", async () => {
    resetProviderHealth();
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pf-v102-timeout-"));
    try {
      const seen = [];
      await assert.rejects(
        () =>
          runV2Director({
            bundle: mkBundle(),
            workDir: tmp,
            hostInfo: { claude_path: "/bin/claude", codex_path: "/bin/codex" },
            resumeSessionId: "sess_prev_1",
            resumeProvider: "claude",
            runProcessFn: async (cmd, args, opts) => {
              seen.push({ cmd, args: args.slice(0, 3), timeoutMs: opts.timeoutMs });
              throw new Error(`forced fail ${path.basename(cmd)}`);
            },
            ...directorHelpers(),
          }),
        /Local AI authoring failed/,
      );
      assert.ok(seen.length >= 3, `expected claude resume + claude fresh + codex fresh, got ${seen.length}`);
      for (const call of seen) {
        assert.equal(call.timeoutMs, 2_700_000);
      }

      // Also verify codex resume branch receives 1_500_000
      const codexSeen = [];
      await assert.rejects(
        () =>
          runV2Director({
            bundle: mkBundle(),
            workDir: tmp,
            hostInfo: { claude_path: null, codex_path: "/bin/codex" },
            resumeSessionId: "codex_sess_9",
            resumeProvider: "codex",
            runProcessFn: async (cmd, args, opts) => {
              codexSeen.push({ cmd, args: args.slice(0, 2), timeoutMs: opts.timeoutMs });
              throw new Error("codex resume fail");
            },
            ...directorHelpers(),
          }),
        /Local AI authoring failed/,
      );
      assert.equal(codexSeen.length, 2);
      assert.equal(codexSeen[0].timeoutMs, 2_700_000);
      assert.equal(codexSeen[1].timeoutMs, 2_700_000);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("salvages a valid index.html on disk when a provider times out instead of clearing it", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pf-v102-salvage-"));
    try {
      const logs = [];
      const res = await runV2Director({
        bundle: mkBundle(),
        workDir: tmp,
        hostInfo: { claude_path: null, codex_path: "/bin/codex" },
        log: (m) => logs.push(m),
        runProcessFn: async () => {
          writeFileSync(path.join(tmp, "index.html"), VALID_HTML, "utf8");
          const err = new Error("Process timed out after 1500000ms: codex");
          err.isProcessTimeout = true;
          throw err;
        },
        ...directorHelpers(),
      });
      assert.equal(res.authoredBy, "codex");
      assert.ok(existsSync(res.htmlPath), "salvaged index.html must remain on disk");
      assert.ok(existsSync(res.pkgPath), "sanitized packaging.json must be written");
      assert.ok(existsSync(res.mixPath), "sanitized mix_manifest.json must be written");
      assert.ok(logs.some((l) => /salvaging/i.test(l)), "expected salvage log note");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("clears invalid partial index.html on timeout and falls back to the next provider", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pf-v102-invalid-timeout-"));
    try {
      const calls = [];
      const res = await runV2Director({
        bundle: mkBundle(),
        workDir: tmp,
        hostInfo: { claude_path: "/bin/claude", codex_path: "/bin/codex" },
        runProcessFn: async (cmd) => {
          calls.push(path.basename(cmd));
          if (cmd.includes("claude")) {
            writeFileSync(path.join(tmp, "index.html"), "<html>partial", "utf8");
            const err = new Error("Process timed out after 1500000ms: claude");
            err.isProcessTimeout = true;
            throw err;
          }
          writeFileSync(path.join(tmp, "index.html"), VALID_HTML, "utf8");
          return { stdout: "", stderr: "" };
        },
        ...directorHelpers(),
      });
      assert.deepEqual(calls, ["claude", "claude", "claude", "claude", "codex"]);
      assert.equal(res.authoredBy, "codex");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("truncates each provider failure independently so Claude auth noise never hides Codex error", async () => {
    const longClaudeAuth =
      "Authentication failed: OAuth token expired for workspace user@example.com — please run `claude login` again in your terminal and verify your subscription status in settings (request_id=req_0123456789abcdef0123456789abcdef0123456789abcdef)";
    const codexTimeout = "Process timed out after 1500000ms: codex";

    const formatted = formatProviderFailures([
      { provider: "claude", message: longClaudeAuth },
      { provider: "codex", message: codexTimeout },
    ]);
    assert.ok(formatted.includes("claude:"), "must include claude prefix");
    assert.ok(formatted.includes("codex: Process timed out after 1500000ms: codex"), "must include full codex timeout error");
    assert.ok(formatted.includes(" | "), "must join with pipe separator");
    assert.ok(formatted.length <= 260, `expected <= 260 chars, got ${formatted.length}`);

    const tmp = mkdtempSync(path.join(os.tmpdir(), "pf-v102-both-fail-"));
    try {
      await assert.rejects(
        () =>
          runV2Director({
            bundle: mkBundle(),
            workDir: tmp,
            hostInfo: { claude_path: "/bin/claude", codex_path: "/bin/codex" },
            runProcessFn: async (cmd) => {
              if (cmd.includes("claude")) throw new Error(longClaudeAuth);
              const err = new Error(codexTimeout);
              err.isProcessTimeout = true;
              throw err;
            },
            ...directorHelpers(),
          }),
        (err) => {
          assert.equal(err.isAuthoringError, true);
          assert.ok(err.message.includes("claude:"), `missing claude in: ${err.message}`);
          assert.ok(err.message.includes("codex: Process timed out after 1500000ms: codex"), `missing codex in: ${err.message}`);
          return true;
        },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("emits live authoring milestones (42% -> 52% -> 58%) while Director runs", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pf-v102-progress-"));
    try {
      const updates = [];
      const res = await runV2Director({
        bundle: mkBundle(),
        workDir: tmp,
        hostInfo: { claude_path: null, codex_path: "/bin/codex" },
        progressPollMs: 25,
        onProgress: (pct, msg) => updates.push({ pct, msg }),
        runProcessFn: async () => {
          await new Promise((r) => setTimeout(r, 40));
          writeFileSync(path.join(tmp, "index.html"), VALID_HTML, "utf8");
          await new Promise((r) => setTimeout(r, 60));
          writeFileSync(path.join(tmp, "preview_01.png"), Buffer.from("png"));
          await new Promise((r) => setTimeout(r, 60));
          writeFileSync(path.join(tmp, "packaging.json"), JSON.stringify({ title: "Ready" }), "utf8");
          await new Promise((r) => setTimeout(r, 60));
          return { stdout: "", stderr: "" };
        },
        ...directorHelpers(),
      });
      assert.equal(res.authoredBy, "codex");
      assert.deepEqual(updates, [
        { pct: 42, msg: "Forging your reel" },
        { pct: 52, msg: "Reviewing the edit" },
        { pct: 58, msg: "Dialing in the soundstage" },
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("emits clean studio progress strings with zero locally/V2/bundle/30fps/worker jargon across full pipeline", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pf-v102-pipe-"));
    try {
      const progressEvents = [];
      const bundle = mkBundle("job_v102_clean_copy");
      const client = {
        getBundle: async () => bundle,
        downloadFile: async () => 0,
        reportProgress: async (_jobId, payload) => {
          progressEvents.push(payload);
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
        completeJob: async () => ({ status: "completed" }),
      };

      const done = await executeJob({
        claim: { job_id: bundle.job_id, lease_token: "lease_1" },
        client,
        hostInfo: { claude_path: null, codex_path: "/bin/codex" },
        runtime: { jobsDir: tmp },
        dryRun: true,
        voiceFn: async ({ workDir }) => {
          const audioPath = path.join(workDir, "voice.wav");
          writeFileSync(audioPath, Buffer.from("RIFF0000WAVE"));
          return { audioPath, engine: "dry-run", voiceId: "af_heart", durationS: 6, language: "en" };
        },
        renderFn: async ({ outDir, onProgress }) => {
          onProgress?.(100, 300);
          onProgress?.(220, 300);
          const reelPath = path.join(outDir, "reel.mp4");
          const posterPath = path.join(outDir, "poster.jpg");
          writeFileSync(reelPath, Buffer.from("mp4bytes"));
          writeFileSync(posterPath, Buffer.from("jpgbytes"));
          return { reelPath, posterPath, fps: 30, width: 1080, height: 1920, durationS: 6, totalFrames: 180 };
        },
      });
      assert.equal(done.status, "completed");
      assert.ok(progressEvents.length >= 9, `expected >= 9 progress events, got ${progressEvents.length}`);

      const BANNED = /\b(locally|v2|bundle|30fps|worker|your pc|your computer|your mac|frame \d+\/\d+)\b/i;
      for (const ev of progressEvents) {
        assert.ok(ev.message && ev.message.trim().length > 0, `empty message for stage ${ev.stage}`);
        assert.doesNotMatch(ev.message, BANNED, `leaked technical jargon in progress message: "${ev.message}"`);
      }
      const messages = progressEvents.map((e) => e.message);
      assert.ok(messages.includes("Setting up the studio"));
      assert.ok(messages.includes("Voice in the booth"));
      assert.ok(messages.includes("Forging your reel"));
      assert.ok(messages.includes("Lighting the scene"));
      assert.ok(messages.includes("Rendering final frames"));
      assert.ok(messages.includes("Mastering the soundtrack"));
      assert.ok(messages.includes("Packing the master cut"));
      assert.ok(messages.includes("Delivering your reel"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
