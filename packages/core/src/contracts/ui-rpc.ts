/**
 * Extension UI (popup, options page) <-> background protocol.
 *
 * The UI never talks to the content script, to the inference host or to
 * `ModelStore` directly: it opens a `wts:ui` port on the background and calls
 * these methods. Everything is JSON-safe; model bytes and `File`s never appear
 * here (see `./inference-rpc.ts`).
 *
 * UI text is Brazilian Portuguese, so no string in this file is user facing.
 */

import type { SerializedError } from '../errors';
import type { ExportFormat, ExportedFile } from '../export';
import type { Settings } from '../settings';
import type {
  InstalledModelInfo,
  LanguageCode,
  ModelDescriptor,
  ModelId,
  Quantization,
  TranscriptRecord,
} from '../types';
import type { EngineStatus } from './engine';
import type { CatalogRefreshResult, ModelDownloadProgress, ModelStorageUsage } from './models';
import type { DumpStartOptions, DumpStatus } from './dump';

export const UI_PORT_NAME = 'wts:ui';

export interface UiHandshake {
  readonly protocol: number;
  readonly extensionVersion: string;
}

export interface TranscriptQuery {
  /** Restrict to one conversation; omitted means every chat. */
  readonly chatId?: string;
}

export type UiMethods = {
  'ui.ping': { params: { protocol: number }; result: UiHandshake };

  /* ---- Models ---------------------------------------------------------- */
  /** Catalog entries, installed or not. */
  'models.available': { params: Record<string, never>; result: readonly ModelDescriptor[] };
  'models.installed': { params: Record<string, never>; result: readonly InstalledModelInfo[] };
  /** Queues a download; progress and outcome arrive as events. */
  'models.download': {
    params: { modelId: ModelId; quant?: Quantization };
    result: { modelId: ModelId };
  };
  'models.cancel-download': { params: { modelId: ModelId }; result: Record<string, never> };
  'models.remove': { params: { modelId: ModelId }; result: Record<string, never> };
  'models.storage': { params: Record<string, never>; result: ModelStorageUsage };
  /** Re-fetches the catalog from jsDelivr; offline-safe (keeps the old list). */
  'catalog.refresh': { params: Record<string, never>; result: CatalogRefreshResult };

  /* ---- Engine ---------------------------------------------------------- */
  'engine.status': { params: Record<string, never>; result: EngineStatus };
  'engine.load': { params: { modelId: ModelId }; result: EngineStatus };
  'engine.unload': { params: Record<string, never>; result: Record<string, never> };

  /* ---- Settings -------------------------------------------------------- */
  'settings.get': { params: Record<string, never>; result: Settings };
  /** Applies a partial patch and returns the full, merged settings. */
  'settings.set': { params: Partial<Settings>; result: Settings };

  /* ---- Transcripts ----------------------------------------------------- */
  'transcripts.list': { params: TranscriptQuery; result: readonly TranscriptRecord[] };
  'transcripts.clear': { params: TranscriptQuery; result: { removed: number } };
  /**
   * Serializes persisted records with the requested `Exporter` and returns the
   * file contents. The UI turns them into a `Blob` and downloads it, so no
   * `downloads` permission is needed.
   */
  'transcripts.export': {
    params: { format: ExportFormat; chatId?: string };
    result: ExportedFile;
  };

  /* ---- Chat dump ------------------------------------------------------- */
  /** Starts a dump in the WhatsApp tab; resolves as soon as it is accepted. */
  'dump.start': { params: DumpStartOptions; result: DumpStatus };
  'dump.cancel': { params: { dumpId: string }; result: Record<string, never> };
  'dump.status': { params: { dumpId: string }; result: DumpStatus | null };
  'dump.list': { params: Record<string, never>; result: readonly DumpStatus[] };
};

export type UiEvents = {
  'models.download-progress': ModelDownloadProgress;
  'models.download-completed': InstalledModelInfo;
  'models.download-failed': { modelId: ModelId; error: SerializedError };
  'models.installed-changed': readonly InstalledModelInfo[];
  'catalog.refreshed': CatalogRefreshResult;
  'engine.status': EngineStatus;
  'transcripts.changed': { chatId: string | null };

  'dump.progress': DumpStatus;
  /** Exactly one of `dump.completed` / `dump.failed` / `dump.cancelled`. */
  'dump.completed': { status: DumpStatus; file: ExportedFile | null };
  'dump.cancelled': { status: DumpStatus };
  'dump.failed': { status: DumpStatus; error: SerializedError };
};

/** Language options offered by the UI, matching the catalog's `languages`. */
export type UiLanguage = LanguageCode | 'auto';