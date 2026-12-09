/**
 * The actions the views can trigger. Implemented by `app.ts`; kept in its own
 * module so views never import the controller (no runtime cycle).
 */

import type { DumpStartOptions, ExportFormat, Settings, TranscriptRecord } from '@whatsapp-transcribe/core';
import type { TranscriptScope } from './format';
import type { TabId } from './state';

export interface UiActions {
  setTab(tab: TabId): void;
  /** A real failure, shown inline under `scope` (`model:<id>`, `catalog`, `settings`, `transcripts`, `dump`, `queue`). */
  reportError(scope: string, error: unknown, retry?: () => void): void;
  clearError(scope: string): void;

  /* Models */
  startDownload(modelId: string): void;
  cancelDownload(modelId: string): void;
  /** Stops loading a model into the engine and leaves the engine empty. */
  cancelLoad(modelId: string): void;
  removeModel(modelId: string): void;
  useModel(modelId: string): void;
  refreshCatalog(): void;

  /* Settings */
  updateSettings(patch: Partial<Settings>): void;

  /* Transcripts */
  /** Resolves true when the text reached the clipboard (the button then says "Copiado"). */
  copyTranscript(record: TranscriptRecord): Promise<boolean>;
  /**
   * Copies the transcripts of a conversation/person (or everything) as plain
   * text, in the order the transcripts page is showing.
   */
  copyTranscripts(scope?: TranscriptScope): Promise<boolean>;
  /** Downloads the same selection as `copyTranscripts`, honouring that order. */
  downloadTranscripts(format: ExportFormat, scope?: TranscriptScope): void;
  /** Only conversations can be cleared, so `chatId` stays a plain id. */
  clearTranscripts(chatId?: string): void;

  /* Chat dump */
  startDump(options: DumpStartOptions): void;
  cancelDump(dumpId: string): void;

  /* Navigation */
}