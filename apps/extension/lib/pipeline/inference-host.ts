/**
 * Inference host: the long-lived context that owns the model store, the audio
 * decoder and the engine worker.
 *
 * Chrome mounts it in an offscreen document, Firefox in the background page
 * itself. It never sees the DOM of WhatsApp and never talks to the UI: the
 * background routes `InferenceMethods` here and mirrors progress back.
 *
 * Everything is injected (`store`, `decode`, `createEngine`) so the host can be
 * unit tested with a fake engine and no Worker at all.
 */

import {
  AppError,
  AudioUploadAssembler,
  RpcPeer,
  TARGET_SAMPLE_RATE,
  channelFromWorker,
  isSupportedAudioMimeType,
  serializeError,
  type AudioChunkPayload,
  type CatalogRefreshResult,
  type EngineStatus,
  type EngineWorkerEvents,
  type EngineWorkerMethods,
  type InferenceEvents,
  type InferenceMethods,
  type InstalledModelInfo,
  type LanguageCode,
  type ModelDescriptor,
  type ModelId,
  type ModelStore,
  type Quantization,
  type RpcChannel,
  type TranscriptionResult,
} from '@whatsapp-transcribe/core';
import { createModelStore } from '@whatsapp-transcribe/models';
import { decodeAudio as defaultDecode, type AudioDecodeFn } from './audio-decode';
import { createFakeModelStore } from './fake-engine';

/** Minimal view of the engine worker the host needs (fakeable in tests). */
export interface EngineClient {
  request<K extends keyof EngineWorkerMethods & string>(
    method: K,
    params: EngineWorkerMethods[K]['params'],
    options?: { timeoutMs?: number },
  ): Promise<EngineWorkerMethods[K]['result']>;
  on<K extends keyof EngineWorkerEvents & string>(
    event: K,
    listener: (payload: EngineWorkerEvents[K]) => void,
  ): () => void;
  terminate(): void;
}

export function createEngineWorkerClient(worker: Worker): EngineClient {
  const peer = new RpcPeer<EngineWorkerMethods, EngineWorkerEvents>(channelFromWorker(worker), {
    idPrefix: 'engine',
    timeoutMs: 0,
  });
  return {
    request: (method, params, options) =>
      peer.request(method, params, options === undefined ? {} : { timeoutMs: options.timeoutMs }),
    on: (event, listener) => peer.on(event, listener),
    terminate: () => {
      peer.dispose();
      worker.terminate();
    },
  };
}

export interface InferenceHostOptions {
  /** Defaults to the real `ModelStore` (fake store with `WXT_FAKE_MODELS`). */
  readonly store?: ModelStore;
  /**
   * State shared with the previous binding (see `InferenceHostState`). Pass it
   * when the same document rebinds after its port went away, so the loaded
   * engine and model survive the reconnect instead of being thrown away.
   */
  readonly state?: InferenceHostState;
  /** Defaults to `decodeToMono16k` with a WebAudio fallback. */
  readonly decode?: AudioDecodeFn;
  /** Defaults to a module Worker running `./engine-worker.ts`. */
  readonly createEngine?: () => EngineClient;
  readonly now?: () => string;
  readonly idPrefix?: string;
}

export interface InferenceHost {
  readonly peer: RpcPeer<InferenceMethods, InferenceEvents>;
  /** The state this binding serves from; pass it to the next `serve`. */
  readonly state: InferenceHostState;
  /**
   * Drops the RPC binding and fails whatever was in flight, but keeps the
   * engine worker and its loaded model alive. Used when the host's port went
   * away (service worker restart) and the document is about to rebind.
   */
  detach(): void;
  /** Full teardown: detach plus terminating the engine worker. */
  dispose(): void;
}

/**
 * Everything that must survive a rebind: the model store, the engine worker
 * (with its model in memory) and the last status it reported.
 *
 * A port between the offscreen document and the service worker dies with the
 * worker while the document itself keeps running, so the expensive half of the
 * host — a multi-hundred-megabyte model loaded into wasm memory — has to live
 * outside the `RpcPeer`. `serveInferenceHost` binds handlers to a channel;
 * `createInferenceHostState` owns what those handlers work on.
 */
