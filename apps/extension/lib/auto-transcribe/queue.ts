/**
 * The transcription queue.
 *
 * Pure state transitions, no browser APIs: the content script owns the truth
 * (it is the only writer of {@link AUTO_QUEUE_KEY}), the popup/options page own
 * the pause/clear controls in {@link AUTO_CONTROL_KEY}. Keeping the two in
 * separate keys avoids a read-modify-write race between the two contexts.
 *
 * Ordering rules, straight from the product spec:
 *  - the backlog is transcribed newest first (the most recent voice note of
 *    the window, then back in time, one note at a time);
 *  - a manual "Transcrever" click ("manual", the latest click first) and a voice
 *    note that just arrived ("new", newest first) jump ahead of the backlog;
 *  - the same message id is never queued twice, and the queue is capped.
 */

import type { VoiceMessageRef } from '@whatsapp-transcribe/core';
import {
  MAX_AUTO_TRANSCRIBE_WINDOW_HOURS,
  MIN_AUTO_TRANSCRIBE_WINDOW_HOURS,
} from '@whatsapp-transcribe/core';

/** Persisted snapshot of the queue (content-script owned). */
export const AUTO_QUEUE_KEY = 'wts:auto-queue';
/** Persisted pause/clear controls (popup/options owned). */
export const AUTO_CONTROL_KEY = 'wts:auto-queue-control';
export const AUTO_QUEUE_VERSION = 1;

/** How many backlog notes are enqueued per conversation scan. */
export const AUTO_BACKLOG_LIMIT = 25;
/** How many voice notes the adapter may walk when scanning a conversation. */
export const AUTO_ENUMERATION_LIMIT = 40;
/** Pause between two chats of a scan, so the page keeps breathing. */
export const SCAN_CHAT_GAP_MS = 40;
/** How often the scan looks for chats with new activity. */
export const SCAN_POLL_MS = 30_000;
/** A full re-scan (the window slid, notes may have expired or appeared) at most this often. */
export const SCAN_FULL_RESCAN_MS = 10 * 60_000;
/** Hard ceiling so a pathological history cannot grow the queue forever. */
export const AUTO_QUEUE_MAX = 200;
/** Breath between two transcriptions, so the download burst stays gentle. */
export const AUTO_QUEUE_GAP_MS = 1_200;
/** Full attempts (each already retried for transient errors) before a note is given up on. */
export const MAX_FAILURES = 3;
/** Wait before the next attempt, by number of failures so far. */
export const FAILURE_RETRY_MS: readonly number[] = [2 * 60_000, 10 * 60_000];
/** Failed notes kept in the snapshot. */
export const AUTO_FAILED_MAX = 50;
/** Tolerated clock skew for a voice note "from the future". */
const FUTURE_SKEW_MS = 60_000;
const HOUR_MS = 3_600_000;

export type QueueReason = 'backlog' | 'new' | 'manual';

const REASONS: readonly QueueReason[] = ['backlog', 'new', 'manual'];

export interface QueueEntry extends VoiceMessageRef {
  /** `${chatId}:${messageId}`, the dedupe key. */
  readonly key: string;
  readonly reason: QueueReason;
  readonly queuedAt: string;
}

/**
 * A note that could not be transcribed. It is never treated as done: it stays
 * here with the reason (shown in the popup) and goes back to the queue on its
 * own until {@link MAX_FAILURES} attempts have failed.
 */
export interface FailedEntry extends QueueEntry {
  /** Short, user-facing reason (Portuguese when it comes from the app). */
  readonly message: string;
  /** Machine code of the error, when it has one. */
  readonly code: string | null;
  /** How many full attempts failed so far. */
  readonly failures: number;
  readonly failedAt: string;
  /** When the queue tries again; `null` once it gave up. */
  readonly retryAt: string | null;
}

export interface QueueControl {
  readonly paused: boolean;
  /** Marks the last "Limpar fila" request; the content script clears on change. */
  readonly clearedAt: string | null;
  /** Marks the last "Tentar de novo" request; the content script retries failed notes on change. */
  readonly retryRequestedAt: string | null;
  readonly updatedAt: string;
}

