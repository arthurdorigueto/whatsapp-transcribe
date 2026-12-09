/**
 * Background <-> inference host protocol.
 *
 * The inference host is the offscreen document on Chrome and the background
 * page itself on Firefox. The background stays a thin router: it owns the job
 * registry, the settings and the persisted transcripts. The inference host owns
 * **everything that needs a long-lived context**: the model store (downloads of
 * hundreds of MB, OPFS writes), the audio decoder and the engine worker.
 *
 * That split is deliberate:
 *  - a 500 MB download cannot run in the Chrome service worker, which is
 *    evicted after ~30 s of inactivity; the offscreen document stays alive for
 *    as long as its reason holds;
 *  - `ModelStore.open()` returns a `File`, and a `File` cannot cross extension
 *    messaging. Keeping the store next to the worker means the `File` only
 *    travels over `postMessage` to the worker (structured clone), never over
 *    `runtime.Port`. The background never sees model bytes.
 *
 * Like {@link ./page-rpc.ts}, this hop is JSON only, so audio is forwarded as
 * the same base64 chunks the content script produced (no re-encoding).
 */

import type { SerializedError } from '../errors';
import type {
  InstalledModelInfo,
  LanguageCode,
  ModelDescriptor,
  ModelId,
  Quantization,
  TranscriptionResult,
  TranscribeProgress,
} from '../types';
import type { AudioChunkPayload } from '../transport/chunking';
import type { EngineStatus } from './engine';
import type { CatalogRefreshResult, ModelDownloadProgress, ModelStorageUsage } from './models';

export const INFERENCE_PORT_NAME = 'wts:inference';

export interface InferenceUploadStart {
  readonly jobId: string;
  readonly modelId: ModelId;
  readonly language: LanguageCode | 'auto';
  readonly mimeType: string;
  readonly byteLength: number;
  readonly totalChunks: number;
}

export type InferenceMethods = {
  /** Creates the worker if needed. `modelId` optionally preloads a model. */
  'engine.ensure': { params: { modelId?: ModelId }; result: EngineStatus };
  'engine.load': { params: { modelId: ModelId }; result: EngineStatus };
  'engine.unload': { params: Record<string, never>; result: Record<string, never> };
  'engine.status': { params: Record<string, never>; result: EngineStatus };

  /* Model store: owned here, only surfaced through the background to the UI. */
  'models.available': { params: Record<string, never>; result: readonly ModelDescriptor[] };
  'models.installed': { params: Record<string, never>; result: readonly InstalledModelInfo[] };
  /** Resolves when the download is queued; progress arrives as events. */
  'models.download': {
    params: { modelId: ModelId; quant?: Quantization };
    result: { modelId: ModelId };
  };
  'models.cancel-download': {
    params: { modelId: ModelId };
    result: Record<string, never>;
  };
  'models.remove': { params: { modelId: ModelId }; result: Record<string, never> };
  'models.storage': { params: Record<string, never>; result: ModelStorageUsage };
  'models.refresh-catalog': { params: Record<string, never>; result: CatalogRefreshResult };

  'infer.begin': { params: InferenceUploadStart; result: { jobId: string } };
  'infer.chunk': {
    params: { jobId: string } & AudioChunkPayload;
    result: { receivedBytes: number };
  };
  /** Starts decoding + transcription; returns immediately. */
  'infer.run': { params: { jobId: string }; result: { jobId: string } };
  'infer.cancel': { params: { jobId: string }; result: Record<string, never> };
};

export type InferenceEvents = {
  'infer.progress': TranscribeProgress;
  'infer.completed': { jobId: string; result: TranscriptionResult };
  'infer.failed': { jobId: string; error: SerializedError };
  'engine.status': EngineStatus;
  'engine.load-progress': { modelId: ModelId; fraction: number };
  'models.download-progress': ModelDownloadProgress;
  'models.download-completed': InstalledModelInfo;
  'models.download-failed': { modelId: ModelId; error: SerializedError };
  /** Emitted after install/remove/refresh so every UI stays in sync. */
  'models.installed-changed': readonly InstalledModelInfo[];
};