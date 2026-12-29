# panfluence-worker

Cross-platform local worker CLI for Panfluence (**macOS Apple Silicon/Intel, Windows PowerShell/CMD, Linux** — zero Docker, zero WSL, zero Python, zero API keys).

## Quickstart (1-Time Setup — Close Terminal Safely!)

```bash
npx -y github:Niknesen/panfluence-worker --token=<YOUR_WORKSPACE_WORKER_TOKEN>
```

That's it! Running this once:
1. Saves your workspace token securely in `~/.panfluence/config.json` (`0600` permissions).
2. Installs a quiet native **auto-start background service** (macOS LaunchAgent, Windows logon task/Startup hidden launcher, or Linux `systemd --user`/daemon) — **you can safely close Terminal and it stays online even after you restart your computer**.
3. Creates a **1-click Desktop launcher** (`Panfluence Worker.command` on Mac, `Panfluence Worker.cmd` on Windows — created locally with zero Gatekeeper quarantine) if you ever want to check or restart it with a double-click.

## Management Commands

```bash
npx -y github:Niknesen/panfluence-worker --status     # Show online status, last heartbeat, and checkpoints
npx -y github:Niknesen/panfluence-worker --restart    # Restart the background worker
npx -y github:Niknesen/panfluence-worker --stop       # Stop the background worker
npx -y github:Niknesen/panfluence-worker --uninstall  # Stop & remove auto-start service + saved config
npx -y github:Niknesen/panfluence-worker --foreground --token=<TOKEN>  # Run directly in current terminal
```

## Hardware Safety & RAM-Aware Render Cap

- **RAM-aware concurrency:** Automatically caps active heavy renders to **1** on machines with `<= 18 GB RAM` (8 GB / 16 GB laptops) and **2** on machines with `>= 24 GB RAM` (override with `--max-renders=N`).
- **80% RAM ceiling guard:** Checks real available memory (`vm_stat` on macOS, `/proc/meminfo` on Linux, `os.freemem()` on Windows) before claiming any render and leaves **>= 20% RAM headroom free** so your computer never freezes or overheats.
- **Polite background CPU priority:** Runs FFmpeg and Chromium at low background priority (`nice -n 10` on macOS/Linux, `BELOW_NORMAL` on Windows) with FFmpeg `-threads` capped at `<= 75%` of CPU cores.

## Sleep / Shutdown Resilience & Auto-Continue

- Persists atomic `checkpoint.json` inside `~/.panfluence/jobs/<job_id>/` after every completed stage (`bundle` → `voice` → `author` → `render` → `upload`), including local `claude` / `codex` session IDs for `--resume`.
- Never wipes `~/.panfluence/jobs/<job_id>/` on crash, `SIGTERM`, sleep, network drop, or reboot — cleans up only after `POST /complete` returns HTTP 200 (or terminal cancel/fail).
- Automatically re-claims interrupted jobs on wake/reboot and resumes right from the next incomplete stage after verifying artifact SHA-256 checksums.

## Local Voice Engine (Zero Cloud Cost)

- **Primary (English scripts):** `Kokoro-82M` quantized ONNX (`kokoro-js`) running 100% locally on CPU in Node.js — auto-downloads (~80 MB) once into `~/.panfluence/models/` with curated studio voices (`af_heart`, `am_michael`, `am_fenrir`, `bm_george`, `af_bella`).
- **Multi-language & Fallback:** Free Microsoft `Edge-TTS` neural voices (`en-US-AndrewNeural`, `ru-RU-SvetlanaNeural`, `uk-UA-OstapNeural`, `es-ES-AlvaroNeural`, etc.) with automatic fallback whenever Kokoro is unavailable or a non-English script is requested.
- **Edit Mode:** Uses the creator's own recorded audio cleanly via local `ffmpeg` (zero TTS call).
