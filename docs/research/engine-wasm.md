# Running transcribe.cpp in WebAssembly

Status: **feasible and implemented**. `transcribe.cpp` 0.6.0 builds as a SIMD WebAssembly ES
module, loads the `@handy-computer/models` GGUFs directly into wasm memory (one copy, tensors are
mapped in place), and transcribes Portuguese Float32 16 kHz audio entirely locally in Node. The
`cohere-transcribe-2.0-nano` Q4_K_M model (319 MiB, the one we want) produces exact text at
~0.4× real time on one thread and ~0.16× with four threads.

Not yet done: a smoke test inside real Chrome/Firefox (all measurements below are Node 26 on
macOS arm64). The module is built for `web,worker,node`; there is no DOM/Node-specific code in
the C++ path.

## Results

Test audio: macOS `say -v Luciana` (pt-BR), 16 kHz mono, 9.61 s and 23.16 s. Machine: 10-core
Apple Silicon, 16 GB. "RTF" = transcription wall time / audio duration (lower is better). Runs
were interleaved and repeated; ranges are observed min–max on an otherwise idle machine.

| Model | Size | Threads | Audio | Wall | RTF | wasm heap | Peak RSS |
|---|---|---:|---:|---:|---:|---:|---:|
| whisper-tiny F16 | 80 MiB | 1 | 9.61 s | 5.71–5.74 s | 0.59–0.60 | 436 MiB | 457 MB |
| whisper-tiny F16 | 80 MiB | 4 | 9.61 s | 2.27–2.31 s | 0.24 | 436 MiB | ~500 MB |
| cohere-nano Q4_K_M | 319 MiB | 1 | 9.61 s | 3.88–4.03 s | 0.40–0.42 | 959 MiB | 1.03 GB |
| cohere-nano Q4_K_M | 319 MiB | 1 | 23.16 s | 9.49–9.89 s | 0.41–0.43 | 1.15 GiB | ~1.1 GB |
| cohere-nano Q4_K_M | 319 MiB | 4 | 9.61 s | 1.48–1.68 s | 0.15–0.18 | 1.06 GiB | 1.10 GB |
| cohere-nano Q4_K_M | 319 MiB | 4 | 23.16 s | 3.44–4.83 s | 0.15–0.21 | 1.14 GiB | ~1.1 GB |

Under parallel load from other builds, single-thread cohere was seen at RTF 0.63; treat ~0.4 as
the realistic single-thread target and ~0.16 with four threads.

Engine load (GGUF parse + tensor mapping) is 30–48 ms for both models. Streaming the 319 MiB
file from the OS page cache into the wasm heap takes another ~170 ms in Node
(`loadModelFromFile`, 8 MiB chunks); a cold browser download is bandwidth-bound instead.

Portuguese quality is the reason to prefer cohere-nano:

```
cohere-nano, 9.61 s:
"Oi, tudo bem? Eu estou testando a transcrição de mensagens de voz no navegador. O aplicativo
deve funcionar completamente offline."
(1 segment, 0.00–9.61 s)

cohere-nano, 23.16 s:
"Olá, esta é uma mensagem de voz um pouco mais longa para testar o desempenho do reconhecimento
de fala. Preciso que o aplicativo transcreva tudo localmente, sem enviar nenhum áudio para a
internet. Hoje é segunda-feira, 3 de fevereiro de 2026. O preço do café é R$ 25,50."
```

`whisper-tiny` returns segment timestamps but mangles Portuguese: "…transcrição de **imensages**
de voz no navegador, **ou** aplicativo deve funcionar…". Keep it only as a small fallback.

## What was changed upstream

The release has no wasm build and its loader is file-path based. Patches live in
`packages/engine/native/patches/transcribe-0.6.0-wasm.patch` against commit
`fcdf11ce393741db1bf7a84c9d3b6d74c6684866` (v0.6.0):

- `src/transcribe-memory-source.h` (new, copied into the checkout by `build.sh`, not part of the
  patch): a thread-local `MemorySource` plus a sentinel path `transcribe://memory-model`, and
  `ScopedMemorySource` for the duration of a load.
- `src/transcribe-mmap.{h,cpp}`: `MappedFile::open_memory()` marks the mapping external, so
  `reset()` never munmaps the caller's buffer.
- `src/transcribe-loader.{h,cpp}`: `Loader::open_memory()` parses with `gguf_init_from_buffer`,
  and `Loader::reopen_gguf()` lets architectures obtain their own `gguf_context` from the same
  bytes. All 25 architecture `model.cpp` files call it instead of `gguf_init_from_file`.
- `src/arch/ecapa_tdnn/model.cpp`: its separate `stream_weights()` used to reopen the model
  path even after the GGUF was parsed from memory; it now reads tensor bytes from the
  `MemorySource` with bounds checks. Without this, every ECAPA language-ID model failed with
  status 4 in wasm.