/** Progress of the "all conversations" scan, shown in the queue card. */
export interface ScanProgress {
  /** Chats inside the window that are being read. */
  readonly total: number;
  /** Chats already read. */
  readonly done: number;
}

export interface QueueSnapshot {
  readonly version: number;
  /** The entry being transcribed right now, if any. */
  readonly running: QueueEntry | null;
  /** Pending entries; `items[0]` is the next one. */
  readonly items: readonly QueueEntry[];
  /** Set when the queue stopped because no model is installed. */
  readonly blocked: 'model' | null;
  /** Notes that failed and are waiting for a retry (or gave up). Never "done". */
  readonly failed: readonly FailedEntry[];
  /** Set while the all-conversations scan is reading chats; `null` otherwise. */
  readonly scan: ScanProgress | null;
  readonly updatedAt: string;
}

export const EMPTY_SNAPSHOT: QueueSnapshot = {
  version: AUTO_QUEUE_VERSION,
  running: null,
  items: [],
  blocked: null,
  failed: [],
  scan: null,
  updatedAt: new Date(0).toISOString(),
};

export const DEFAULT_CONTROL: QueueControl = {
  paused: false,
  clearedAt: null,
  retryRequestedAt: null,
  updatedAt: new Date(0).toISOString(),
};

export function queueKey(ref: Pick<VoiceMessageRef, 'chatId' | 'messageId'>): string {
  return `${ref.chatId}:${ref.messageId}`;
}

function timeOf(value: string | null): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

export function clampWindowHours(value: number): number {
  if (!Number.isFinite(value)) return MIN_AUTO_TRANSCRIBE_WINDOW_HOURS;
  return Math.min(
    MAX_AUTO_TRANSCRIBE_WINDOW_HOURS,
    Math.max(MIN_AUTO_TRANSCRIBE_WINDOW_HOURS, Math.round(value)),
  );
}

/**
 * Whether a voice note belongs to the window that opening a chat enqueues.
 *
 * A note without a usable `sentAt` cannot be placed in time, so it stays out:
 * the spec is about "the last N hours", and enqueuing unknown history would
 * download far more than the user asked for.
 */
export function isWithinWindow(
  sentAt: string | null,
  now: number,
  windowHours: number,
): boolean {
  const time = timeOf(sentAt);
  if (time === null) return false;
  const hours = clampWindowHours(windowHours);
  return time >= now - hours * HOUR_MS && time <= now + FUTURE_SKEW_MS;
}

export function toEntry(ref: VoiceMessageRef, reason: QueueReason, now: number): QueueEntry {
  return {
    key: queueKey(ref),
    chatId: ref.chatId,
    messageId: ref.messageId,
    chatTitle: ref.chatTitle ?? null,
    senderName: ref.senderName ?? null,
    sentAt: ref.sentAt ?? null,
    durationMs: typeof ref.durationMs === 'number' ? ref.durationMs : null,
    outgoing: ref.outgoing === true,
    reason,
    queuedAt: new Date(now).toISOString(),
  };
}

function rank(reason: QueueReason): number {
  if (reason === 'manual') return 0;
  if (reason === 'new') return 1;
  return 2;
}

/**
 * Order in which entries leave the queue: priority work first (newest first,
 * since it just arrived), then the backlog newest first.
 */
export function orderQueue(entries: readonly QueueEntry[]): QueueEntry[] {
  return [...entries].sort((a, b) => {
    const byRank = rank(a.reason) - rank(b.reason);
    if (byRank !== 0) return byRank;

    // The last click is the one the user is waiting for.
    if (a.reason === 'manual') {
      const clickedA = timeOf(a.queuedAt) ?? 0;
      const clickedB = timeOf(b.queuedAt) ?? 0;
      if (clickedA !== clickedB) return clickedB - clickedA;
    }

    const sentA = timeOf(a.sentAt);
    const sentB = timeOf(b.sentAt);
    if (sentA !== sentB) {
      if (sentA === null) return 1;
      if (sentB === null) return -1;
      // Newest first in every band: the backlog goes from the most recent note
      // back in time, and a note that just arrived is the newest anyway.
      return sentB - sentA;
    }

    const queuedA = timeOf(a.queuedAt) ?? 0;
    const queuedB = timeOf(b.queuedAt) ?? 0;
    if (queuedA !== queuedB) return a.reason === 'backlog' ? queuedA - queuedB : queuedB - queuedA;

    return a.key.localeCompare(b.key);
  });
}

