# panfluence-worker

Cross-platform local worker CLI for Panfluence (**macOS Apple Silicon/Intel, Windows PowerShell/CMD, Linux** — zero Docker, zero WSL, zero Python, zero API keys).

## Quickstart

```bash
npx -y github:Niknesen/panfluence-worker --token=<YOUR_WORKSPACE_WORKER_TOKEN>
```

Or install zero-privilege **auto-start on reboot/logon** (macOS LaunchAgent, Windows logon task/Startup launcher, Linux `systemd --user`):

```bash
npx -y github:Niknesen/panfluence-worker --install --token=<YOUR_WORKSPACE_WORKER_TOKEN>
npx -y github:Niknesen/panfluence-worker --status
npx -y github:Niknesen/panfluence-worker --uninstall
```

Or with environment variables (macOS/Linux):

```bash
export PANFLUENCE_WORKER_TOKEN="pflw_..."
npx -y github:Niknesen/panfluence-worker
```

Windows PowerShell:

```powershell
$env:PANFLUENCE_WORKER_TOKEN="pflw_..."
npx -y github:Niknesen/panfluence-worker
```

## Sleep / Shutdown Resilience & Auto-Continue

- Persists atomic `checkpoint.json` inside `~/.panfluence/jobs/<job_id>/` after every completed stage (`bundle` → `voice` → `author` → `render` → `upload`), including local `claude` / `codex` session IDs for `--resume`.
- Never wipes `~/.panfluence/jobs/<job_id>/` on crash, `SIGTERM`, sleep, network drop, or reboot — cleans up only after `POST /complete` returns HTTP 200 (or terminal cancel/fail).
- Automatically re-claims interrupted jobs on wake/reboot and resumes right from the next incomplete stage after verifying artifact SHA-256 checksums.

## Local Voice Engine (Zero Cloud Cost)

- **Primary (English scripts):** `Kokoro-82M` quantized ONNX (`kokoro-js`) running 100% locally on CPU in Node.js — auto-downloads (~80 MB) once into `~/.panfluence/models/` with curated studio voices (`af_heart`, `am_michael`, `am_fenrir`, `bm_george`, `af_bella`).
- **Multi-language & Fallback:** Free Microsoft `Edge-TTS` neural voices (`en-US-AndrewNeural`, `ru-RU-SvetlanaNeural`, `uk-UA-OstapNeural`, `es-ES-AlvaroNeural`, etc.) with automatic fallback whenever Kokoro is unavailable or a non-English script is requested.
- **Edit Mode:** Uses the creator's own recorded audio cleanly via local `ffmpeg` (zero TTS call).

## How it works

1. Connects strictly **outbound over HTTPS** to Panfluence using your workspace-scoped worker token (saved with `0600` permissions in `~/.panfluence/config.json` when using `--install`).
2. Stores isolated runtime dependencies (`~/.panfluence/runtime/`), ONNX voice models (`~/.panfluence/models/`), and checkpointed job workspaces (`~/.panfluence/jobs/`).
3. Polls for queued `local_worker` jobs in **your workspace only**, downloads signed job inputs, synthesizes/extracts local audio, runs local authoring (`claude` / `codex` with `--resume`), renders `1080x1920` 30fps video locally (`Chromium` + `ffmpeg`), uploads `reel.mp4` via a short-lived signed PUT URL with retry, and cleans up temp files after confirmed completion.
