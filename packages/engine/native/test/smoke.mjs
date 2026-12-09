// End-to-end smoke test: real wasm module, real GGUF, real audio.
//
//   node packages/engine/native/test/smoke.mjs \
//     --module packages/engine/native/build/out/transcribe.mjs \
//     --model .cache/engine-wasm/models/cohere-nano-Q4_K_M.gguf \
//     --audio .cache/engine-wasm/audio/pt-short.f32 --language pt --threads 1
//
// Audio input is raw little-endian Float32 mono 16 kHz (see make-audio.sh).
// Exit code 0 only if the transcription is non-empty; this is meant to run in
// CI/after a build, not to assert exact wording (models vary).
// Add --load-only to check model loading (e.g. an ECAPA language-ID model that
// cannot serve a transcription session) without running inference.

import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { TranscribeWasm } from '../wrapper/bindings.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const modulePath = resolve(arg('module', 'packages/engine/native/build/out/transcribe.mjs'));
const modelPath = resolve(arg('model', '.cache/engine-wasm/models/cohere-nano-Q4_K_M.gguf'));
const audioPath = resolve(arg('audio', '.cache/engine-wasm/audio/pt-short.f32'));
const language = arg('language', 'pt');
const threads = Number(arg('threads', '1'));
const loadOnly = process.argv.includes('--load-only');

const createModule = (await import(pathToFileURL(modulePath).href)).default;
const module = await createModule();
const wasm = new TranscribeWasm(module);

const tLoad0 = performance.now();
const model = await wasm.loadModelFromFile(modelPath);
const loadMs = performance.now() - tLoad0;

const modelInfo = wasm.modelInfo(model);
if (loadOnly) {
  console.log(JSON.stringify({ module: modulePath, engineVersion: wasm.version, model: modelPath.split('/').pop(),
    modelMiB: Math.round(statSync(modelPath).size / 1048576), loadMs: Math.round(loadMs),
    wasmHeapMiB: Math.round(module.HEAPU8.length / 1048576), ...modelInfo }, null, 2));
  wasm.freeModel(model);
  wasm.dispose();
  console.log('OK');
  process.exit(0);
}

const session = wasm.createSession(model, { threads });
const raw = readFileSync(audioPath);
const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4);
const tRun0 = performance.now();
const result = wasm.transcribe(session, pcm, { language, timestamps: 1 });
const runMs = performance.now() - tRun0;
const audioSeconds = pcm.length / 16000;

const summary = {
  module: modulePath,
  engineVersion: wasm.version,
  model: modelPath.split('/').pop(),
  modelMiB: Math.round(statSync(modelPath).size / 1048576),
  ...modelInfo,
  threads: session.threads,
  threadsRequested: threads,
  loadMs: Math.round(loadMs),
  runMs: Math.round(runMs),
  audioSeconds: Number(audioSeconds.toFixed(2)),
  realTimeFactor: Number((runMs / 1000 / audioSeconds).toFixed(3)),
  wasmHeapMiB: Math.round(module.HEAPU8.length / 1048576),
  text: result.text,
  segments: result.segments.length,
  firstSegment: result.segments[0] ?? null,
  timingsMs: Object.fromEntries(Object.entries(result.timings).map(([k, v]) => [k, Math.round(v)])),
};
console.log(JSON.stringify(summary, null, 2));

wasm.freeSession(session);
wasm.freeModel(model);
wasm.dispose();

if (!result.text.trim()) {
  console.error('FAIL: empty transcription');
  process.exit(1);
}
if (result.segments.length === 0) {
  console.error('FAIL: no segments returned');
  process.exit(1);
}
console.log('OK');