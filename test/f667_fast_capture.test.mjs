// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { stageDirectorWorkspace } from "../src/director.mjs";
import {
  DEFAULT_CAPTURE_FORMAT,
  DEFAULT_CAPTURE_JPEG_QUALITY,
  buildMjpegEncodeArgs,
  captureFrameWithRetry,
  seekPageToTime,
} from "../src/render.mjs";
import { buildGenerateImageHelperScript, startDirectorMediaBridge } from "../src/tools.mjs";

function makeTmpDir(prefix = "pf-f667-") {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("F667 mechanical Stage 4 capture speedup + Stage 3 image-gen reliability/cache", () => {
  it("seekPageToTime registers requestVideoFrameCallback BEFORE assigning currentTime so paused seeks resolve with zero 80ms stall", async () => {
    const events = [];
    let cancelledHandles = 0;
    let fallbackTimersScheduled = 0;
    const listeners = new Map();
    let ct = 0;
    let nextHandle = 1;
    let pendingVfc = null;

    const mockVideo = {
      error: null,
      readyState: 4,
      networkState: 1,
      currentSrc: "http://127.0.0.1/clip.mp4",
      src: "http://127.0.0.1/clip.mp4",
      duration: 10,
      seeking: false,
      dataset: {},
      pause() {},
      getBoundingClientRect() { return { width: 1920, height: 1080 }; },
      addEventListener(ev, cb) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(cb);
      },
      removeEventListener(ev, cb) { listeners.get(ev)?.delete(cb); },
      requestVideoFrameCallback(cb) {
        events.push("rVFC_registered");
        const h = nextHandle++;
        pendingVfc = { h, cb };
        return h;
      },
      cancelVideoFrameCallback(h) {
        if (pendingVfc && pendingVfc.h === h) {
          pendingVfc = null;
          cancelledHandles += 1;
        }
      },
      get currentTime() { return ct; },
      set currentTime(val) {
        events.push("currentTime_set");
        ct = val;
        // Simulate real Chromium paused-video seek: compositor commits frame (rVFC) right before `seeked` fires.
        setTimeout(() => {
          if (pendingVfc) {
            const cb = pendingVfc.cb;
            pendingVfc = null;
            events.push("rVFC_fired");
            cb();
          }
          events.push("seeked_fired");
          for (const cb of [...(listeners.get("seeked") || [])]) cb();
        }, 2);
      },
    };

    const sharedWindow = {
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    };
    const fakePage = {
      evaluate: async (fn, arg) => {
        const prevW = globalThis.window;
        const prevD = globalThis.document;
        const prevR = globalThis.requestAnimationFrame;
        const prevST = globalThis.setTimeout;
        globalThis.window = sharedWindow;
        globalThis.document = {
          querySelectorAll: (sel) => (sel === "video" ? [mockVideo] : []),
          querySelector: () => null,
          getAnimations: () => [],
        };
        globalThis.setTimeout = (cb, ms, ...rest) => {
          if (ms === 40 || ms === 80) fallbackTimersScheduled += 1;
          return prevST(cb, ms, ...rest);
        };
        globalThis.requestAnimationFrame = (cb) => prevST(cb, 1);
        try {
          return await fn(arg);
        } finally {
          globalThis.window = prevW;
          globalThis.document = prevD;
          globalThis.requestAnimationFrame = prevR;
          globalThis.setTimeout = prevST;
        }
      },
    };

    const t0 = performance.now();
    await seekPageToTime(fakePage, 1.0, { videoSeekTimeoutMs: 500 });
    const elapsedMs = performance.now() - t0;

    assert.deepEqual(events.slice(0, 4), [
      "rVFC_registered",
      "currentTime_set",
      "rVFC_fired",
      "seeked_fired",
    ]);
    assert.equal(fallbackTimersScheduled, 0, `Expected zero 40-80ms fallback stall timers (elapsed ${elapsedMs.toFixed(1)}ms)`);
    assert.equal(cancelledHandles, 0);
  });

  it("seekPageToTime skips hidden untouched <video> elements when custom seek hook exists alongside <canvas>, while still honoring active/opted-in hidden videos", async () => {
    const seeks = { visible: 0, hiddenInactive: 0, hiddenCanvasOptIn: 0, hiddenMutated: 0 };
    const makeVid = (key, { hidden = false, dataset = {} } = {}) => {
      let ct = 0;
      const listeners = new Map();
      return {
        _key: key,
        _hidden: hidden,
        error: null,
        readyState: 4,
        networkState: 1,
        currentSrc: `http://127.0.0.1/${key}.mp4`,
        src: `http://127.0.0.1/${key}.mp4`,
        duration: 30,
        seeking: false,
        dataset,
        pause() {},
        getBoundingClientRect() { return hidden ? { width: 0, height: 0 } : { width: 1920, height: 1080 }; },
        addEventListener(ev, cb) {
          if (!listeners.has(ev)) listeners.set(ev, new Set());
          listeners.get(ev).add(cb);
        },
        removeEventListener(ev, cb) { listeners.get(ev)?.delete(cb); },
        get currentTime() { return ct; },
        set currentTime(val) {
          ct = val;
          seeks[key] += 1;
          this.seeking = true;
          setTimeout(() => {
            this.seeking = false;
            for (const cb of [...(listeners.get("seeked") || [])]) cb();
          }, 1);
        },
      };
    };

    const vids = [
      makeVid("visible", { hidden: false }),
      makeVid("hiddenInactive", { hidden: true }),
      makeVid("hiddenCanvasOptIn", { hidden: true, dataset: { canvasSource: "1" } }),
      makeVid("hiddenMutated", { hidden: true }),
    ];

    const sharedWindow = {
      __panfluenceSeek: async (t) => {
        // Custom seek hook drives hiddenMutated (e.g. a canvas texture) but leaves hiddenInactive alone.
        vids[3].currentTime = t;
      },
      getComputedStyle: (el) => (el._hidden
        ? { display: "none", visibility: "hidden", opacity: "0" }
        : { display: "block", visibility: "visible", opacity: "1" }),
    };

    const fakePage = {
      evaluate: async (fn, arg) => {
        const prevW = globalThis.window;
        const prevD = globalThis.document;
        const prevR = globalThis.requestAnimationFrame;
        globalThis.window = sharedWindow;
        globalThis.document = {
          querySelectorAll: (sel) => (sel === "video" ? vids : []),
          querySelector: (sel) => (sel === "canvas" ? { tagName: "CANVAS" } : null),
          getAnimations: () => [],
        };
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 1);
        try {
          return await fn(arg);
        } finally {
          globalThis.window = prevW;
          globalThis.document = prevD;
          globalThis.requestAnimationFrame = prevR;
        }
      },
    };

    await seekPageToTime(fakePage, 2.0, { videoSeekTimeoutMs: 500 });
    assert.equal(seeks.visible, 1, "Visible video must be seeked");
    assert.equal(seeks.hiddenInactive, 0, "Hidden untouched video must NOT be force-seeked when custom seek hook exists");
    assert.equal(seeks.hiddenCanvasOptIn, 1, "Hidden video with data-canvas-source opt-in must still be seeked");
    assert.equal(seeks.hiddenMutated, 1, "Hidden video mutated by custom seek hook must be awaited cleanly");
  });

  it("captureFrameWithRetry defaults to JPEG q=95 optimizeForSpeed and buildMjpegEncodeArgs encodes valid BT.709 TV-range yuv420p MP4", async () => {
    assert.equal(DEFAULT_CAPTURE_FORMAT, "jpeg");
    assert.equal(DEFAULT_CAPTURE_JPEG_QUALITY, 95);

    const calls = [];
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const res = await captureFrameWithRetry({
      cdp: {
        send: async (method, params) => {
          calls.push({ method, params });
          return { data: fakeJpg.toString("base64") };
        },
      },
      frameIndex: 0,
      totalFrames: 10,
    });
    assert.equal(calls[0].params.format, "jpeg");
    assert.equal(calls[0].params.quality, 95);
    assert.equal(calls[0].params.optimizeForSpeed, true);
    assert.deepEqual(res.frameBuf, fakeJpg);

    // Fallback page.screenshot uses JPEG q=95 by default too
    const shotCalls = [];
    await captureFrameWithRetry({
      cdp: null,
      page: {
        screenshot: async (opts) => {
          shotCalls.push(opts);
          return fakeJpg;
        },
      },
      frameIndex: 0,
      totalFrames: 10,
    });
    assert.deepEqual(shotCalls[0], { type: "jpeg", quality: 95 });

    // Real FFmpeg MJPEG pipe encode verifies flags=bilinear + BT.709 TV-range yuv420p
    const tmp = makeTmpDir("pf-f667-mjpeg-");
    try {
      const outMp4 = path.join(tmp, "out.mp4");
      const encArgs = buildMjpegEncodeArgs({
        targetWidth: 320,
        targetHeight: 180,
        targetFps: 30,
        threads: 2,
        videoOnlyPath: outMp4,
        videoEncoder: "libx264",
      });
      const vfArg = encArgs[encArgs.indexOf("-vf") + 1];
      assert.ok(vfArg.includes("flags=bilinear"), `Expected fast bilinear scale flag in ${vfArg}`);
      assert.ok(vfArg.includes("in_range=full:out_range=tv:out_color_matrix=bt709"));

      const ffBin = existsSync("/usr/bin/ffmpeg") ? "/usr/bin/ffmpeg" : "ffmpeg";
      const genFrame = (color) => spawnSync(ffBin, [
        "-y", "-f", "lavfi", "-i", `color=c=${color}:s=320x180:d=0.04`,
        "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "2", "pipe:1",
      ]).stdout;
      const frames = Buffer.concat([genFrame("#159cff"), genFrame("#ff5500"), genFrame("#22cc88")]);
      const enc = spawnSync(ffBin, encArgs, { input: frames });
      assert.equal(enc.status, 0, `MJPEG pipe encode failed: ${enc.stderr?.toString()?.slice(-300)}`);
      const pr = spawnSync("ffprobe", ["-v", "error", "-show_streams", "-print_format", "json", outMp4], { encoding: "utf8" });
      const vs = JSON.parse(pr.stdout).streams[0];
      assert.equal(vs.pix_fmt, "yuv420p");
      assert.equal(vs.color_range, "tv");
      assert.equal(vs.color_space, "bt709");
      assert.equal(vs.color_primaries, "bt709");
      assert.equal(vs.color_transfer, "bt709");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preview.mjs registers requestVideoFrameCallback before setting currentTime, and generate_image bridge caches identical calls with 240s helper timeout", async () => {
    const tmp = makeTmpDir("pf-f667-prev-");
    try {
      const workDir = path.join(tmp, "work");
      mkdirSync(workDir, { recursive: true });
      stageDirectorWorkspace({
        bundle: { render_profile: { width: 1920, height: 1080, fps: 30 }, brief: {} },
        workDir,
        runtime: { ffmpegPath: "ffmpeg", playwrightRef: "/fake/playwright" },
        hostInfo: {},
      });
      const prevSrc = readFileSync(path.join(workDir, "preview.mjs"), "utf8");
      const rVfcIdx = prevSrc.indexOf("v.requestVideoFrameCallback(");
      const setCtIdx = prevSrc.indexOf("v.currentTime = setTarget;");
      assert.ok(rVfcIdx > 0 && setCtIdx > 0 && rVfcIdx < setCtIdx, "preview.mjs must register rVFC BEFORE setting currentTime");
      execFileSync(process.execPath, ["--check", path.join(workDir, "preview.mjs")]);

      const genScript = buildGenerateImageHelperScript({ bridgeUrl: "http://127.0.0.1:9999", bridgeToken: "tok" });
      assert.ok(genScript.includes("AbortSignal.timeout(240_000)"), "generate_image.mjs must allow 240s for GPU cold starts");

      let remoteCalls = 0;
      let returnBadBytes = false;
      const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 0x42)]);
      const badPayload = Buffer.from("<html>502 proxy error not a png file</html>");
      const bridge = await startDirectorMediaBridge({
        client: {
          generateImage: async (params) => {
            remoteCalls += 1;
            assert.equal(params.width, undefined, "empty width string must normalize to omitted, not 0");
            await new Promise((r) => setTimeout(r, 15));
            return returnBadBytes ? badPayload : fakePng;
          },
        },
        jobId: "job123",
        leaseToken: "lease123",
      });
      try {
        const headers = { "Content-Type": "application/json", "X-Panfluence-Bridge-Token": bridge.token };
        const seededA = JSON.stringify({ prompt: "minimalist studio desk", aspect: "16:9", size: "fast", steps: 8, seed: 42, width: "" });
        const seededB = JSON.stringify({ prompt: "  minimalist studio desk  ", aspect: "16:9", size: "fast", steps: 8, seed: 42 });
        // Two concurrent identical SEEDED requests share one in-flight call, and a third hits cache
        const [r1, r2] = await Promise.all([
          fetch(`${bridge.url}/media/generate-image`, { method: "POST", headers, body: seededA }),
          fetch(`${bridge.url}/media/generate-image`, { method: "POST", headers, body: seededB }),
        ]);
        const r3 = await fetch(`${bridge.url}/media/generate-image`, { method: "POST", headers, body: seededB });
        assert.equal(r1.status, 200);
        assert.equal(r2.status, 200);
        assert.equal(r3.status, 200);
        assert.equal(remoteCalls, 1, "Identical seeded generate-image requests must deduplicate/cache to 1 GPU call");

        // Unseeded requests (seed omitted/null) MUST NOT cache so directors get fresh variations & re-rolls
        const unseeded = JSON.stringify({ prompt: "minimalist studio desk", aspect: "16:9", size: "fast", steps: 8 });
        const u1 = await fetch(`${bridge.url}/media/generate-image`, { method: "POST", headers, body: unseeded });
        const u2 = await fetch(`${bridge.url}/media/generate-image`, { method: "POST", headers, body: unseeded });
        assert.equal(u1.status, 200);
        assert.equal(u2.status, 200);
        assert.equal(remoteCalls, 3, "Unseeded generate-image requests must never cache");

        // Non-PNG bytes must NEVER be cached even when seeded
        returnBadBytes = true;
        const badSeeded = JSON.stringify({ prompt: "bad bytes check", aspect: "16:9", seed: 7 });
        await fetch(`${bridge.url}/media/generate-image`, { method: "POST", headers, body: badSeeded });
        await fetch(`${bridge.url}/media/generate-image`, { method: "POST", headers, body: badSeeded });
        assert.equal(remoteCalls, 5, "Non-PNG responses must never be cached");
      } finally {
        await bridge.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
