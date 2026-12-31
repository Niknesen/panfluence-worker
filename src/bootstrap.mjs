// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { execFile as execFileCb } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  buildSpawnSpec,
  detectCommand,
  jobsDir,
  modelsDir,
  panfluenceHome,
  runtimeDir,
} from './platform.mjs';

const execFileAsync = promisify(execFileCb);

async function tryImportFfmpegStatic(rtDir) {
  const candidate = path.join(rtDir, 'node_modules', 'ffmpeg-static', 'index.js');
  if (!existsSync(candidate)) return null;
  try {
    const mod = await import(pathToFileURL(candidate).href);
    const bin = mod.default || mod;
    return typeof bin === 'string' && existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

async function tryImportPlaywright(rtDir) {
  const localEntry = path.join(rtDir, 'node_modules', 'playwright', 'index.mjs');
  const localCjs = path.join(rtDir, 'node_modules', 'playwright', 'index.js');
  for (const p of [localEntry, localCjs]) {
    if (existsSync(p)) {
      return p;
    }
  }
  try {
    await import('playwright');
    try {
      const req = createRequire(import.meta.url);
      const resolved = req.resolve('playwright');
      if (resolved && existsSync(resolved)) return resolved;
    } catch {}
    try {
      if (typeof import.meta.resolve === 'function') {
        const resolvedUrl = await import.meta.resolve('playwright');
        if (resolvedUrl && resolvedUrl.startsWith('file://')) {
          const fsPath = fileURLToPath(resolvedUrl);
          if (existsSync(fsPath)) return fsPath;
        }
      }
    } catch {}
    return 'playwright';
  } catch {
    return null;
  }
}

export function tryLocateThreeVendor(rtDir) {
  const candidates = [
    path.join(rtDir, 'node_modules', 'three'),
  ];
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'build', 'three.module.js')) || existsSync(path.join(dir, 'three.module.js'))) {
      return dir;
    }
  }
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve('three/package.json');
    const pkgDir = path.dirname(pkgPath);
    if (existsSync(path.join(pkgDir, 'build', 'three.module.js'))) return pkgDir;
  } catch {}
  return null;
}

