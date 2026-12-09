/**
 * Fake engine and model store for development and end-to-end verification.
 *
 * Only mounted when the build sets `WXT_FAKE_ENGINE=1` (engine plus the fake
 * WhatsApp adapter) and `WXT_FAKE_MODELS=1` (store only). They implement the
 * real contracts, so the content script, the background, the offscreen
 * document and the worker hop are exercised exactly as in production; only
 * the wasm backend and the download are replaced.
 */

import { AppError } from '@whatsapp-transcribe/core';
import type {
  CatalogRefreshResult,
  EngineStatus,
  InstalledModelInfo,
  ModelDescriptor,
  ModelDownloadOptions,
  ModelId,
  ModelStore,
  ModelStorageUsage,
  TranscriptionEngine,
  TranscriptionResult,
} from '@whatsapp-transcribe/core';

export const FAKE_MODEL: ModelDescriptor = {
  id: 'fake-tiny',
  name: 'Modelo de teste',
  family: 'fake',
  role: 'asr',
  languages: ['pt', 'en'],
  capabilities: {
    streaming: false,
    translate: false,
    languageDetection: true,
    timestamps: true,
    diarize: false,
  },
  defaultQuant: 'Q8_0',
  sizeBytes: 1024,
  license: 'mit',
};

const READY: EngineStatus = {
  state: 'ready',
  backend: 'wasm',
  threads: 1,
  simd: true,
  modelId: FAKE_MODEL.id,
};

function toSeconds(samples: number, sampleRate: number): number {
  if (sampleRate <= 0) return 0;
  return samples / sampleRate;
}

/**
 * Deterministic stand-in: the transcript states the audio duration and the
 * language, and one segment is emitted per five seconds, so the UI, the export
 * and the record persistence can be checked without a real model.
 */
export function createFakeEngine(): TranscriptionEngine {
  let status: EngineStatus = { ...READY, state: 'uninitialized', modelId: null };

  return {
    async init(): Promise<EngineStatus> {
      status = { ...READY, modelId: null };
      return status;
    },

    async loadModel(request): Promise<EngineStatus> {
      status = { ...READY, state: 'loading-model', modelId: request.descriptor.id };
      request.onProgress?.({ fraction: 0.5 });
      request.onProgress?.({ fraction: 1 });
      status = { ...READY, modelId: request.descriptor.id };
      return status;
    },

    async unloadModel(): Promise<void> {
      status = { ...READY, state: 'uninitialized', modelId: null };
    },

    async transcribe(request): Promise<TranscriptionResult> {
      if (!(request.audio instanceof Float32Array)) {
        throw new AppError('invalid_request', 'fake engine expects Float32Array audio');
      }
      const seconds = toSeconds(request.audio.length, request.sampleRate);
      const language = request.language === 'auto' ? 'pt' : request.language;
      const segmentCount = Math.max(1, Math.ceil(seconds / 5));
      const segments = Array.from({ length: segmentCount }, (_, index) => {
        const start = index * 5;
        const end = Math.min(seconds, (index + 1) * 5);
        return {
          text: `[teste] trecho ${index + 1} com ${(end - start).toFixed(1)} s`,
          startMs: Math.round(start * 1000),
          endMs: Math.round(end * 1000),
        };
      });
      return {
        text: `[teste] áudio de ${seconds.toFixed(1)} s transcrito pelo motor de teste (${language}).`,
        segments,
        language,
        durationMs: Math.round(seconds * 1000),
        inferenceMs: 5,
        modelId: status.modelId ?? FAKE_MODEL.id,
      };
    },

    async dispose(): Promise<void> {
      status = { ...READY, state: 'uninitialized', modelId: null };
    },

    status(): EngineStatus {
      return status;
    },
  };
}

/** In-memory `ModelStore`: nothing is downloaded, `open()` returns a stub file. */
export function createFakeModelStore(): ModelStore {
  let installed = true;
  const info: InstalledModelInfo = {
    descriptor: FAKE_MODEL,
    installedAt: new Date(0).toISOString(),
    bytes: FAKE_MODEL.sizeBytes,
    quant: FAKE_MODEL.defaultQuant,
  };

  return {
    listAvailable: async () => [FAKE_MODEL],
    listInstalled: async () => (installed ? [info] : []),
    isInstalled: async () => installed,
    async download(_modelId: ModelId, options?: ModelDownloadOptions): Promise<InstalledModelInfo> {
      options?.onProgress?.({ modelId: FAKE_MODEL.id, receivedBytes: 512, totalBytes: 1024 });
      options?.onProgress?.({ modelId: FAKE_MODEL.id, receivedBytes: 1024, totalBytes: 1024 });
      installed = true;
      return info;
    },
    async open(_modelId: ModelId): Promise<File> {
      if (!installed) {
        throw new AppError('model_not_installed', 'The fake model is not installed');
      }
      return new File([new Uint8Array(FAKE_MODEL.sizeBytes)], 'fake-tiny.gguf');
    },
    async remove(): Promise<void> {
      installed = false;
    },
    async storageUsage(): Promise<ModelStorageUsage> {
      return { usedBytes: installed ? FAKE_MODEL.sizeBytes : 0, quotaBytes: 1024 * 1024 * 1024 };
    },
    async refreshCatalog(): Promise<CatalogRefreshResult> {
      return { updated: false, models: 1, updatedAt: new Date(0).toISOString() };
    },
  };
}
