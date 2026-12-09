/**
 * The single executor of the automatic transcription queue.
 *
 * Only the content script owns execution: the popup and the options page write
 * the control (pause, clear) and read the snapshot, but never touch the audio.
 * Everything here is sequential (one voice note at a time) and every state
 * change is persisted before the next step, so closing the tab or going offline
 * loses at most the job that was running, which is taken back on the next start.
 */

import {
  AppError,
  isAutoTranscribe,
  type ChatEnumerationOptions,
  type ChatListEntry,
  type ListChatsOptions,
  type ScanChatOptions,
  type ChatEnumerationResult,
  type Settings,
  type TranscriptRecord,
  type VoiceMessageRef,
} from '@whatsapp-transcribe/core';
import type { QueueChannel } from './channel';
import {
  AUTO_BACKLOG_LIMIT,
  AUTO_ENUMERATION_LIMIT,
  AUTO_QUEUE_GAP_MS,
  AUTO_QUEUE_MAX,
  DEFAULT_CONTROL,
  SCAN_CHAT_GAP_MS,
  SCAN_FULL_RESCAN_MS,
  SCAN_POLL_MS,
  EMPTY_SNAPSHOT,
  beginNext,
  clampWindowHours,
  clearFailure,
  clearPending,
  dueFailures,
  finishRunning,
  isWithinWindow,
  mergeIntoQueue,
  nextFailureRetryAt,
  promoteToManual,
  queueKey,
  recordFailure,
  removePending,
  requeueEntry,
  resumeInterrupted,
  retryFailuresNow,
  selectBacklog,
  setBlocked,
  setScan,
  toEntry,
  type QueueControl,
  type QueueEntry,
  type QueueReason,
  type QueueSnapshot,
} from './queue';

/** The part of `WhatsAppAdapter` the queue needs. */
export interface QueueRunnerAdapter {
  enumerateVoiceMessages(options?: ChatEnumerationOptions): Promise<ChatEnumerationResult>;
  readAudio(message: VoiceMessageRef): Promise<Blob>;
  /**
   * Chat list and per-chat reads from the local data layer. Optional so a
   * context that cannot list chats (DOM fallback) simply never scans.
   */
  listChats?(options?: ListChatsOptions): Promise<readonly ChatListEntry[]>;
  scanChat?(chat: ChatListEntry, options: ScanChatOptions): Promise<readonly VoiceMessageRef[]>;
}

/**
 * - `ready`: a model is installed and selected.
 * - `missing`: the extension answered and there is no usable model.
 * - `offline`: the extension is not reachable right now (service worker
 *   restarting, page still connecting). Not the user's problem, so it never
 *   shows up as "install a model".
 */
export type ModelAvailability = 'ready' | 'missing' | 'offline';

export interface QueueRunnerOptions {
  readonly adapter: QueueRunnerAdapter;
  /** Uploads the audio and resolves with the stored transcript record. */
  readonly transcribe: (
    message: VoiceMessageRef,
    audio: Blob,
    onJobStarted?: (jobId: string) => void,
  ) => Promise<TranscriptRecord>;
  readonly channel: QueueChannel;
  /** Read lazily: the settings can change while the queue runs. */
  readonly settings: () => Settings;
  /** `true` when the stored history already has a transcript for this key. */
  readonly isTranscribed: (key: string) => boolean;
  /**
   * Resolves once the stored transcripts are loaded, so the queue never
   * re-transcribes a note that was done in an earlier session.
   */
  readonly ready?: () => Promise<void>;
  /** Whether a model can transcribe right now. Defaults to always ready. */
  readonly modelAvailable?: () => ModelAvailability | boolean | Promise<ModelAvailability | boolean>;
  /** Id of the conversation open in the tab, or `null`. Omitted: no scoping. */
  readonly currentChat?: () => string | null;
  /** The entry that started or finished, for the inline "transcribing" state. */
  readonly onRunning?: (entry: QueueEntry | null) => void;
  readonly onRecord?: (record: TranscriptRecord) => void;
  /** A note was left out: deleted media, view-once, a failure. */
  readonly onSkipped?: (entry: QueueEntry, error: unknown) => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** How long to wait before trying again after a missing model or a lost connection. */
  readonly retryMs?: number;
  /**
   * Longest a single note may take (read + upload + transcription) before it is
   * treated as lost and retried, so a dead worker can never freeze the queue.
   */
  readonly jobTimeoutMs?: number;
  /** How often to look for chats with new activity; `0` disables the timer (tests). */
  readonly pollMs?: number;
}

