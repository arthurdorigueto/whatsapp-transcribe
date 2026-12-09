/**
 * DOM reading for WhatsApp Web. The probe on a real client showed:
 *  - every message row carries `data-id`, but the value is a bare hash;
 *  - voice notes have a seek slider (`aria-valuetext="0:03 / 0:34"`) and a play
 *    button, and no `<audio>` element exists in the document.
 *
 * Selectors are therefore capability-based (slider + play control), not
 * class-name based, and nothing here assumes a serialized id.
 */

import type { VoiceMessageRef } from '@whatsapp-transcribe/core';
import type { ChatIdentity } from '../page/idb';

export interface AudioRow {
  readonly row: HTMLElement;
  readonly dataId: string;
  readonly durationMs: number | null;
  readonly senderName: string | null;
  readonly sentAt: string | null;
  readonly outgoing: boolean;
  readonly chatTitle: string | null;
}

const PLAY_LABEL_PATTERN = /play|pause|reproduzir|tocar|ouvir|pausar/i;
const MESSAGE_ROOT_SELECTOR = '#main';

export function messageRoot(doc: Document): HTMLElement | null {
  return doc.querySelector<HTMLElement>(MESSAGE_ROOT_SELECTOR);
}

function textOf(element: Element | null): string {
  if (element === null) return '';
  return (element.textContent ?? '').trim();
}

export function chatTitle(doc: Document): string | null {
  const root = messageRoot(doc);
  if (root === null) return null;
  const header = root.querySelector('header');
  if (header === null) return null;

  const named = header.querySelector<HTMLElement>(
    '[data-testid="conversation-info-header-chat-title"], span[dir="auto"][title], span[title]',
  );
  const title = named?.getAttribute('title') ?? textOf(named);
  if (title.length > 0 && title.length <= 300) return title;

  const firstSpan = header.querySelector('span[dir="auto"]');
  const fallback = textOf(firstSpan);
  return fallback.length > 0 && fallback.length <= 300 ? fallback : null;
}

export function isGroupChat(doc: Document): boolean {
  const root = messageRoot(doc);
  if (root === null) return false;
  const header = root.querySelector('header');
  if (header === null) return false;
  if (header.querySelector('[data-icon="default-group"], [data-icon*="group"], [data-testid*="group"]') !== null) {
    return true;
  }
  const label = header.getAttribute('aria-label') ?? '';
  return /grupo|group/i.test(label);
}

/** `"0:03 / 0:34"` -> 34000; `"1:02:03"` -> 3723000. */
export function parseDuration(text: string): number | null {
  const matches = [...text.matchAll(/(\d{1,2}):(\d{2})(?::(\d{2}))?/g)];
  if (matches.length === 0) return null;
  const last = matches[matches.length - 1];
  if (last === undefined) return null;
  const first = Number(last[1]);
  const second = Number(last[2]);
  const third = last[3] === undefined ? null : Number(last[3]);
  if (!Number.isFinite(first) || !Number.isFinite(second)) return null;
  const seconds = third === null ? first * 60 + second : first * 3600 + second * 60 + third;
  return Number.isFinite(seconds) ? seconds * 1_000 : null;
}

export function durationFromRow(row: HTMLElement): number | null {
  const slider = row.querySelector<HTMLElement>('[role="slider"]');
  if (slider !== null) {
    const valueText = slider.getAttribute('aria-valuetext') ?? '';
    const fromSlider = parseDuration(valueText);
    if (fromSlider !== null) return fromSlider;
    const max = Number(slider.getAttribute('aria-valuemax'));
    if (Number.isFinite(max) && max > 0) return Math.round(max * 1_000);
  }

  const timeLabels = [...row.querySelectorAll<HTMLElement>('span, div')]
    .map((element) => textOf(element))
    .filter((text) => /^\d{1,2}:\d{2}(?::\d{2})?$/.test(text));
  const parsed = timeLabels.map(parseDuration).filter((value): value is number => value !== null);
  return parsed.length === 0 ? null : Math.max(...parsed);
}

export function hasPlayControl(row: HTMLElement): boolean {
  const controls = row.querySelectorAll<HTMLElement>('button, [role="button"]');
  for (const control of controls) {
    const label = `${control.getAttribute('aria-label') ?? ''} ${control.getAttribute('title') ?? ''}`;
    if (PLAY_LABEL_PATTERN.test(label)) return true;
  }
  return row.querySelector('[data-icon="audio-play"], [data-icon="audio-pause"], [data-icon*="ptt"]') !== null;
}

