/**
 * `@whatsapp-transcribe/engine` — the speech-to-text engine.
 *
 * transcribe.cpp (GGUF) compiled to WebAssembly. The engine runs inside the
 * inference worker; see `README.md` for the build and bundling rules.
 */

export {
  serveEngineWorker,
  type EngineWorkerServer,
  type EngineWorkerServerOptions,
} from './server.js';

export { createTranscriptionEngine, type TranscriptionEngineOptions } from './engine.js';

export {
  decodeToMono16k,
  type DecodeOptions,
  type DecodedAudio,
} from './decode.js';

export {
  loadWasmBackend,
  routeEngineLine,
  routeEngineOutput,
  type EngineLogSink,
  type WasmBackend,
  type WasmBindings,
  type WasmModelHandle,
  type WasmModelInfo,
  type WasmSessionHandle,
  type WasmTranscription,
} from './wasm.js';