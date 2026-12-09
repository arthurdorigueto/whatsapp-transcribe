/**
 * MAIN-world bridge server. It is the only code in the page that talks to
 * WhatsApp's modules; every request is validated by the protocol layer before
 * a module is touched.
 */

import type { ChatIdentity } from './idb';
import { resolveChatFromIndexedDb } from './idb';
import {
  createModuleResolver,
  asFunction,
  asRecord,
  type CollectionsModule,
  type ModuleResolver,
} from './modules';
import {
  findMessage as findModelMessage,
  isAudioMessage,
  listChatMessages,
  listChats,
  messageIds,
  readMessageAudio,
  toModelMessageRef,
} from './messages';
import { copyBytes, readBlobBytes } from '../realm';
import { createSerialQueue, type SerialQueue } from './serial';
import { captureAudioForRow, installBlobHook, readCachedBlob } from './blob-hook';
import {
  BridgeError,
  createBridgeChannel,
  type BridgeChannel,
  parseAudioReadParams,
  parseBlobCaptureParams,
  parseBlobGetParams,
  parseChatQuery,
  parseChatsListParams,
  parseMessagesListParams,
  BRIDGE_METHODS,
  type BridgeMethod,
} from '../bridge/protocol';

export interface PageBridgeOptions {
  readonly onDiagnostic?: (message: string) => void;
}

interface PageBridgeState {
  readonly win: Window;
  readonly resolver: ModuleResolver;
  readonly queue: SerialQueue;
  readonly chatCache: Map<string, ChatIdentity>;
  /** Models seen during enumeration, so unloaded messages stay readable. */
  readonly messageCache: Map<string, unknown>;
  readonly channel: BridgeChannel;
  readonly options: PageBridgeOptions;
}

function encodeBase64(win: Window, bytes: ArrayBuffer | ArrayBufferView): string {
  // Own-realm copy: slicing a foreign view throws in Firefox (see ../realm).
  const view = copyBytes(bytes);
  const chunk = 0x8_000;
  let binary = '';
  for (let index = 0; index < view.length; index += chunk) {
    const slice = view.subarray(index, Math.min(index + chunk, view.length));
    binary += String.fromCharCode(...slice);
  }
  return win.btoa(binary);
}

