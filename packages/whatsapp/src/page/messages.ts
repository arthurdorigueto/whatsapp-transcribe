/**
 * WhatsApp model helpers: identifying voice notes, turning them into the
 * contract's reference shape, and reading their bytes.
 *
 * All model fields are untrusted and version-dependent, so every read goes
 * through small tolerant helpers instead of assuming a schema.
 *
 * Measured on the real client (2.3000.x, late 2025):
 * - `msg.id` is a `MsgKey` whose `_serialized` is no longer exposed; only
 *   `id.id` (the bare hash), `id.remote` and `id.fromMe` are reliable.
 * - downloaded bytes live on `msg.mediaObject.mediaBlob` (not
 *   `msg.mediaData.mediaBlob`), and also in `InMemoryMediaBlobCache` and
 *   `LruMediaStore`, both keyed by `mediaData.filehash`.
 * - `msgFindMedia({mediaType: 'allMedia'})` never returns voice notes, so a
 *   full dump has to page through `msgFindByDirection`.
 */

import type { VoiceMessageRef } from '@whatsapp-transcribe/core';
import { MAX_AUDIO_BYTES, baseMimeType } from '@whatsapp-transcribe/core';
import {
  asFunction,
  asRecord,
  jidToString,
  type ChatLoadMessagesModule,
  type CollectionsModule,
  type DownloadManagerModule,
  type FindLocalModule,
  type LruMediaStoreModule,
  type MediaBlobCacheModule,
  type MsgKeyModule,
} from './modules';
import type { ChatIdentity } from './idb';

type UnknownRecord = Record<string, unknown>;

export interface AudioBytes {
  readonly bytes: ArrayBuffer;
  readonly mimeType: string;
  readonly durationMs: number;
  readonly blob: Blob;
}

export interface ModelMessageRef {
  readonly ref: VoiceMessageRef;
  /** Bare hash (`id.id`) when the model exposes one; used to match DOM rows. */
  readonly bareId: string | null;
}

export interface MessageIds {
  /** Bare message hash (`msg.id.id`); the id used by DOM rows and by us. */
  readonly bare: string | null;
  /** Chat JID (`msg.id.remote`). */
  readonly remote: string | null;
  readonly fromMe: boolean;
}

const AUDIO_TYPES = new Set(['ptt', 'audio']);
const SERIALIZED_ID = /^(true|false)_([^_]+@[^_]+)_([^_]+)/;
const PAGE_SIZE = 500;
/** Smaller pages for a windowed scan: most chats only have a few recent messages. */
const SCAN_PAGE_SIZE = 100;
const BLOB_RETRY_ATTEMPTS = 3;
const BLOB_RETRY_DELAY_MS = 120;