- `src/transcribe-load-common.cpp`: tensor mapping uses the in-memory source; the streaming
  loader and `read_f32_tensor_checked` (whisper's mel filterbank) read via bounds-checked
  `memcpy` instead of `std::ifstream`.
- `src/transcribe.cpp`, `include/transcribe.h`: new public
  `transcribe_model_load_buffer(data, size, params, out)`; the existing file path is untouched.

The wrapper (`transcribe-wasm-api.cpp`, `transcribe-memory-source.h`) is copied into the
checkout by `build.sh` and compiled at link time; it is not in the patch.

## Memory model (why tensors are not copied)

1. JS calls `tw_model_buffer_alloc(size)` → 64-byte-aligned buffer inside the wasm heap.
   Alignment matters: wasm `malloc` is 16-byte aligned and GGUF tensor data is 32-byte aligned;
   a misaligned base would make ggml copy every tensor instead of aliasing it.
2. The GGUF is streamed into that buffer: Node reads 8 MiB chunks straight into a `Buffer` view
   over `HEAPU8`; the browser writes `fetch` body chunks into `HEAPU8`. JS never holds the whole
   model as a second `ArrayBuffer`. The `loadModelFromArrayBuffer()` fallback (small models, or
   a response with no usable `Content-Length`/with compression) necessarily holds both copies
   during the copy.
3. `tw_model_load_buffer(ptr, size)` calls `transcribe_model_load_buffer`, which parses in place
   and maps tensor data with ggml's host-pointer buffer — the upstream log confirms
   `weights memory-mapped: 318.0 MiB in CPU_Mapped`.
4. The wrapper owns the buffer after a successful load and frees it after
   `transcribe_model_free`; on failure the caller keeps ownership.
5. The session allocates its own workspace (scheduler buffers scale with thread count: 65 MiB
   for cohere at 1 thread, 157 MiB at 4). Nothing tensors-sized is copied again.

Wasm heap does not shrink: after a cohere run the heap stays at ~0.96–1.15 GiB even after
freeing, though the allocator reuses it. One loaded model per engine instance is the right
budget; a 319 MiB model plus workspace needs ~1.1 GiB of wasm memory.

## JS API

`packages/engine/native/wrapper/bindings.mjs` wraps the C ABI:

```js
import createTranscribeModule from './transcribe.mjs';
import { TranscribeWasm } from './wrapper/bindings.mjs';

const wasm = new TranscribeWasm(await createTranscribeModule());
const model = await wasm.loadModelFromFile('/models/cohere-nano-Q4_K_M.gguf'); // streamed
// { ptr, threads }: in a single-threaded build a request >1 is clamped to 1.
const session = wasm.createSession(model, { threads: 1 });
const result = wasm.transcribe(session, float32Mono16k, { language: 'pt', timestamps: 1 });
```

`transcribe()` returns:

```ts
{
  text: string;
  rawText: string;
  detectedLanguage: string;      // "" when the model has no LID/autodetect
  returnedTimestamps: 0|1|2|3|4; // NONE/AUTO/SEGMENT/WORD/TOKEN
  segments: { t0Ms: number; t1Ms: number; text: string; speakerId: number }[];
  timings: { loadMs: number; melMs: number; encodeMs: number; decodeMs: number };
}
```

Also available: `loadModelFromUrl(url, { onProgress })` (requires `Content-Length`; otherwise it
falls back to a one-shot `ArrayBuffer`), `loadModelFromArrayBuffer()` for tests, `freeModel`,
`freeSession`, `dispose`.

Raw C exports (`tw_*`, see `wrapper/transcribe-wasm-api.cpp`): model buffer alloc/free,
load-buffer/load-file, arch/variant/language/capability queries, session create/free,
transcribe, full/raw text, detected language, segment iteration with `int64` millisecond
timestamps and speaker id, and timings. Status codes use the upstream `transcribe_status`
enum (0 = ok).

## Build and reproducibility

```bash
packages/engine/native/build.sh
```

- emsdk/emscripten **7.0.4**, installed under `<repo>/.cache/engine-wasm/emsdk`.
- transcribe.cpp fetched at the pinned v0.6.0 commit, hard-reset and cleaned before patching.
- ggml/transcribe configured with `-msimd128 -O3`, all accelerators off, OpenMP off, and
  `-DEMSCRIPTEN_SYSTEM_PROCESSOR=wasm`. That last flag is required for ggml to compile its
  wasm SIMD quantisation kernels; without it the toolchain advertises x86 and ggml falls back
  to `-DGGML_CPU_GENERIC`, which was ~1.8× slower for cohere.
- Two links: `transcribe.mjs` (no pthreads; Firefox-safe) and `transcribe-threads.mjs`
  (`-pthread`). Both emit an ES module (`MODULARIZE`, `EXPORT_ES6`) + `.wasm`, ES2020, SIMD,
  `ALLOW_MEMORY_GROWTH`, 4 GiB max, 8 MiB stack.
- Artifacts: ~83 KiB JS + 3.3 MiB wasm (single), ~105 KiB JS + 3.3 MiB wasm (threads). Build
  output goes to `packages/engine/native/build/out` and is gitignored; CMake trees live under
  `build/out/build/`, so a stale tree is not reused after a wrapper change.
- The source checkout and emsdk in `--cache` are shared. Do not run two builds against the same
  cache directory at the same time (`git clean` runs in the checkout).

The script was run end-to-end from a fresh checkout: it downloaded emsdk and transcribe.cpp,
applied the patch, built and linked both variants, and the resulting artifacts passed the smoke
test below.

## Testing

```bash
packages/engine/native/test/make-audio.sh   # macOS say + ffmpeg → .cache/engine-wasm/audio
node packages/engine/native/test/smoke.mjs \
  --module packages/engine/native/build/out/transcribe.mjs \
  --model .cache/engine-wasm/models/cohere-nano-Q4_K_M.gguf \
  --audio .cache/engine-wasm/audio/pt-short.f32 --language pt --threads 1
```

`smoke.mjs` uses the streaming loader, prints load time/RTF/heap/text/segments and fails on an
empty result or zero segments. `--load-only` skips inference, which is how the ECAPA language-ID
path is checked (it loads but cannot serve a transcription session):

```bash
node packages/engine/native/test/smoke.mjs \
  --module packages/engine/native/build/out/transcribe.mjs \
  --model .cache/engine-wasm/models/ecapa-Q8_0.gguf --load-only
# arch=ecapa_tdnn, 22 Q8_0 tensors widened, 5.3 MiB mapped + 37.9 MiB copied, 27 ms
```

Manual checks (not part of `smoke.mjs`) confirmed that invalid and truncated buffers return
status 1/4 cleanly and a subsequent valid load succeeds.

## Browser integration notes

- Run the engine in a dedicated Web Worker. Loading/transcribing is a long synchronous C++ call;
  the worker keeps WhatsApp Web responsive and lets you transfer only PCM in and text out.
- Resample microphone/voice-note audio to **Float32 mono 16 kHz** before calling. A 60 s note is
  3.84 MB of PCM; `AudioContext`/`OfflineAudioContext` can do the resample.
- Ship **`transcribe.mjs`** by default. It needs no `SharedArrayBuffer` and works in Firefox.
- `transcribe-threads.mjs` needs `crossOriginIsolated === true` (COOP `same-origin` + COEP
  `require-corp`, plus `SharedArrayBuffer`). Verify this in the extension page; if the headers
  cannot be provided, stay single-threaded. Do not enable threads speculatively.
- Store the GGUF in the extension package or OPFS/IndexedDB and stream it with
  `loadModelFromUrl` (or cache it and hand chunks to `loadModelFromArrayBuffer` only if it is
  small). Loading 319 MiB from a `chrome-extension://` URL is a normal fetch with a length.
- Budget ~1.1 GiB wasm memory for cohere-nano. Chrome/Firefox 64-bit can grow to the 4 GiB wasm
  cap; mobile Safari may kill a tab at this size. Check `navigator.deviceMemory` and fall back
  to whisper-tiny (~436 MiB) on constrained devices.
- Wasm heap high-water does not return to the OS after a run. Keep one model resident, create a
  session per request, and reuse the engine.
- Show a progress state while the model streams and while encoding; a 60 s note is ~25 s on one
  thread / ~10 s on four.

## Limits and risks

- Browser runtime is unverified. Emscripten targets `web,worker,node` and the C++ has no
  platform calls, but a real Chrome/Firefox smoke test (including `crossOriginIsolated` and
  memory limits) is required before shipping.
- Only whisper-tiny and cohere-nano were exercised. Other catalog architectures use the same
  loader path (ECAPA's extra weight-streaming path is patched too), but each has its own memory
  profile and capabilities and is untested in wasm.
- No partial/streaming inference: the whole PCM buffer is submitted per run. Very long
  recordings (hours) are limited by memory and by the model's max audio duration (cohere reports
  no fixed `max_audio_ms`; whisper is 30 s windowed).
- Segment timestamps are coarse for cohere-nano (one segment for a 23 s clip). Whisper-tiny
  returns multiple segments. If the UI needs word-level highlighting, verify the model's
  `max_timestamp_kind` first; do not promise karaoke timing.
- The build uses JS-based C++ exceptions (`-fexceptions`). It works; if binary size or throw
  cost matters, test `-fno-exceptions` against the source before switching.
- The patch is against exactly v0.6.0. Upstream changes to `Loader` or the architecture loaders
  will need a rebase, especially the 25 `reopen_gguf` call sites.

## WebGPU

Out of scope for this build. transcribe.cpp 0.6.0 ships a CPU ggml backend; a WebGPU path would
mean adding a ggml WebGPU backend (async command encoding, shader compilation, weight upload for
a 319 MiB model) and validating every architecture's ops on it. That is a large, separate
project, and the CPU numbers above already meet a chat-app latency budget. Revisit only if
single-thread throughput becomes the bottleneck on low-end machines.

## Recommendation

Ship the single-threaded SIMD module with `cohere-transcribe-2.0-nano` Q4_K_M for pt-BR, loaded
lazily in a worker, with whisper-tiny as the low-memory fallback. Add the four-thread module
behind a `crossOriginIsolated` check as an accelerator, not as the default. Before release, run
the same smoke test in Chrome and Firefox and measure tab memory with the 319 MiB model.
