/**
 * transcribe.cpp (GGUF) backend for the transcription engine contract.
 *
 * Runs inside the inference worker. Model bytes are streamed from the `File`
 * (OPFS in Chrome, background-page storage in Firefox) into the wasm heap, so
 * the weights are materialised once. One model and one session stay resident
 * while jobs arrive; the idle timer releases them so a long-lived background
 * context does not keep ~1 GiB reserved forever.
 */

import {
  AppError,
  serializeError,
  type EngineInitOptions,
  type EngineLoadProgress,
  type EngineState,
  type EngineStatus,
  type LoadModelRequest,
  type TranscribeRequest,
  type TranscriptionEngine,
  type TranscriptionResult,
  type TranscriptSegment,
} from '@whatsapp-transcribe/core';
import {
  loadWasmBackend,
  type WasmBackend,
  type WasmBindings,
  type WasmModelHandle,
  type WasmSessionHandle,
  type WasmTimings,
  type WasmTranscription,
} from './wasm';

const TARGET_SAMPLE_RATE = 16_000;
/** Enough to keep a model warm between messages without hoarding memory. */
const DEFAULT_IDLE_UNLOAD_MS = 5 * 60_000;
const DEFAULT_MAX_THREADS = 4;
const MAX_MODEL_BYTES = 4 * 1024 * 1024 * 1024;
const PROGRESS_STEP = 0.01;

/** SIMD probe: `(func (result v128) i32.const 0 i8x16.splat)`. */
const SIMD_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b, 0x03,
  0x02, 0x01, 0x00, 0x0a, 0x0a, 0x01, 0x08, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0xfd, 0x62, 0x0b,
]);

interface ProbeResult {
  readonly simd: boolean;
  readonly threads: number;
}

interface LoadedModel {
  readonly model: WasmModelHandle;
  readonly session: WasmSessionHandle;
  readonly maxAudioMs: number;
  readonly nativeSampleRate: number;
}

export interface TranscriptionEngineOptions extends EngineInitOptions {
  /** Test seam: lets unit tests avoid compiling the real wasm module. */
  readonly backendLoader?: (options: {
    assetBaseUrl: string;
    threads: number;
  }) => Promise<WasmBackend>;
}

export function createTranscriptionEngine(
  options: TranscriptionEngineOptions = {},
): TranscriptionEngine {
  return new WasmTranscriptionEngine(options);
}

class WasmTranscriptionEngine implements TranscriptionEngine {
  private readonly initDefaults: EngineInitOptions;
  private readonly backendLoader: NonNullable<TranscriptionEngineOptions['backendLoader']>;

  private backend: WasmBackend | null = null;
  private bindings: WasmBindings | null = null;
  private loaded: LoadedModel | null = null;
  private initialized = false;
  private disposed = false;

  private state: EngineState = 'uninitialized';
  private threads = 1;
  private simd = false;
  private assetBaseUrl = '';
  private idleUnloadMs = DEFAULT_IDLE_UNLOAD_MS;
  private lastError?: EngineStatus['error'];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private currentModelId: string | null = null;
  private readonly cancelledJobs = new Set<string>();

  constructor(options: TranscriptionEngineOptions) {
    const { backendLoader, ...initOptions } = options;
    this.initDefaults = initOptions;
    this.backendLoader = backendLoader ?? loadWasmBackend;
    this.assetBaseUrl = initOptions.assetBaseUrl ?? '';
    this.idleUnloadMs = initOptions.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS;
  }

  async init(options: EngineInitOptions = {}): Promise<EngineStatus> {
    this.assertNotDisposed();
    const merged: EngineInitOptions = { ...this.initDefaults, ...options };
    if (merged.assetBaseUrl) this.assetBaseUrl = merged.assetBaseUrl;
    if (merged.idleUnloadMs !== undefined) this.idleUnloadMs = merged.idleUnloadMs;

    const probe = probeEnvironment(merged.maxThreads ?? DEFAULT_MAX_THREADS);
    this.simd = probe.simd;
    this.threads = probe.threads;

    if (!probe.simd) {
      this.state = 'unsupported';
      this.lastError = serializeError(
        new AppError(
          'engine_not_ready',
          'Este navegador não tem WebAssembly SIMD, necessário para transcrever localmente. ' +
            'Atualize o Chrome ou o Firefox.',
        ),
      );
      return this.status();
    }

    if (!this.initialized) {
      try {
        this.backend = await this.backendLoader({
          assetBaseUrl: this.assetBaseUrl,
          threads: probe.threads,
        });
        this.bindings = this.backend.bindings;
        this.threads = this.backend.threads;
        this.initialized = true;
        this.lastError = undefined;
      } catch (error) {
        this.state = 'error';
        this.lastError = serializeError(mapInitError(error));
        return this.status();
      }
    }

    if (this.loaded) {
      this.state = 'ready';
    } else if (this.state !== 'error') {
      this.state = 'uninitialized';
    }
    return this.status();
  }