export interface InferenceHostState {
  readonly store: ModelStore;
  readonly decode: AudioDecodeFn;
  readonly createEngine: () => EngineClient;
  /** Created on first use, kept across rebinds, terminated by `dispose`. */
  engine: EngineClient | null;
  /** Last status seen, so a rebind does not have to re-probe blindly. */
  status: EngineStatus;
  /** Job waiting for the model, so load progress reaches the right page. */
  loadingForJob: string | null;
  /** Bumped by `engine.unload`; a load that started earlier is cancelled. */
  unloadGeneration: number;
  /** Where engine events go; `serveInferenceHost` points it at the live peer. */
  emit: (event: string, payload: unknown) => void;
}

/** Engine event listeners are bound once per engine, not once per binding. */
const boundEngines = new WeakSet<EngineClient>();

export function createInferenceHostState(
  options: InferenceHostOptions = {},
): InferenceHostState {
  return {
    store: options.store ?? createDefaultStore(),
    decode: options.decode ?? defaultDecode,
    createEngine: options.createEngine ?? defaultCreateEngine,
    engine: null,
    status: {
      state: 'uninitialized',
      backend: null,
      threads: 1,
      simd: false,
      modelId: null,
    },
    loadingForJob: null,
    unloadGeneration: 0,
    // Silent until a binding takes over: engine events that arrive while no
    // port is attached have nowhere to go.
    emit: () => undefined,
  };
}

interface HostJob {
  readonly jobId: string;
  readonly modelId: ModelId;
  readonly language: LanguageCode | 'auto';
  readonly mimeType: string;
  readonly assembler: AudioUploadAssembler;
  running: boolean;
  cancelled: boolean;
}

/**
 * Separate on purpose: `WXT_FAKE_ENGINE` fakes the *engine* so a page can be
 * transcribed without weights, while the model store keeps hitting the real
 * catalog and OPFS. That combination is what the browser smoke test needs.
 */
const FAKE_MODELS = Boolean(import.meta.env.WXT_FAKE_MODELS);