export interface QueueRunner {
  /** Loads the persisted state, resumes an interrupted job and starts pumping. */
  start(): Promise<void>;
  dispose(): void;
  /** The conversation changed (or closed): re-scope the queue and scan the new one. */
  chatChanged(chatId: string | null): Promise<void>;
  /** Walks the open chat and queues its voice notes inside the window. */
  queueChat(chatId: string): Promise<void>;
  /**
   * "All conversations": reads every chat active inside the window from the
   * local data, newest first, and queues its voice notes. No chat is opened.
   */
  scanChats(): Promise<void>;
  /** Looks for chats with new activity (and slides the window); cheap, runs on a timer. */
  pollChats(): Promise<void>;
  /** An explicit request from the inline button: jumps to the front. */
  requestManual(message: VoiceMessageRef): Promise<void>;
  /** Notes currently visible in the open chat; only new ones are queued. */
  offerVisible(messages: readonly VoiceMessageRef[]): Promise<void>;
  /** Settings changed in the popup or options page. */
  settingsChanged(): Promise<void>;
  /** Something that blocked the queue may be fixed now (connection back, model installed). */
  resume(): void;
  snapshot(): QueueSnapshot;
}

const MODEL_ERRORS = new Set(['model_not_installed', 'model_load_failed', 'engine_not_ready']);
/** Lost connection or a dead service worker: worth another attempt. */
const TRANSIENT_ERRORS = new Set(['cancelled', 'timeout', 'network_error']);
const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_MS = 15_000;
const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;
/** A note sent up to this long before the chat was opened still counts as new. */
const NEW_SKEW_MS = 60_000;

/** Bounds how far back a chat walk goes; the window filter does the real work. */
const MAX_SCROLL_STEPS = 8;

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function describeFailure(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim().slice(0, 200);
  if (typeof error === 'string' && error.trim().length > 0) return error.trim().slice(0, 200);
  return 'Falha ao transcrever o áudio';
}

