// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearKokoroCache, synthesizeWithKokoroInProcess } from './voice.mjs';

export const VOICE_WORKER_LOG_PREFIX = '__PF_VOICE_LOG__:';
export const VOICE_WORKER_RESULT_PREFIX = '__PF_VOICE_RESULT__:';
export const VOICE_WORKER_ERROR_PREFIX = '__PF_VOICE_ERROR__:';

let exiting = false;

function writeLine(prefix, payload, cb) {
  try {
    process.stdout.write(`\n${prefix}${JSON.stringify(payload)}\n`, cb);
  } catch {
    if (typeof cb === 'function') cb();
  }
}

async function readStdinUtf8() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function exitWithError(err) {
  if (exiting) return;
  exiting = true;
  const payload = {
    name: err?.name || 'Error',
    message: err?.message || String(err),
  };
  writeLine(VOICE_WORKER_ERROR_PREFIX, payload, () => {
    process.exit(1);
  });
}

export async function runVoiceWorkerMain() {
  const raw = (await readStdinUtf8()).trim();
  if (!raw) {
    throw new Error('voice-worker received empty stdin payload');
  }
  const req = JSON.parse(raw);
  if (req?.op && req.op !== 'kokoro') {
    throw new Error(`Unsupported voice-worker op: ${req.op}`);
  }
  const result = await synthesizeWithKokoroInProcess({
    text: req.text,
    outPath: req.outPath,
    voice: req.voice,
    home: req.home,
    rtDir: req.rtDir,
    cacheDir: req.cacheDir,
    modelId: req.modelId,
    dtype: req.dtype,
    log: (msg) => {
      writeLine(VOICE_WORKER_LOG_PREFIX, String(msg));
    },
  });
  clearKokoroCache();
  exiting = true;
  writeLine(VOICE_WORKER_RESULT_PREFIX, result, () => {
    process.exit(0);
  });
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (path.basename(selfPath).toLowerCase() !== 'voice-worker.mjs') return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(selfPath);
  }
}

if (isMainModule()) {
  process.stdout.on('error', () => {
    process.exit(1);
  });
  process.on('uncaughtException', (err) => {
    exitWithError(err);
  });
  process.on('unhandledRejection', (reason) => {
    exitWithError(reason instanceof Error ? reason : new Error(String(reason)));
  });
  runVoiceWorkerMain().catch(exitWithError);
}
