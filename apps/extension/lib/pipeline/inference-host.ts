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
  /** Defaults to `decodeToMono16k` with a WebAudio fallback. */
  readonly decode?: AudioDecodeFn;
  /** Defaults to a module Worker running `./engine-worker.ts`. */
  readonly createEngine?: () => EngineClient;
  readonly now?: () => string;
  readonly idPrefix?: string;
}

export interface InferenceHost {
  readonly peer: RpcPeer<InferenceMethods, InferenceEvents>;
  dispose(): void;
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
  const decode = options.decode ?? defaultDecode;
  const store = options.store ?? createDefaultStore();
  const createEngine = options.createEngine ?? defaultCreateEngine;

  const jobs = new Map<string, HostJob>();
  const downloads = new Map<string, AbortController>();
  let engine: EngineClient | null = null;
  let engineStatus: EngineStatus = {
    state: 'uninitialized',
    backend: null,
    threads: 1,
    simd: false,
    modelId: null,
  };
  /** Job currently waiting for the model, so load progress reaches its page. */
  let loadingForJob: string | null = null;
  let disposed = false;

  const emit = <K extends keyof InferenceEvents & string>(
    event: K,
    payload: InferenceEvents[K],
  ): void => {
    if (!disposed) peer.emit(event, payload);
  };

  const ensureEngine = (): EngineClient => {
    if (engine !== null) return engine;
    const created = createEngine();
    engine = created;
    created.on('engine.status', (status) => {
      engineStatus = status;
      emit('engine.status', status);
    });
    created.on('engine.load-progress', (progress) => {
      emit('engine.load-progress', progress);
      if (loadingForJob !== null) {
        emit('infer.progress', {
          jobId: loadingForJob,
          stage: 'loading-model',
          fraction: progress.fraction,
        });
      }
    });
    return created;
  };

  /**
   * Bumped by every `engine.unload`. A load that was started before it is a
   * cancelled load: when it finishes anyway, the engine is unloaded again
   * instead of keeping the model the user just cancelled.
   */
  let unloadGeneration = 0;

  const loadModel = async (modelId: ModelId): Promise<EngineStatus> => {
    const generation = unloadGeneration;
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
    if (generation !== unloadGeneration) {
      // Cancelled while loading: release what just finished loading.
      await ensureEngine().request('engine.unload', {});
      engineStatus = { ...engineStatus, state: 'uninitialized', modelId: null };
      throw new AppError('cancelled', 'O carregamento do modelo foi cancelado.');
    }
    engineStatus = status;
    return status;
  };

  /**
   * The engine releases its model by itself after an idle period without
   * telling anyone, so the cached status can be stale. Ask the worker.
   */
  const refreshStatus = async (): Promise<EngineStatus> => {
    if (engine !== null) engineStatus = await engine.request('engine.status', {});
    return engineStatus;
  };

  const initEngine = async (maxThreads?: number): Promise<EngineStatus> => {
    await refreshStatus();
    if (engineStatus.state === 'ready' || engineStatus.state === 'loading-model') {
      return engineStatus;
    }
    const status = await ensureEngine().request(
      'engine.init',
      maxThreads === undefined ? {} : { maxThreads },
      { timeoutMs: 60_000 },
    );
    engineStatus = status;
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

      loadingForJob = job.jobId;
      try {
        // `initEngine` may report ready for an engine that already unloaded.
        if ((await refreshStatus()).modelId !== job.modelId) {
          await loadModel(job.modelId);
        }
      } finally {
        loadingForJob = null;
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
    return engineStatus;
  });

  peer.handle('engine.load', async ({ modelId }) => {
    await initEngine();
    return loadModel(modelId);
  });

  peer.handle('engine.unload', async () => {
    unloadGeneration += 1;
    if (engine !== null) {
      await engine.request('engine.unload', {});
      engineStatus = { ...engineStatus, state: 'uninitialized', modelId: null };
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

  return {
    peer,
    dispose: () => {
      disposed = true;
      for (const controller of downloads.values()) controller.abort();
      downloads.clear();
      jobs.clear();
      engine?.terminate();
      engine = null;
      peer.dispose();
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
