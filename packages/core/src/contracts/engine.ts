/**
 * Speech-to-text engine contract.
 *
 * Two layers:
 *  - {@link TranscriptionEngine}: the engine as implemented *inside* the
 *    inference worker (`@whatsapp-transcribe/engine`). It never talks to the
 *    UI, never fetches from the network and never assumes GGUF: a
 *    transformers.js backend must be able to satisfy the same interface.
 *  - {@link EngineWorkerMethods} / {@link EngineWorkerEvents}: the RPC surface
 *    the inference host uses to drive that worker. Worker channels use
 *    structured clone, so `Float32Array` and `ArrayBuffer` may cross it
 *    directly (unlike extension messaging).
 */

import type { SerializedError } from '../errors';
import type {
  LanguageCode,
  ModelDescriptor,
  ModelId,
  TranscriptionResult,
} from '../types';

export type EngineBackend = 'wasm' | 'webgpu';

export type EngineState =
  | 'uninitialized'
  | 'initializing'
  | 'loading-model'
  | 'ready'
  | 'error'
  | 'unsupported';

export interface EngineStatus {
  readonly state: EngineState;
  readonly backend: EngineBackend | null;
  /** Number of inference threads actually in use (`1` when single-threaded). */
  readonly threads: number;
  readonly simd: boolean;
  readonly modelId: ModelId | null;
  /** Backend memory currently reserved, for diagnostics (wasm heap bytes). */
  readonly memoryBytes?: number;
  readonly error?: SerializedError;
}

/** What the current browser/context can do. Probed by the inference host. */
export interface EngineCapabilities {
  readonly crossOriginIsolated: boolean;
  readonly sharedArrayBuffer: boolean;
  readonly simd: boolean;
  readonly webgpu: boolean;
  readonly opfs: boolean;
}

export interface EngineInitOptions {
  readonly preferBackend?: EngineBackend;
  /** Upper bound only; the engine falls back to 1 when threads are unavailable. */
  readonly maxThreads?: number;
  /**
   * Where the packaged backend assets live (wasm binary, glue module, worker
   * helper). The host resolves it to a URL the worker can import; it is not
   * fetched from the network. Backend-specific layout is the engine's business.
   */
  readonly assetBaseUrl?: string;
  /** Free the model after this long without jobs. `0` disables the timer. */
  readonly idleUnloadMs?: number;
}

/**
 * Model payload handed to the engine.
 *
 * `file` is preferred for multi-gigabyte models: a `File` from OPFS is lazily
 * read by the worker instead of copying the whole weight file into memory at
 * once.
 */
export type ModelData =
  | { readonly kind: 'file'; readonly file: File }
  | { readonly kind: 'bytes'; readonly bytes: ArrayBuffer; readonly filename: string };

export interface EngineLoadProgress {
  /** `0..1` */
  readonly fraction: number;
}

export interface LoadModelRequest {
  readonly descriptor: ModelDescriptor;
  readonly data: ModelData;
  /** Called inside the worker; not part of the RPC surface. */
  readonly onProgress?: (progress: EngineLoadProgress) => void;
}

export interface TranscribeRequest {
  readonly jobId: string;
  /** 16 kHz mono Float32 PCM, produced by the audio decoder. */
  readonly audio: Float32Array;
  readonly sampleRate: number;
  /** `auto` requests language identification when the model supports it. */
  readonly language: LanguageCode | 'auto';
}

/** Implemented by `@whatsapp-transcribe/engine` inside the inference worker. */
export interface TranscriptionEngine {
  init(options?: EngineInitOptions): Promise<EngineStatus>;
  loadModel(request: LoadModelRequest): Promise<EngineStatus>;
  unloadModel(): Promise<void>;
  transcribe(request: TranscribeRequest): Promise<TranscriptionResult>;
  /**
   * Best-effort cancellation, keyed by job id. A wasm inference call already
   * running cannot be interrupted without terminating the worker; a job
   * cancelled while queued, loading the model or decoding audio rejects with
   * `cancelled` before any inference work starts.
   */
  cancel?(jobId: string): void;
  dispose(): Promise<void>;
  status(): EngineStatus;
}

/* -------------------------------------------------------------------------- */
/* Worker RPC surface (inference host <-> engine worker)                       */
/* -------------------------------------------------------------------------- */

export type EngineWorkerMethods = {
  'engine.init': { params: EngineInitOptions; result: EngineStatus };
  'engine.load': {
    params: { descriptor: ModelDescriptor; data: ModelData };
    result: EngineStatus;
  };
  'engine.unload': { params: Record<string, never>; result: Record<string, never> };
  'engine.transcribe': { params: TranscribeRequest; result: TranscriptionResult };
  'engine.cancel': { params: { jobId: string }; result: Record<string, never> };
  'engine.dispose': { params: Record<string, never>; result: Record<string, never> };
  'engine.status': { params: Record<string, never>; result: EngineStatus };
};

export type EngineWorkerEvents = {
  'engine.status': EngineStatus;
  'engine.load-progress': { modelId: ModelId; fraction: number };
};