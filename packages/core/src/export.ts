/**
 * Transcript export formats.
 *
 * The serializers live in `src/exporters/**`  and
 * are reached through {@link ExporterFactory}; this module is the frozen
 * contract the UI, the background and the tests are written against.
 *
 * Records carry who sent the voice note and when, so exports of a group chat
 * remain readable (`senderName`, `sentAt`, `outgoing`).
 */

import type { TranscriptRecord } from './types';

export type ExportFormat = 'txt' | 'srt' | 'vtt' | 'json' | 'md';

export const EXPORT_FORMATS: readonly ExportFormat[] = ['txt', 'srt', 'vtt', 'json', 'md'];

export interface ExportDocument {
  /** Name of the WhatsApp chat, when the user exports a single conversation. */
  readonly chatTitle: string | null;
  /** ISO-8601 timestamp of the export. */
  readonly generatedAt: string;
  /** Human readable model name, for headers and metadata. */
  readonly modelName: string | null;
  /** Ordered by `createdAt`. */
  readonly records: readonly TranscriptRecord[];
}

export interface ExportedFile {
  readonly filename: string;
  readonly mimeType: string;
  readonly contents: string;
}

export interface Exporter {
  readonly format: ExportFormat;
  /** Extension without the dot, e.g. `srt`. */
  readonly extension: string;
  readonly mimeType: string;
  serialize(document: ExportDocument): string;
}

/** Implemented in `src/exporters/`; one exporter per entry of {@link EXPORT_FORMATS}. */
export type ExporterFactory = (format: ExportFormat) => Exporter;

const MIME_TYPES: Record<ExportFormat, string> = {
  txt: 'text/plain;charset=utf-8',
  srt: 'application/x-subrip;charset=utf-8',
  vtt: 'text/vtt;charset=utf-8',
  json: 'application/json;charset=utf-8',
  md: 'text/markdown;charset=utf-8',
};

export function exportMimeType(format: ExportFormat): string {
  return MIME_TYPES[format];
}

/** Stable file name for a download, e.g. `whatsapp-transcricoes-2026-12-09.txt`. */
export function exportFileName(format: ExportFormat, generatedAt: string): string {
  const day = generatedAt.slice(0, 10);
  return `whatsapp-transcricoes-${day}.${format}`;
}

/** Millisecond timestamp as `HH:MM:SS,mmm` for SRT or `HH:MM:SS.mmm` for VTT. */
export function formatTimestamp(ms: number, separator: ',' | '.' = ','): string {
  const total = Math.max(0, Math.round(ms));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = total % 1000;
  const pad = (value: number, size = 2) => value.toString().padStart(size, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}${separator}${pad(millis, 3)}`;
}