export interface PlanBacklogOptions {
  readonly now: number;
  readonly windowHours: number;
  /** Already transcribed/attempted entries, by {@link queueKey}. */
  readonly skip?: (key: string) => boolean;
  /** Cap of the burst enqueued by one scan (defaults to {@link AUTO_BACKLOG_LIMIT}). */
  readonly limit?: number;
}

/**
 * Picks the backlog a chat scan enqueues: voice notes inside the window, not
 * skipped, newest first. When more notes fall inside the window than the cap
 * allows, the most recent ones win (they are what the user is looking at) and
 * are transcribed newest first too; `overflow` says how many older notes were
 * left for a later scan.
 */
export function selectBacklog(
  refs: readonly VoiceMessageRef[],
  options: PlanBacklogOptions,
): { entries: QueueEntry[]; overflow: number } {
  const skip = options.skip;
  const limit = Math.max(0, Math.floor(options.limit ?? AUTO_BACKLOG_LIMIT));

  const seen = new Set<string>();
  const inside: VoiceMessageRef[] = [];
  for (const ref of refs) {
    const key = queueKey(ref);
    if (seen.has(key)) continue;
    if (skip?.(key) === true) continue;
    if (!isWithinWindow(ref.sentAt, options.now, options.windowHours)) continue;
    seen.add(key);
    inside.push(ref);
  }
  if (limit === 0) return { entries: [], overflow: inside.length };

  inside.sort((a, b) => (timeOf(b.sentAt) ?? 0) - (timeOf(a.sentAt) ?? 0));
  const capped = inside.length > limit ? inside.slice(0, limit) : inside;
  return {
    entries: capped.map((ref) => toEntry(ref, 'backlog', options.now)),
    overflow: inside.length - capped.length,
  };
}

export function planBacklog(
  refs: readonly VoiceMessageRef[],
  options: PlanBacklogOptions,
): QueueEntry[] {
  return selectBacklog(refs, options).entries;
}

/**
 * Adds entries to the queue, dropping duplicates (including the one running)
 * and trimming the tail when the hard cap is reached.
 */
export function mergeIntoQueue(
  snapshot: QueueSnapshot,
  entries: readonly QueueEntry[],
  now: number,
): { snapshot: QueueSnapshot; added: number } {
  const known = new Set<string>();
  if (snapshot.running) known.add(snapshot.running.key);
  for (const item of snapshot.items) known.add(item.key);

  const fresh: QueueEntry[] = [];
  for (const entry of entries) {
    if (known.has(entry.key)) continue;
    known.add(entry.key);
    fresh.push(entry);
  }
  if (fresh.length === 0) return { snapshot, added: 0 };

  const items = orderQueue([...snapshot.items, ...fresh]).slice(0, AUTO_QUEUE_MAX);
  return {
    snapshot: { ...snapshot, items, updatedAt: new Date(now).toISOString() },
    added: fresh.length,
  };
}

/**
 * Takes the first eligible entry as the running one. Entries that are not
 * eligible right now (another conversation while "all conversations" is off,
 * or automatic entries after switching to manual) stay where they are.
 */
export function beginNext(
  snapshot: QueueSnapshot,
  now: number,
  eligible: (entry: QueueEntry) => boolean = () => true,
): {
  snapshot: QueueSnapshot;
  entry: QueueEntry | null;
} {
  if (snapshot.blocked !== null || snapshot.running !== null) {
    return { snapshot, entry: null };
  }
  const index = snapshot.items.findIndex(eligible);
  const next = snapshot.items[index];
  if (index < 0 || next === undefined) return { snapshot, entry: null };
  return {
    snapshot: {
      ...snapshot,
      running: next,
      items: snapshot.items.filter((_, position) => position !== index),
      updatedAt: new Date(now).toISOString(),
    },
    entry: next,
  };
}

