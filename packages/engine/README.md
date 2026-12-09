# @whatsapp-transcribe/engine

Speech-to-text engine that runs inside a Web Worker, plus the audio decoder used
by the inference host.

## Implemented

- `createTranscriptionEngine(options)` — loads `handy-computer/transcribe.cpp`
  v0.6.0 compiled to wasm, streams the GGUF from the OPFS `File` without a
  second full copy, reports `memoryBytes`, honours `AbortSignal`/`cancel(jobId)`
  while queued or decoding, unloads the model after `idleUnloadMs` (5 min by
  default) and maps wasm/out-of-memory failures to Portuguese `AppError`s.
- `decodeToMono16k(blob)` — `AudioContext.decodeAudioData` → mono mixdown →
  resample to 16 kHz, no network, cancellation aware.
- `serveEngineWorker(engine, channel)` — maps `TranscriptionEngine` onto
  `EngineWorkerMethods` / `EngineWorkerEvents` (worker hop uses structured
  clone, so `Float32Array` and `File` cross it directly). Load progress is
  forwarded as `engine.load-progress`; `engine.status` is emitted after every
  state change. Covered by `src/server.test.ts`.
- Wasm assets and third-party licences are staged into
  `apps/extension/public/engine/` (generated, never committed) and bundled by
  WXT for both browsers. `engine-worker.ts` passes `assetBaseUrl: '/engine/'`.
- The pthread build currently deadlocks in the nested inference worker even
  with `crossOriginIsolated === true` (initialisation and model load succeed,
  `transcribe` never returns), so the app pins `maxThreads: 1`. The threaded
  artifacts are still bundled for a future fix.

## Building the wasm

`npm run build` and `npm run build:chrome` stage the wasm first, automatically:
`npm run build:wasm` runs `stage-wasm.mjs --ensure`, which reuses
`packages/engine/native/build/out` when it is there and builds it otherwise. A
build without the wasm fails instead of producing a broken extension.

From a clean checkout, one command builds the wasm, stages it and produces the
loadable Chrome extension:

```bash
npm install && npm run build:chrome
```

- Output: `apps/extension/.output/chrome-mv3` (load it with "Load unpacked").
- Downloads emsdk 7.0.4 and transcribe.cpp v0.6.0 into
  `.cache/engine-wasm` (gitignored, ~2.5 GB). Needs `git`, `cmake >= 3.20`,
  `python3`, `curl` and a host C++ toolchain.
- Reuse an existing toolchain with
  `node packages/engine/scripts/stage-wasm.mjs --build --cache <dir>`, or stage
  an already-built tree with `node packages/engine/scripts/stage-wasm.mjs`.
- The script fails with a clear message listing missing artifacts; run
  `--check` to verify them. A missing `public/engine` directory makes the
  extension fail at runtime, not at bundle time (the prebuild hook belongs to
  the root `wxt.config.ts`).

Recommended default quantization: **Q8_0** (`cohere-transcribe-2.0-nano`,
~528 MB). In Chrome it transcribed the 12 s Portuguese fixture in ~2.1 s
(warm) versus ~3.8 s for Q4_K_M, at 638 MB versus 413 MB of wasm heap. Q4_K_M
is the smaller download for low-memory machines.