export function isAudioRow(row: HTMLElement): boolean {
  const hasSlider = row.querySelector('[role="slider"]') !== null;
  if (!hasSlider) return false;
  return hasPlayControl(row) || durationFromRow(row) !== null;
}

interface PrePlainText {
  readonly senderName: string | null;
  readonly sentAt: string | null;
}

function parsePrePlainText(value: string): PrePlainText {
  const match = /^\[(\d{1,2}):(\d{2})(?::(\d{2}))?[,\s]+(\d{1,2})[/.](\d{1,2})[/.](\d{2,4})\]\s*(.*?):?\s*$/.exec(
    value.trim(),
  );
  if (match === null) return { senderName: null, sentAt: null };
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] === undefined ? 0 : Number(match[3]);
  let day = Number(match[4]);
  let month = Number(match[5]);
  const year = Number(match[6]) < 100 ? 2000 + Number(match[6]) : Number(match[6]);
  if (day > 12 && month <= 12) {
    // DD/MM already; nothing to do.
  } else if (month > 12 && day <= 12) {
    const swap = day;
    day = month;
    month = swap;
  }
  if (
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day) ||
    !Number.isFinite(hour) ||
    !Number.isFinite(minute) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59
  ) {
    return { senderName: null, sentAt: null };
  }
  const date = new Date(year, month - 1, day, hour, minute, second);
  if (Number.isNaN(date.getTime())) return { senderName: null, sentAt: null };
  const sender = (match[7] ?? '').trim();
  return {
    senderName: sender.length > 0 ? sender : null,
    sentAt: date.toISOString(),
  };
}

function metadataFromRow(row: HTMLElement): PrePlainText {
  const element = row.querySelector<HTMLElement>('[data-pre-plain-text]');
  const attribute = element?.getAttribute('data-pre-plain-text') ?? '';
  if (attribute.length === 0) return { senderName: null, sentAt: null };
  return parsePrePlainText(attribute);
}

function isOutgoing(row: HTMLElement, hasMetadata: boolean): boolean {
  if (
    row.querySelector('.message-out, [data-testid="msg-out"], [data-testid="message-out"]') !== null ||
    row.closest('.message-out') !== null
  ) {
    return true;
  }
  // Outgoing bubbles usually omit `data-pre-plain-text`; this is a heuristic,
  // kept explicit so it can be revisited against a real client.
  return !hasMetadata;
}

export function audioRows(doc: Document): AudioRow[] {
  const root = messageRoot(doc);
  if (root === null) return [];
  const title = chatTitle(doc);
  const seen = new Set<string>();
  const rows: AudioRow[] = [];

  for (const candidate of root.querySelectorAll<HTMLElement>('[data-id]')) {
    const dataId = candidate.getAttribute('data-id');
    if (dataId === null || dataId.length === 0) continue;
    if (seen.has(dataId)) continue;
    const row = candidate.closest<HTMLElement>('[role="row"]') ?? candidate;
    if (!isAudioRow(row)) continue;
    seen.add(dataId);
    const metadata = metadataFromRow(row);
    rows.push({
      row,
      dataId,
      durationMs: durationFromRow(row),
      senderName: metadata.senderName,
      sentAt: metadata.sentAt,
      outgoing: isOutgoing(row, metadata.sentAt !== null),
      chatTitle: title,
    });
  }
  return rows;
}

export function rowForDataId(doc: Document, dataId: string): HTMLElement | null {
  const root = messageRoot(doc);
  if (root === null) return null;
  for (const candidate of root.querySelectorAll<HTMLElement>('[data-id]')) {
    if (candidate.getAttribute('data-id') === dataId) {
      return candidate.closest<HTMLElement>('[role="row"]') ?? candidate;
    }
  }
  return null;
}

export function voiceRefFor(row: AudioRow, chat: ChatIdentity): VoiceMessageRef {
  return {
    chatId: chat.chatId,
    messageId: row.dataId,
    chatTitle: chat.title ?? row.chatTitle,
    senderName: row.senderName,
    sentAt: row.sentAt,
    durationMs: row.durationMs,
    outgoing: row.outgoing,
  };
}

/** Visible message hashes, used to resolve the chat through the page. */
export function visibleMessageIds(doc: Document): string[] {
  const root = messageRoot(doc);
  if (root === null) return [];
  const ids = new Set<string>();
  for (const candidate of root.querySelectorAll<HTMLElement>('[data-id]')) {
    const id = candidate.getAttribute('data-id');
    if (id !== null && /^[A-Za-z0-9_.-]{1,400}$/.test(id)) ids.add(id);
  }
  return [...ids].slice(0, 200);
}

export function selectedChatTitle(doc: Document): string | null {
  return chatTitle(doc);
}
