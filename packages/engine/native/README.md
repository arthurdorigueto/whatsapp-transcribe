# Engine: transcribe.cpp in WebAssembly

Builds [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) 0.6.0 as a
WebAssembly ES module for the extension. Everything runs locally; no audio or text leaves the
browser.

- Full write-up, measurements and browser integration notes: [`docs/research/engine-wasm.md`](../../../docs/research/engine-wasm.md)
- Pinned upstream commit: `fcdf11ce393741db1bf7a84c9d3b6d74c6684866` (v0.6.0)
- Pinned emsdk/emscripten: `7.0.4`

## Build

```bash
packages/engine/native/build.sh
```

Downloads emsdk and transcribe.cpp into `<repo>/.cache/engine-wasm`, applies
[`patches/transcribe-0.6.0-wasm.patch`](patches/transcribe-0.6.0-wasm.patch), builds both
variants with SIMD and links them:

```
build/out/transcribe.mjs          + transcribe.wasm          single-threaded (Firefox-safe)
build/out/transcribe-threads.mjs  + transcribe-threads.wasm  pthreads (requires COOP/COEP)
```

Build output is gitignored. Useful flags: `--cache DIR`, `--out DIR`, `--jobs N`,
`--single-only`, `--threads-only`. Set `TRANSCRIBE_WASM_CACHE` to share the download cache
between checkouts.

## Test with real audio

```bash
# macOS: creates .cache/engine-wasm/audio/pt-short.f32 (+ .wav)
packages/engine/native/test/make-audio.sh

node packages/engine/native/test/smoke.mjs \
  --module packages/engine/native/build/out/transcribe.mjs \
  --model .cache/engine-wasm/models/cohere-nano-Q4_K_M.gguf \
  --audio .cache/engine-wasm/audio/pt-short.f32 \
  --language pt --threads 1
```

The script prints load time, real-time factor, wasm heap, text and segments, then exits non-zero
if the transcription is empty or no segments are returned. Pass `--load-only` to check a model
that only serves language ID (e.g. ECAPA) without creating a transcription session.

Builds share `--cache` (emsdk and the source checkout) and must not run concurrently. Models are not committed; download the `.gguf` from the
[`@handy-computer/models`](https://www.npmjs.com/package/@handy-computer/models) catalog.

## JS usage

```js
import createTranscribeModule from './transcribe.mjs';
import { TranscribeWasm } from './wrapper/bindings.mjs';

const wasm = new TranscribeWasm(await createTranscribeModule());
const model = await wasm.loadModelFromFile('/models/cohere-nano-Q4_K_M.gguf');
const session = wasm.createSession(model, { threads: 1 }); // -> { ptr, threads }
const result = wasm.transcribe(session, float32Mono16k, { language: 'pt' });
// result = { text, rawText, detectedLanguage, returnedTimestamps, segments, timings }
wasm.freeSession(session);
wasm.freeModel(model);
wasm.dispose();
```

`bindings.mjs` also has `loadModelFromUrl()` for streaming a downloaded model into the wasm
heap, and `loadModelFromArrayBuffer()` for small models/tests. In the streaming paths the GGUF
is held once: tensors point into the same buffer, with no per-tensor copies. The ArrayBuffer
fallback transiently holds the source buffer and the wasm copy.

The raw C ABI (`tw_*`) is declared in [`wrapper/transcribe-wasm-api.cpp`](wrapper/transcribe-wasm-api.cpp)
if you need to bypass the helper.