function decodeBase64(win: Window, text: string): ArrayBuffer {
  const binary = win.atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

function voteChatFromMessages(models: unknown[], visibleIds: readonly string[]): string | null {
  const visible = new Set(visibleIds);
  const votes = new Map<string, number>();
  for (const model of models) {
    const ids = messageIds(model);
    // Measured: rendered rows carry exactly `msg.id.id`, the bare hash.
    if (ids.bare === null || !visible.has(ids.bare)) continue;
    if (ids.remote !== null) votes.set(ids.remote, (votes.get(ids.remote) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestVotes = 0;
  for (const [remote, count] of votes) {
    if (count > bestVotes) {
      best = remote;
      bestVotes = count;
    }
  }
  return best;
}

function titleFromChat(chat: unknown): string | null {
  const record = asRecord(chat);
  if (record === null) return null;
  for (const key of ['formattedTitle', 'name', 'title']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  const contact = asRecord(record['contact']);
  if (contact !== null) {
    for (const key of ['name', 'formattedName', 'pushname']) {
      const value = contact[key];
      if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
  }
  return null;
}

function currentChatFromCollections(
  collections: CollectionsModule,
  query: { title?: string; visibleIds?: readonly string[] },
): ChatIdentity | null {
  const visibleIds = query.visibleIds ?? [];
  if (visibleIds.length === 0) return null;

  const msgCollection = asRecord(collections.Msg);
  const getModelsArray = msgCollection !== null ? asFunction(msgCollection['getModelsArray']) : null;
  const models = getModelsArray !== null ? getModelsArray.call(collections.Msg) : null;
  const all = Array.isArray(models) ? models : [];
  const chatId = voteChatFromMessages(all, visibleIds);
  if (chatId === null) return null;

  const chatCollection = asRecord(collections.Chat);
  const getChat = chatCollection !== null ? asFunction(chatCollection['get']) : null;
  let title: string | null = null;
  if (getChat !== null) {
    try {
      title = titleFromChat(getChat.call(collections.Chat, chatId));
    } catch {
      title = null;
    }
  }
  return { chatId, title: title ?? query.title ?? null, isGroup: chatId.endsWith('@g.us') };
}

function findMessageAcrossChat(
  state: PageBridgeState,
  chatId: string,
  messageId: string,
): unknown {
  const cached = state.messageCache.get(messageId);
  if (cached !== undefined) return cached;

  const collections = state.resolver.collections();
  if (collections === null) return null;
  const found = findModelMessage(
    { collections, msgKey: state.resolver.msgKey() },
    chatId,
    messageId,
  );
  if (found !== null) {
    state.messageCache.set(messageId, found);
    return found;
  }

  const chat = asRecord(collections.Chat);
  const getChat = chat !== null ? asFunction(chat['get']) : null;
  const chatModel = getChat !== null ? getChat.call(collections.Chat, chatId) : null;
  const record = asRecord(chatModel);
  if (record === null) return null;
  const models = (() => {
    const msgs = asRecord(record['msgs']);
    const getModelsArray = msgs !== null ? asFunction(msgs['getModelsArray']) : null;
    const value = getModelsArray !== null ? getModelsArray.call(record['msgs']) : null;
    return Array.isArray(value) ? value : [];
  })();
  for (const model of models) {
    const ids = messageIds(model);
    if (ids.bare !== messageId) continue;
    if (isAudioMessage(model)) {
      state.messageCache.set(messageId, model);
      return model;
    }
  }
  return null;
}

function rowForDataId(win: Window, dataId: string): HTMLElement | null {
  const rows = win.document.querySelectorAll<HTMLElement>('[data-id]');
  for (const row of rows) {
    if (row.getAttribute('data-id') === dataId) return row;
  }
  return null;
}

function settleChat(state: PageBridgeState, query: { chatId?: string; title?: string; visibleIds?: readonly string[] }): ChatIdentity {
  if (query.chatId !== undefined) {
    return {
      chatId: query.chatId,
      title: query.title ?? null,
      isGroup: query.chatId.endsWith('@g.us'),
    };
  }
  const key = `${query.title ?? ''}|${(query.visibleIds ?? []).join(',')}`;
  const cached = state.chatCache.get(key);
  if (cached !== undefined) return cached;

  const collections = state.resolver.collections();
  const fromModels = collections !== null ? currentChatFromCollections(collections, query) : null;
  if (fromModels !== null) {
    state.chatCache.set(key, fromModels);
    return fromModels;
  }

  throw new BridgeError('chat_unknown', 'could not resolve the open chat');
}

async function settleChatMaybeIdb(
  state: PageBridgeState,
  query: { chatId?: string; title?: string; visibleIds?: readonly string[] },
): Promise<ChatIdentity> {
  try {
    return settleChat(state, query);
  } catch (error) {
    if (!(error instanceof BridgeError) || error.code !== 'chat_unknown') throw error;
    const fromIdb = await resolveChatFromIndexedDb(state.win, {
      title: query.title,
      visibleIds: query.visibleIds,
    });
    if (fromIdb === null) throw error;
    return fromIdb;
  }
}

function handlePing(state: PageBridgeState): {
  pong: true;
  modules: {
    collections: boolean;
    findLocal: boolean;
    loadMessages: boolean;
    blobCache: boolean;
    lruStore: boolean;
    downloader: boolean;
  };
} {
  const collections = state.resolver.collections();
  const findLocal = state.resolver.findLocal();
  return {
    pong: true,
    modules: {
      collections: collections !== null,
      findLocal: findLocal !== null,
      loadMessages: state.resolver.chatLoadMessages() !== null,
      blobCache: state.resolver.mediaBlobCache() !== null,
      lruStore: state.resolver.lruMediaStore() !== null,
      downloader: state.resolver.downloadManager() !== null,
    },
  };
}

function mediaAccess(state: PageBridgeState): {
  blobCache: ReturnType<ModuleResolver['mediaBlobCache']>;
  lruStore: ReturnType<ModuleResolver['lruMediaStore']>;
  downloader: ReturnType<ModuleResolver['downloadManager']>;
} {
  return {
    blobCache: state.resolver.mediaBlobCache(),
    lruStore: state.resolver.lruMediaStore(),
    downloader: state.resolver.downloadManager(),
  };
}

async function handleAudioRead(state: PageBridgeState, params: { messageId: string; chatId?: string; timeoutMs?: number }): Promise<unknown> {
  const chatId = params.chatId ?? (await settleChatMaybeIdb(state, {})).chatId;
  const model = findMessageAcrossChat(state, chatId, params.messageId);
  if (model === null) throw new BridgeError('message_not_found', 'audio message not found');
  const audio = await state.queue.run(() =>
    readMessageAudio(state.win, model, {
      timeoutMs: params.timeoutMs ?? 15_000,
      media: mediaAccess(state),
    }),
  );
  return {
    messageId: params.messageId,
    mimeType: audio.mimeType,
    durationMs: audio.durationMs,
    bytesBase64: encodeBase64(state.win, audio.bytes),
  };
}

async function handleBlobGet(state: PageBridgeState, params: { url: string }): Promise<unknown> {
  const blob = readCachedBlob(state.win, params.url);
  if (blob === null) throw new BridgeError('media_not_found', 'blob is no longer available');
  const audio = await state.queue.run(async () => {
    const bytes = await readBlobBytes(blob, state.win);
    return { bytes, mimeType: blob.type.length > 0 ? blob.type : 'audio/ogg' };
  });
  return {
    url: params.url,
    mimeType: audio.mimeType,
    bytesBase64: encodeBase64(state.win, audio.bytes),
  };
}

async function handleBlobCapture(state: PageBridgeState, params: { dataId: string; timeoutMs?: number }): Promise<unknown> {
  const row = rowForDataId(state.win, params.dataId);
  if (row === null) throw new BridgeError('message_not_found', 'row not found');
  const captured = await state.queue.run(() =>
    captureAudioForRow(state.win, row, { timeoutMs: params.timeoutMs ?? 15_000 }),
  );
  if (captured === null) throw new BridgeError('capture_failed', 'no audio could be captured');
  return {
    dataId: params.dataId,
    mimeType: captured.mimeType,
    bytesBase64: encodeBase64(state.win, captured.bytes),
  };
}

function handlersFor(state: PageBridgeState): Record<BridgeMethod, (params: unknown) => unknown | Promise<unknown>> {
  return {
    ping: () => handlePing(state),
    'chat.current': async (params) => {
      const query = parseChatQuery(params);
      const chat = await settleChatMaybeIdb(state, {
        ...(query.chatId !== undefined ? { chatId: query.chatId } : {}),
        ...(query.title !== undefined ? { title: query.title } : {}),
        ...(query.visibleIds !== undefined ? { visibleIds: query.visibleIds } : {}),
      });
      return { chatId: chat.chatId, title: chat.title, isGroup: chat.isGroup };
    },
    'messages.list': async (params) => {
      const listParams = parseMessagesListParams(params);
      const chat = await settleChatMaybeIdb(state, {
        ...(listParams.chatId !== undefined ? { chatId: listParams.chatId } : {}),
        ...(listParams.title !== undefined ? { title: listParams.title } : {}),
        ...(listParams.visibleIds !== undefined ? { visibleIds: listParams.visibleIds } : {}),
      });
      const collections = state.resolver.collections();
      let messages: unknown[] = [];
      let title = chat.title;
      let scanned = 0;
      let truncated = false;
      if (collections !== null) {
        const result = await listChatMessages(
          {
            collections,
            search: state.resolver.findLocal(),
            msgKey: state.resolver.msgKey(),
            chatLoad: state.resolver.chatLoadMessages(),
          },
          {
            chatId: chat.chatId,
            maxMessages: listParams.maxMessages ?? 10_000,
            loadOlder: listParams.loadOlder === true,
            ...(listParams.sinceMs !== undefined ? { sinceMs: listParams.sinceMs } : {}),
            ...(listParams.localOnly === true ? { localOnly: true } : {}),
          },
        );
        messages = result.messages;
        title = title ?? result.chatTitle;
        scanned = result.scanned;
        truncated = result.truncated;
      }
      const refs: unknown[] = [];
      for (const model of messages) {
        if (!isAudioMessage(model)) continue;
        const ref = toModelMessageRef(model, { ...chat, title });
        if (ref === null) continue;
        if (ref.bareId !== null) state.messageCache.set(ref.bareId, model);
        refs.push(ref.ref);
      }
      return {
        chatId: chat.chatId,
        chatTitle: title,
        messages: refs,
        scanned,
        truncated,
      };
    },
    'chats.list': (params) => {
      const query = parseChatsListParams(params);
      const collections = state.resolver.collections();
      if (collections === null) throw new BridgeError('not_ready', 'chat collection is unavailable');
      return { chats: listChats(collections, query) };
    },
    'audio.read': async (params) => handleAudioRead(state, parseAudioReadParams(params)),
    'blob.get': async (params) => handleBlobGet(state, parseBlobGetParams(params)),
    'blob.capture': async (params) => handleBlobCapture(state, parseBlobCaptureParams(params)),
  };
}

/**
 * Starts the bridge server. Returns a disposer that removes the listener.
 * The bridge announces itself with a `ready` event carrying module status so
 * the content script can choose the module or fallback path.
 */
export function mountPageBridge(win: Window, options: PageBridgeOptions = {}): () => void {
  const resolver = createModuleResolver(win);
  const channel = createBridgeChannel(win, 'page');
  installBlobHook(win);
  const state: PageBridgeState = {
    win,
    resolver,
    queue: createSerialQueue(1_000),
    chatCache: new Map(),
    messageCache: new Map(),
    channel,
    options,
  };
  const handlers = handlersFor(state);
  for (const method of BRIDGE_METHODS) {
    channel.handle(method, (params) => handlers[method](params));
  }

  const announce = (): void => {
    const status = handlePing(state);
    channel.emit('ready', {
      modules: status.modules,
      href: win.location.href,
    });
  };
  announce();

  return () => {
    channel.dispose();
  };
}

export { decodeBase64 };
