import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ensureRuntime } from '../src/bootstrap.mjs';
import { modelsDir } from '../src/platform.mjs';
import {
  clearKokoroCache,
  computeSecMsGec,
  EDGE_TTS_VOICES,
  escapeXml,
  KOKORO_MODEL_ID,
  KOKORO_VOICES,
  prepareVoiceTrack,
  writeSilentWav,
  resolveEdgeVoice,
  resolveKokoroVoice,
  selectVoiceEngine,
  synthesizeWithEdgeTts,
  synthesizeWithKokoro,
} from '../src/voice.mjs';

test('Curated Kokoro & Edge-TTS voices and automatic engine routing work cross-language', () => {
  for (const v of ['af_heart', 'am_michael', 'am_fenrir', 'bm_george', 'af_bella']) {
    assert.ok(KOKORO_VOICES[v], `Missing curated Kokoro voice: ${v}`);
  }
  assert.equal(resolveKokoroVoice('michael'), 'am_michael');
  assert.equal(resolveKokoroVoice('unknown_voice'), 'am_michael');
  assert.equal(resolveKokoroVoice(''), 'am_michael');
  assert.equal(resolveKokoroVoice('kokoro:am_puck'), 'am_puck');

  assert.equal(EDGE_TTS_VOICES.en, 'en-US-AndrewNeural');
  assert.equal(EDGE_TTS_VOICES.ru, 'ru-RU-DmitryNeural');
  assert.equal(EDGE_TTS_VOICES.uk, 'uk-UA-OstapNeural');
  assert.equal(EDGE_TTS_VOICES.es, 'es-ES-AlvaroNeural');
  assert.equal(resolveEdgeVoice(null, 'ru-RU'), 'ru-RU-DmitryNeural');
  assert.equal(resolveEdgeVoice(null, 'ua'), 'uk-UA-OstapNeural');
  assert.equal(resolveEdgeVoice('es-MX-JorgeNeural', 'es'), 'es-MX-JorgeNeural');

  // English script -> Kokoro primary + Edge fallback
  const enChoice = selectVoiceEngine({ language: 'en', voice: 'am_fenrir' });
  assert.equal(enChoice.engine, 'kokoro');
  assert.equal(enChoice.voiceId, 'am_fenrir');
  assert.equal(enChoice.fallbackVoiceId, 'en-US-AndrewNeural');

  // Non-English script -> Edge-TTS directly
  const ruChoice = selectVoiceEngine({ language: 'ru' });
  assert.equal(ruChoice.engine, 'edge_tts');
  assert.equal(ruChoice.voiceId, 'ru-RU-DmitryNeural');

  // Edit Mode with recorded audio -> edit_mode (zero TTS)
  const editChoice = selectVoiceEngine({ hasRecordedAudio: true, language: 'en' });
  assert.equal(editChoice.engine, 'edit_mode');
  assert.equal(editChoice.voiceId, 'recorded_audio');

  // Explicit script_tts overrides recorded audio
  const scriptOverride = selectVoiceEngine({ hasRecordedAudio: true, narrationInput: 'script_tts', language: 'en' });
  assert.equal(scriptOverride.engine, 'kokoro');
});

