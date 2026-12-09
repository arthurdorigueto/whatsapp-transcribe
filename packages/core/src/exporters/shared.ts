/**
 * Helpers shared by the five serializers.
 *
 * Everything here is a pure function of its arguments: no clock, no DOM, no
 * engine. Dates are rendered in the user's local time zone with `Intl`, so a
 * test can pin a `timeZone` and stay independent of the machine's zone.
 */

import type { ExportDocument } from '../export';
import type { TranscriptRecord } from '../types';

/** Used for outgoing voice notes, regardless of what WhatsApp calls the user. */
export const OUTGOING_SENDER = 'Você';
/** Used when WhatsApp did not expose the sender of a voice note. */
export const UNKNOWN_SENDER = 'Remetente desconhecido';
/** Placeholder for a record whose transcription is empty. */
export const EMPTY_TEXT = '(sem texto transcrito)';
/** Chat section title when neither the record nor the document names the chat. */
export const UNTITLED_CHAT = 'Conversa sem título';

/**
 * Order of the records inside a human-readable export.
 *
 * `chronological` is the archival default (oldest first, what the subtitle
 * formats need); `reverse` is what the user sees in the transcripts page when
 * it is set to "mais recentes primeiro".
 */
export type RecordOrder = 'chronological' | 'reverse';

export interface SerializerOptions {
  readonly order?: RecordOrder;
}

/** Silence inserted between two voice notes in the subtitle timeline. */
export const CLIP_GAP_MS = 500;
/** Shortest cue we are willing to emit. */
export const MIN_CUE_MS = 1_000;
/** Length of a clip whose duration and segments are both unknown. */
export const DEFAULT_CLIP_MS = 2_000;

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function senderLabel(record: TranscriptRecord): string {
  if (record.outgoing) return OUTGOING_SENDER;
  const name = collapseWhitespace(record.senderName ?? '');
  return name.length > 0 ? name : UNKNOWN_SENDER;
}

export function chatLabel(record: TranscriptRecord, fallbackTitle: string | null): string {
  const title = collapseWhitespace(record.chatTitle ?? '') || collapseWhitespace(fallbackTitle ?? '');
  return title.length > 0 ? title : UNTITLED_CHAT;
}

function parseTime(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

/**
 * Chronological by when the voice note was sent (`sentAt`), then by when it was
 * transcribed (`createdAt`), then by id. Records without a usable `sentAt`
 * come last instead of jumping to 1970.
 */
export function compareRecords(a: TranscriptRecord, b: TranscriptRecord): number {
  const sentA = parseTime(a.sentAt);
  const sentB = parseTime(b.sentAt);
  if (sentA !== sentB) {
    if (sentA === null) return 1;
    if (sentB === null) return -1;
    return sentA - sentB;
  }

  const createdA = parseTime(a.createdAt);
  const createdB = parseTime(b.createdAt);
  if (createdA !== createdB) {
    if (createdA === null) return 1;
    if (createdB === null) return -1;
    return createdA - createdB;
  }

  return a.id.localeCompare(b.id) || a.messageId.localeCompare(b.messageId);
}

export function sortRecords(
  records: readonly TranscriptRecord[],
  order: RecordOrder = 'chronological',
): TranscriptRecord[] {
  const sorted = [...records].sort(compareRecords);
  return order === 'reverse' ? sorted.reverse() : sorted;
}

export interface RecordGroup {
  readonly key: string;
  readonly title: string;
  readonly records: readonly TranscriptRecord[];
}

/**
 * Groups already-sorted records by conversation, in order of first appearance.
 * Titles fall back to the document title only when the whole export is a single
 * conversation (the `ExportDocument` shape does not name each chat).
 */
export function groupRecords(
  document: ExportDocument,
  records: readonly TranscriptRecord[],
): RecordGroup[] {
  const groups = new Map<string, TranscriptRecord[]>();
  for (const record of records) {
    const key = record.chatId || record.chatTitle || record.messageId || 'unknown-chat';
    const bucket = groups.get(key);
    if (bucket) bucket.push(record);
    else groups.set(key, [record]);
  }

  const fallbackTitle = groups.size === 1 ? (document.chatTitle ?? null) : null;
  const result: RecordGroup[] = [];
  for (const [key, group] of groups) {
    const first = group[0];
    if (first === undefined) continue;
    result.push({ key, title: chatLabel(first, fallbackTitle), records: group });
  }
  return result;
}

export function formatLocalDateTime(
  iso: string | null | undefined,
  timeZone?: string,
): string | null {
  const time = parseTime(iso);
  if (time === null) return null;

  const parts = new Intl.DateTimeFormat('pt-BR', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    ...(timeZone === undefined ? {} : { timeZone }),
  }).formatToParts(new Date(time));

  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((candidate) => candidate.type === type)?.value ?? '';

  const day = part('day');
  const month = part('month');
  const year = part('year');
  const hour = part('hour');
  const minute = part('minute');
  if (!day || !month || !year || !hour || !minute) return null;

  return `${day}/${month}/${year} ${hour}:${minute}`;
}