async function tryImportKokoro(rtDir) {
  const candidates = [
    path.join(rtDir, 'node_modules', 'kokoro-js', 'dist', 'kokoro.js'),
    path.join(rtDir, 'node_modules', 'kokoro-js', 'index.js'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  // Resolve kokoro-js WITHOUT importing onnxruntime-node native bindings into the parent daemon.
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve('kokoro-js/package.json');
    if (pkgPath && existsSync(pkgPath)) return 'kokoro-js';
  } catch {}
  try {
    if (typeof import.meta.resolve === 'function') {
      const resolved = await import.meta.resolve('kokoro-js');
      if (resolved) return 'kokoro-js';
    }
  } catch {}
  return null;
}


export async function tryImportTransformers(rtDir) {
  const candidates = [
    path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs'),
    path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.js'),
    path.join(rtDir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.cjs'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  // Resolve @huggingface/transformers WITHOUT importing onnxruntime-node native bindings into the parent daemon.
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve('@huggingface/transformers/package.json');
    if (pkgPath && existsSync(pkgPath)) return '@huggingface/transformers';
  } catch {}
  try {
    if (typeof import.meta.resolve === 'function') {
      const resolved = await import.meta.resolve('@huggingface/transformers');
      if (resolved) return '@huggingface/transformers';
    }
  } catch {}
  return null;
}

export async function ensureRuntime({
  home = panfluenceHome(),
  autoInstall = true,
  platform = process.platform,
  execFileFn = execFileAsync,
  log = () => {},
} = {}) {
  mkdirSync(home, { recursive: true });
  mkdirSync(jobsDir(home), { recursive: true });
  const mDir = modelsDir(home);
  mkdirSync(mDir, { recursive: true });
  const rtDir = runtimeDir(home);
  mkdirSync(rtDir, { recursive: true });

  const rtPkg = path.join(rtDir, 'package.json');
  if (!existsSync(rtPkg)) {
    writeFileSync(rtPkg, JSON.stringify({ name: 'panfluence-worker-runtime', private: true }, null, 2) + '\n', 'utf8');
  }

  let ffmpegPath = await detectCommand('ffmpeg', { platform, execFileFn });
  if (!ffmpegPath) {
    ffmpegPath = await tryImportFfmpegStatic(rtDir);
  }
  let playwrightRef = await tryImportPlaywright(rtDir);
  let kokoroRef = await tryImportKokoro(rtDir);
  let transformersRef = await tryImportTransformers(rtDir);
  let threeVendorDir = tryLocateThreeVendor(rtDir);

  if (autoInstall && (!ffmpegPath || !playwrightRef)) {
    const npmCmd = await detectCommand('npm', { platform, execFileFn });
    const toInstall = [];
    if (!ffmpegPath) toInstall.push('ffmpeg-static');
    if (!playwrightRef) toInstall.push('playwright');
    if (npmCmd && toInstall.length) {
      log(`Installing local runtime dependencies (${toInstall.join(', ')}) into ${rtDir}...`);
      const spec = buildSpawnSpec(npmCmd, ['install', '--no-audit', '--no-fund', '--prefix', rtDir, ...toInstall], { platform });
      await execFileFn(spec.command, spec.args, {
        timeout: 300_000,
        windowsHide: spec.windowsHide,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
      if (!ffmpegPath) {
        ffmpegPath = await tryImportFfmpegStatic(rtDir);
      }
      if (!playwrightRef) {
        playwrightRef = await tryImportPlaywright(rtDir);
        if (playwrightRef) {
          const npxCmd = await detectCommand('npx', { platform, execFileFn });
          if (npxCmd) {
            log('Installing Playwright Chromium browser binary into ~/.panfluence cache...');
            const pwSpec = buildSpawnSpec(npxCmd, ['playwright', 'install', 'chromium'], { platform });
            await execFileFn(pwSpec.command, pwSpec.args, {
              cwd: rtDir,
              timeout: 300_000,
              windowsHide: pwSpec.windowsHide,
              windowsVerbatimArguments: pwSpec.windowsVerbatimArguments,
            });
          }
        }
      }
    }
  }

  if (autoInstall && !kokoroRef) {
    const npmCmd = await detectCommand('npm', { platform, execFileFn });
    if (npmCmd) {
      try {
        log(`Installing optional local CPU voice engine (kokoro-js) into ${rtDir}...`);
        const kSpec = buildSpawnSpec(npmCmd, ['install', '--no-audit', '--no-fund', '--prefix', rtDir, 'kokoro-js'], { platform });
        await execFileFn(kSpec.command, kSpec.args, {
          timeout: 300_000,
          windowsHide: kSpec.windowsHide,
          windowsVerbatimArguments: kSpec.windowsVerbatimArguments,
        });
        kokoroRef = await tryImportKokoro(rtDir);
        if (!transformersRef) {
          transformersRef = await tryImportTransformers(rtDir);
        }
      } catch (err) {
        log(`Optional kokoro-js install skipped (${err.message}); Edge-TTS neural fallback remains available.`);
      }
    }
  }

  if (autoInstall && !transformersRef) {
    const npmCmd = await detectCommand('npm', { platform, execFileFn });
    if (npmCmd) {
      try {
        log(`Installing optional local ONNX Whisper runtime (@huggingface/transformers) into ${rtDir}...`);
        const tfSpec = buildSpawnSpec(npmCmd, ['install', '--no-audit', '--no-fund', '--prefix', rtDir, '@huggingface/transformers'], { platform });
        await execFileFn(tfSpec.command, tfSpec.args, {
          timeout: 300_000,
          windowsHide: tfSpec.windowsHide,
          windowsVerbatimArguments: tfSpec.windowsVerbatimArguments,
        });
        transformersRef = await tryImportTransformers(rtDir);
      } catch (err) {
        log(`Optional @huggingface/transformers install skipped (${err.message}); local ONNX Whisper ASR unavailable.`);
      }
    }
  }

  if (autoInstall && !threeVendorDir) {
    const npmCmd = await detectCommand('npm', { platform, execFileFn });
    if (npmCmd) {
      try {
        log(`Installing offline Three.js r170 (three@0.170.0) into ${rtDir}...`);
        const tSpec = buildSpawnSpec(npmCmd, ['install', '--no-audit', '--no-fund', '--prefix', rtDir, 'three@0.170.0'], { platform });
        await execFileFn(tSpec.command, tSpec.args, {
          timeout: 180_000,
          windowsHide: tSpec.windowsHide,
          windowsVerbatimArguments: tSpec.windowsVerbatimArguments,
        });
        threeVendorDir = tryLocateThreeVendor(rtDir);
      } catch (err) {
        log(`Optional offline three@0.170.0 install skipped (${err.message}).`);
      }
    }
  }

  return {
    home,
    runtimeDir: rtDir,
    jobsDir: jobsDir(home),
    modelsDir: mDir,
    ffmpegPath,
    playwrightRef,
    kokoroRef,
    transformersRef,
    threeVendorDir,
  };
}
