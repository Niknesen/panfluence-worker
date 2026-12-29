# panfluence-worker

Cross-platform local V2 rendering worker for Panfluence (**macOS Apple Silicon/Intel, Windows PowerShell/CMD, Linux** — true 1:1 local V2 engine at $0 cloud compute, zero Docker, zero WSL, zero API keys).

## Quickstart (1-Time Setup — Close Terminal Safely!)

```bash
npx -y github:Niknesen/panfluence-worker --token=<YOUR_WORKSPACE_WORKER_TOKEN>
```

Running this once:
1. Saves your workspace token securely in `~/.panfluence/config.json` (`0600` permissions).
2. Installs a quiet native **auto-start background service** (macOS LaunchAgent, Windows logon task/Startup hidden launcher, or Linux `systemd --user`/daemon) — **you can safely close Terminal and it stays online even after you restart your computer**.
3. Creates a **1-click Desktop launcher** (`Panfluence Worker.command` on Mac, `Panfluence Worker.cmd` on Windows — created locally with zero Gatekeeper quarantine) if you ever want to check or restart it with a double-click.

## v1.0.0 True 1:1 Local V2 Engine

1. **Stage 1 — Local Media Prep, Voice & Word Timestamps (`src/voice.mjs`, `src/transcribe.mjs`):**
   - Downloads tenant-scoped signed assets (`source.mp4`, template `reference_contact.jpg`, `template_poster.jpg`, custom fonts, curated royalty-free music tracks, core motion SFX).
   - Generates voiceover locally via `Kokoro-82M` quantized ONNX (`kokoro-js`) or Microsoft `Edge-TTS` neural voices (with native `WordBoundary` millisecond timestamps), or extracts recorded audio in **Edit My Video** mode + a 3x2 `source_contact.jpg`.
   - Builds exact monotonic word-level timestamps & caption phrases (`words.json`) via native Edge-TTS boundaries, local Whisper (when installed), or acoustic speech-island forced alignment.
2. **Stage 2 — Agentic Multi-Turn Local V2 Director (`src/director.mjs`):**
   - Runs your local **Claude Code CLI** (agentic tool mode scoped strictly to the job directory) or **Codex CLI** (`codex exec --full-auto`) with automatic **Claude ↔ Codex fallback** and `--resume` checkpointing.
   - Visually inspects `reference_contact.jpg` (and `source_contact.jpg` in Edit mode) + `template_spec.json` + `words.json`, authors an animated `1080x1920 @ 30fps` HTML5 timeline exposing `window.__panfluenceSeek(timeSec)`, selects ducked music & timestamped SFX (`mix_manifest.json`), writes sanitized social marketing metadata (`packaging.json`), and visually self-checks via `node preview.mjs` (`preview_sheet.jpg`).
3. **Stage 3 — True 30fps Deterministic Frame-Accurate Compositor (`src/render.mjs`):**
   - Serves the composition over an ephemeral `127.0.0.1` HTTP server with HTTP Byte-Range (`206`) `<video>` seeking support.
   - Steps every single frame `0 .. totalFrames - 1` (`t = f / 30`) deterministically in local Playwright Chromium (supporting `window.__panfluenceSeek`, `window.renderAt`, `window.__hf.seek`, GSAP, Web Animations, Canvas/WebGL, and `<video>`) and streams directly into `ffmpeg -f image2pipe` (`libx264`, `yuv420p`, `crf 19`, `+faststart`) — flat RAM usage, zero temp frame folders.
4. **Stage 4 — Pro Audio Mix & Hard Animated-Video Quality Gate (`src/render.mjs`):**
   - Mixes voice + sidechain-ducked music + timestamped SFX normalized to **EBU R128 (`-14 LUFS`, `-1.5 dBFS` true peak, `48 kHz` stereo AAC 192k)**.
   - Extracts a vibrant, non-black representative `poster.jpg` and enforces a **hard quality gate** (`ffprobe` + 5-frame pixel-diff motion check) that rejects any broken, black, wrong-dimension, wrong-fps, or static 1-frame output.

## Management Commands

```bash
npx -y github:Niknesen/panfluence-worker --status     # Show online status, last heartbeat, and checkpoints
npx -y github:Niknesen/panfluence-worker --restart    # Restart the background worker
npx -y github:Niknesen/panfluence-worker --stop       # Stop the background worker
npx -y github:Niknesen/panfluence-worker --uninstall  # Stop & remove auto-start service + saved config
npx -y github:Niknesen/panfluence-worker --foreground --token=<TOKEN>  # Run directly in current terminal
```

## Hardware Safety, RAM Cap & Crash Resume

- **RAM-aware concurrency:** Caps active heavy renders to **1** on machines with `<= 18 GB RAM` and **2** on machines with `>= 24 GB RAM` (override with `--max-renders=N`).
- **80% RAM ceiling guard:** Leaves **>= 20% RAM headroom free** before claiming any render (`vm_stat` on macOS, `/proc/meminfo` on Linux, `os.freemem()` on Windows).
- **Polite background CPU priority:** Runs FFmpeg and Chromium at low priority (`nice -n 10` on POSIX, `BELOW_NORMAL` on Windows) with FFmpeg `-threads` capped at `<= 75%` of CPU cores.
- **Checkpoint resume:** Persists atomic `checkpoint.json` with SHA-256 verification after every stage (`bundle` → `voice` → `author` → `render` → `upload`) and cleans up `~/.panfluence/jobs/<job_id>/` only after `POST /complete` returns HTTP 200.