/** `m:ss`, or `h:mm:ss` from one hour on. `null` when the duration is unknown. */
export function formatDuration(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  const total = Math.round(ms / 1_000);
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  const pad = (value: number): string => value.toString().padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

/** Valid, non-negative duration in milliseconds, or `null`. */
export function validDuration(ms: number | null | undefined): number | null {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Normalises newlines, drops control characters and trims the edges. */
export function normalizeText(text: string | null | undefined): string {
  return (text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

export function isEmptyText(text: string | null | undefined): boolean {
  return normalizeText(text).length === 0;
}

/**
 * Text that goes inside a single subtitle cue: no blank lines (they terminate
 * the cue) and no `-->` (it looks like a cue boundary).
 */
export function cueText(text: string | null | undefined): string {
  return normalizeText(text)
    .replace(/\n{2,}/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/-->/g, '→');
}

/**
 * Escapes a line so Markdown keeps it as literal text: inline emphasis,
 * links, code, raw HTML and the characters that start a block (`#`, `>`,
 * `-`, `+`, `1.`, thematic breaks).
 */
export function escapeMarkdown(text: string): string {
  return text.split('\n').map(escapeMarkdownLine).join('\n');
}

function escapeMarkdownLine(line: string): string {
  let escaped = line.replace(/[\\`*_[\]<|&~]/g, '\\$&');

  if (/^\s*#{1,6}(\s|$)/.test(escaped)) {
    escaped = escaped.replace(/^(\s*)(#)/, '$1\\$2');
  }
  if (/^\s*>/.test(escaped)) {
    escaped = escaped.replace(/^(\s*)(>)/, '$1\\$2');
  }
  if (/^\s*\d+[.)](\s|$)/.test(escaped)) {
    escaped = escaped.replace(/^(\s*\d+)([.)])/, '$1\\$2');
  }
  if (/^\s*[-+]\s/.test(escaped)) {
    escaped = escaped.replace(/^(\s*)([-+])/, '$1\\$2');
  }
  if (/^\s*(=+|-+)\s*$/.test(escaped)) {
    escaped = escaped.replace(/^(\s*)(=|-)/, '$1\\$2');
  }

  return escaped;
}

/** Escapes a cue payload for WebVTT (`&`, `<`, `>`), which allows HTML. */
export function escapeVtt(text: string | null | undefined): string {
  return cueText(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** First language shared by every record, or `null` when they disagree. */
export function commonLanguage(records: readonly TranscriptRecord[]): string | null {
  const languages = new Set(
    records
      .map((record) => record.language?.trim().toLowerCase())
      .filter((language): language is string => Boolean(language)),
  );
  return languages.size === 1 ? ([...languages][0] as string) : null;
}