#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

const BANNER = '// SPDX-License-Identifier: LicenseRef-Panfluence-Proprietary — Copyright (c) Panfluence. All Rights Reserved. Unauthorized copying, reverse engineering, decompilation, modification, redistribution, or derivative works strictly prohibited.';

const EXTERNALS = [
  'playwright',
  'three',
  'kokoro-js',
  '@huggingface/transformers',
  'onnxruntime-node',
  'sharp',
];

function resolveEsbuildCmd() {
  const envBin = (process.env.ESBUILD_BIN || '').trim();
  if (envBin && existsSync(envBin)) return { cmd: envBin, prefixArgs: [] };
  const candidates = [
    path.join(ROOT, 'node_modules', '.bin', 'esbuild'),
    '/home/ubuntu/REELFACTORY/node_modules/.bin/esbuild',
  ];
  for (const c of candidates) {
    if (existsSync(c)) return { cmd: c, prefixArgs: [] };
  }
  return { cmd: 'npx', prefixArgs: ['--no-install', 'esbuild'] };
}

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

const { cmd, prefixArgs } = resolveEsbuildCmd();
const entryPoints = [
  { inFile: 'bin/panfluence-worker.mjs', outFile: 'dist/cli.mjs', executable: true },
  { inFile: 'src/voice-worker.mjs', outFile: 'dist/voice-worker.mjs', executable: false },
  { inFile: 'src/whisper-worker.mjs', outFile: 'dist/whisper-worker.mjs', executable: false },
];

for (const ep of entryPoints) {
  const args = [
    ...prefixArgs,
    path.join(ROOT, ep.inFile),
    '--bundle',
    '--minify',
    '--platform=node',
    '--format=esm',
    '--target=node20',
    `--outfile=${path.join(ROOT, ep.outFile)}`,
    `--banner:js=${BANNER}`,
    ...EXTERNALS.map((ext) => `--external:${ext}`),
  ];
  execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });
  if (ep.executable) {
    try { chmodSync(path.join(ROOT, ep.outFile), 0o755); } catch {}
  }
  const sz = statSync(path.join(ROOT, ep.outFile)).size;
  console.log(`Built ${ep.outFile} (${sz} bytes)`);
}