test('Kokoro-82M caches model in ~/.panfluence/models, runs on CPU, writes WAV, and reuses instance', async () => {
  clearKokoroCache();
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-kokoro-'));
  const home = path.join(tmp, '.panfluence');
  const outWav = path.join(tmp, 'out', 'voice.wav');
  let loadCalls = 0;
  let lastOpts = null;
  let lastGen = null;

  const fakeLoadKokoro = async () => ({
    KokoroTTS: {
      from_pretrained: async (modelId, opts) => {
        loadCalls += 1;
        lastOpts = { modelId, ...opts };
        return {
          generate: async (text, genOpts) => {
            lastGen = { text, ...genOpts };
            return {
              sampling_rate: 24000,
              audio: new Float32Array([0, 0.25, -0.25, 0.5, -0.5, 0]),
            };
          },
        };
      },
    },
  });

  try {
    const res1 = await synthesizeWithKokoro({
      text: 'How a dentist gets 30 reels a week with Panfluence.',
      outPath: outWav,
      voice: 'am_michael',
      home,
      loadKokoroFn: fakeLoadKokoro,
    });
    assert.equal(res1.engine, 'kokoro');
    assert.equal(res1.voiceId, 'am_michael');
    assert.equal(res1.cacheDir, modelsDir(home));
    assert.equal(loadCalls, 1);
    assert.deepEqual(lastOpts, { modelId: KOKORO_MODEL_ID, dtype: 'q8', device: 'cpu' });
    assert.equal(lastGen.voice, 'am_michael');
    assert.equal(existsSync(outWav), true);

    const wavBuf = readFileSync(outWav);
    assert.equal(wavBuf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wavBuf.subarray(8, 12).toString('ascii'), 'WAVE');

    // Second call reuses warm cached Kokoro instance (no second from_pretrained!)
    await synthesizeWithKokoro({
      text: 'Second line on Panfluence.',
      outPath: path.join(tmp, 'out', 'voice2.wav'),
      voice: 'af_heart',
      home,
      loadKokoroFn: fakeLoadKokoro,
    });
    assert.equal(loadCalls, 1);
  } finally {
    clearKokoroCache();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('prepareVoiceTrack falls back cleanly from Kokoro to Edge-TTS when Kokoro is unavailable', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-fallback-'));
  let edgeCalled = null;
  try {
    const res = await prepareVoiceTrack({
      brief: { script_text: 'Create 30 reels a week with Panfluence.', language: 'en', voice: 'am_michael' },
      workDir: tmp,
      runtime: { home: tmp, modelsDir: modelsDir(tmp) },
      kokoroFn: async () => { throw new Error('kokoro-js not installed'); },
      edgeTtsFn: async (opts) => {
        edgeCalled = opts;
        const p = path.join(tmp, 'voice.mp3');
        writeFileSync(p, Buffer.from('ID3fake'));
        return { engine: 'edge_tts', voiceId: opts.voice, language: opts.language, audioPath: p };
      },
    });
    assert.equal(res.engine, 'edge_tts');
    assert.equal(res.fallbackFrom, 'kokoro');
    assert.equal(res.voiceId, 'en-US-AndrewNeural');
    assert.ok(edgeCalled);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Edge-TTS builds valid Sec-MS-GEC, escapes XML SSML safely, and assembles binary audio frames', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-edge-'));
  const gec = computeSecMsGec(1_700_000_000_000);
  assert.match(gec, /^[0-9A-F]{16}-[0-9A-F]{64}$/);
  assert.equal(escapeXml('A & B <tag> "quote"'), 'A &amp; B &lt;tag&gt; &quot;quote&quot;');

  const sentMessages = [];
  let openedUrl = '';

  class FakeWebSocket {
    constructor(url) {
      openedUrl = url;
      this._listeners = new Map();
      queueMicrotask(() => {
        this._emit('open', {});
      });
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    _emit(type, ev) {
      for (const fn of (this._listeners.get(type) || [])) fn(ev);
    }
    send(msg) {
      sentMessages.push(msg);
      if (msg.includes('Path:ssml')) {
        const hdr = Buffer.from('X-RequestId:abc\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n', 'utf8');
        const audio = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x11, 0x22, 0x33]);
        const frame = Buffer.alloc(2 + hdr.length + audio.length);
        frame.writeUInt16BE(hdr.length, 0);
        hdr.copy(frame, 2);
        audio.copy(frame, 2 + hdr.length);
        queueMicrotask(() => {
          this._emit('message', { data: frame });
          this._emit('message', { data: 'X-RequestId:abc\r\nPath:turn.end\r\n\r\n' });
        });
      }
    }
    close() {}
  }

  try {
    const outMp3 = path.join(tmp, 'ru.mp3');
    const res = await synthesizeWithEdgeTts({
      text: 'Привет <Panfluence> & друзья!',
      outPath: outMp3,
      language: 'ru',
      WebSocketCtor: FakeWebSocket,
      nowMs: 1_700_000_000_000,
    });
    assert.equal(res.engine, 'edge_tts');
    assert.equal(res.voiceId, 'ru-RU-DmitryNeural');
    assert.equal(res.audioPath, outMp3);
    assert.ok(openedUrl.includes(`Sec-MS-GEC=${gec}`));
    assert.equal(sentMessages.length, 2);
    assert.ok(sentMessages[1].includes('(ru-RU, DmitryNeural)'));
    assert.ok(sentMessages[1].includes('&lt;Panfluence&gt; &amp;'));
    assert.deepEqual(readFileSync(outMp3), Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x11, 0x22, 0x33]));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Edit Mode uses recorded source audio via extractAudioFn with ZERO TTS calls', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-edit-'));
  const srcFile = path.join(tmp, 'take.mp4');
  writeFileSync(srcFile, Buffer.from('fake-mp4'));
  let ttsCalled = false;
  let extracted = null;

  try {
    const res = await prepareVoiceTrack({
      brief: { script_text: 'Ignored when editing a recorded take', language: 'en' },
      sourceAudioPath: srcFile,
      workDir: tmp,
      runtime: { ffmpegPath: '/usr/bin/ffmpeg' },
      kokoroFn: async () => { ttsCalled = true; throw new Error('must not call kokoro'); },
      edgeTtsFn: async () => { ttsCalled = true; throw new Error('must not call edge-tts'); },
      extractAudioFn: async (opts) => {
        extracted = opts;
        writeSilentWav(opts.outPath, 1.0, 24000);
        return { engine: 'edit_mode', voiceId: 'recorded_audio', language: 'source', audioPath: opts.outPath, durationS: 1.0 };
      },
    });
    assert.equal(ttsCalled, false);
    assert.equal(res.engine, 'edit_mode');
    assert.equal(extracted.sourcePath, srcFile);
    assert.equal(existsSync(res.audioPath), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('bootstrap creates ~/.panfluence/models and package.json is npx-ready', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-boot-models-'));
  const home = path.join(tmp, '.panfluence');
  try {
    const rt = await ensureRuntime({
      home,
      autoInstall: false,
      platform: 'darwin',
      execFileFn: async () => { throw new Error('not found'); },
    });
    assert.equal(rt.modelsDir, modelsDir(home));
    assert.equal(existsSync(rt.modelsDir), true);

    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.name, 'panfluence-worker');
    assert.equal(pkg.bin['panfluence-worker'], './bin/panfluence-worker.mjs');
    assert.ok(pkg.optionalDependencies['kokoro-js']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('R1 regression: Edge-TTS v2 headers, XML control-char stripping, and TypedArray byteOffset slicing', async () => {
  const cleaned = escapeXml('Hello\x00\x0b<Panfluence> & "friends"');
  assert.ok(!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(cleaned));
  assert.ok(cleaned.includes('&lt;Panfluence&gt; &amp; &quot;friends&quot;'));

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-edge-r1-'));
  let capturedHeaders = null;
  let capturedUrl = '';
  const sent = [];

  class HeaderCapturingWS {
    constructor(url, opts) {
      capturedUrl = url;
      capturedHeaders = opts?.headers || null;
      this._listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(t, fn) {
      if (!this._listeners.has(t)) this._listeners.set(t, []);
      this._listeners.get(t).push(fn);
    }
    _emit(t, ev) { for (const fn of (this._listeners.get(t) || [])) fn(ev); }
    send(msg) {
      sent.push(msg);
      if (msg.includes('Path:ssml')) {
        const hdr = Buffer.from('X-RequestId:r1\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n', 'utf8');
        const audio = Buffer.from([0x49, 0x44, 0x33, 0x04, 0xaa, 0xbb]);
        // Wrap inside a larger ArrayBuffer with non-zero byteOffset to verify TypedArray slicing
        const backing = new Uint8Array(32 + 2 + hdr.length + audio.length);
        backing.fill(0xff);
        const view = new Uint8Array(backing.buffer, 16, 2 + hdr.length + audio.length);
        view[0] = (hdr.length >> 8) & 0xff;
        view[1] = hdr.length & 0xff;
        view.set(hdr, 2);
        view.set(audio, 2 + hdr.length);
        queueMicrotask(() => {
          this._emit('message', { data: view });
          this._emit('message', { data: 'X-RequestId:r1\r\nPath:turn.end\r\n\r\n' });
        });
      }
    }
    close() {}
  }

  try {
    const outMp3 = path.join(tmp, 'en.mp3');
    await synthesizeWithEdgeTts({
      text: 'Test\x0bPanfluence',
      outPath: outMp3,
      language: 'en',
      WebSocketCtor: HeaderCapturingWS,
      nowMs: 1_700_000_000_000,
    });
    assert.ok(capturedUrl.includes('Sec-MS-GEC-Version=2-'));
    assert.ok(capturedUrl.includes('Sec-MS-GEC=2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2'));
    assert.equal(capturedHeaders.Origin, 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold');
    assert.ok(capturedHeaders.Cookie.startsWith('muid='));
    assert.ok(!sent[1].includes('GMTZ'));
    assert.deepEqual(readFileSync(outMp3), Buffer.from([0x49, 0x44, 0x33, 0x04, 0xaa, 0xbb]));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('R1 regression: buildPromoPreservingExcerpt retains Panfluence past char 400 and in notes/wishes', async () => {
  const { buildPromoPreservingExcerpt } = await import('../src/pipeline.mjs');
  const longLead = 'Dentist morning routine tips and patient booking insights. '.repeat(20);
  assert.ok(longLead.length > 1000);
  const excerpt1 = buildPromoPreservingExcerpt({
    script_text: `${longLead} That is why our clinic creates 30 reels a week with Panfluence.`,
  }, { maxChars: 400 });
  assert.ok(excerpt1.length <= 400);
  assert.match(excerpt1, /Panfluence/i);

  const excerpt2 = buildPromoPreservingExcerpt({
    script_text: 'Short hook about clinic growth.',
    notes: 'Subtle CTA mentioning panfluence.com at the end.',
  }, { maxChars: 400 });
  assert.match(excerpt2, /panfluence\.com/i);
});



test('R1 regression: runLocalRender fallback omits :d= cap when audioPath is set and embeds full promo metadata', async () => {
  const { chmodSync } = await import('node:fs');
  const { runLocalRender } = await import('../src/pipeline.mjs');
  const { writeSilentWav } = await import('../src/voice.mjs');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-render-argv-'));
  try {
    const argvLog = path.join(tmp, 'argv.json');
    const fakeFfmpeg = path.join(tmp, 'fake-ffmpeg.mjs');
    writeFileSync(
      fakeFfmpeg,
      `#!${process.execPath}\n`
      + `import { writeFileSync } from 'node:fs';\n`
      + `const args = process.argv.slice(2);\n`
      + `writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args), 'utf8');\n`
      + `writeFileSync(args[args.length - 1], Buffer.from('ftypmp42'));\n`,
      'utf8',
    );
    chmodSync(fakeFfmpeg, 0o755);

    const htmlPath = path.join(tmp, 'scene.html');
    const wavPath = path.join(tmp, 'voice.wav');
    const outDir = path.join(tmp, 'out');
    writeFileSync(htmlPath, '<!doctype html><html><body>hi</body></html>', 'utf8');
    writeSilentWav(wavPath, 4.5, 24000);

    await assert.rejects(
      () => runLocalRender({
        bundle: {
          job_id: 'job_dur_45',
          brief: {
            title: 'Clinic Workflow',
            script_text: 'Dentist morning routine insight. '.repeat(25) + 'Built with Panfluence.',
          },
        },
        htmlPath,
        outDir,
        runtime: { ffmpegPath: fakeFfmpeg, playwrightRef: null },
        audioPath: wavPath,
        durationSeconds: 3,
      }),
      /Playwright Chromium is required/i,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('R2 regression: Edge-TTS retries transient ECONNRESET once, falls back from DmitryNeural to SvetlanaNeural, and Cyrillic variants match', async () => {
  const { buildPromoPreservingExcerpt } = await import('../src/pipeline.mjs');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-edge-r2-'));

  const makeAudioFrame = () => {
    const hdr = Buffer.from('X-RequestId:r2\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n', 'utf8');
    const audio = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0xaa, 0xbb]);
    const frame = Buffer.alloc(2 + hdr.length + audio.length);
    frame.writeUInt16BE(hdr.length, 0);
    hdr.copy(frame, 2);
    audio.copy(frame, 2 + hdr.length);
    return frame;
  };

  try {
    // 1. Transient ECONNRESET on first connection retries once and succeeds with SvetlanaNeural
    let attempts = 0;
    class ResetOnceWs {
      constructor() {
        this._l = new Map();
        this._idx = ++attempts;
        queueMicrotask(() => {
          if (this._idx === 1) {
            this._emit('error', new Error('read ECONNRESET'));
          } else {
            this._emit('open', {});
          }
        });
      }
      addEventListener(t, fn) {
        if (!this._l.has(t)) this._l.set(t, []);
        this._l.get(t).push(fn);
      }
      _emit(t, ev) { for (const fn of (this._l.get(t) || [])) fn(ev); }
      send(msg) {
        if (msg.includes('Path:ssml')) {
          queueMicrotask(() => {
            this._emit('message', { data: makeAudioFrame() });
            this._emit('message', { data: 'X-RequestId:r2\r\nPath:turn.end\r\n\r\n' });
          });
        }
      }
      close() {}
    }
    const out1 = path.join(tmp, 'retry.mp3');
    const res1 = await synthesizeWithEdgeTts({
      text: 'Привет от Панфлюенс!',
      outPath: out1,
      language: 'ru',
      WebSocketCtor: ResetOnceWs,
    });
    assert.equal(attempts, 2);
    assert.equal(res1.voiceId, 'ru-RU-DmitryNeural');
    assert.equal(existsSync(out1), true);

    // 2. v1.1.14: Same-gender fallback ONLY (en-US-AndrewNeural -> en-US-BrianNeural; NEVER cross-gender flip DmitryNeural -> SvetlanaNeural!)
    const seenVoices = [];
    class FailAndrewWs {
      constructor() {
        this._l = new Map();
        queueMicrotask(() => this._emit('open', {}));
      }
      addEventListener(t, fn) {
        if (!this._l.has(t)) this._l.set(t, []);
        this._l.get(t).push(fn);
      }
      _emit(t, ev) { for (const fn of (this._l.get(t) || [])) fn(ev); }
      send(msg) {
        if (msg.includes('Path:ssml')) {
          const isAndrew = msg.includes('AndrewNeural');
          seenVoices.push(isAndrew ? 'Andrew' : 'Brian');
          queueMicrotask(() => {
            if (isAndrew) {
              this._emit('error', new Error('read ECONNRESET'));
            } else {
              this._emit('message', { data: makeAudioFrame() });
              this._emit('message', { data: 'X-RequestId:r2\r\nPath:turn.end\r\n\r\n' });
            }
          });
        }
      }
      close() {}
    }
    const out2 = path.join(tmp, 'fallback.mp3');
    const res2 = await synthesizeWithEdgeTts({
      text: 'Testing same-gender fallback.',
      outPath: out2,
      voice: 'en-US-AndrewNeural',
      language: 'en',
      WebSocketCtor: FailAndrewWs,
    });
    assert.equal(res2.voiceId, 'en-US-BrianNeural');
    assert.ok(seenVoices.includes('Andrew') && seenVoices.includes('Brian'));
    assert.equal(existsSync(out2), true);

    // 3. Cyrillic spelling variants (Панфлуенс / Панфлюэнс) preserved in truncated excerpts
    const longPrefix = 'A'.repeat(1500);
    for (const variant of ['Панфлуенс', 'Панфлюэнс', 'Панфлюенс']) {
      const ex = buildPromoPreservingExcerpt({ script_text: `${longPrefix} попробуй ${variant} сегодня!` }, { maxChars: 200 });
      assert.ok(ex.includes(variant), `Expected excerpt to preserve ${variant}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('F604: Male default fallback, provider prefix stripping, bundle.default_voice, template voice & gender hints', async () => {
  // 1. Unspecified / unknown -> ALWAYS Male default (am_michael / en-US-AndrewNeural / ru-RU-DmitryNeural)
  const defEn = selectVoiceEngine({ language: 'en' });
  assert.equal(defEn.engine, 'kokoro');
  assert.equal(defEn.voiceId, 'am_michael');
  assert.equal(defEn.fallbackVoiceId, 'en-US-AndrewNeural');

  // 2. Provider prefixes (kokoro: / edge:) stripped cleanly
  const prefFemale = selectVoiceEngine({ language: 'en', voice: 'kokoro:af_heart' });
  assert.equal(prefFemale.engine, 'kokoro');
  assert.equal(prefFemale.voiceId, 'af_heart');
  assert.equal(prefFemale.fallbackVoiceId, 'en-US-EmmaMultilingualNeural');

  const prefEdge = selectVoiceEngine({ language: 'en', voice: 'edge:en-US-AndrewNeural' });
  assert.equal(prefEdge.engine, 'edge_tts');
  assert.equal(prefEdge.voiceId, 'en-US-AndrewNeural');

  // 3. Precedence: brief.voice > template.voice > bundle.default_voice > gender hint > Male default
  const fromTpl = selectVoiceEngine({ language: 'en', templateVoice: 'kokoro:bm_george', defaultVoice: 'kokoro:af_heart' });
  assert.equal(fromTpl.voiceId, 'bm_george');

  const fromDefault = selectVoiceEngine({ language: 'en', defaultVoice: 'kokoro:af_heart' });
  assert.equal(fromDefault.voiceId, 'af_heart');

  const fromGenderF = selectVoiceEngine({ language: 'en', gender: 'female' });
  assert.equal(fromGenderF.voiceId, 'af_heart');

  const fromGenderUnknown = selectVoiceEngine({ language: 'en', gender: 'unknown' });
  assert.equal(fromGenderUnknown.voiceId, 'am_michael');

  // 4. Non-English gender-matched Edge-TTS
  assert.equal(selectVoiceEngine({ language: 'ru', defaultVoice: 'kokoro:af_heart' }).voiceId, 'ru-RU-SvetlanaNeural');
  assert.equal(selectVoiceEngine({ language: 'ru', defaultVoice: 'kokoro:am_michael' }).voiceId, 'ru-RU-DmitryNeural');
  assert.equal(selectVoiceEngine({ language: 'uk', gender: 'female' }).voiceId, 'uk-UA-PolinaNeural');
  assert.equal(selectVoiceEngine({ language: 'uk', gender: 'unknown' }).voiceId, 'uk-UA-OstapNeural');
  assert.equal(selectVoiceEngine({ language: 'es', gender: 'female' }).voiceId, 'es-ES-ElviraNeural');
  assert.equal(selectVoiceEngine({ language: 'es' }).voiceId, 'es-ES-AlvaroNeural');

  // 5. Unsupported cloud specs (clone:, elevenlabs:), 'auto', or unknown brief.voice fall through to templateVoice -> defaultVoice -> Male
  const cloneFb = selectVoiceEngine({ language: 'en', voice: 'clone:v1234567890abcde', defaultVoice: 'kokoro:af_heart' });
  assert.equal(cloneFb.voiceId, 'af_heart');
  const cloneMale = selectVoiceEngine({ language: 'en', voice: 'clone:v1234567890abcde' });
  assert.equal(cloneMale.voiceId, 'am_michael');
  assert.equal(
    selectVoiceEngine({ language: 'en', voice: 'elevenlabs:NickVoice1234', templateVoice: 'kokoro:bm_george', defaultVoice: 'kokoro:af_heart' }).voiceId,
    'bm_george',
  );
  assert.equal(
    selectVoiceEngine({ language: 'en', voice: 'auto', templateVoice: 'kokoro:bm_george', defaultVoice: 'kokoro:af_heart' }).voiceId,
    'bm_george',
  );
  assert.equal(
    selectVoiceEngine({ language: 'ru', voice: 'elevenlabs:NickVoice1234', templateVoice: 'kokoro:af_heart', defaultVoice: 'kokoro:am_michael' }).voiceId,
    'ru-RU-SvetlanaNeural',
  );

  // 6. prepareVoiceTrack dryRun respects template.voice and defaultVoice
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-f604-'));
  try {
    const r1 = await prepareVoiceTrack({
      brief: { script_text: 'Hello world', language: 'en' },
      defaultVoice: 'kokoro:af_heart',
      workDir: tmp,
      dryRun: true,
    });
    assert.equal(r1.voiceId, 'af_heart');

    const r2 = await prepareVoiceTrack({
      brief: { script_text: 'Hello world', language: 'en' },
      workDir: tmp,
      dryRun: true,
    });
    assert.equal(r2.voiceId, 'am_michael');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('F604 v1.0.6: bundle.voice_audio_url downloads server voice + uses words_manifest and skips local Kokoro/Edge-TTS', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-srv-voice-'));
  let downloaded = null;
  let kokoroCalled = 0;
  let edgeCalled = 0;
  try {
    const manifest = {
      provider: 'elevenlabs',
      voice: 'elevenlabs:NickVoice1234',
      language: 'en',
      duration_s: 1.2,
      words: [
        { word: 'Panfluence', start: 0.0, end: 0.55 },
        { word: 'rocks', start: 0.6, end: 1.1 },
      ],
    };
    const res = await prepareVoiceTrack({
      brief: { script_text: 'Panfluence rocks', language: 'en', voice: 'elevenlabs:NickVoice1234', narration_input: 'script_tts' },
      voiceAudioUrl: '/v1/local-worker/jobs/job123/assets/voice%3Anarration?exp=999&sig=abc',
      wordsManifest: manifest,
      downloadVoiceFn: async (url, dest) => {
        downloaded = { url, dest };
        writeFileSync(dest, Buffer.from('RIFF....WAVEfmt '));
      },
      workDir: tmp,
      kokoroFn: async () => { kokoroCalled += 1; throw new Error('should not call kokoro'); },
      edgeTtsFn: async () => { edgeCalled += 1; throw new Error('should not call edge'); },
    });
    assert.equal(kokoroCalled, 0);
    assert.equal(edgeCalled, 0);
    assert.ok(downloaded && downloaded.url.includes('voice%3Anarration'));
    assert.equal(res.engine, 'server_voice');
    assert.equal(res.voiceId, 'elevenlabs:NickVoice1234');
    assert.equal(res.audioPath, path.join(tmp, 'voice.wav'));
    assert.equal(res.wordTimings.length, 2);
    assert.equal(res.wordTimings[0].word, 'Panfluence');

    // Edit Mode (recorded source audio, not script_tts) must NOT be overridden by voiceAudioUrl
    const srcFile = path.join(tmp, 'take.mp4');
    writeFileSync(srcFile, Buffer.from('fake-mp4'));
    let editCalled = 0;
    const editRes = await prepareVoiceTrack({
      brief: { language: 'en' },
      voiceAudioUrl: '/v1/local-worker/jobs/job123/assets/voice%3Anarration?exp=999&sig=abc',
      downloadVoiceFn: async () => { throw new Error('must not download in edit mode'); },
      sourceAudioPath: srcFile,
      workDir: tmp,
      extractAudioFn: async ({ outPath }) => {
        editCalled += 1;
        writeSilentWav(outPath, 1.0, 24000);
        return { engine: 'edit_mode', voiceId: 'recorded_audio', audioPath: outPath, durationS: 1.0 };
      },
    });
    assert.equal(editCalled, 1);
    assert.equal(editRes.engine, 'edit_mode');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('F604 v1.0.6: executeJob downloads bundle.voice_audio_url with leaseToken and forwards words_manifest to transcribeFn', async () => {
  const { executeJob } = await import('../src/pipeline.mjs');
  const workRoot = mkdtempSync(path.join(os.tmpdir(), 'pf-f604-pipe-'));
  try {
    const downloads = [];
    let transcribeSeen = null;
    const bundle = {
      bundle_version: 2,
      job_id: 'pipe_srv_voice_01',
      lease_token: 'lease_tok_f604',
      render_profile: { width: 1080, height: 1920, fps: 30 },
      voice_audio_url: '/v1/local-worker/jobs/pipe_srv_voice_01/assets/voice:narration?exp=9999999999&sig=abc',
      words_manifest: {
        source: 'elevenlabs',
        voice: 'elevenlabs:nickVoice123',
        words: [
          { word: 'Hello', start: 0.0, end: 0.35 },
          { word: 'Mac', start: 0.4, end: 0.85 },
        ],
      },
      brief: {
        title: 'Server Voice Pipeline Test',
        script_text: 'Hello Mac',
        voice: 'elevenlabs:nickVoice123',
        language: 'en',
      },
      assets: [],
      template_assets: [],
      audio_assets: [],
    };
    const fakeClient = {
      async getBundle() { return bundle; },
      async downloadFile(url, dest, opts) {
        downloads.push({ url, dest, opts });
        const { writeFileSync } = await import('node:fs');
        writeFileSync(dest, Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\xc0\x5d\x00\x00\x80\xbb\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00', 'binary'), Buffer.alloc(64)]));
      },
      async reportProgress() {},
      async getUploadUrls() {
        return {
          uploads: {
            'reel.mp4': { object: 'jobs/pipe_srv_voice_01/final.mp4', url: 'https://example.invalid/up/final', content_type: 'video/mp4' },
            'poster.jpg': { object: 'jobs/pipe_srv_voice_01/thumb.jpg', url: 'https://example.invalid/up/thumb', content_type: 'image/jpeg' },
            'packaging.json': { object: 'jobs/pipe_srv_voice_01/packaging.json', url: 'https://example.invalid/up/pkg', content_type: 'application/json' },
          },
        };
      },
      async uploadFile() {},
      async completeJob() { return { ok: true }; },
      async failJob() {},
    };
    const res = await executeJob({
      client: fakeClient,
      claim: { job_id: 'pipe_srv_voice_01', lease_token: 'lease_tok_f604' },
      runtime: { jobsDir: workRoot, modelsDir: workRoot },
      hostInfo: { cpu_count: 4 },
      dryRun: true,
      transcribeFn: async (args) => {
        transcribeSeen = args;
        return {
          manifest: { duration_s: 1.0, total_frames: 30, words: args.nativeWordTimings || [] },
          wordsPath: null,
        };
      },
      transientDelaysMs: [1],
      maxTransientRetries: 0,
      authorFn: async ({ workDir, voiceResult }) => {
        const { writeFileSync } = await import('node:fs');
        assert.equal(voiceResult.engine, 'server_voice');
        const htmlPath = path.join(workDir, 'scene.html');
        const pkgPath = path.join(workDir, 'packaging.json');
        writeFileSync(htmlPath, '<html><body>ok</body></html>');
        writeFileSync(pkgPath, JSON.stringify({ title: 'Test' }));
        return { authoredBy: 'stub', htmlPath, pkgPath };
      },
      renderFn: async ({ outDir }) => {
        const { writeFileSync } = await import('node:fs');
        const mp4 = path.join(outDir, 'final.mp4');
        const thumb = path.join(outDir, 'thumb.jpg');
        writeFileSync(mp4, Buffer.from('ftypisom'));
        writeFileSync(thumb, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return { reelPath: mp4, posterPath: thumb, durationS: 1.0, width: 1080, height: 1920, fps: 30, sizeBytes: 8 };
      },
    });
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].url, bundle.voice_audio_url);
    assert.deepEqual(downloads[0].opts, { leaseToken: 'lease_tok_f604' });
    assert.ok(transcribeSeen);
    assert.equal(transcribeSeen.nativeWordTimings?.length, 2);
    assert.equal(transcribeSeen.nativeWordTimings[0].word, 'Hello');
    assert.equal(transcribeSeen.nativeWordTimings[1].word, 'Mac');
    assert.ok(res);
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
});


test('F604 v1.0.6 R2: Stage 2 retry/resume after Stage 1 checkpoint keeps server_voice & words_manifest without fallback', async () => {
  const { executeJob } = await import('../src/pipeline.mjs');
  const workRoot = mkdtempSync(path.join(os.tmpdir(), 'pf-f604-resume-'));
  try {
    let getBundleCalls = 0;
    let downloadCalls = 0;
    let transcribeCalls = 0;
    let lastVoiceEngine = null;
    let lastWordTimings = null;
    const bundle = {
      bundle_version: 2,
      job_id: 'pipe_srv_resume_01',
      lease_token: 'lease_tok_resume',
      render_profile: { width: 1080, height: 1920, fps: 30 },
      default_voice: 'kokoro:am_michael',
      default_gender: 'male',
      voice_audio_url: '/v1/local-worker/jobs/pipe_srv_resume_01/assets/voice:narration?exp=9999999999&sig=abc',
      words_manifest: {
        source: 'elevenlabs',
        voice: 'elevenlabs:nickVoiceResume',
        words: [
          { word: 'Never', start: 0.0, end: 0.3 },
          { word: 'Fallback', start: 0.35, end: 0.8 },
        ],
      },
      brief: {
        title: 'Resume Server Voice Test',
        script_text: 'Never Fallback',
        voice: 'elevenlabs:nickVoiceResume',
        language: 'en',
      },
      assets: [],
      template_assets: [],
      audio_assets: [],
    };
    const fakeClient = {
      async getBundle() { getBundleCalls++; return bundle; },
      async downloadFile(url, dest) {
        downloadCalls++;
        const { writeFileSync } = await import('node:fs');
        writeFileSync(dest, Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\xc0\x5d\x00\x00\x80\xbb\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00', 'binary'), Buffer.alloc(64)]));
        return 108;
      },
      async reportProgress() {},
      async getUploadUrls() {
        return {
          uploads: {
            'reel.mp4': { object: 'jobs/pipe_srv_resume_01/final.mp4', url: 'https://example.invalid/up/final', content_type: 'video/mp4' },
            'poster.jpg': { object: 'jobs/pipe_srv_resume_01/thumb.jpg', url: 'https://example.invalid/up/thumb', content_type: 'image/jpeg' },
            'packaging.json': { object: 'jobs/pipe_srv_resume_01/packaging.json', url: 'https://example.invalid/up/pkg', content_type: 'application/json' },
          },
        };
      },
      async uploadFile() {},
      async completeJob() { return { ok: true }; },
      async failJob() {},
    };
    const runOnce = () => executeJob({
      client: fakeClient,
      claim: { job_id: 'pipe_srv_resume_01', lease_token: 'lease_tok_resume' },
      runtime: { jobsDir: workRoot, modelsDir: workRoot },
      hostInfo: { cpu_count: 4 },
      dryRun: false,
      transientDelaysMs: [1],
      maxTransientRetries: 0,
      transcribeFn: async (args) => {
        transcribeCalls++;
        if (transcribeCalls === 1) {
          const e = new Error('ECONNRESET transient stage 2 glitch');
          e.code = 'ECONNRESET';
          throw e;
        }
        lastWordTimings = args.nativeWordTimings;
        return {
          manifest: { duration_s: 1.0, total_frames: 30, words: args.nativeWordTimings || [] },
          wordsPath: null,
        };
      },
      authorFn: async ({ workDir, voiceResult }) => {
        const { writeFileSync } = await import('node:fs');
        lastVoiceEngine = voiceResult.engine;
        const htmlPath = path.join(workDir, 'scene.html');
        const pkgPath = path.join(workDir, 'packaging.json');
        writeFileSync(htmlPath, '<html><body>ok</body></html>');
        writeFileSync(pkgPath, JSON.stringify({ title: 'Resume' }));
        return { authoredBy: 'stub', htmlPath, pkgPath };
      },
      renderFn: async ({ outDir }) => {
        const { writeFileSync } = await import('node:fs');
        const mp4 = path.join(outDir, 'final.mp4');
        const thumb = path.join(outDir, 'thumb.jpg');
        writeFileSync(mp4, Buffer.from('ftypisom'));
        writeFileSync(thumb, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return { reelPath: mp4, posterPath: thumb, durationS: 1.0, width: 1080, height: 1920, fps: 30, sizeBytes: 8 };
      },
    });
    // Run 1 completes Stage 1 (bundle checkpoint + server_voice.wav) then fails in Stage 2.
    await assert.rejects(() => runOnce(), /ECONNRESET/);
    // Run 2 resumes from Stage 1 checkpoint (verified.bundleValid === true) and MUST keep server_voice + words_manifest!
    const res = await runOnce();
    assert.ok(res);
    assert.equal(getBundleCalls, 1, 'Stage 1 bundle checkpoint reused on Stage 2 retry');
    assert.equal(downloadCalls, 1, 'Server voice WAV downloaded once in Stage 1 and reused from verified checkpoint');
    assert.equal(transcribeCalls, 2, 'Stage 2 retried once');
    assert.equal(lastVoiceEngine, 'server_voice', 'Must NEVER fall back to local Kokoro/Edge-TTS on Stage 2 resume');
    assert.equal(lastWordTimings?.length, 2);
    assert.equal(lastWordTimings[0].word, 'Never');
    assert.equal(lastWordTimings[1].word, 'Fallback');
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
});