  async loadModel(request: LoadModelRequest): Promise<EngineStatus> {
    this.assertNotDisposed();
    const bindings = this.bindings;
    if (!bindings) {
      throw new AppError(
        'engine_not_ready',
        'O motor de transcrição ainda não foi iniciado.',
      );
    }
    if (this.state === 'unsupported') {
      throw new AppError('engine_not_ready', 'Este navegador não suporta transcrição local.');
    }
    if (request.descriptor.role !== 'asr') {
      throw new AppError(
        'invalid_request',
        `Modelo "${request.descriptor.id}" não é um modelo de transcrição.`,
      );
    }

    this.releaseLoaded();
    this.state = 'loading-model';
    this.lastError = undefined;
    this.touchIdle();

    let progress = 0;
    const onProgress = (loaded: number, total: number): void => {
      if (total <= 0) return;
      const fraction = Math.min(1, loaded / total);
      if (fraction - progress < PROGRESS_STEP && fraction < 1) return;
      progress = fraction;
      const event: EngineLoadProgress = { fraction };
      request.onProgress?.(event);
    };

    try {
      const model = await this.loadWeights(request, bindings, onProgress);
      const info = bindings.modelInfo(model);
      if (info.nativeSampleRate !== TARGET_SAMPLE_RATE) {
        throw new AppError(
          'model_load_failed',
          `O modelo "${request.descriptor.id}" espera áudio a ${info.nativeSampleRate} Hz; ` +
            'esta versão do aplicativo só envia 16 kHz.',
        );
      }
      const session = bindings.createSession(model, { threads: this.threads });
      this.threads = session.threads;
      this.loaded = {
        model,
        session,
        maxAudioMs: info.maxAudioMs,
        nativeSampleRate: info.nativeSampleRate,
      };
      this.currentModelId = request.descriptor.id;
      this.state = 'ready';
      this.touchIdle();
      return this.status();
    } catch (error) {
      this.state = 'error';
      const mapped = mapLoadError(error);
      this.lastError = serializeError(mapped);
      throw mapped;
    }
  }

  private async loadWeights(
    request: LoadModelRequest,
    bindings: WasmBindings,
    onProgress: (loaded: number, total: number) => void,
  ): Promise<WasmModelHandle> {
    const { data } = request;
    if (data.kind === 'bytes') {
      if (data.bytes.byteLength === 0) throw new AppError('model_load_failed', 'O arquivo do modelo está vazio.');
      if (data.bytes.byteLength > MAX_MODEL_BYTES) {
        throw new AppError('model_load_failed', 'O arquivo do modelo é grande demais para o navegador.');
      }
      assertGguf(new Uint8Array(data.bytes, 0, Math.min(4, data.bytes.byteLength)));
      onProgress(data.bytes.byteLength, data.bytes.byteLength);
      return bindings.loadModelFromArrayBuffer(data.bytes);
    }

    const file = data.file;
    if (file.size === 0) throw new AppError('model_load_failed', 'O arquivo do modelo está vazio.');
    if (file.size > MAX_MODEL_BYTES) {
      throw new AppError('model_load_failed', 'O arquivo do modelo é grande demais para o navegador.');
    }
    assertGguf(new Uint8Array(await file.slice(0, 4).arrayBuffer()));
    return bindings.loadModelFromBlob(file, { onProgress });
  }