export function serveInferenceHost(
  channel: RpcChannel,
  options: InferenceHostOptions = {},
): InferenceHost {
  const peer = new RpcPeer<InferenceMethods, InferenceEvents>(channel, {
    idPrefix: options.idPrefix ?? 'infer',
    // Downloads and inference are long; deadlines are the caller's business.
    timeoutMs: 0,
  });
  const state = options.state ?? createInferenceHostState(options);
  const { decode, store, createEngine } = state;

  const jobs = new Map<string, HostJob>();
  const downloads = new Map<string, AbortController>();
  let disposed = false;

  const emit = <K extends keyof InferenceEvents & string>(
    event: K,
    payload: InferenceEvents[K],
  ): void => {
    if (disposed) return;
    try {
      peer.emit(event, payload);
    } catch {
      // The port died between the check and the send: the event has no reader.
    }
  };
  // Engine events go wherever the live binding is, not where it was at load.
  state.emit = emit as (event: string, payload: unknown) => void;

  const ensureEngine = (): EngineClient => {
    const existing = state.engine;
    if (existing !== null) return existing;
    const created = createEngine();
    state.engine = created;
    if (!boundEngines.has(created)) {
      boundEngines.add(created);
      created.on('engine.status', (status) => {
        state.status = status;
        state.emit('engine.status', status);
      });
      created.on('engine.load-progress', (progress) => {
        state.emit('engine.load-progress', progress);
        if (state.loadingForJob !== null) {
          state.emit('infer.progress', {
            jobId: state.loadingForJob,
            stage: 'loading-model',
            fraction: progress.fraction,
          });
        }
      });
    }
    return created;
  };

  const loadModel = async (modelId: ModelId): Promise<EngineStatus> => {
    const generation = state.unloadGeneration;
    const installed = await store.listInstalled();
    const found = installed.find((info) => info.descriptor.id === modelId);
    let descriptor: ModelDescriptor | undefined = found?.descriptor;
    if (descriptor === undefined) {
      const available = await store.listAvailable();
      descriptor = available.find((candidate) => candidate.id === modelId);
    }
    if (descriptor === undefined) {
      throw new AppError('model_not_installed', `Model ${modelId} is not installed`, {
        details: { modelId },
      });
    }

    const file = await store.open(modelId);
    const status = await ensureEngine().request('engine.load', {
      descriptor,
      data: { kind: 'file', file },
    });
    if (generation !== state.unloadGeneration) {
      // Cancelled while loading: release what just finished loading.
      await ensureEngine().request('engine.unload', {});
      state.status = { ...state.status, state: 'uninitialized', modelId: null };
      throw new AppError('cancelled', 'O carregamento do modelo foi cancelado.');
    }
    state.status = status;
    return status;
  };

  /**
   * The engine releases its model by itself after an idle period without
   * telling anyone, so the cached status can be stale. Ask the worker.
   */
  const refreshStatus = async (): Promise<EngineStatus> => {
    const engine = state.engine;
    if (engine !== null) state.status = await engine.request('engine.status', {});
    return state.status;
  };

  const initEngine = async (maxThreads?: number): Promise<EngineStatus> => {
    await refreshStatus();
    if (state.status.state === 'ready' || state.status.state === 'loading-model') {
      return state.status;
    }
    const status = await ensureEngine().request(
      'engine.init',
      maxThreads === undefined ? {} : { maxThreads },
      { timeoutMs: 60_000 },
    );
    state.status = status;
    return status;
  };

  const runJob = async (job: HostJob, bytes: Uint8Array): Promise<void> => {
    try {
      emit('infer.progress', { jobId: job.jobId, stage: 'decoding', fraction: null });
      const blob = new Blob([new Uint8Array(bytes)], { type: job.mimeType });
      const decoded = await decode(blob);
      if (job.cancelled) return;

      emit('infer.progress', { jobId: job.jobId, stage: 'loading-model', fraction: null });
      await initEngine();
      if (job.cancelled) return;

      state.loadingForJob = job.jobId;
      try {
        // `initEngine` may report ready for an engine that already unloaded.
        if ((await refreshStatus()).modelId !== job.modelId) {
          await loadModel(job.modelId);
        }
      } finally {
        state.loadingForJob = null;
      }
      if (job.cancelled) return;

      emit('infer.progress', { jobId: job.jobId, stage: 'transcribing', fraction: null });
      const result: TranscriptionResult = await ensureEngine().request('engine.transcribe', {
        jobId: job.jobId,
        audio: decoded.samples,
        sampleRate: decoded.sampleRate ?? TARGET_SAMPLE_RATE,
        language: job.language,
      });
      if (job.cancelled) return;
      emit('infer.completed', { jobId: job.jobId, result });
    } catch (error) {
      if (job.cancelled) return;
      emit('infer.failed', { jobId: job.jobId, error: serializeError(error) });
    }
  };

  peer.handle('engine.ensure', async (params) => {
    const status = await initEngine();
    const modelId = params?.modelId;
    if (modelId !== undefined && status.modelId !== modelId) {
      return loadModel(modelId);
    }
    return state.status;
  });

  peer.handle('engine.load', async ({ modelId }) => {
    await initEngine();
    return loadModel(modelId);
  });

  peer.handle('engine.unload', async () => {
    state.unloadGeneration += 1;
    const engine = state.engine;
    if (engine !== null) {
      await engine.request('engine.unload', {});
      state.status = { ...state.status, state: 'uninitialized', modelId: null };
    }
    return {};
  });

  peer.handle('engine.status', async () => refreshStatus());

  peer.handle('models.available', async () => store.listAvailable());
  peer.handle('models.installed', async () => store.listInstalled());
  peer.handle('models.storage', async () => store.storageUsage());
  peer.handle('models.refresh-catalog', async (): Promise<CatalogRefreshResult> =>
    store.refreshCatalog(),
  );

  peer.handle('models.download', async (params) => {
    const { modelId } = params;
    const quant: Quantization | undefined = params.quant;
    const controller = new AbortController();
    downloads.set(modelId, controller);

    void (async () => {
      try {
        const info: InstalledModelInfo = await store.download(modelId, {
          ...(quant === undefined ? {} : { quant }),
          signal: controller.signal,
          onProgress: (progress) => emit('models.download-progress', progress),
        });
        emit('models.download-completed', info);
        emit('models.installed-changed', await store.listInstalled());
      } catch (error) {
        emit('models.download-failed', { modelId, error: serializeError(error) });
      } finally {
        downloads.delete(modelId);
      }
    })();

    return { modelId };
  });

  peer.handle('models.cancel-download', async ({ modelId }) => {
    downloads.get(modelId)?.abort();
    return {};
  });

  peer.handle('models.remove', async ({ modelId }) => {
    await store.remove(modelId);
    emit('models.installed-changed', await store.listInstalled());
    return {};
  });

  peer.handle('infer.begin', async (params) => {
    if (jobs.has(params.jobId)) {
      throw new AppError('invalid_request', `Job ${params.jobId} already exists`);
    }
    if (!isSupportedAudioMimeType(params.mimeType)) {
      throw new AppError('unsupported_audio', `Unsupported audio type: ${params.mimeType}`);
    }
    jobs.set(params.jobId, {
      jobId: params.jobId,
      modelId: params.modelId,
      language: params.language,
      mimeType: params.mimeType,
      assembler: new AudioUploadAssembler({
        byteLength: params.byteLength,
        totalChunks: params.totalChunks,
      }),
      running: false,
      cancelled: false,
    });
    return { jobId: params.jobId };
  });

  peer.handle('infer.chunk', async (params) => {
    const job = jobs.get(params.jobId);
    if (job === undefined) {
      throw new AppError('invalid_request', `Unknown job ${params.jobId}`);
    }
    const chunk: AudioChunkPayload = {
      index: params.index,
      totalChunks: params.totalChunks,
      dataBase64: params.dataBase64,
    };
    return { receivedBytes: job.assembler.add(chunk) };
  });

  peer.handle('infer.run', async ({ jobId }) => {
    const job = jobs.get(jobId);
    if (job === undefined) {
      throw new AppError('invalid_request', `Unknown job ${jobId}`);
    }
    if (job.running) {
      throw new AppError('invalid_request', `Job ${jobId} is already running`);
    }
    job.running = true;
    let bytes: Uint8Array;
    try {
      bytes = job.assembler.finish();
    } catch (error) {
      jobs.delete(jobId);
      throw error;
    }
    void runJob(job, bytes).finally(() => jobs.delete(jobId));
    return { jobId };
  });

  peer.handle('infer.cancel', async ({ jobId }) => {
    const job = jobs.get(jobId);
    if (job !== undefined) {
      job.cancelled = true;
      if (!job.running) jobs.delete(jobId);
    }
    return {};
  });

  /**
   * Drops this binding without touching the engine. In-flight jobs are marked
   * cancelled so their engine results are not reported to the next peer as if
   * a page had asked for them.
   */
  const detach = (): void => {
    disposed = true;
    for (const job of jobs.values()) job.cancelled = true;
    jobs.clear();
    for (const controller of downloads.values()) controller.abort();
    downloads.clear();
    state.loadingForJob = null;
    state.emit = () => undefined;
    peer.dispose();
  };

  return {
    peer,
    state,
    detach,
    dispose: () => {
      detach();
      state.engine?.terminate();
      state.engine = null;
      state.status = { ...state.status, state: 'uninitialized', modelId: null };
    },
  };
}

function createDefaultStore(): ModelStore {
  if (FAKE_MODELS) return createFakeModelStore();
  try {
    return createModelStore({});
  } catch {
    return createUnavailableStore();
  }
}

function defaultCreateEngine(): EngineClient {
  const worker = new Worker(new URL('./engine-worker.ts', import.meta.url), { type: 'module' });
  return createEngineWorkerClient(worker);
}

/**
 * Stand-in used while `@whatsapp-transcribe/models` has no implementation: the
 * catalog is empty and anything that needs bytes fails with a typed error,
 * instead of crashing the host.
 */
function createUnavailableStore(): ModelStore {
  const unavailable = (): never => {
    throw new AppError('not_implemented', 'The model store is not available in this build');
  };
  return {
    listAvailable: async () => [],
    listInstalled: async () => [],
    isInstalled: async () => false,
    download: async () => unavailable(),
    open: async () => unavailable(),
    remove: async () => unavailable(),
    storageUsage: async () => ({ usedBytes: 0, quotaBytes: null }),
    refreshCatalog: async () => unavailable(),
  };
}