function valueOf(record: UnknownRecord, key: string): unknown {
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

function nested(record: unknown, ...path: readonly string[]): unknown {
  let current: unknown = record;
  for (const key of path) {
    const next = asRecord(current);
    if (next === null) return undefined;
    current = valueOf(next, key);
    if (current === undefined || current === null) return undefined;
  }
  return current;
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function numberOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function truthy(value: unknown): boolean {
  return value === true || value === 1;
}

export function isAudioMessage(model: unknown): boolean {
  const record = asRecord(model);
  if (record === null) return false;
  if (truthy(valueOf(record, 'isViewOnce')) || truthy(nested(record, 'mediaData', 'isViewOnce'))) {
    return false;
  }
  const type = stringOf(valueOf(record, 'type'))?.toLowerCase();
  if (type !== undefined && type !== null && AUDIO_TYPES.has(type)) return true;
  if (truthy(valueOf(record, 'isPtt')) || truthy(nested(record, 'mediaData', 'isPtt'))) return true;
  const mimetype = stringOf(valueOf(record, 'mimetype')) ?? stringOf(nested(record, 'mediaData', 'mimetype'));
  return mimetype !== null && baseMimeType(mimetype).startsWith('audio/');
}

export function isViewOnceMessage(model: unknown): boolean {
  const record = asRecord(model);
  if (record === null) return false;
  return (
    truthy(valueOf(record, 'isViewOnce')) ||
    truthy(valueOf(record, 'viewOnce')) ||
    truthy(nested(record, 'mediaData', 'isViewOnce')) ||
    stringOf(valueOf(record, 'type')) === 'view_once'
  );
}

/**
 * Parses ids that are plain strings. Stored records and `MsgKey.toString()`
 * use `[true|false]_<remote>_<bare>[_participant]`; group records append the
 * participant, so only the segment right after the remote is the bare hash.
 */
export function parseSerializedMessageId(text: string): MessageIds | null {
  const match = SERIALIZED_ID.exec(text);
  if (match === null) return null;
  const [, flag, remote, bare] = match;
  if (flag === undefined || remote === undefined || bare === undefined) return null;
  return { bare, remote, fromMe: flag === 'true' };
}

/**
 * Reads the message identity without touching `_serialized`: current builds
 * only expose `id`, `remote` and `fromMe` on the key object.
 */
export function messageIds(model: unknown): MessageIds {
  const record = asRecord(model);
  if (record === null) return { bare: null, remote: null, fromMe: false };
  const idValue = valueOf(record, 'id');

  if (typeof idValue === 'string') {
    const parsed = parseSerializedMessageId(idValue);
    if (parsed !== null) return parsed;
    return { bare: idValue, remote: stringOf(valueOf(record, 'remote')), fromMe: false };
  }

  const idRecord = asRecord(idValue);
  if (idRecord === null) return { bare: null, remote: null, fromMe: false };
  const bare = stringOf(valueOf(idRecord, 'id'));
  const remote = jidToString(valueOf(idRecord, 'remote'));
  const fromMe =
    truthy(valueOf(idRecord, 'fromMe')) || (remote === null && truthy(valueOf(record, 'fromMe')));
  return { bare, remote, fromMe };
}

/** Serialized key as `MsgKey.toString()` would produce it. */
export function serializedMessageId(ids: MessageIds): string | null {
  if (ids.bare === null || ids.remote === null) return null;
  return `${ids.fromMe ? 'true' : 'false'}_${ids.remote}_${ids.bare}`;
}

function senderNameOf(model: UnknownRecord, fromMe: boolean): string | null {
  if (fromMe) return null;
  const candidates: unknown[] = [
    nested(model, 'sender', 'formattedName'),
    nested(model, 'sender', 'name'),
    nested(model, 'sender', 'pushname'),
    valueOf(model, 'notifyName'),
    nested(model, 'contact', 'name'),
    nested(model, 'contact', 'formattedName'),
    nested(model, 'sender', 'id', 'user'),
  ];
  for (const candidate of candidates) {
    const text = stringOf(candidate);
    if (text !== null) return text;
  }
  return null;
}

export function toModelMessageRef(model: unknown, chat: ChatIdentity): ModelMessageRef | null {
  const record = asRecord(model);
  if (record === null) return null;
  const ids = messageIds(record);
  // Measured on the real client: DOM rows use the bare hash, so prefer it as
  // the public id. It still resolves through `messageIds` on the page side.
  const messageId = ids.bare;
  if (messageId === null) return null;

  const fromMe = ids.fromMe;
  const timestamp = numberOf(valueOf(record, 't')) ?? numberOf(valueOf(record, 'timestamp'));
  const sentAt =
    timestamp === null
      ? typeof valueOf(record, 't') === 'string'
        ? stringOf(valueOf(record, 't'))
        : null
      : new Date(timestamp > 10_000_000_000 ? timestamp : timestamp * 1_000).toISOString();
  const durationSeconds =
    numberOf(valueOf(record, 'duration')) ?? numberOf(nested(record, 'mediaData', 'duration'));
  const durationMs = durationSeconds === null ? null : Math.round(durationSeconds * 1_000);

  return {
    ref: {
      chatId: chat.chatId,
      messageId,
      chatTitle: chat.title,
      senderName: senderNameOf(record, fromMe),
      sentAt,
      durationMs,
      outgoing: fromMe,
    },
    bareId: ids.bare,
  };
}

// ---------------------------------------------------------------------------
// Blob acquisition
// ---------------------------------------------------------------------------

/** Page-side module handles used to fetch bytes; never serialized. */
export interface MediaAccess {
  readonly blobCache?: MediaBlobCacheModule | null;
  readonly lruStore?: LruMediaStoreModule | null;
  readonly downloader?: DownloadManagerModule | null;
}

function mimeTypeOf(model: unknown): string {
  const record = asRecord(model);
  if (record === null) return 'audio/ogg';
  const mimetype =
    stringOf(valueOf(record, 'mimetype')) ??
    stringOf(nested(record, 'mediaData', 'mimetype')) ??
    stringOf(nested(record, 'mediaObject', 'mimetype')) ??
    'audio/ogg';
  return baseMimeType(mimetype);
}

function filehashOf(model: unknown): string | null {
  return (
    stringOf(nested(model, 'mediaData', 'filehash')) ??
    stringOf(nested(model, 'mediaObject', 'filehash')) ??
    stringOf(nested(model, '_data', 'mediaData', 'filehash'))
  );
}

function isBlobLike(value: unknown): value is Blob {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Blob;
  return (
    typeof candidate.size === 'number' &&
    typeof candidate.type === 'string' &&
    typeof candidate.slice === 'function'
  );
}

function isBinary(value: unknown): value is ArrayBuffer | ArrayBufferView {
  return (
    value instanceof ArrayBuffer ||
    (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value))
  );
}

async function toBlob(win: Window, value: unknown, mimeType: string): Promise<Blob | null> {
  const resolved = await Promise.resolve(value);
  if (isBlobLike(resolved)) return resolved;
  if (isBinary(resolved)) {
    // The page's own Blob constructor: this code runs in the MAIN world.
    if (resolved instanceof ArrayBuffer) return new Blob([resolved], { type: mimeType });
    const view = resolved as ArrayBufferView;
    const copy = new ArrayBuffer(view.byteLength);
    new Uint8Array(copy).set(
      new Uint8Array(view.buffer as ArrayBuffer, view.byteOffset, view.byteLength),
    );
    return new Blob([copy], { type: mimeType });
  }
  const record = asRecord(resolved);
  if (record === null) return null;
  for (const key of ['decrypted', 'blob', 'data', 'buffer', 'file', 'mediaBlob']) {
    const inner = valueOf(record, key);
    if (inner === undefined || inner === resolved) continue;
    const blob = await toBlob(win, inner, mimeType);
    if (blob !== null) return blob;
  }
  return null;
}

const MEDIA_BLOB_CANDIDATES: ReadonlyArray<readonly string[]> = [
  ['mediaObject', 'mediaBlob'],
  ['mediaData', 'mediaBlob'],
  ['mediaData', 'file'],
  ['mediaObject', 'mediaBlob', 'blob'],
  ['_data', 'mediaData', 'mediaBlob'],
  ['mediaBlob'],
];

/**
 * Pulls a blob already attached to the model. `forceToBlob()` returns a
 * promise on current builds, which is why the old synchronous read always saw
 * `undefined`.
 */
async function attachedBlob(win: Window, model: unknown, mimeType: string): Promise<Blob | null> {
  for (const path of MEDIA_BLOB_CANDIDATES) {
    const candidate = nested(model, ...path);
    if (candidate === undefined || candidate === null) continue;
    const record = asRecord(candidate);
    const force = record !== null ? asFunction(valueOf(record, 'forceToBlob')) : null;
    if (force !== null) {
      try {
        const blob = await toBlob(win, force.call(candidate), mimeType);
        if (blob !== null) return blob;
      } catch {
        // try the next shape
      }
    }
    const blob = await toBlob(win, candidate, mimeType);
    if (blob !== null) return blob;
  }
  return null;
}

async function storedBlob(
  win: Window,
  model: unknown,
  media: MediaAccess,
  mimeType: string,
): Promise<Blob | null> {
  const filehash = filehashOf(model);
  if (filehash === null) return null;

  const blobCache = media.blobCache ?? null;
  if (blobCache !== null) {
    try {
      const cached = await Promise.resolve(blobCache.get?.(filehash));
      const blob = await toBlob(win, cached, mimeType);
      if (blob !== null) return blob;
    } catch {
      // cache miss or evicted
    }
  }

  const lruStore = media.lruStore ?? null;
  if (lruStore !== null) {
    try {
      const cached = await Promise.resolve(lruStore.get(filehash));
      const blob = await toBlob(win, cached, mimeType);
      if (blob !== null) return blob;
    } catch {
      // cache miss or evicted
    }
  }
  return null;
}

async function cachedBlob(
  win: Window,
  model: unknown,
  media: MediaAccess,
  mimeType: string,
): Promise<Blob | null> {
  return (
    (await attachedBlob(win, model, mimeType)) ?? (await storedBlob(win, model, media, mimeType))
  );
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function requestDownload(model: unknown, timeoutMs: number): Promise<void> {
  const download = asFunction(nested(model, 'downloadMedia'));
  if (download === null) throw new Error('download_unavailable');
  await withTimeout(
    Promise.resolve(
      download.call(model, {
        downloadEvenIfExpensive: true,
        rmrReason: 1,
        isUserInitiated: true,
      }),
    ),
    timeoutMs,
  );
}

const DOWNLOAD_PARAM_KEYS = [
  'directPath',
  'encFilehash',
  'filehash',
  'mediaKey',
  'mediaKeyTimestamp',
  'fileEncSha256',
  'fileSha256',
] as const;

/**
 * Last resort: hand the media keys straight to WhatsApp's own download
 * manager. Everything here stays inside the MAIN world; the key material is
 * never returned, logged or stored.
 */
async function downloadWithManager(
  win: Window,
  model: unknown,
  media: MediaAccess,
  mimeType: string,
  timeoutMs: number,
): Promise<Blob | null> {
  const downloader = media.downloader ?? null;
  if (downloader === null) return null;
  const record = asRecord(model);
  if (record === null) return null;
  const mediaData = asRecord(valueOf(record, 'mediaData')) ?? record;

  const params: UnknownRecord = {};
  for (const key of DOWNLOAD_PARAM_KEYS) {
    const value = valueOf(mediaData, key) ?? valueOf(record, key);
    if (value !== undefined && value !== null) params[key] = value;
  }
  if (params['directPath'] === undefined || params['filehash'] === undefined) return null;
  params['type'] = stringOf(valueOf(mediaData, 'type')) ?? stringOf(valueOf(record, 'type')) ?? 'ptt';
  params['mimetype'] = mimeType;
  params['downloadQta'] = false;

  for (const name of ['downloadAndMaybeDecrypt', 'downloadAndDecrypt'] as const) {
    const fn = asFunction(valueOf(downloader as UnknownRecord, name));
    if (fn === null) continue;
    try {
      const result = await withTimeout(Promise.resolve(fn.call(downloader, params)), timeoutMs);
      const blob = await toBlob(win, result, mimeType);
      if (blob !== null) return blob;
    } catch {
      // try the next entry point
    }
  }
  return null;
}

function readBlobAsArrayBuffer(win: Window, blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const FileReaderCtor = (win as Window & { FileReader?: typeof FileReader }).FileReader;
    if (FileReaderCtor === undefined) {
      reject(new Error('blob_reader_unavailable'));
      return;
    }
    const reader = new FileReaderCtor();
    reader.onerror = () => reject(new Error('blob_read_failed'));
    reader.onload = () => {
      const result = reader.result;
      if (result instanceof ArrayBuffer) resolve(result);
      else reject(new Error('blob_read_failed'));
    };
    reader.readAsArrayBuffer(blob);
  });
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reads a voice note's bytes. The caller owns the serial queue; this function
 * never triggers a read twice and enforces the core size ceiling.
 */
export async function readMessageAudio(
  win: Window,
  model: unknown,
  options: { readonly timeoutMs: number; readonly maxBytes?: number; readonly media?: MediaAccess },
): Promise<AudioBytes> {
  if (isViewOnceMessage(model)) throw new Error('view_once_refused');

  const media = options.media ?? {};
  const mimeType = mimeTypeOf(model);
  let blob = await cachedBlob(win, model, media, mimeType);

  if (blob === null) {
    // A raw database record may have no `downloadMedia` at all; the manager
    // below can still fetch it with the media keys. A failed model-level
    // download must not abort the chain either.
    try {
      await requestDownload(model, options.timeoutMs);
    } catch {
      // fall through to the manager
    }
    blob = await cachedBlob(win, model, media, mimeType);
    // The download manager can resolve slightly after `downloadMedia` does.
    for (let attempt = 0; attempt < BLOB_RETRY_ATTEMPTS && blob === null; attempt += 1) {
      await wait(BLOB_RETRY_DELAY_MS);
      blob = await cachedBlob(win, model, media, mimeType);
    }
  }

  if (blob === null) {
    blob = await downloadWithManager(win, model, media, mimeType, options.timeoutMs);
  }
  if (blob === null) throw new Error('audio_unavailable');

  const limit = options.maxBytes ?? MAX_AUDIO_BYTES;
  if (blob.size > limit) throw new Error('audio_too_large');

  const bytes = await readBlobAsArrayBuffer(win, blob);
  if (bytes.byteLength > limit) throw new Error('audio_too_large');

  const record = asRecord(model);
  const durationSeconds =
    numberOf(record !== null ? valueOf(record, 'duration') : null) ??
    numberOf(record !== null ? nested(record, 'mediaData', 'duration') : null);

  return {
    bytes,
    mimeType: stringOf(blob.type) !== null ? baseMimeType(blob.type) : mimeType,
    durationMs: durationSeconds === null ? 0 : Math.round(durationSeconds * 1_000),
    blob,
  };
}

// ---------------------------------------------------------------------------
// Enumeration
// ---------------------------------------------------------------------------

export interface MessageListContext {
  readonly collections: CollectionsModule;
  readonly search?: FindLocalModule | null;
  readonly msgKey?: MsgKeyModule | null;
  readonly chatLoad?: ChatLoadMessagesModule | null;
}

export interface MessageListParams {
  readonly chatId: string;
  readonly maxMessages: number;
  readonly loadOlder?: boolean;
  /**
   * Stop paging once a page reaches messages older than this epoch (ms), and do
   * not return anything older. Lets a scan read only the recent window.
   */
  readonly sinceMs?: number;
  /**
   * Read the local database only: never ask the chat to load earlier messages
   * (which may reach for the network and mutates the open conversation).
   */
  readonly localOnly?: boolean;
}

export interface MessageListResult {
  readonly messages: unknown[];
  readonly chatTitle: string | null;
  readonly scanned: number;
  readonly truncated: boolean;
}

function modelsOf(collection: unknown): unknown[] {
  const record = asRecord(collection);
  const getModelsArray = record !== null ? asFunction(valueOf(record, 'getModelsArray')) : null;
  if (getModelsArray !== null) {
    try {
      const value = getModelsArray.call(collection);
      if (Array.isArray(value)) return value;
    } catch {
      // fall through
    }
  }
  return Array.isArray(collection) ? collection : [];
}

function titleFromChat(chat: unknown): string | null {
  const record = asRecord(chat);
  if (record === null) return null;
  return (
    stringOf(valueOf(record, 'formattedTitle')) ??
    stringOf(valueOf(record, 'name')) ??
    stringOf(nested(record, 'contact', 'name')) ??
    stringOf(nested(record, 'contact', 'formattedName'))
  );
}

function chatOf(collections: CollectionsModule, chatId: string): unknown {
  const chatCollection = asRecord(collections.Chat);
  const getChat = chatCollection !== null ? asFunction(valueOf(chatCollection, 'get')) : null;
  if (getChat !== null) {
    try {
      const chat = getChat.call(collections.Chat, chatId);
      if (chat !== null && chat !== undefined) return chat;
    } catch {
      // fall back to a linear scan
    }
  }
  for (const chat of modelsOf(collections.Chat)) {
    if (jidToString(nested(chat, 'id')) === chatId) return chat;
  }
  return null;
}

function timestampOf(model: unknown): number {
  const value = numberOf(nested(model, 't')) ?? numberOf(nested(model, 'timestamp'));
  if (value === null) return 0;
  return value > 100_000_000_000 ? value : value * 1_000;
}

function mergeKeyOf(model: unknown): string | null {
  const ids = messageIds(model);
  if (ids.bare === null) return null;
  return `${ids.remote ?? ''}|${ids.bare}`;
}

function hasDownload(model: unknown): boolean {
  const record = asRecord(model);
  return record !== null && asFunction(valueOf(record, 'downloadMedia')) !== null;
}

function keyObject(msgKey: MsgKeyModule | null, serialized: string): unknown {
  if (msgKey === null) return serialized;
  try {
    return msgKey.fromString(serialized);
  } catch {
    return serialized;
  }
}

function hydrate(
  collections: CollectionsModule,
  msgKey: MsgKeyModule | null,
  record: unknown,
): unknown {
  if (hasDownload(record)) return record;
  const recordId = asRecord(record) !== null ? valueOf(record as UnknownRecord, 'id') : undefined;
  const serialized = serializedMessageId(messageIds(record));
  const msgCollection = asRecord(collections.Msg);
  if (msgCollection !== null) {
    const get = asFunction(valueOf(msgCollection, 'get'));
    const key =
      recordId !== null && typeof recordId === 'object'
        ? recordId
        : serialized !== null
          ? keyObject(msgKey, serialized)
          : null;
    if (get !== null && key !== null) {
      try {
        const found = get.call(collections.Msg, key);
        if (found !== null && found !== undefined) return found;
      } catch {
        // fall through to construction
      }
    }
    const ModelClass = valueOf(msgCollection, 'modelClass');
    if (typeof ModelClass === 'function' && asRecord(record) !== null) {
      try {
        const Ctor = ModelClass as new (data: UnknownRecord) => unknown;
        return new Ctor({ ...(record as UnknownRecord), recvFresh: false });
      } catch {
        // keep the raw record; refs still work, bytes may not
      }
    }
  }
  return record;
}

function unwrapSearchResult(result: unknown): { messages: unknown[]; status: number | null } {
  if (Array.isArray(result)) return { messages: result, status: 200 };
  const record = asRecord(result);
  if (record === null) return { messages: [], status: null };
  const messages = valueOf(record, 'messages');
  return {
    messages: Array.isArray(messages) ? messages : [],
    status: numberOf(valueOf(record, 'status')),
  };
}

/**
 * Pages backwards through the local message database. Unlike
 * `chat.msgs.getModelsArray()` this includes messages the chat never loaded
 * into memory, which is what the dump needs.
 */
async function searchConversation(
  context: MessageListContext,
  chat: unknown,
  into: Map<string, unknown>,
  maxMessages: number,
  sinceMs?: number,
): Promise<{ reachedStart: boolean; truncated: boolean }> {
  const search = context.search ?? null;
  if (search === null) return { reachedStart: false, truncated: false };
  const find = asFunction(valueOf(search as UnknownRecord, 'msgFindByDirection'));
  if (find === null) return { reachedStart: false, truncated: false };

  const chatRecord = asRecord(chat);
  let anchorSource: unknown =
    chatRecord !== null ? valueOf(chatRecord, 'lastReceivedKey') : undefined;
  if (anchorSource === undefined || anchorSource === null) {
    const models = chatRecord !== null ? modelsOf(valueOf(chatRecord, 'msgs')) : [];
    anchorSource = models.length > 0 ? valueOf(asRecord(models[models.length - 1]) ?? {}, 'id') : null;
  }
  // Pass the original MsgKey through: rebuilding a serialized string would drop
  // the participant segment that group messages need.
  let anchorKey: string | null;
  let anchor: unknown;
  if (typeof anchorSource === 'string') {
    anchorKey = anchorSource;
    anchor = keyObject(context.msgKey ?? null, anchorSource);
  } else {
    anchorKey = mergeKeyOf({ id: anchorSource });
    anchor = anchorSource;
  }
  if (anchorKey === null) return { reachedStart: false, truncated: false };
  let reachedStart = false;
  let pending = Math.max(maxMessages - into.size, 1);
  let guard = 0;

  while (pending > 0 && guard < 200) {
    guard += 1;
    const count = Math.min(sinceMs === undefined ? PAGE_SIZE : SCAN_PAGE_SIZE, pending);
    let result: unknown;
    try {
      result = await Promise.resolve(find.call(search, { anchor, count, direction: 'before' }));
    } catch {
      break;
    }
    const page = unwrapSearchResult(result);
    if (page.messages.length === 0) {
      reachedStart = page.status !== 404;
      break;
    }

    for (const record of page.messages) {
      const key = mergeKeyOf(record);
      if (key === null) continue;
      const existing = into.get(key);
      if (existing === undefined || (!hasDownload(existing) && hasDownload(record))) {
        into.set(key, record);
      }
    }
    pending = maxMessages - into.size;

    // The window is fully covered once a page reaches back past its start.
    if (sinceMs !== undefined && page.messages.some((record) => {
      const at = timestampOf(record);
      return at > 0 && at < sinceMs;
    })) {
      reachedStart = true;
      break;
    }

    const first = page.messages[0];
    const firstId = nested(first, 'id');
    const nextKey =
      firstId === undefined || firstId === null
        ? null
        : typeof firstId === 'string'
          ? firstId
          : mergeKeyOf({ id: firstId });
    if (nextKey === null || nextKey === anchorKey) {
      // A short page is normal: the server caps page sizes, so only an empty
      // page (above) or a non-advancing anchor means we are done.
      break;
    }
    anchorKey = nextKey;
    anchor = typeof firstId === 'string' ? keyObject(context.msgKey ?? null, firstId) : firstId;
  }

  return { reachedStart, truncated: !reachedStart && into.size >= maxMessages };
}

/**
 * Lists a chat's messages, loaded and unloaded. Returns the models (or raw
 * records when the model class is unavailable) plus scan counters, so the
 * adapter can report truncation honestly.
 */
export async function listChatMessages(
  context: MessageListContext,
  params: MessageListParams,
): Promise<MessageListResult> {
  const collections = context.collections;
  let chat = chatOf(collections, params.chatId);
  const title = titleFromChat(chat);

  const loaded = new Map<string, unknown>();
  if (chat !== null) {
    for (const model of modelsOf(nested(chat, 'msgs'))) {
      const key = mergeKeyOf(model);
      if (key !== null) loaded.set(key, model);
    }
  }
  if (loaded.size === 0) {
    for (const model of modelsOf(collections.Msg)) {
      const ids = messageIds(model);
      if (ids.remote !== null && ids.remote !== params.chatId) continue;
      const key = mergeKeyOf(model);
      if (key !== null) loaded.set(key, model);
    }
  }

  let truncated = false;

  if (params.loadOlder === true) {
    const loadEarlier = asFunction(nested(chat, 'loadEarlierMsgs'));
    const moduleLoad = asFunction(valueOf(asRecord(context.chatLoad) ?? {}, 'loadEarlierMsgs'));
    for (const loader of params.localOnly === true ? [] : [loadEarlier, moduleLoad]) {
      if (loader === null) continue;
      try {
        await Promise.resolve(loader.call(loader === moduleLoad ? context.chatLoad : chat));
      } catch {
        // best effort; the database search below is the reliable path
      }
    }

    const merged = new Map(loaded);
    const outcome = await searchConversation(context, chat, merged, params.maxMessages, params.sinceMs);
    truncated = outcome.truncated;

    const hydrated = new Map<string, unknown>();
    for (const [key, record] of merged) hydrated.set(key, hydrate(collections, context.msgKey ?? null, record));
    const since = params.sinceMs;
    const ordered = [...hydrated.values()]
      .filter((model) => since === undefined || timestampOf(model) >= since)
      .sort((left, right) => timestampOf(left) - timestampOf(right));
    const limited = ordered.slice(-params.maxMessages);
    return {
      messages: limited,
      chatTitle: title,
      scanned: ordered.length,
      truncated: truncated || ordered.length > limited.length,
    };
  }

  const ordered = [...loaded.values()].sort((left, right) => timestampOf(left) - timestampOf(right));
  const limited = ordered.slice(-params.maxMessages);
  return {
    messages: limited,
    chatTitle: title,
    scanned: ordered.length,
    truncated: ordered.length > limited.length,
  };
}

/**
 * Locates one message by id through the collection paths measured on the real
 * client. `messageId` may be a bare hash or a serialized key; no `_serialized`
 * property is ever required.
 */
export function findMessage(
  context: Pick<MessageListContext, 'collections' | 'msgKey'>,
  chatId: string,
  messageId: string,
): unknown {
  const collections = context.collections;
  const chat = chatOf(collections, chatId);
  const candidates =
    typeof messageId === 'string' && SERIALIZED_ID.test(messageId)
      ? [messageId]
      : [false, true].map((fromMe) => `${fromMe ? 'true' : 'false'}_${chatId}_${messageId}`);

  const msgTargets: unknown[] = [collections.Msg];
  const msgs = nested(chat, 'msgs');
  if (msgs !== undefined && msgs !== null) msgTargets.push(msgs);

  for (const serialized of candidates) {
    for (const target of msgTargets) {
      const get = asFunction(nested(target, 'get'));
      if (get === null) continue;
      try {
        const found = get.call(target, keyObject(context.msgKey ?? null, serialized));
        if (found !== null && found !== undefined) return found;
      } catch {
        // try the next path
      }
    }
  }

  for (const target of msgTargets) {
    for (const model of modelsOf(target)) {
      const ids = messageIds(model);
      if (ids.bare !== messageId) continue;
      if (ids.remote !== null && ids.remote !== chatId) continue;
      return model;
    }
  }
  return null;
}


// ---------------------------------------------------------------------------
// Chat list
// ---------------------------------------------------------------------------

export interface ChatListItem {
  readonly chatId: string;
  readonly title: string | null;
  readonly isGroup: boolean;
  readonly lastActivityMs: number;
}

/** Servers that hold real conversations; status, broadcast and channels are not. */
function chatKind(jid: string): 'group' | 'direct' | null {
  const at = jid.lastIndexOf('@');
  if (at < 0) return null;
  const server = jid.slice(at + 1);
  if (server === 'g.us') return 'group';
  if (server === 'c.us' || server === 'lid' || server === 's.whatsapp.net') return 'direct';
  return null;
}

/**
 * Chats of the account from the web client's chat collection, newest activity
 * first. Never opens or modifies a chat.
 */
export function listChats(
  collections: CollectionsModule,
  options: { sinceMs?: number; limit?: number } = {},
): ChatListItem[] {
  const items: ChatListItem[] = [];
  for (const chat of modelsOf(collections.Chat)) {
    const chatId = jidToString(nested(chat, 'id'));
    if (chatId === null) continue;
    const kind = chatKind(chatId);
    if (kind === null) continue;
    if (nested(chat, 'isNewsletter') === true || nested(chat, 'isBroadcast') === true) continue;
    const lastActivityMs = timestampOf(chat);
    if (options.sinceMs !== undefined && lastActivityMs < options.sinceMs) continue;
    items.push({
      chatId,
      title: titleFromChat(chat),
      isGroup: kind === 'group',
      lastActivityMs,
    });
  }
  items.sort((left, right) => right.lastActivityMs - left.lastActivityMs);
  return options.limit === undefined ? items : items.slice(0, Math.max(0, options.limit));
}