  async transcribe(request: TranscribeRequest): Promise<TranscriptionResult> {
    this.assertNotDisposed();
    const bindings = this.bindings;
    const loaded = this.loaded;
    if (!bindings || !loaded) {
      throw new AppError('engine_not_ready', 'Nenhum modelo de transcrição está carregado.');
    }
    if (request.sampleRate !== TARGET_SAMPLE_RATE) {
      throw new AppError(
        'invalid_request',
        `O motor espera áudio a 16 kHz, mas recebeu ${request.sampleRate} Hz.`,
      );
    }
    if (request.audio.length === 0) {
      throw new AppError('unsupported_audio', 'O áudio da mensagem está vazio.');
    }
    if (this.cancelledJobs.delete(request.jobId)) {
      throw cancelledError();
    }

    this.touchIdle();
    const startedAt = performance.now();
    try {
      const language = request.language === 'auto' ? '' : request.language;
      const windows = this.splitWindows(request.audio, loaded.maxAudioMs);
      const texts: string[] = [];
      const segments: TranscriptSegment[] = [];
      let detectedLanguage = '';
      let inferenceMs = 0;

      for (const window of windows) {
        if (this.cancelledJobs.delete(request.jobId)) throw cancelledError();
        const result = bindings.transcribe(loaded.session, window.samples, { language });
        inferenceMs += totalMs(result.timings);
        if (!detectedLanguage && result.detectedLanguage) {
          detectedLanguage = result.detectedLanguage;
        }
        const text = result.text.trim();
        if (text) texts.push(text);
        appendSegments(segments, result, window.offsetMs);
      }

      if (this.cancelledJobs.delete(request.jobId)) throw cancelledError();

      const durationMs = (request.audio.length / TARGET_SAMPLE_RATE) * 1000;
      return {
        text: texts.join(' ').replace(/\s+/g, ' ').trim(),
        segments,
        language: detectedLanguage || (request.language === 'auto' ? null : request.language),
        durationMs,
        // Fall back to the wall clock when the backend reports no timings.
        inferenceMs: inferenceMs > 0 ? inferenceMs : performance.now() - startedAt,
        modelId: this.currentModelId ?? '',
      };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw mapTranscribeError(error);
    } finally {
      this.touchIdle();
    }
  }

  /**
   * Families that report a finite `max_audio_ms` accept one window per call;
   * chunked families report `0` and get the whole recording (cohere-nano, the
   * default, is unbounded).
   */
  private splitWindows(
    audio: Float32Array,
    maxAudioMs: number,
  ): Array<{ samples: Float32Array; offsetMs: number }> {
    if (maxAudioMs <= 0) return [{ samples: audio, offsetMs: 0 }];
    const windowSamples = Math.floor((maxAudioMs / 1000) * TARGET_SAMPLE_RATE);
    if (windowSamples <= 0 || audio.length <= windowSamples) {
      return [{ samples: audio, offsetMs: 0 }];
    }
    const windows: Array<{ samples: Float32Array; offsetMs: number }> = [];
    for (let offset = 0; offset < audio.length; offset += windowSamples) {
      const end = Math.min(audio.length, offset + windowSamples);
      windows.push({
        samples: audio.subarray(offset, end),
        offsetMs: (offset / TARGET_SAMPLE_RATE) * 1000,
      });
    }
    return windows;
  }

  unloadModel(): Promise<void> {
    this.releaseLoaded();
    this.clearIdle();
    this.cancelledJobs.clear();
    if (this.state !== 'unsupported' && this.state !== 'error') this.state = 'uninitialized';
    return Promise.resolve();
  }

  cancel(jobId: string): void {
    // Bounded: a runaway producer must not grow the set forever.
    if (this.cancelledJobs.size > 64) this.cancelledJobs.clear();
    this.cancelledJobs.add(jobId);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseLoaded();
    this.clearIdle();
    this.cancelledJobs.clear();
    try {
      this.backend?.dispose();
    } finally {
      this.backend = null;
      this.bindings = null;
      this.initialized = false;
      this.state = 'uninitialized';
    }
  }

