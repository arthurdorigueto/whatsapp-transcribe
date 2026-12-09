/**
 * WhatsApp Web adapter.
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
  ChatSummary,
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
  type AudioRow,
} from './content/dom';
import { InlineUiController } from './content/rows';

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
  let observer: MutationObserver | null = null;
  let scanTimer: ReturnType<typeof setTimeout> | null = null;
  let bridge: PageBridgeClient | null = null;
  let modules: BridgeModules | null = null;
  let fallback = true;
  let bridgeFailed = false;
  let upgradeTimer: ReturnType<typeof setTimeout> | null = null;

  let chat: ChatIdentity | null = null;
  let lastChatKey = '';
  let announcedChatKey = '';
  let rows: AudioRow[] = [];
  let refs: VoiceMessageRef[] = [];
  let scanGeneration = 0;

  const transcriptStates = new Map<string, InlineTranscriptState>();
  const audioCache = new Map<string, Blob>();
  const authorizedFallback = new Set<string>();
  const knownRefs = new Map<string, VoiceMessageRef>();

  if (win === null) throw new AppError('internal', 'WhatsApp adapter requires a window');
  const view: Window = win;

  const ui = new InlineUiController(
    doc,
    {
      onRequest: (ref, dataId) => {
        if (fallback) {
          // Retry after a failed capture, or a request that arrived while the
          // page modules were still missing: both need the confirmation path.
          void confirmFallback(ref, dataId);
          return;
        }
        requestTranscription(ref, null);
      },
      onFallbackConfirmed: (ref, dataId) => {
        void confirmFallback(ref, dataId);
      },
      onCopy: (text) => {
        void copyText(doc, text);
      },
      stateFor: (messageId) => transcriptStates.get(messageId) ?? null,
    },
    true,
  );

  function setState(messageId: string, state: InlineTranscriptState | null): void {
    if (state === null) transcriptStates.delete(messageId);
    else transcriptStates.set(messageId, state);
    ui.setStateByMessageId(messageId, state);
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
    try {
      callback(ref);
    } catch (error) {
      setState(ref.messageId, {
        status: 'error',
        message: errorMessage(error, 'Falha ao iniciar a transcrição.'),
      });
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

  async function resolveChat(): Promise<ChatIdentity | null> {
    const title = selectedChatTitle(doc);
    if (title === null) {
      chat = null;
      lastChatKey = '';
      return null;
    }
    if (chat !== null && chat.title === title) return chat;

    const visibleIds = visibleMessageIds(doc);
    const key = `${title}\u0000${visibleIds.slice(0, 8).join(',')}`;
    if (chat !== null && key === lastChatKey) return chat;

    lastChatKey = key;
    if (bridge !== null && !bridgeFailed) {
      try {
        const summary = await bridge.currentChat({ title, visibleIds });
        chat = { chatId: summary.chatId, title: summary.title ?? title, isGroup: summary.isGroup };
        return chat;
      } catch {
        // The DOM fallback still works for the mounted conversation.
      }
    }
    chat = degradedChat(title, isGroupChat(doc));
    return chat;
  }

  function publishRefs(): void {
    if (refs.length === 0) return;
    options.onVoiceMessages?.(refs);
  }

  async function scan(): Promise<void> {
    if (!started || stopped) return;
    const generation = ++scanGeneration;
    const root = messageRoot(doc);
    if (root === null) {
      if (chat !== null) {
        chat = null;
        lastChatKey = '';
        announcedChatKey = '';
        options.onChatChanged?.(null);
      }
      ui.sync(
        { chatId: 'none', title: null, isGroup: false },
        [],
      );
      refs = [];
      rows = [];
      return;
    }

    const resolved = await resolveChat();
    if (resolved === null || generation !== scanGeneration) return;

    const nextRows = audioRows(doc);
    const previousIds = new Set(refs.map((ref) => ref.messageId));
    rows = nextRows;
    refs = ui.sync(resolved, nextRows);

    for (const ref of refs) knownRefs.set(ref.messageId, ref);
    const chatSummary: ChatSummary = {
      chatId: resolved.chatId,
      title: resolved.title,
      isGroup: resolved.isGroup,
    };
    const chatKey = `${resolved.chatId}\u0000${resolved.title ?? ''}`;
    if (chatKey !== announcedChatKey) {
      announcedChatKey = chatKey;
      options.onChatChanged?.(chatSummary);
    }
    publishRefs();
    for (const ref of refs) {
      if (!previousIds.has(ref.messageId)) options.onVoiceMessageVisible?.(ref);
    }
  }

  function scheduleScan(): void {
    if (scanTimer !== null) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanTimer = null;
      void scan();
    }, timing.scanDebounceMs);
  }

  function onMutations(mutations: readonly MutationRecord[]): void {
    const root = messageRoot(doc);
    if (root === null) {
      scheduleScan();
      return;
    }
    for (const mutation of mutations) {
      const target = mutation.target;
      if (target === root || root.contains(target)) {
        scheduleScan();
        return;
      }
    }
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
            ui.setFallback(false);
            void scan();
            return;
          }
          if (attempt < 15) scheduleUpgrade(attempt + 1);
        })
        .catch(() => {
          if (attempt < 15) scheduleUpgrade(attempt + 1);
        });
    }, 2_000);
  }

  async function initialize(): Promise<void> {
    try {
      bridge = createPageBridgeClient(view, timing.bridgeRequestTimeoutMs);
      modules = await bridge.ready(Math.min(timing.bridgeRequestTimeoutMs, 1_200));
      fallback = !(modules.collections && modules.findLocal);
      ui.setFallback(fallback);
      bridgeFailed = false;
      if (fallback) scheduleUpgrade();
    } catch {
      bridgeFailed = true;
      modules = null;
      fallback = true;
      ui.setFallback(true);
      scheduleUpgrade();
    }
    if (!started || stopped) return;
    await scan();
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

      observer = new MutationObserver((mutations) => onMutations(mutations));
      observer.observe(doc.body, { childList: true, subtree: true, attributes: false });

      setTimeout(() => {
        if (started) scheduleScan();
      }, 0);
      void initialize();
    },

    stop() {
      started = false;
      stopped = true;
      if (scanTimer !== null) clearTimeout(scanTimer);
      scanTimer = null;
      if (upgradeTimer !== null) clearTimeout(upgradeTimer);
      upgradeTimer = null;
      observer?.disconnect();
      observer = null;
      bridge?.dispose();
      bridge = null;
      bridgeFailed = false;
      ui.destroy();
      rows = [];
      refs = [];
      chat = null;
      lastChatKey = '';
      scanGeneration += 1;
    },

    currentChat() {
      return chat === null
        ? null
        : { chatId: chat.chatId, title: chat.title, isGroup: chat.isGroup };
    },

    listVoiceMessages() {
      return refs;
    },

    async enumerateVoiceMessages(enumerationOptions = {}) {
      const resolved = await resolveChat();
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
      for (const audioRow of rows) {
        if (audioRow.dataId === messageId) return voiceRefFor(audioRow, chat);
      }
      return null;
    },
  };

  return adapter;
}