/** Moves an already queued entry to the front band (a manual click on it). */
export function promoteToManual(snapshot: QueueSnapshot, key: string, now: number): QueueSnapshot {
  const current = snapshot.items.find((entry) => entry.key === key);
  if (current === undefined || current.reason === 'manual') return snapshot;
  const promoted: QueueEntry = { ...current, reason: 'manual', queuedAt: new Date(now).toISOString() };
  return {
    ...snapshot,
    items: orderQueue(snapshot.items.map((entry) => (entry.key === key ? promoted : entry))),
    updatedAt: new Date(now).toISOString(),
  };
}

/** Puts an entry that could not finish (transient failure) back at the front of its band. */
export function requeueEntry(snapshot: QueueSnapshot, entry: QueueEntry, now: number): QueueSnapshot {
  if (snapshot.items.some((item) => item.key === entry.key)) return snapshot;
  return {
    ...snapshot,
    items: orderQueue([entry, ...snapshot.items]).slice(0, AUTO_QUEUE_MAX),
    updatedAt: new Date(now).toISOString(),
  };
}

/** Drops the pending entries `drop` selects; what is running is never touched. */
export function removePending(
  snapshot: QueueSnapshot,
  drop: (entry: QueueEntry) => boolean,
  now: number,
): QueueSnapshot {
  const items = snapshot.items.filter((entry) => !drop(entry));
  if (items.length === snapshot.items.length) return snapshot;
  return { ...snapshot, items, updatedAt: new Date(now).toISOString() };
}

/** Forgets the running entry once it finished (success or failure). */
export function finishRunning(snapshot: QueueSnapshot, now: number): QueueSnapshot {
  if (snapshot.running === null) return snapshot;
  return { ...snapshot, running: null, updatedAt: new Date(now).toISOString() };
}

export function setBlocked(
  snapshot: QueueSnapshot,
  blocked: 'model' | null,
  now: number,
): QueueSnapshot {
  if (snapshot.blocked === blocked) return snapshot;
  return { ...snapshot, blocked, updatedAt: new Date(now).toISOString() };
}

export function setScan(
  snapshot: QueueSnapshot,
  scan: ScanProgress | null,
  now: number,
): QueueSnapshot {
  const current = snapshot.scan;
  if (current === scan) return snapshot;
  if (current !== null && scan !== null && current.total === scan.total && current.done === scan.done) {
    return snapshot;
  }
  return { ...snapshot, scan, updatedAt: new Date(now).toISOString() };
}

export function setPaused(control: QueueControl, paused: boolean, now: number): QueueControl {
  if (control.paused === paused) return control;
  return { ...control, paused, updatedAt: new Date(now).toISOString() };
}

/** Asks the content script to empty the pending queue. */
export function requestClear(control: QueueControl, now: number): QueueControl {
  return { ...control, clearedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() };
}

/** Asks the content script to retry the failed notes now. */
export function requestRetry(control: QueueControl, now: number): QueueControl {
  return { ...control, retryRequestedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() };
}

/** Failed notes become due right away and get their attempt counter back. */
export function retryFailuresNow(snapshot: QueueSnapshot, now: number): QueueSnapshot {
  if (snapshot.failed.length === 0) return snapshot;
  return {
    ...snapshot,
    failed: snapshot.failed.map((item) => ({ ...item, failures: 1, retryAt: new Date(now).toISOString() })),
    updatedAt: new Date(now).toISOString(),
  };
}

export function clearPending(snapshot: QueueSnapshot, now: number): QueueSnapshot {
  if (snapshot.items.length === 0 && snapshot.failed.length === 0) return snapshot;
  return { ...snapshot, items: [], failed: [], updatedAt: new Date(now).toISOString() };
}

