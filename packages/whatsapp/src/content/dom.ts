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

/**
 * Delivery statuses WhatsApp puts in the `aria-label` of the tick element.
 * Measured pt-BR (`Lida`, `Entregue`) and English (`Read`, `Delivered`) values;
 * the attribute is padded with spaces, hence the trim in `labelsOf`.
 */
const STATUS_LABELS: ReadonlySet<string> = new Set([
  'lida',
  'entregue',
  'enviada',
  'pendente',
  'read',
  'delivered',
  'sent',
  'pending',
]);

/** `Você:` / `You:` is the sender prefix WhatsApp renders on our own messages. */
const SELF_PREFIX = /^(?:voc[êe]|you):$/i;

function ariaLabels(row: HTMLElement): string[] {
  const labels: string[] = [];
  for (const element of row.querySelectorAll('[aria-label]')) {
    const label = element.getAttribute('aria-label')?.trim() ?? '';
    if (label.length > 0) labels.push(label);
  }
  return labels;
}

function isOutgoing(row: HTMLElement): boolean {
  // Cheapest first: the class/attribute hints do not require walking the row.
  if (
    row.querySelector('.message-out, [data-testid="msg-out"], [data-testid="message-out"]') !== null ||
    row.closest('.message-out') !== null
  ) {
    return true;
  }
  // Real voice rows have no `data-pre-plain-text` and no message-in/out class,
  // so "no metadata" says nothing. What does distinguish them is the tick's
  // `aria-label` (` Lida ` / ` Entregue ` / ` Read ` / ` Delivered `) and, on the
  // first message of a run, the `Você:` / `You:` sender prefix.
  const labels = ariaLabels(row);
  for (const label of labels) {
    if (STATUS_LABELS.has(label.toLowerCase())) return true;
  }
  const first = labels[0];
  if (first !== undefined && SELF_PREFIX.test(first)) return true;
  // Nothing measurable either way: incoming is the safer paint (the incoming
  // palette is neutral; the outgoing one tints the chip blue).
  return false;
}

/**
 * The message hash of `element`: its own `data-id`, the nearest such ancestor,
 * or — on the real client, where the hash sits on a *descendant* of
 * `div[role="row"]` — the row's outermost `[data-id]`.
 */
export function dataIdOf(element: Element | null): string | null {
  if (element === null) return null;
  const own = element.getAttribute('data-id');
  if (own !== null && own.length > 0) return own;
  const ancestor = element.closest('[data-id]');
  const fromAncestor = ancestor?.getAttribute('data-id') ?? '';
  if (fromAncestor.length > 0) return fromAncestor;
  // Real WhatsApp: `div[role="row"] > … > div[data-id="AC12…"] > … > slider`.
  // The first match in tree order is the row's own message; a quoted message
  // nested inside the bubble carries its own `data-id` later in the tree.
  const descendant = element.querySelector('[data-id]');
  const fromDescendant = descendant?.getAttribute('data-id') ?? '';
  return fromDescendant.length > 0 ? fromDescendant : null;
}

/**
 * Describes a single row. `undefined` when the row is not a voice note, so a
 * caller can skip it without paying for the full `audioRows` sweep.
 *
 * `chatTitleValue` is passed in because the chat header read is the expensive
 * part and the caller already knows it. `dataIdValue` is the candidate id the
 * caller found: on the real client it lives on a descendant of `row`, and the
 * guard rejects a candidate from a quoted message nested inside the row.
 */
export function describeRow(
  row: HTMLElement,
  chatTitleValue: string | null,
  dataIdValue?: string,
): AudioRow | null {
  const dataId = dataIdValue ?? dataIdOf(row);
  if (dataId === null || dataId.length === 0) return null;
  if (dataIdValue !== undefined && dataIdOf(row) !== dataIdValue) return null;
  if (!isAudioRow(row)) return null;
  const metadata = metadataFromRow(row);
  return {
    row,
    dataId,
    durationMs: durationFromRow(row),
    senderName: metadata.senderName,
    sentAt: metadata.sentAt,
    outgoing: isOutgoing(row),
    chatTitle: chatTitleValue,
  };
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
    // The real client puts `data-id` on a descendant of the row, so the id
    // must not be re-derived upwards (that returned null and dropped every
    // voice note). A candidate that is not the row's own outermost id is a
    // quoted message nested in the bubble: skip it, the row is described once.
    if (dataIdOf(row) !== dataId) continue;
    const described = describeRow(row, title, dataId);
    if (described === null) continue;
    seen.add(dataId);
    rows.push(described);
  }
  return rows;
}

/**
 * Nearest painted, rounded ancestor of the voice note's slider: the bubble the
 * text should read as part of. Falls back to the row when nothing matches (a
 * skin change must degrade to "attached to the row", never to "not rendered").
 */
export function bubbleOf(row: HTMLElement): HTMLElement | null {
  const view = row.ownerDocument.defaultView;
  if (view === null) return null;
  let node: HTMLElement | null = row.querySelector<HTMLElement>('[role="slider"]');
  while (node !== null && node !== row) {
    const style = view.getComputedStyle(node);
    const painted =
      style.backgroundColor !== '' &&
      style.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
      style.backgroundColor !== 'transparent';
    // Bubbles with a tail have one square corner, so look at all four.
    const rounded = [
      style.borderTopLeftRadius,
      style.borderTopRightRadius,
      style.borderBottomRightRadius,
      style.borderBottomLeftRadius,
    ].some((radius) => parseFloat(radius) >= 6);
    if (painted && rounded) return node;
    node = node.parentElement;
  }
  return null;
}
/** The row whose `data-id` is `dataId`, searched outward from `element` first. */
export function audioRowFor(element: HTMLElement, dataId: string): HTMLElement | null {
  const own = element.closest<HTMLElement>('[data-id]');
  if (own !== null && own.getAttribute('data-id') === dataId) {
    return own.closest<HTMLElement>('[role="row"]') ?? own;
  }
  const root = messageRoot(element.ownerDocument);
  if (root === null) return null;
  for (const candidate of root.querySelectorAll<HTMLElement>('[data-id]')) {
    if (candidate.getAttribute('data-id') === dataId) {
      return candidate.closest<HTMLElement>('[role="row"]') ?? candidate;
    }
  }
  return null;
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
