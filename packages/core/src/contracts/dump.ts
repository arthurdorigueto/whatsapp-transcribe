/**
 * Chat dump contract: transcription of *every* voice note of a conversation.
 *
 * A dump is orchestrated by the background but executed by the content script
 * of the WhatsApp tab, because only that context can enumerate the chat and
 * read the audio. The three hops involved are:
 *
 *   UI (popup/options) --ui-rpc--> background --page-rpc--> content script
 *
 * The content script reports progress and a final summary; the background turns
 * the persisted `TranscriptRecord`s into an `ExportedFile` with an `Exporter`
 * (see `core/export.ts`) and hands it back to the UI, which downloads it.
 */

import type { SerializedError } from '../errors';
import type { ExportFormat } from '../export';
import type { LanguageCode, ModelId } from '../types';

/** Safety cap: a dump is a background-ish job, keep it bounded by default. */
export const DEFAULT_DUMP_MAX_VOICE_MESSAGES = 200;

/** Hard cap, independent of what the UI asks for. */
export const MAX_DUMP_VOICE_MESSAGES = 2_000;

/** Options the UI chooses when starting a dump. */
export interface DumpStartOptions {
  /** Target chat; defaults to the chat open in the WhatsApp tab. */
  readonly chatId?: string;
  /** Defaults to the model in the settings, then to the first installed model. */
  readonly modelId?: ModelId;
  readonly language?: LanguageCode | 'auto';
  /** Defaults to the format in the settings. */
  readonly exportFormat?: ExportFormat;
  /** Defaults to {@link DEFAULT_DUMP_MAX_VOICE_MESSAGES}, capped by {@link MAX_DUMP_VOICE_MESSAGES}. */
  readonly maxVoiceMessages?: number;
}

/** Background -> content script: start walking the chat. */
export interface DumpRequest {
  readonly dumpId: string;
  readonly chatId: string;
  readonly modelId: ModelId;
  readonly language: LanguageCode | 'auto';
  readonly maxVoiceMessages: number;
}

/** Content script -> background, throttled (one report per completed message). */
export interface DumpProgressReport {
  readonly dumpId: string;
  readonly voiceMessagesFound: number;
  /** Voice notes already attempted (transcribed + failed). */
  readonly processed: number;
  readonly transcribed: number;
  readonly failed: number;
}

/** Content script -> background: the walk is over, one terminal report. */
export interface DumpReport extends DumpProgressReport {
  readonly cancelled: boolean;
}

export type DumpState = 'running' | 'completed' | 'cancelled' | 'failed';

/** Perceived by the UI (and kept in memory by the background). */
export interface DumpStatus {
  readonly dumpId: string;
  readonly chatId: string;
  readonly chatTitle: string | null;
  readonly state: DumpState;
  readonly voiceMessagesFound: number;
  readonly processed: number;
  readonly transcribed: number;
  readonly failed: number;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly error?: SerializedError;
}

export function clampDumpMaxVoiceMessages(requested: number | undefined): number {
  const value = requested ?? DEFAULT_DUMP_MAX_VOICE_MESSAGES;
  if (!Number.isFinite(value)) return DEFAULT_DUMP_MAX_VOICE_MESSAGES;
  return Math.min(MAX_DUMP_VOICE_MESSAGES, Math.max(1, Math.trunc(value)));
}

/** `processed / found`, or `null` while nothing has been found yet. */
export function dumpFraction(status: DumpStatus): number | null {
  if (status.voiceMessagesFound <= 0) return null;
  return Math.min(1, status.processed / status.voiceMessagesFound);
}