/**
 * Records a failed attempt. The note is not done: it keeps its place in
 * `failed` with the reason, and `retryAt` says when the queue tries again
 * (`null` after {@link MAX_FAILURES} failures).
 */
export function recordFailure(
  snapshot: QueueSnapshot,
  entry: QueueEntry,
  info: { readonly message: string; readonly code: string | null },
  now: number,
): QueueSnapshot {
  const previous = snapshot.failed.find((item) => item.key === entry.key);
  const failures = (previous?.failures ?? 0) + 1;
  const wait = failures < MAX_FAILURES ? FAILURE_RETRY_MS[failures - 1] ?? FAILURE_RETRY_MS[FAILURE_RETRY_MS.length - 1] : undefined;
  const failedEntry: FailedEntry = {
    ...entry,
    message: info.message,
    code: info.code,
    failures,
    failedAt: new Date(now).toISOString(),
    retryAt: wait === undefined ? null : new Date(now + wait).toISOString(),
  };
  return {
    ...snapshot,
    failed: [failedEntry, ...snapshot.failed.filter((item) => item.key !== entry.key)].slice(0, AUTO_FAILED_MAX),
    updatedAt: new Date(now).toISOString(),
  };
}

/** Forgets a failure (the note finally worked, or the user asked for it again). */
export function clearFailure(snapshot: QueueSnapshot, key: string, now: number): QueueSnapshot {
  if (!snapshot.failed.some((item) => item.key === key)) return snapshot;
  return {
    ...snapshot,
    failed: snapshot.failed.filter((item) => item.key !== key),
    updatedAt: new Date(now).toISOString(),
  };
}

/** Failed notes whose retry time has come and that are not queued again yet. */
export function dueFailures(snapshot: QueueSnapshot, now: number): FailedEntry[] {
  const queued = new Set(snapshot.items.map((entry) => entry.key));
  if (snapshot.running !== null) queued.add(snapshot.running.key);
  return snapshot.failed.filter((item) => {
    if (item.retryAt === null || queued.has(item.key)) return false;
    const at = timeOf(item.retryAt);
    return at !== null && at <= now;
  });
}

/** The soonest pending retry time, or `null` when nothing is waiting. */
export function nextFailureRetryAt(snapshot: QueueSnapshot): number | null {
  const queued = new Set(snapshot.items.map((entry) => entry.key));
  let soonest: number | null = null;
  for (const item of snapshot.failed) {
    if (item.retryAt === null || queued.has(item.key)) continue;
    const at = timeOf(item.retryAt);
    if (at !== null && (soonest === null || at < soonest)) soonest = at;
  }
  return soonest;
}

/** Failed notes still waiting for a retry or given up on (not currently queued). */
export function failedCount(snapshot: QueueSnapshot): number {
  const queued = new Set(snapshot.items.map((entry) => entry.key));
  if (snapshot.running !== null) queued.add(snapshot.running.key);
  return snapshot.failed.filter((item) => !queued.has(item.key)).length;
}

export function pendingCount(snapshot: QueueSnapshot): number {
  return snapshot.items.length;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEntry(raw: unknown): QueueEntry | null {
  if (!isObject(raw)) return null;
  const chatId = typeof raw.chatId === 'string' ? raw.chatId : '';
  const messageId = typeof raw.messageId === 'string' ? raw.messageId : '';
  if (chatId.length === 0 || messageId.length === 0) return null;

  const reason = typeof raw.reason === 'string' && (REASONS as readonly string[]).includes(raw.reason)
    ? (raw.reason as QueueReason)
    : 'backlog';
  const sentAt = typeof raw.sentAt === 'string' ? raw.sentAt : null;
  const queuedAt = typeof raw.queuedAt === 'string' ? raw.queuedAt : new Date(0).toISOString();

  return {
    key: queueKey({ chatId, messageId }),
    chatId,
    messageId,
    chatTitle: typeof raw.chatTitle === 'string' ? raw.chatTitle : null,
    senderName: typeof raw.senderName === 'string' ? raw.senderName : null,
    sentAt,
    durationMs: typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) ? raw.durationMs : null,
    outgoing: raw.outgoing === true,
    reason,
    queuedAt,
  };
}

