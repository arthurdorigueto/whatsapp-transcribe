/**
 * WhatsApp Web adapter.
 *
 * Rendering model: the adapter owns one `InlineLayer` (see `content/layer.ts`).
 * It renders from `stateFor(messageId)` synchronously, so a row that mounts
 * while a transcript is known paints the transcript on the frame it appears,
 * and WhatsApp's re-renders are recovered from by re-attaching the same host.
 *
 * Two data paths:
 *  - MAIN-world bridge (primary): WhatsApp's own collections and download
 *    manager through `wa-bridge.content.ts`.
 *  - DOM + blob hook (fallback): rows are still read from the DOM, but the
 *    audio comes from the page's blob URL when the user explicitly asks for a
 *    transcription. Nothing is played during enumeration.
 *
 * The adapter never sends messages, never marks chats as read and never reads
 * view-once media.
 */

import type {
  ChatEnumerationOptions,
  InlineTranscriptState,
  VoiceMessageRef,
  WhatsAppAdapter,
  WhatsAppAdapterOptions,
} from '@whatsapp-transcribe/core';
import { AppError, isAppError } from '@whatsapp-transcribe/core';
import { errorMessage } from './realm';
import type { ChatIdentity } from './page/idb';
import type { BridgeModules, PageBridgeClient } from './content/bridge-client';
import { createPageBridgeClient } from './content/bridge-client';
import {
  audioRows,
  isGroupChat,
  messageRoot,
  rowForDataId,
  selectedChatTitle,
  voiceRefFor,
  visibleMessageIds,
} from './content/dom';
import { InlineLayer } from './content/layer';
import { HOST_TAG } from './content/note';

const DEFAULT_TIMING = {
  scanDebounceMs: 200,
  scrollSettleMs: 400,
  bridgeRequestTimeoutMs: 20_000,
  captureTimeoutMs: 15_000,
} as const;

const MAX_ENUMERATION_SCROLL_STEPS = 120;
const MAX_MODULE_LIST_ROUNDS = 12;

type Timing = {
  readonly scanDebounceMs: number;
  readonly scrollSettleMs: number;
  readonly bridgeRequestTimeoutMs: number;
  readonly captureTimeoutMs: number;
};

function resolveTiming(options: WhatsAppAdapterOptions['timing']): Timing {
  return {
    scanDebounceMs: Math.max(options?.scanDebounceMs ?? DEFAULT_TIMING.scanDebounceMs, 0),
    scrollSettleMs: Math.max(options?.scrollSettleMs ?? DEFAULT_TIMING.scrollSettleMs, 0),
    bridgeRequestTimeoutMs: Math.max(options?.bridgeRequestTimeoutMs ?? DEFAULT_TIMING.bridgeRequestTimeoutMs, 1_000),
    captureTimeoutMs: Math.max(options?.captureTimeoutMs ?? DEFAULT_TIMING.captureTimeoutMs, 1_000),
  };
}