  status(): EngineStatus {
    return {
      state: this.state,
      backend: this.bindings ? 'wasm' : null,
      threads: this.threads,
      simd: this.simd,
      modelId: this.loaded ? this.currentModelId : null,
      ...(this.bindings ? { memoryBytes: this.bindings.module.HEAPU8.byteLength } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  private releaseLoaded(): void {
    const bindings = this.bindings;
    const loaded = this.loaded;
    this.loaded = null;
    this.currentModelId = null;
    if (!bindings || !loaded) return;
    try {
      bindings.freeSession(loaded.session);
    } catch {
      // The session may already be gone after an OOM abort; freeing the model
      // below still releases the bulk of the heap.
    }
    try {
      bindings.freeModel(loaded.model);
    } catch {
      // Same: keep unloading best-effort.
    }
  }

  private touchIdle(): void {
    this.clearIdle();
    if (this.idleUnloadMs <= 0 || !this.loaded) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.releaseLoaded();
      if (this.state === 'ready') this.state = 'uninitialized';
    }, this.idleUnloadMs);
  }

  private clearIdle(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new AppError('engine_not_ready', 'O motor de transcrição foi encerrado.');
    }
  }
}

function probeEnvironment(maxThreads: number): ProbeResult {
  const wasm = typeof WebAssembly !== 'undefined' ? WebAssembly : undefined;
  const simd = Boolean(
    wasm &&
      typeof wasm.validate === 'function' &&
      wasm.validate(
        SIMD_PROBE.buffer.slice(
          SIMD_PROBE.byteOffset,
          SIMD_PROBE.byteOffset + SIMD_PROBE.byteLength,
        ),
      ),
  );
  const isolated =
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true &&
    typeof SharedArrayBuffer !== 'undefined';
  const cores = Math.max(1, Number(globalThis.navigator?.hardwareConcurrency ?? 1));
  const wanted = Math.max(1, Math.floor(maxThreads));
  const threads = isolated ? Math.max(1, Math.min(wanted, cores)) : 1;
  return { simd, threads };
}

function totalMs(timings: WasmTimings): number {
  return timings.melMs + timings.encodeMs + timings.decodeMs;
}

function appendSegments(
  target: TranscriptSegment[],
  result: WasmTranscription,
  offsetMs: number,
): void {
  for (const segment of result.segments) {
    target.push({
      text: segment.text,
      startMs: offsetMs + segment.t0Ms,
      endMs: offsetMs + segment.t1Ms,
    });
  }
}

function assertGguf(head: Uint8Array): void {
  const magic = String.fromCharCode(...head);
  if (magic !== 'GGUF') {
    throw new AppError(
      'model_load_failed',
      'O arquivo baixado não é um modelo GGUF válido. Remova o modelo e baixe novamente.',
    );
  }
}

function cancelledError(): AppError {
  return new AppError('cancelled', 'A transcrição foi cancelada.');
}

function mapInitError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isOutOfMemory(error)) return outOfMemoryError();
  return new AppError(
    'engine_not_ready',
    'Não foi possível iniciar o motor de transcrição local neste navegador.',
    { cause: error },
  );
}

function mapLoadError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isOutOfMemory(error)) return outOfMemoryError('model_load_failed');
  return new AppError(
    'model_load_failed',
    'Não foi possível carregar o modelo de transcrição. O arquivo pode estar corrompido; ' +
      'remova o modelo e baixe novamente.',
    { cause: error },
  );
}

function mapTranscribeError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isOutOfMemory(error)) return outOfMemoryError();
  const message = error instanceof Error ? error.message : String(error);
  if (/INPUT_TOO_LONG|input too long|too many samples/i.test(message)) {
    return new AppError(
      'transcription_failed',
      'A mensagem de voz é longa demais para este modelo. Tente um modelo com janela maior.',
      { cause: error },
    );
  }
  return new AppError(
    'transcription_failed',
    'A transcrição falhou dentro do motor local. Tente novamente com um modelo menor.',
    { cause: error },
  );
}

function isOutOfMemory(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return /out of (wasm )?memory|could not allocate|Cannot enlarge memory|abort\(OOM\)|OOM|memory access out of bounds|Array buffer allocation failed/i.test(
    message,
  );
}

function outOfMemoryError(code: 'engine_not_ready' | 'model_load_failed' | 'transcription_failed' = 'engine_not_ready'): AppError {
  return new AppError(
    code,
    'Memória insuficiente para transcrever. Feche outras abas e tente um modelo menor, ' +
      'como o whisper-tiny.',
  );
}