function parseFailed(raw: unknown): FailedEntry | null {
  const entry = parseEntry(raw);
  if (entry === null || !isObject(raw)) return null;
  const failures =
    typeof raw.failures === 'number' && Number.isFinite(raw.failures) ? Math.max(1, Math.floor(raw.failures)) : 1;
  return {
    ...entry,
    message: typeof raw.message === 'string' && raw.message.length > 0 ? raw.message : 'Falha ao transcrever o áudio',
    code: typeof raw.code === 'string' ? raw.code : null,
    failures,
    failedAt: typeof raw.failedAt === 'string' ? raw.failedAt : new Date(0).toISOString(),
    retryAt: typeof raw.retryAt === 'string' ? raw.retryAt : null,
  };
}

/**
 * Reads a stored snapshot defensively, and puts an interrupted `running` entry
 * back at the front so a reload or a dead service worker resumes on its own.
 */
export function parseSnapshot(raw: unknown): QueueSnapshot {
  if (!isObject(raw)) return EMPTY_SNAPSHOT;

  const running = parseEntry(raw.running);
  const items: QueueEntry[] = [];
  if (Array.isArray(raw.items)) {
    for (const candidate of raw.items) {
      const entry = parseEntry(candidate);
      if (entry) items.push(entry);
    }
  }

  // Keep the running entry as such: the UI reads the stored state live. A stale
  // one is moved back to the queue by `resumeInterrupted` when the page that
  // owns execution boots (see content.ts), not by every read.
  const deduped = new Map<string, QueueEntry>();
  for (const entry of running ? [running, ...items] : items) {
    if (!deduped.has(entry.key)) deduped.set(entry.key, entry);
  }
  const ordered = orderQueue([...deduped.values()]);
  const pending = running === null ? ordered : ordered.filter((entry) => entry.key !== running.key);

  const failed: FailedEntry[] = [];
  if (Array.isArray(raw.failed)) {
    for (const candidate of raw.failed) {
      const entry = parseFailed(candidate);
      if (entry !== null && !failed.some((item) => item.key === entry.key)) failed.push(entry);
    }
  }

  const rawScan = raw.scan;
  const scan: ScanProgress | null =
    isObject(rawScan) &&
    typeof rawScan.total === 'number' &&
    typeof rawScan.done === 'number' &&
    Number.isFinite(rawScan.total) &&
    Number.isFinite(rawScan.done) &&
    rawScan.total > 0
      ? { total: Math.floor(rawScan.total), done: Math.max(0, Math.min(Math.floor(rawScan.done), Math.floor(rawScan.total))) }
      : null;

  return {
    version: AUTO_QUEUE_VERSION,
    running,
    items: pending.slice(0, AUTO_QUEUE_MAX),
    blocked: raw.blocked === 'model' ? 'model' : null,
    failed: failed.slice(0, AUTO_FAILED_MAX),
    scan,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : EMPTY_SNAPSHOT.updatedAt,
  };
}

/**
 * Recovery after a reload: whatever was marked as running died with the page, so
 * it goes back to the queue in its original priority band.
 */
export function resumeInterrupted(snapshot: QueueSnapshot, now = Date.now()): QueueSnapshot {
  if (snapshot.running === null) return snapshot;
  return {
    ...snapshot,
    running: null,
    items: orderQueue([snapshot.running, ...snapshot.items]).slice(0, AUTO_QUEUE_MAX),
    updatedAt: new Date(now).toISOString(),
  };
}

export function parseControl(raw: unknown): QueueControl {
  if (!isObject(raw)) return DEFAULT_CONTROL;
  return {
    paused: raw.paused === true,
    clearedAt: typeof raw.clearedAt === 'string' ? raw.clearedAt : null,
    retryRequestedAt: typeof raw.retryRequestedAt === 'string' ? raw.retryRequestedAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : DEFAULT_CONTROL.updatedAt,
  };
}