function hashTitle(title: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < title.length; index += 1) {
    hash ^= title.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function degradedChat(title: string, isGroup: boolean): ChatIdentity {
  return { chatId: `dom:${hashTitle(title)}`, title, isGroup };
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function aborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function unsupportedAudio(message: string): AppError {
  return new AppError('unsupported_audio', message);
}

/** Normalises a list of refs to newest-first, removing duplicates by id. */
function newestFirst(refs: readonly VoiceMessageRef[]): VoiceMessageRef[] {
  const seen = new Set<string>();
  const unique: VoiceMessageRef[] = [];
  for (const ref of refs) {
    const key = `${ref.chatId}\u0000${ref.messageId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ref);
  }
  return unique.sort((left, right) => {
    const leftTime = left.sentAt === null ? 0 : Date.parse(left.sentAt);
    const rightTime = right.sentAt === null ? 0 : Date.parse(right.sentAt);
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
      return rightTime - leftTime;
    }
    return 0;
  });
}

/** True when `node` is our own inline host, or lives inside one. */
function insideOurHost(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  if (node.nodeName.toLowerCase() === HOST_TAG) return true;
  return node.closest(HOST_TAG) !== null;
}

function findScroller(doc: Document): HTMLElement | null {
  const root = messageRoot(doc);
  if (root === null) return null;
  const preferred = root.querySelector<HTMLElement>(
    '[data-testid="conversation-panel-messages"], [data-testid="conversation-panel-body"], div[role="application"]',
  );
  if (preferred !== null && preferred.scrollHeight > preferred.clientHeight + 20) return preferred;

  const win = doc.defaultView;
  for (const element of root.querySelectorAll<HTMLElement>('div')) {
    if (element.scrollHeight <= element.clientHeight + 20) continue;
    if (win === null) return element;
    const style = win.getComputedStyle(element);
    if (style.overflowY === 'auto' || style.overflowY === 'scroll') return element;
  }
  return root;
}

async function copyText(doc: Document, text: string): Promise<void> {
  const clipboard = doc.defaultView?.navigator.clipboard;
  if (clipboard !== undefined && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return;
    } catch {
      // fall through to the legacy path
    }
  }
  const textarea = doc.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  doc.body.appendChild(textarea);
  textarea.select();
  try {
    doc.execCommand('copy');
  } finally {
    textarea.remove();
  }
}

export function createWhatsAppAdapter(options: WhatsAppAdapterOptions = {}): WhatsAppAdapter {
  const doc = options.document ?? document;
  const win = doc.defaultView;
  const timing = resolveTiming(options.timing);

  let started = false;
  let stopped = false;
  let structureObserver: MutationObserver | null = null;
  let themeObserver: MutationObserver | null = null;
  let bridge: PageBridgeClient | null = null;
  let bridgeAttempt: Promise<void> | null = null;
  let modules: BridgeModules | null = null;
  let fallback = true;
  let bridgeFailed = false;
  let upgradeTimer: ReturnType<typeof setTimeout> | null = null;

  let chat: ChatIdentity | null = null;
  /**
   * The chat title exactly as the header rendered it on the last identity
   * pass. "Is this the same open chat?" is decided on this observed value, not
   * on `chat.title`: the bridge may resolve a name the header cannot render
   * (`"Ana ❤️‍🔥"` vs text nodes + an emoji `<img>`), and comparing against the
   * resolved title re-resolved the chat on every mutation.
   */
  let observedTitle: string | null = null;
  /** `false` between a chat switch and the identity the page reported for it. */
  let chatResolved = false;
  let identityGeneration = 0;
  let announcedChatKey = '';

  const transcriptStates = new Map<string, InlineTranscriptState>();
  /**
   * Manual requests made while the chat identity is still provisional (`dom:`).
   * They are held, not failed, and fired once the real chat id is known; a
   * provisional id would otherwise file the transcript under a chat that does
   * not exist.
   */
  const heldRequests = new Set<string>();
  const audioCache = new Map<string, Blob>();
  const authorizedFallback = new Set<string>();
  const knownRefs = new Map<string, VoiceMessageRef>();
  /** Notes already offered to `onVoiceMessageVisible`, per chat. */
  const visibleEmitted = new Set<string>();

  if (win === null) throw new AppError('internal', 'WhatsApp adapter requires a window');
  const view: Window = win;

  let cachedScroller: HTMLElement | null = null;

  function scroller(): HTMLElement | null {
    // findScroller can walk every div of the chat: reuse the last answer while
    // it is still in the page and still scrolls.
    if (
      cachedScroller !== null &&
      cachedScroller.isConnected &&
      cachedScroller.scrollHeight > cachedScroller.clientHeight + 20
    ) {
      return cachedScroller;
    }
    cachedScroller = findScroller(doc);
    return cachedScroller;
  }

  /**
   * The inline layer. It renders from `stateFor`, so a row that mounts while a
   * transcript is already known paints it immediately; the adapter never has to
   * push state into a row that does not exist yet.
   */
  const layer = new InlineLayer(
    doc,
    {
      callbacks: {
        stateFor: (messageId) =>
          transcriptStates.get(messageId) ?? options.storedTranscript?.(messageId) ?? null,
        onRequest: (ref) => {
          // A click in the first tick, before the chat identity has been resolved,
          // is not a fallback request: it is an ordinary one we must hold.
          if (!chatResolved) {
            requestTranscription(ref, null);
            return;
          }
          if (fallback) {
            // Modules are genuinely missing: this is the capture-after-"listened"
            // path, so ask for confirmation instead of failing.
            void confirmFallback(ref, ref.messageId);
            return;
          }
          requestTranscription(ref, null);
        },
        onFallbackConfirmed: (ref) => {
          void confirmFallback(ref, ref.messageId);
        },
        onCopy: (text) => {
          void copyText(doc, text);
        },
      },
      scroller,
    },
    // Optimistic: the fallback confirmation is for builds where the page
    // modules are genuinely missing. Until the first bridge attempt answers, a
    // click is held (see `requestTranscription`), then either fires or opens
    // the confirmation, instead of showing "marca como ouvida" to everyone
    // during the first tick.
    false,
  );

  function setState(messageId: string, state: InlineTranscriptState | null): void {
    if (state === null) transcriptStates.delete(messageId);
    else transcriptStates.set(messageId, state);
    // Idempotent: a no-op unless this message is mounted and the state changed.
    layer.applyState(messageId);
  }

  function requestTranscription(ref: VoiceMessageRef, captured: Blob | null): void {
    setState(ref.messageId, { status: 'pending' });
    if (captured !== null) {
      audioCache.set(ref.messageId, captured);
      authorizedFallback.add(ref.messageId);
    }
    const callback = options.onTranscribeRequested;
    if (callback === undefined) {
      setState(ref.messageId, {
        status: 'error',
        message: 'Fluxo de transcrição indisponível nesta página.',
      });
      return;
    }
    // The identity is still provisional (one postMessage round trip behind the
    // row). Hold the request instead of failing it: the note keeps its
    // zero-height pending pill and fires when the real chat id arrives.
    if (!chatResolved) {
      heldRequests.add(ref.messageId);
      return;
    }
    try {
      callback(ref);
    } catch (error) {
      setState(ref.messageId, {
        status: 'error',
        message: errorMessage(error, 'Falha ao iniciar a transcrição.'),
      });
    }
  }

  /** Fires manual requests that were waiting for the chat identity. */
  function flushHeldRequests(): void {
    if (!chatResolved || heldRequests.size === 0) return;
    const waiting = [...heldRequests];
    heldRequests.clear();
    for (const messageId of waiting) {
      const ref = knownRefs.get(messageId) ?? null;
      if (ref === null) {
        // The row unmounted before we learned a real id: nothing to transcribe.
        transcriptStates.delete(messageId);
        layer.applyState(messageId);
        continue;
      }
      if (fallback && !authorizedFallback.has(messageId)) {
        // The page modules turned out to be missing while the click was held.
        // Show the confirmation now, in the place the user clicked, rather than
        // firing a capture that cannot work.
        transcriptStates.delete(messageId);
        layer.applyState(messageId);
        layer.openFallbackConfirm(messageId);
        continue;
      }
      requestTranscription(ref, null);
    }
  }

  async function confirmFallback(ref: VoiceMessageRef, dataId: string): Promise<void> {
    setState(ref.messageId, { status: 'pending' });
    if (bridge === null || bridgeFailed) {
      setState(ref.messageId, {
        status: 'error',
        message: 'A ponte com a página não está disponível.',
      });
      return;
    }
    try {
      const captured = await bridge.captureBlob(dataId, timing.captureTimeoutMs);
      requestTranscription(ref, captured.blob);
    } catch (error) {
      setState(ref.messageId, {
        status: 'error',
        message: isAppError(error) ? error.message : 'Não foi possível capturar o áudio.',
      });
    }
  }

  /**
   * The open conversation, synchronously.
   *
   * A new title is adopted at once with a provisional identity so rows can paint
   * on the frame they mount; `resolveIdentity` refines the chat id through the
   * page bridge in the background and re-binds the notes.
   */
  function currentIdentity(): ChatIdentity | null {
    const title = selectedChatTitle(doc);
    if (title === null) {
      observedTitle = null;
      if (chat !== null) {
        chat = null;
        chatResolved = false;
        announcedChatKey = '';
        visibleEmitted.clear();
        options.onChatChanged?.(null);
      }
      return null;
    }
    // Same open chat: the DOM still says what it said when we resolved it.
    // The resolved title is announced, never used as the key.
    if (chat !== null && observedTitle === title) return chat;

    observedTitle = title;
    chat = degradedChat(title, isGroupChat(doc));
    chatResolved = false;
    announcedChatKey = '';
    visibleEmitted.clear();
    void resolveIdentity(title);
    return chat;
  }

  async function resolveIdentity(title: string): Promise<void> {
    const generation = ++identityGeneration;
    // The bridge is created asynchronously; waiting for it here is what keeps a
    // provisional `dom:` id from being announced as the conversation.
    if (bridge === null && !bridgeFailed) await prepareBridge();
    let resolved: ChatIdentity | null = null;
    if (bridge !== null && !bridgeFailed) {
      try {
        const summary = await bridge.currentChat({ title, visibleIds: visibleMessageIds(doc) });
        resolved = {
          chatId: summary.chatId,
          title: summary.title ?? title,
          isGroup: summary.isGroup,
        };
      } catch {
        // The DOM fallback still works for the mounted conversation.
        resolved = null;
      }
    }
    if (generation !== identityGeneration || !started || stopped) return;
    if (chat === null || observedTitle !== title) return;

    if (resolved !== null) chat = resolved;
    chatResolved = true;
    // Every mounted ref now carries the wrong chat id: re-bind in place.
    layer.reconcile(audioRows(doc), chat);
    publish();
    flushHeldRequests();
  }

  /** The resolved identity, waiting for the bridge when it has not answered yet. */
  async function ensureIdentity(): Promise<ChatIdentity | null> {
    const identity = currentIdentity();
    if (identity === null || chatResolved) return identity;
    if (observedTitle !== null) await resolveIdentity(observedTitle);
    return chat;
  }

  /**
   * Announces the chat and its notes. Withheld until the identity is resolved:
   * the content script keys stored transcripts by chat id, and a provisional
   * `dom:` id would file everything under the wrong conversation.
   */
  /**
   * The refs the adapter is willing to hand out. Rendering never waits for the
   * identity (a provisional chat id is enough to paint a note), but the public
   * surface does: a ref carrying `dom:...` would file a transcript under a chat
   * that does not exist. Resolution is one postMessage round trip.
   */
  function publishedRefs(): VoiceMessageRef[] {
    return chatResolved ? layer.refs() : [];
  }

  function publish(): void {
    if (!started || stopped) return;
    const active = chat;
    if (active === null || !chatResolved) return;

    const refs = layer.refs();
    for (const ref of refs) knownRefs.set(ref.messageId, ref);

    const chatKey = `${active.chatId}\u0000${active.title ?? ''}`;
    if (chatKey !== announcedChatKey) {
      announcedChatKey = chatKey;
      options.onChatChanged?.({
        chatId: active.chatId,
        title: active.title,
        isGroup: active.isGroup,
      });
    }
    if (refs.length > 0) options.onVoiceMessages?.(refs);
    for (const ref of refs) {
      const key = `${ref.chatId}\u0000${ref.messageId}`;
      if (visibleEmitted.has(key)) continue;
      visibleEmitted.add(key);
      options.onVoiceMessageVisible?.(ref);
    }
  }

  /** Full pass over the document: used on start, chat switch and root changes. */
  function refreshAll(): void {
    if (!started || stopped) return;
    const identity = currentIdentity();
    if (identity === null) {
      layer.clear();
      return;
    }
    layer.reconcile(audioRows(doc), identity);
    publish();
  }

  /**
   * Incremental pass: WhatsApp tells us which rows appeared, were removed or
   * changed id. No document sweep, no debounce, no `getComputedStyle` walk.
   */
  function onMutations(mutations: readonly MutationRecord[]): void {
    if (!started || stopped) return;
    const identity = currentIdentity();
    if (identity === null) {
      if (layer.refs().length > 0) layer.clear();
      return;
    }

    const touched = new Set<HTMLElement>();
    let removed = false;
    let sweep = false;
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') {
        const target = mutation.target;
        if (target instanceof HTMLElement && !insideOurHost(target)) touched.add(target);
        continue;
      }
      for (const node of mutation.addedNodes) {
        if (!(node instanceof Element) || insideOurHost(node)) continue;
        // A row, or something inside one, was added: hand just that row to the
        // layer. `closest` includes the node itself, so a mounted
        // `div[role="row"]` lands here too.
        const row = node.closest<HTMLElement>('[role="row"]');
        if (row !== null) {
          touched.add(row);
          continue;
        }
        const candidates = node.querySelectorAll('[data-id]');
        if (candidates.length === 1) {
          // Real WhatsApp puts `data-id` on a descendant of the row, so a row
          // mounted together with its subtree arrives as an element that only
          // *contains* the hash. One candidate belonging to a `role="row"`
          // inside this subtree is exactly one row; more than one is a block.
          const single = candidates[0]?.closest<HTMLElement>('[role="row"]') ?? null;
          if (single !== null && node.contains(single)) {
            touched.add(single);
            continue;
          }
        }
        if (candidates.length > 0) {
          // A whole container appeared: the message root, or a virtualised block.
          sweep = true;
        }
      }
      for (const node of mutation.removedNodes) {
        if (!(node instanceof Element) || insideOurHost(node)) continue;
        if (node.closest('[data-id]') !== null || node.querySelector('[data-id]') !== null) {
          removed = true;
        }
      }
    }

    for (const element of touched) layer.touch(element, identity);
    if (removed) layer.prune();
    if (sweep) layer.reconcile(audioRows(doc), identity);
    publish();
  }

  function scheduleUpgrade(attempt = 0): void {
    if (upgradeTimer !== null) clearTimeout(upgradeTimer);
    upgradeTimer = setTimeout(() => {
      upgradeTimer = null;
      if (!started || stopped || bridge === null) return;
      bridge
        .ready(0)
        .then((resolved) => {
          if (!started || stopped) return;
          if (resolved.collections && resolved.findLocal) {
            modules = resolved;
            fallback = false;
            bridgeFailed = false;
            layer.setFallback(false);
            if (observedTitle !== null) void resolveIdentity(observedTitle);
            return;
          }
          if (attempt < 15) scheduleUpgrade(attempt + 1);
        })
        .catch(() => {
          if (attempt < 15) scheduleUpgrade(attempt + 1);
        });
    }, 2_000);
  }

  /** Creates the page bridge once; every caller shares the same attempt. */
  function prepareBridge(): Promise<void> {
    bridgeAttempt ??= initializeBridge();
    return bridgeAttempt;
  }

  async function initializeBridge(): Promise<void> {
    try {
      bridge = createPageBridgeClient(view, timing.bridgeRequestTimeoutMs);
      modules = await bridge.ready(Math.min(timing.bridgeRequestTimeoutMs, 1_200));
      fallback = !(modules.collections && modules.findLocal);
      layer.setFallback(fallback);
      bridgeFailed = false;
      if (fallback) scheduleUpgrade();
    } catch {
      bridgeFailed = true;
      modules = null;
      fallback = true;
      layer.setFallback(true);
      scheduleUpgrade();
    }
  }

  async function moduleEnumeration(
    options: ChatEnumerationOptions,
    chatIdentity: ChatIdentity,
  ): Promise<{ refs: VoiceMessageRef[]; truncated: boolean; reachedStart: boolean; scanned: number }> {
    if (bridge === null) throw new AppError('internal', 'Page bridge unavailable');
    const limit = Math.max(options.maxVoiceMessages ?? 10_000, 1);
    const collected = new Map<string, VoiceMessageRef>();
    let previousCount = -1;
    let scanned = 0;
    let reachedStart = false;

    for (let round = 0; round < MAX_MODULE_LIST_ROUNDS; round += 1) {
      if (aborted(options.signal)) break;
      const result = await bridge.listMessages({
        chatId: chatIdentity.chatId,
        title: chatIdentity.title ?? undefined,
        // This caps messages inspected, not voice notes kept: filtering happens
        // after the page returns the batch, so a voice-note limit must never
        // shrink the window that is searched.
        maxMessages: 10_000,
        loadOlder: true,
      });
      for (const ref of result.messages) collected.set(ref.messageId, ref);
      scanned = result.scanned;
      options.onProgress?.({
        chatId: chatIdentity.chatId,
        messagesScanned: scanned,
        voiceMessagesFound: collected.size,
        reachedStart,
      });
      if (collected.size >= limit) break;
      if (collected.size === previousCount) {
        reachedStart = result.truncated !== true;
        break;
      }
      previousCount = collected.size;
      await wait(timing.scrollSettleMs, options.signal);
    }

    const all = newestFirst([...collected.values()]);
    const limited = options.maxVoiceMessages === undefined ? all : all.slice(0, options.maxVoiceMessages);
    return {
      refs: limited,
      truncated: limited.length < all.length || (all.length >= limit && !reachedStart),
      reachedStart,
      scanned,
    };
  }

  async function domEnumeration(
    options: ChatEnumerationOptions,
    chatIdentity: ChatIdentity,
  ): Promise<{ refs: VoiceMessageRef[]; truncated: boolean; reachedStart: boolean; scanned: number }> {
    const scroller = findScroller(doc);
    const originalTop = scroller?.scrollTop ?? 0;
    const collected = new Map<string, VoiceMessageRef>();
    const inspected = new Set<string>();
    let reachedStart = false;
    const maxSteps = Math.max(options.maxScrollSteps ?? MAX_ENUMERATION_SCROLL_STEPS, 1);
    const maxVoice = options.maxVoiceMessages ?? Number.POSITIVE_INFINITY;

    try {
      for (let step = 0; step < maxSteps; step += 1) {
        if (aborted(options.signal)) break;
        const currentRows = audioRows(doc);
        for (const row of currentRows) {
          inspected.add(row.dataId);
          collected.set(row.dataId, voiceRefFor(row, chatIdentity));
        }

        options.onProgress?.({
          chatId: chatIdentity.chatId,
          messagesScanned: inspected.size,
          voiceMessagesFound: collected.size,
          reachedStart,
        });
        if (collected.size >= maxVoice) break;

        if (scroller === null) {
          reachedStart = true;
          break;
        }
        const beforeTop = scroller.scrollTop;
        const beforeHeight = scroller.scrollHeight;
        scroller.scrollTop = Math.max(beforeTop - scroller.clientHeight, 0);
        await wait(timing.scrollSettleMs, options.signal);
        if (aborted(options.signal)) break;
        const atTop = scroller.scrollTop <= 0;
        const heightUnchanged = scroller.scrollHeight === beforeHeight;
        if (atTop && heightUnchanged) {
          reachedStart = true;
          break;
        }
      }
    } finally {
      if (scroller !== null) scroller.scrollTop = originalTop;
    }

    const all = newestFirst([...collected.values()]);
    const limited = options.maxVoiceMessages === undefined ? all : all.slice(0, options.maxVoiceMessages);
    return {
      refs: limited,
      truncated: aborted(options.signal) || limited.length < all.length,
      reachedStart,
      scanned: inspected.size,
    };
  }

  /** The module bridge, or a clear failure: the DOM cannot list chats it does not show. */
  function moduleBridge(): PageBridgeClient {
    if (fallback || bridgeFailed || bridge === null) {
      throw unsupportedAudio('A lista de conversas precisa da ponte com a página.');
    }
    return bridge;
  }

  const adapter: WhatsAppAdapter = {
    start() {
      if (started) return;
      started = true;
      stopped = false;

      structureObserver = new MutationObserver((mutations) => onMutations(mutations));
      structureObserver.observe(doc.body, {
        childList: true,
        subtree: true,
        // React reuses row nodes and swaps their `data-id`; anything else we
        // write (theme, direction) is filtered out.
        attributes: true,
        attributeFilter: ['data-id'],
      });
      // Dark mode is the `dark` class on `body` (some builds also flip it on
      // `html`). A class observer, not polling: theme changes are rare and must
      // reach the notes without a `getComputedStyle` on the hot path.
      themeObserver = new MutationObserver(() => layer.syncTheme());
      themeObserver.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
      themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['class'] });

      // First paint now: rows already mounted get their stored transcript in
      // the same task that started us, before the next frame.
      refreshAll();
      void prepareBridge();
    },

    stop() {
      started = false;
      stopped = true;
      if (upgradeTimer !== null) clearTimeout(upgradeTimer);
      upgradeTimer = null;
      structureObserver?.disconnect();
      structureObserver = null;
      themeObserver?.disconnect();
      themeObserver = null;
      bridge?.dispose();
      bridge = null;
      bridgeAttempt = null;
      bridgeFailed = false;
      layer.destroy();
      chat = null;
      observedTitle = null;
      chatResolved = false;
      announcedChatKey = '';
      visibleEmitted.clear();
      knownRefs.clear();
      heldRequests.clear();
      identityGeneration += 1;
    },

    currentChat() {
      return chat === null
        ? null
        : { chatId: chat.chatId, title: chat.title, isGroup: chat.isGroup };
    },

    listVoiceMessages() {
      return publishedRefs();
    },

    async enumerateVoiceMessages(enumerationOptions = {}) {
      const resolved = await ensureIdentity();
      if (resolved === null) {
        throw new AppError('invalid_request', 'No WhatsApp chat is open');
      }
      if (aborted(enumerationOptions.signal)) {
        return {
          chatId: resolved.chatId,
          chatTitle: resolved.title,
          messages: [],
          truncated: true,
          reachedStart: false,
        };
      }

      let result: { refs: VoiceMessageRef[]; truncated: boolean; reachedStart: boolean; scanned: number };
      if (!fallback && !bridgeFailed && bridge !== null) {
        try {
          result = await moduleEnumeration(enumerationOptions, resolved);
        } catch (error) {
          if (aborted(enumerationOptions.signal)) {
            return {
              chatId: resolved.chatId,
              chatTitle: resolved.title,
              messages: [],
              truncated: true,
              reachedStart: false,
            };
          }
          if (isAppError(error) && error.code === 'cancelled') throw error;
          result = await domEnumeration(enumerationOptions, resolved);
        }
      } else {
        result = await domEnumeration(enumerationOptions, resolved);
      }

      for (const ref of result.refs) knownRefs.set(ref.messageId, ref);
      return {
        chatId: resolved.chatId,
        chatTitle: resolved.title,
        messages: result.refs,
        truncated: result.truncated,
        reachedStart: result.reachedStart,
      };
    },

    async listChats(listOptions = {}) {
      const active = moduleBridge();
      return active.listChats({
        ...(listOptions.sinceMs !== undefined ? { sinceMs: listOptions.sinceMs } : {}),
        ...(listOptions.limit !== undefined ? { limit: listOptions.limit } : {}),
      });
    },

    async scanChat(target, scanOptions) {
      const active = moduleBridge();
      if (aborted(scanOptions.signal)) return [];
      const result = await active.listMessages({
        chatId: target.chatId,
        // Local database only: opening, loading earlier history or scrolling a
        // chat the user is not looking at would be visible and unusual.
        loadOlder: true,
        localOnly: true,
        sinceMs: scanOptions.sinceMs,
        maxMessages: 2_000,
      });
      const withTitle = result.messages.map((ref) =>
        ref.chatTitle === null && target.title !== null ? { ...ref, chatTitle: target.title } : ref,
      );
      const all = newestFirst(withTitle).filter((ref) => {
        const sent = ref.sentAt === null ? null : Date.parse(ref.sentAt);
        return sent !== null && Number.isFinite(sent) && sent >= scanOptions.sinceMs;
      });
      return scanOptions.maxVoiceMessages === undefined
        ? all
        : all.slice(0, Math.max(0, scanOptions.maxVoiceMessages));
    },

    async readAudio(ref) {
      const cached = audioCache.get(ref.messageId);
      if (cached !== undefined) return cached;

      if (!fallback && !bridgeFailed && bridge !== null && !ref.chatId.startsWith('dom:')) {
        try {
          const audio = await bridge.readAudio({
            messageId: ref.messageId,
            chatId: ref.chatId,
            ...(ref.chatTitle !== null ? { title: ref.chatTitle } : {}),
          });
          audioCache.set(ref.messageId, audio.blob);
          return audio.blob;
        } catch (error) {
          if (isAppError(error) && error.code === 'unsupported_audio') throw error;
          // Fall through to the explicit-gesture path.
        }
      }

      if (!authorizedFallback.has(ref.messageId)) {
        throw unsupportedAudio(
          'No modo alternativo, a transcrição precisa ser iniciada pelo botão na mensagem.',
        );
      }
      if (bridge === null || bridgeFailed) {
        throw unsupportedAudio('A ponte com a página não está disponível.');
      }
      const dataId = ref.messageId;
      if (rowForDataId(doc, dataId) === null) {
        throw unsupportedAudio('A mensagem não está mais visível; abra-a e tente novamente.');
      }
      const captured = await bridge.captureBlob(dataId, timing.captureTimeoutMs);
      audioCache.set(ref.messageId, captured.blob);
      return captured.blob;
    },

    renderTranscript(ref, state) {
      knownRefs.set(ref.messageId, ref);
      setState(ref.messageId, state);
    },

    clearTranscript(ref) {
      setState(ref.messageId, null);
    },

    findMessage(chatId, messageId) {
      const known = knownRefs.get(messageId);
      if (known !== undefined && known.chatId === chatId) return known;
      if (chat !== null && chat.chatId !== chatId) return null;
      if (rowForDataId(doc, messageId) === null || chat === null) return null;
      for (const ref of publishedRefs()) {
        if (ref.messageId === messageId) return ref;
      }
      return null;
    },
  };

  return adapter;
}