function timeOf(value: string | null): number | null {
  if (value === null) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

function normalizeAvailability(value: ModelAvailability | boolean): ModelAvailability {
  if (value === true) return 'ready';
  if (value === false) return 'missing';
  return value;
}

/** Rejects with a transient `timeout` error if `work` does not settle in time. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) return work;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      console.warn('[wts] a note took too long and will be retried');
      reject(new AppError('timeout', 'A transcrição demorou demais e será tentada de novo'));
    }, ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function createQueueRunner(options: QueueRunnerOptions): QueueRunner {
  const now = options.now ?? (() => Date.now());
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const pollMs = options.pollMs ?? SCAN_POLL_MS;
  const jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;

  /** Notes the user cleared from the queue; scans do not bring them back. */
  const dismissed = new Set<string>();
  const attempts = new Map<string, number>();
  /** Chats being walked right now: their mounted notes are not "new". */
  const discovering = new Set<string>();
  /** When each chat was opened: later notes are new, earlier ones are backlog. */
  const openedAt = new Map<string, number>();
  let startedAt = now();
  /** A chat whose window held more notes than one burst; scanned again once the queue drains. */
  let rescan: string | null = null;
  let snapshotState: QueueSnapshot = EMPTY_SNAPSHOT;
  let controlState: QueueControl = DEFAULT_CONTROL;
  let started = false;
  let disposed = false;
  let pumping = false;
  let enumeration: AbortController | null = null;
  /** The running all-conversations scan, if any. */
  let scanning: AbortController | null = null;
  /** Another scan is wanted as soon as this one ends (settings changed mid-scan). */
  let scanAgain = false;
  /** A scan stopped short (queue full, chat burst cap): finish it once the queue drains. */
  let scanLeftover = false;
  let lastFullScan = 0;
  /** Last activity seen per chat, to spot chats that got something new. */
  const knownActivity = new Map<string, number>();
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Wakes the queue when a failed note is due for another attempt. */
  let failureTimer: ReturnType<typeof setTimeout> | null = null;
  const unsubscribes: Array<() => void> = [];

  const settings = (): Settings => options.settings();
  const isAuto = (): boolean => isAutoTranscribe(settings().autoTranscribe);
  const windowHours = (): number => clampWindowHours(settings().autoTranscribeWindowHours);

  /**
   * Automatic scans and offers skip these; an explicit click never does. A
   * failed note is skipped here because it comes back through its own retry
   * schedule, not through every scan.
   */
  const skipKey = (key: string): boolean =>
    options.isTranscribed(key) ||
    snapshotState.failed.some((entry) => entry.key === key) ||
    dismissed.has(key);

  /** The scan needs the chat list, which only the page modules provide. */
  const scanEnabled = (): boolean =>
    isAuto() &&
    settings().autoTranscribeAllChats &&
    options.adapter.listChats !== undefined &&
    options.adapter.scanChat !== undefined;

  const isQueued = (key: string): boolean =>
    snapshotState.running?.key === key || snapshotState.items.some((entry) => entry.key === key);

  const inScope = (entry: QueueEntry): boolean => {
    if (settings().autoTranscribeAllChats) return true;
    const open = options.currentChat;
    return open === undefined || open() === entry.chatId;
  };

  /** What the queue may start right now. */
  const eligible = (entry: QueueEntry): boolean => {
    if (entry.reason === 'manual') return true;
    if (!isAuto()) return false;
    if (controlState.paused) return false;
    return inScope(entry);
  };

  const publish = async (next: QueueSnapshot): Promise<void> => {
    if (next === snapshotState) return;
    snapshotState = next;
    try {
      await options.channel.writeSnapshot(next);
    } catch {
      // Storage is best effort: a full quota must not stop transcription.
    }
  };

  const push = async (entries: readonly QueueEntry[]): Promise<void> => {
    const fresh = entries.filter((entry) => !isQueued(entry.key));
    if (fresh.length === 0) return;
    const { snapshot, added } = mergeIntoQueue(snapshotState, fresh, now());
    if (added === 0) return;
    await publish(snapshot);
  };

  const modelState = async (): Promise<ModelAvailability> => {
    if (options.modelAvailable === undefined) return 'ready';
    try {
      return normalizeAvailability(await options.modelAvailable());
    } catch {
      return 'offline';
    }
  };

  const scheduleRetry = (): void => {
    if (disposed || retryTimer !== null) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void pump();
    }, retryMs);
  };

  /** Arms a timer for the soonest failed note that is waiting for a retry. */
  const scheduleFailureRetry = (): void => {
    if (disposed) return;
    if (failureTimer !== null) {
      clearTimeout(failureTimer);
      failureTimer = null;
    }
    const at = nextFailureRetryAt(snapshotState);
    if (at === null) return;
    // `setTimeout` overflows past ~24.8 days; retries are minutes away anyway.
    const delay = Math.min(Math.max(at - now(), 0) + 50, 2_000_000_000);
    failureTimer = setTimeout(() => {
      failureTimer = null;
      void pump();
    }, delay);
  };

  type Outcome = 'done' | 'wait';

  /** Runs one entry; `wait` means the queue must stop until something changes. */
  const runEntry = async (entry: QueueEntry): Promise<Outcome> => {
    try {
      const record = await withTimeout(
        (async () => {
          const audio = await options.adapter.readAudio(entry);
          return options.transcribe(entry, audio);
        })(),
        jobTimeoutMs,
      );
      attempts.delete(entry.key);
      await publish(clearFailure(snapshotState, entry.key, now()));
      options.onRecord?.(record);
      return 'done';
    } catch (error) {
      if (disposed) return 'wait';
      const code = errorCode(error);

      if (code !== null && MODEL_ERRORS.has(code)) {
        // Not the note's fault: keep it and wait for a model.
        await publish(requeueEntry(snapshotState, entry, now()));
        await publish(setBlocked(snapshotState, 'model', now()));
        return 'wait';
      }

      if (code !== null && TRANSIENT_ERRORS.has(code)) {
        const tries = (attempts.get(entry.key) ?? 0) + 1;
        attempts.set(entry.key, tries);
        if (tries < MAX_ATTEMPTS) {
          await publish(requeueEntry(snapshotState, entry, now()));
          return 'wait';
        }
      }

      // Not transcribed, so not done: remember why (the popup shows it) and let
      // the retry schedule bring the note back.
      attempts.delete(entry.key);
      await publish(
        recordFailure(
          snapshotState,
          entry,
          { message: describeFailure(error), code },
          now(),
        ),
      );
      options.onSkipped?.(entry, error);
      return 'done';
    }
  };

  const step = async (): Promise<void> => {
    for (;;) {
      if (disposed) return;
      await options.ready?.();
      if (disposed) return;

      // A job left behind by a page that went away is taken back, never lost.
      if (snapshotState.running !== null) {
        await publish(resumeInterrupted(snapshotState, now()));
      }

      // Failed notes whose wait is over go back to the queue (the failure
      // record stays until one of them succeeds).
      const due = dueFailures(snapshotState, now());
      if (due.length > 0) {
        const { snapshot: merged } = mergeIntoQueue(snapshotState, due.map(({ key, chatId, messageId, chatTitle, senderName, sentAt, durationMs, outgoing, reason, queuedAt }) => ({ key, chatId, messageId, chatTitle, senderName, sentAt, durationMs, outgoing, reason, queuedAt })), now());
        await publish(merged);
      }

      if (snapshotState.items.length === 0) {
        await publish(setBlocked(snapshotState, null, now()));
        const chat = rescan;
        rescan = null;
        if (chat !== null && isAuto() && !controlState.paused && options.currentChat?.() === chat) {
          await queueChat(chat);
          if (snapshotState.items.length > 0) continue;
        }
        if (scanLeftover && scanning === null && scanEnabled()) {
          scanLeftover = false;
          void scanChats();
        }
        return;
      }

      if (!snapshotState.items.some(eligible)) return;

      const availability = await modelState();
      if (availability !== 'ready') {
        if (availability === 'missing') await publish(setBlocked(snapshotState, 'model', now()));
        scheduleRetry();
        return;
      }

      const ready = snapshotState.blocked === null ? snapshotState : setBlocked(snapshotState, null, now());
      const { snapshot: begun, entry } = beginNext(ready, now(), eligible);
      if (entry === null) return;
      await publish(begun);
      options.onRunning?.(entry);

      // A retried note is still listed as failed, so only "already transcribed" and
      // "cleared by the user" mean skip here.
      const skip =
        entry.reason !== 'manual' && (options.isTranscribed(entry.key) || dismissed.has(entry.key));
      const outcome: Outcome = skip ? 'done' : await runEntry(entry);

      options.onRunning?.(null);
      await publish(finishRunning(snapshotState, now()));
      if (outcome === 'wait') {
        if (!disposed) scheduleRetry();
        return;
      }
      if (disposed) return;

      await sleep(AUTO_QUEUE_GAP_MS);
    }
  };

  const pump = async (): Promise<void> => {
    if (disposed || pumping) return;
    pumping = true;
    try {
      await step();
    } finally {
      pumping = false;
      scheduleFailureRetry();
    }
  };

  /** A note that appeared after the chat was opened is new; anything older is backlog. */
  const reasonFor = (message: VoiceMessageRef): QueueReason => {
    const sent = timeOf(message.sentAt);
    const opened = openedAt.get(message.chatId) ?? startedAt;
    return sent !== null && sent >= opened - NEW_SKEW_MS ? 'new' : 'backlog';
  };

  const collect = (messages: readonly VoiceMessageRef[]): QueueEntry[] => {
    const entries: QueueEntry[] = [];
    for (const message of messages) {
      if (discovering.has(message.chatId)) continue;
      const key = queueKey(message);
      if (skipKey(key) || isQueued(key)) continue;
      if (!isWithinWindow(message.sentAt, now(), windowHours())) continue;
      entries.push(toEntry(message, reasonFor(message), now()));
    }
    return entries;
  };

  /** Drops what the current settings and the open chat no longer allow. */
  const prune = async (): Promise<void> => {
    if (!isAuto()) {
      await publish(removePending(snapshotState, (entry) => entry.reason !== 'manual', now()));
      return;
    }
    if (settings().autoTranscribeAllChats || options.currentChat === undefined) return;
    await publish(
      removePending(snapshotState, (entry) => entry.reason !== 'manual' && !inScope(entry), now()),
    );
  };

  const handleControl = async (control: QueueControl): Promise<void> => {
    if (disposed) return;
    const cleared = control.clearedAt !== null && control.clearedAt !== controlState.clearedAt;
    const resumed = !control.paused && controlState.paused;
    const retried =
      control.retryRequestedAt !== null && control.retryRequestedAt !== controlState.retryRequestedAt;
    controlState = control;
    if (retried) {
      for (const entry of snapshotState.failed) attempts.delete(entry.key);
      await publish(retryFailuresNow(snapshotState, now()));
      void pump();
    }
    if (cleared) {
      for (const entry of snapshotState.items) dismissed.add(entry.key);
      rescan = null;
      scanAgain = false;
      scanLeftover = false;
      scanning?.abort();
      await publish(clearPending(snapshotState, now()));
    }
    if (resumed) void pump();
  };

  const start = async (): Promise<void> => {
    if (started || disposed) return;
    started = true;
    startedAt = now();
    // A scan progress left by a page that went away is stale.
    snapshotState = setScan(await options.channel.readSnapshot(), null, now());
    controlState = await options.channel.readControl();
    if (disposed) return;
    if (snapshotState.running !== null) {
      await publish(resumeInterrupted(snapshotState, now()));
    }
    // The content script is the only writer of the snapshot, so only control
    // changes (pause, clear) from the popup and options page matter here.
    unsubscribes.push(
      options.channel.subscribe((change) => {
        if (change.control !== undefined) void handleControl(change.control);
      }),
    );
    void pump();
    void scanChats();
    if (pollMs > 0) {
      pollTimer = setInterval(() => void pollChats(), pollMs);
    }
  };

  const HOUR_MS = 3_600_000;

  /** Reads the given chats (newest first) and queues their voice notes in the window. */
  async function scanList(chats: readonly ChatListEntry[], controller: AbortController): Promise<void> {
    const scanChat = options.adapter.scanChat?.bind(options.adapter);
    if (scanChat === undefined) return;
    const sinceMs = now() - windowHours() * HOUR_MS;
    let done = 0;
    await publish(setScan(snapshotState, { total: chats.length, done }, now()));
    for (const chat of chats) {
      if (disposed || controller.signal.aborted || !scanEnabled()) break;
      if (snapshotState.items.length >= AUTO_QUEUE_MAX) {
        // Enough work for now; the rest is read once the queue drains.
        scanLeftover = true;
        break;
      }
      let found: readonly VoiceMessageRef[] = [];
      try {
        found = await scanChat(chat, {
          sinceMs,
          maxVoiceMessages: AUTO_ENUMERATION_LIMIT,
          signal: controller.signal,
        });
      } catch {
        // One chat that cannot be read must not stop the others.
      }
      if (disposed || controller.signal.aborted) break;
      const fresh = collect(found.map((ref) => (ref.chatTitle === null && chat.title !== null ? { ...ref, chatTitle: chat.title } : ref)));
      fresh.sort((a, b) => (timeOf(b.sentAt) ?? 0) - (timeOf(a.sentAt) ?? 0));
      if (fresh.length > AUTO_BACKLOG_LIMIT) scanLeftover = true;
      await push(fresh.slice(0, AUTO_BACKLOG_LIMIT));
      done += 1;
      // Progress is written every few chats: the queue itself is persisted on push.
      if (done === chats.length || done % 5 === 0) {
        await publish(setScan(snapshotState, { total: chats.length, done }, now()));
      }
      void pump();
      await sleep(SCAN_CHAT_GAP_MS);
    }
  }

  async function scanChats(): Promise<void> {
    if (disposed || !scanEnabled()) return;
    if (scanning !== null) {
      // Settings or the window changed under a running scan: start over.
      scanAgain = true;
      scanning.abort();
      return;
    }
    await options.ready?.();
    if (disposed || !scanEnabled() || scanning !== null) return;
    const controller = new AbortController();
    scanning = controller;
    try {
      const chats = await options.adapter.listChats?.({ sinceMs: now() - windowHours() * HOUR_MS });
      if (chats === undefined || controller.signal.aborted) return;
      lastFullScan = now();
      for (const chat of chats) knownActivity.set(chat.chatId, chat.lastActivityMs);
      await scanList(chats, controller);
    } catch {
      // Chat list unavailable (page still loading): the next poll tries again.
    } finally {
      if (scanning === controller) scanning = null;
      if (!disposed) await publish(setScan(snapshotState, null, now()));
      if (scanAgain && !disposed) {
        scanAgain = false;
        void scanChats();
      }
    }
  }

  async function pollChats(): Promise<void> {
    if (disposed || !scanEnabled() || scanning !== null) return;
    // Notes that slid out of the window are not worth downloading any more.
    await publish(
      removePending(
        snapshotState,
        (entry) => entry.reason !== 'manual' && !isWithinWindow(entry.sentAt, now(), windowHours()),
        now(),
      ),
    );
    if (now() - lastFullScan >= SCAN_FULL_RESCAN_MS) {
      await scanChats();
      return;
    }
    const controller = new AbortController();
    scanning = controller;
    try {
      const chats = await options.adapter.listChats?.({ sinceMs: now() - windowHours() * HOUR_MS });
      if (chats === undefined || controller.signal.aborted) return;
      const changed = chats.filter((chat) => (knownActivity.get(chat.chatId) ?? -1) < chat.lastActivityMs);
      for (const chat of chats) knownActivity.set(chat.chatId, chat.lastActivityMs);
      if (changed.length === 0) return;
      await scanList(changed, controller);
    } catch {
      // Try again on the next tick.
    } finally {
      if (scanning === controller) scanning = null;
      if (!disposed) await publish(setScan(snapshotState, null, now()));
      if (scanAgain && !disposed) {
        scanAgain = false;
        void scanChats();
      }
    }
  }

  async function queueChat(chatId: string): Promise<void> {
    if (disposed || !isAuto()) return;
    await options.ready?.();
    if (disposed || !isAuto()) return;

    // A new chat means a new walk: the previous one is useless now.
    enumeration?.abort();
    const controller = new AbortController();
    enumeration = controller;
    discovering.add(chatId);
    let result: ChatEnumerationResult;
    try {
      result = await options.adapter.enumerateVoiceMessages({
        maxVoiceMessages: AUTO_ENUMERATION_LIMIT,
        maxScrollSteps: MAX_SCROLL_STEPS,
        signal: controller.signal,
      });
    } catch {
      return;
    } finally {
      if (enumeration === controller) enumeration = null;
      discovering.delete(chatId);
    }
    // The walk was superseded (another chat opened) or the page went away.
    if (disposed || controller.signal.aborted) return;
    if (options.currentChat !== undefined && options.currentChat() !== chatId) return;

    const plan = selectBacklog(result.messages, {
      now: now(),
      windowHours: windowHours(),
      skip: skipKey,
      limit: AUTO_BACKLOG_LIMIT,
    });
    rescan = plan.overflow > 0 ? chatId : null;
    await push(plan.entries);
    void pump();
  }

  const chatChanged = async (chatId: string | null): Promise<void> => {
    if (disposed) return;
    rescan = null;
    if (chatId === null) {
      enumeration?.abort();
    } else {
      openedAt.set(chatId, now());
    }
    await prune();
    if (chatId !== null) await queueChat(chatId);
    else void pump();
  };

  const requestManual = async (message: VoiceMessageRef): Promise<void> => {
    if (disposed) return;
    const entry = toEntry(message, 'manual', now());
    await publish(clearFailure(snapshotState, entry.key, now()));
    dismissed.delete(entry.key);
    attempts.delete(entry.key);
    if (snapshotState.running?.key !== entry.key) {
      if (isQueued(entry.key)) await publish(promoteToManual(snapshotState, entry.key, now()));
      else await push([entry]);
    }
    // An explicit click goes through a pause: `eligible` lets manual entries by.
    void pump();
  };

  const offerVisible = async (messages: readonly VoiceMessageRef[]): Promise<void> => {
    if (disposed || !isAuto()) return;
    await options.ready?.();
    if (disposed || !isAuto()) return;
    const entries = collect(messages);
    if (entries.length === 0) return;
    await push(entries);
    void pump();
  };

  const settingsChanged = async (): Promise<void> => {
    if (disposed) return;
    await prune();
    if (!isAuto()) {
      scanAgain = false;
      scanning?.abort();
      return;
    }
    if (scanEnabled()) void scanChats();
    else scanning?.abort();
    const chat = options.currentChat?.() ?? null;
    if (chat !== null) await queueChat(chat);
    else void pump();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    enumeration?.abort();
    scanning?.abort();
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = null;
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    if (failureTimer !== null) clearTimeout(failureTimer);
    failureTimer = null;
    for (const off of unsubscribes.splice(0)) off();
    options.onRunning?.(null);
  };

  return {
    start,
    dispose,
    chatChanged,
    queueChat,
    scanChats,
    pollChats,
    requestManual,
    offerVisible,
    settingsChanged,
    resume: () => void pump(),
    snapshot: () => snapshotState,
  };
}
