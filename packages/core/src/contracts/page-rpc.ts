/**
 * Content script <-> background protocol (over a long-lived runtime Port).
 *
 * JSON only: audio travels as base64 chunks, never as `ArrayBuffer`.
 *
 * Happy path:
 *   1. content: `audio.begin` with the voice note metadata and byte length
 *   2. content: `audio.chunk` xN, awaiting each response (back-pressure)
 *   3. content: `audio.end`, which queues the job and returns a `jobId`
 *   4. background: `transcribe.progress` events, then exactly one of
 *      `transcribe.completed` / `transcribe.failed`
 *
 * Chat dump (see `./dump.ts`): the background sends `dump.request`, the content
 * script enumerates the chat, uploads every voice note through the same
 * `audio.*` methods (with `dumpId` set) and reports `dump.progress` /
 * `dump.finished`. `dump.cancel` stops the walk and cancels the running job.
 */

import type { SerializedError } from '../errors';
import type {
  InstalledModelInfo,
  LanguageCode,
  ModelId,
  TranscribeProgress,
  TranscriptRecord,
} from '../types';
import type { AudioChunkPayload } from '../transport/chunking';
import type { EngineStatus } from './engine';
import type { VoiceMessageRef } from './whatsapp';
import type { DumpProgressReport, DumpReport, DumpRequest } from './dump';
import type { ExportedFile } from '../export';

export const PAGE_PORT_NAME = 'wts:page';

export interface AudioUploadStart {
  readonly mimeType: string;
  readonly byteLength: number;
  readonly totalChunks: number;
  readonly message: VoiceMessageRef;
  /** Set when the upload belongs to a chat dump; the background groups those. */
  readonly dumpId?: string;
}

export interface AudioUploadEnd {
  readonly uploadId: string;
  /** Falls back to the stored setting, then to the first installed model. */
  readonly modelId?: ModelId;
  readonly language?: LanguageCode | 'auto';
}

export type PageMethods = {
  /** Handshake; lets the content script detect an outdated background. */
  'page.ping': {
    params: { protocol: number };
    result: { protocol: number; extensionVersion: string };
  };

  'audio.begin': { params: AudioUploadStart; result: { uploadId: string } };
  'audio.chunk': {
    params: { uploadId: string } & AudioChunkPayload;
    result: { receivedBytes: number };
  };
  'audio.end': { params: AudioUploadEnd; result: { jobId: string } };
  'audio.abort': { params: { uploadId: string }; result: Record<string, never> };

  'job.cancel': { params: { jobId: string }; result: Record<string, never> };

  'engine.status': { params: Record<string, never>; result: EngineStatus };
  'models.installed': { params: Record<string, never>; result: readonly InstalledModelInfo[] };

  /** Persisted transcripts, newest first. Used by the export action. */
  'transcripts.list': {
    params: { chatId?: string };
    result: readonly TranscriptRecord[];
  };
  'transcripts.clear': { params: { chatId?: string }; result: { removed: number } };

  /** Progress of the dump running in *this* tab. */
  'dump.progress': { params: DumpProgressReport; result: Record<string, never> };
  /** Terminal report; resolves once the background accepted the export job. */
  'dump.finished': { params: DumpReport; result: { exportQueued: boolean } };
  'dump.status': { params: { dumpId: string }; result: DumpRequest | null };
};

export type PageEvents = {
  'transcribe.progress': TranscribeProgress;
  'transcribe.completed': { jobId: string; record: TranscriptRecord };
  'transcribe.failed': { jobId: string; error: SerializedError };
  'engine.status': EngineStatus;
  /** Start (or resume) a dump in this tab. */
  'dump.request': DumpRequest;
  /**
   * The finished dump's file. The tab that ran the dump saves it, so the user
   * gets the file even when the popup was closed long before the end.
   */
  'dump.file': { dumpId: string; file: ExportedFile };
  /** Stop the walk and cancel any running transcription of that dump. */
  'dump.cancel': { dumpId: string };
};