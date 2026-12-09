/**
 * User settings, shared by the content script, the background and the options
 * page. Persisted with `browser.storage.local` under {@link SETTINGS_KEY}.
 */

import type { ExportFormat } from './export';
import type { LanguageCode, ModelId } from './types';

export const SETTINGS_KEY = 'wts:settings';

/**
 * Whether voice notes are transcribed on their own.
 *
 * - `manual`: only the inline "Transcrever" button transcribes; nothing is
 *   read on its own.
 * - `auto`: an automatic queue. Opening a conversation queues the voice notes
 *   sent within {@link Settings.autoTranscribeWindowHours}; they are
 *   transcribed one at a time, newest first.
 *
 * Stored values from older builds are migrated on read by
 * {@link normalizeAutoTranscribe}: the boolean (`true` is `auto`, `false` is
 * `manual`) and the `window`/`visible` spellings of an intermediate build, which
 * are `auto`. They are never written back as such.
 */
export type AutoTranscribeMode = 'manual' | 'auto';

export const AUTO_TRANSCRIBE_MODES: readonly AutoTranscribeMode[] = ['manual', 'auto'];

/** `true` when the mode runs the automatic queue. */
export function isAutoTranscribe(mode: AutoTranscribeMode): boolean {
  return mode === 'auto';
}

/** Order of the saved transcripts: most recent first (default) or oldest first. */
export type TranscriptOrder = 'newest' | 'oldest';
/** Group saved transcripts by conversation (default) or by the person who sent them. */
export type TranscriptGroupBy = 'chat' | 'sender';

export const TRANSCRIPT_ORDERS: readonly TranscriptOrder[] = ['newest', 'oldest'];
export const TRANSCRIPT_GROUP_BY: readonly TranscriptGroupBy[] = ['chat', 'sender'];

/** Default automatic window: the last day of voice notes. */
export const DEFAULT_AUTO_TRANSCRIBE_WINDOW_HOURS = 24;
export const MIN_AUTO_TRANSCRIBE_WINDOW_HOURS = 1;
/** A week. Beyond that the walk through the history is too expensive. */
export const MAX_AUTO_TRANSCRIBE_WINDOW_HOURS = 24 * 7;

export interface Settings {
  /** Installed model used for new transcriptions; `null` until the user picks one. */
  readonly modelId: ModelId | null;
  /** Spoken language, or `auto` to let the model detect it. */
  readonly sourceLanguage: LanguageCode | 'auto';
  /**
   * See {@link AutoTranscribeMode}. The queue is always processed one note at a
   * time, never touches view-once or already transcribed notes, and a note that
   * just arrived (or a click on "Transcrever") goes ahead of the backlog.
   *
   * Defaults to automatic (`window`, the spelling the current UI knows; `auto`
   * once the UI is migrated): the product is meant to transcribe on its own. The UI
   * says plainly that this reads audio through WhatsApp Web without a click.
   */
  readonly autoTranscribe: AutoTranscribeMode;
  /** How far back the automatic queue looks, in hours (1 to 168). */
  readonly autoTranscribeWindowHours: number;
  /**
   * Keep working on conversations other than the open one.
   *
   * `false` (default): the queue only works on the conversation that is open;
   * notes queued from another one wait until it is open again. `true`: every
   * conversation visited stays in the queue and is processed in the
   * background, which downloads many audios through WhatsApp Web.
   */
  readonly autoTranscribeAllChats: boolean;
  readonly exportFormat: ExportFormat;
  /** Keep the transcript after the WhatsApp tab is closed. */
  readonly keepHistory: boolean;
  /** Order of the saved transcripts list and of its exports. */
  readonly transcriptsOrder: TranscriptOrder;
  /** Grouping of the saved transcripts list. */
  readonly transcriptsGroupBy: TranscriptGroupBy;
}

export const DEFAULT_SETTINGS: Settings = {
  modelId: null,
  sourceLanguage: 'auto',
  autoTranscribe: 'auto',
  autoTranscribeWindowHours: DEFAULT_AUTO_TRANSCRIBE_WINDOW_HOURS,
  autoTranscribeAllChats: true,
  exportFormat: 'txt',
  keepHistory: true,
  transcriptsOrder: 'newest',
  transcriptsGroupBy: 'chat',
};

/** Clamps the automatic window to the supported range; non-numbers fall back. */
export function normalizeWindowHours(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_AUTO_TRANSCRIBE_WINDOW_HOURS;
  }
  return Math.min(
    MAX_AUTO_TRANSCRIBE_WINDOW_HOURS,
    Math.max(MIN_AUTO_TRANSCRIBE_WINDOW_HOURS, Math.round(value)),
  );
}

/**
 * Reads the mode, migrating older stored values: the boolean (`true` was
 * automatic, `false` manual) and the `window`/`visible` spellings of an
 * intermediate build (automatic). Unknown values fall back to the default
 * (automatic).
 */
export function normalizeAutoTranscribe(value: unknown): AutoTranscribeMode {
  if (value === 'manual' || value === false) return 'manual';
  if (value === 'auto' || value === true || value === 'window' || value === 'visible') return 'auto';
  return DEFAULT_SETTINGS.autoTranscribe;
}

function normalizeOrder(value: unknown): TranscriptOrder {
  return value === 'oldest' ? 'oldest' : 'newest';
}

function normalizeGroupBy(value: unknown): TranscriptGroupBy {
  return value === 'sender' ? 'sender' : 'chat';
}

/**
 * Fills in what a stored value is missing and drops anything invalid.
 *
 * Older builds stored `autoTranscribe` as a boolean (see
 * {@link normalizeAutoTranscribe}); unknown fields from any build are ignored.
 */
export function withDefaultSettings(partial: Partial<Settings> | null | undefined): Settings {
  const raw = (partial ?? {}) as Partial<Settings> & Record<string, unknown>;
  return {
    modelId: typeof raw.modelId === 'string' && raw.modelId.length > 0 ? raw.modelId : null,
    sourceLanguage:
      typeof raw.sourceLanguage === 'string' && raw.sourceLanguage.length > 0
        ? (raw.sourceLanguage as LanguageCode | 'auto')
        : DEFAULT_SETTINGS.sourceLanguage,
    autoTranscribe: normalizeAutoTranscribe(raw.autoTranscribe),
    autoTranscribeWindowHours: normalizeWindowHours(raw.autoTranscribeWindowHours),
    // A stored true/false stays as stored; only a missing (or invalid) value takes the default.
    autoTranscribeAllChats:
      typeof raw.autoTranscribeAllChats === 'boolean'
        ? raw.autoTranscribeAllChats
        : DEFAULT_SETTINGS.autoTranscribeAllChats,
    exportFormat: typeof raw.exportFormat === 'string' ? (raw.exportFormat as ExportFormat) : DEFAULT_SETTINGS.exportFormat,
    keepHistory: raw.keepHistory !== false,
    transcriptsOrder: normalizeOrder(raw.transcriptsOrder),
    transcriptsGroupBy: normalizeGroupBy(raw.transcriptsGroupBy),
  };
}