/**
 * Resolves WhatsApp Web's own modules by name, defensively.
 *
 * The probe on a real client showed that `importNamespace('WAWebCollections')`
 * resolves to a single wrapped export instead of an object with `Chat`/`Msg`.
 * WhatsApp also renames and re-wraps modules between builds, so this file never
 * assumes a shape: it unwraps common wrapper layers (`.default`, namespace
 * objects, getters) and then looks for the capability it needs, not for an
 * exact module id.
 */

type UnknownRecord = Record<string, unknown>;

export interface LooseCollection {
  get?(id: unknown): unknown;
  getModelsArray?(): unknown;
  last?(): unknown;
  modelClass?: unknown;
}

export interface CollectionsModule {
  readonly Chat: LooseCollection;
  readonly Msg: LooseCollection;
}

export interface FindLocalModule {
  msgFindMedia?(params: UnknownRecord): unknown;
  msgFindByDirection?(params: UnknownRecord): unknown;
  msgFindBefore?(params: UnknownRecord): unknown;
  msgFindAfter?(params: UnknownRecord): unknown;
}

/** `InMemoryMediaBlobCache`, keyed by `filehash`. */
export interface MediaBlobCacheModule {
  get?(filehash: string): unknown;
  has?(filehash: string): unknown;
}

/** Persistent LRU media store used by WhatsApp's download manager. */
export interface LruMediaStoreModule {
  get(key: string): unknown;
}

export interface MsgKeyModule {
  fromString(key: string): unknown;
}

/** WhatsApp's own download manager (accepts media keys, page-only). */
export interface DownloadManagerModule {
  downloadAndMaybeDecrypt?(params: UnknownRecord): unknown;
  downloadAndDecrypt?(params: UnknownRecord): unknown;
}

export interface ChatLoadMessagesModule {
  loadEarlierMsgs?(params: UnknownRecord): unknown;
}

export interface ModuleResolver {
  /** Raw namespace returned by the loader (for diagnostics only). */
  raw(name: string): unknown;
  /** First value in the unwrapped namespace that satisfies `predicate`. */
  find<T>(name: string, predicate: (value: unknown) => value is T): T | null;
  /** Polls until every module resolves or the deadline passes. */
  waitFor(names: readonly string[], timeoutMs?: number): Promise<boolean>;
  collections(): CollectionsModule | null;
  /** Local message database (`msgFindMedia` and/or `msgFindByDirection`). */
  findLocal(): FindLocalModule | null;
  chatLoadMessages(): ChatLoadMessagesModule | null;
  mediaBlobCache(): MediaBlobCacheModule | null;
  lruMediaStore(): LruMediaStoreModule | null;
  msgKey(): MsgKeyModule | null;
  downloadManager(): DownloadManagerModule | null;
}

const MAX_UNWRAP_NODES = 400;
const MAX_UNWRAP_DEPTH = 4;

export function asRecord(value: unknown): UnknownRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  return value as UnknownRecord;
}

export function asFunction(value: unknown): ((...args: unknown[]) => unknown) | null {
  return typeof value === 'function' ? (value as (...args: unknown[]) => unknown) : null;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Breadth-first walk over the wrapper layers of a resolved module. Values that
 * look like DOM nodes, windows or thenables are skipped so we never recurse
 * into the page itself.
 */
function unwrapCandidates(root: unknown): unknown[] {
  const seen = new Set<unknown>();
  const queue: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  const out: unknown[] = [];

  while (queue.length > 0 && out.length < MAX_UNWRAP_NODES) {
    const entry = queue.shift();
    if (entry === undefined) break;
    const { value, depth } = entry;
    if (value === null || value === undefined) continue;
    if (seen.has(value)) continue;
    seen.add(value);

    if (typeof value === 'object' || typeof value === 'function') {
      out.push(value);
      if (depth >= MAX_UNWRAP_DEPTH) continue;
      if (isThenable(value)) continue;
      if (typeof value === 'object' && typeof (value as { nodeType?: unknown }).nodeType === 'number') continue;

      let keys: string[] = [];
      try {
        keys = Object.keys(value as object);
      } catch {
        keys = [];
      }
      for (const key of keys) {
        if (key === 'window' || key === 'self' || key === 'document') continue;
        let child: unknown;
        try {
          child = (value as UnknownRecord)[key];
        } catch {
          continue;
        }
        if (typeof child === 'object' || typeof child === 'function') {
          queue.push({ value: child, depth: depth + 1 });
        }
      }
    }
  }
  return out;
}

function isCollectionLike(value: unknown): value is LooseCollection {
  const record = asRecord(value);
  if (record === null) return false;
  return asFunction(record['get']) !== null || asFunction(record['getModelsArray']) !== null;
}

function isCollectionsModule(value: unknown): value is CollectionsModule {
  const record = asRecord(value);
  if (record === null) return false;
  const chat = asRecord(record['Chat']);
  const msg = asRecord(record['Msg']);
  if (chat === null || msg === null) return false;
  const chatUsable = asFunction(chat['get']) !== null || asFunction(chat['getModelsArray']) !== null;
  const msgUsable = asFunction(msg['get']) !== null || asFunction(msg['getModelsArray']) !== null;
  return chatUsable && msgUsable;
}

function isFindLocalModule(value: unknown): value is FindLocalModule {
  const record = asRecord(value);
  if (record === null) return false;
  return (
    asFunction(record['msgFindMedia']) !== null ||
    asFunction(record['msgFindByDirection']) !== null ||
    asFunction(record['msgFindBefore']) !== null ||
    asFunction(record['msgFindAfter']) !== null
  );
}

function isChatLoadMessagesModule(value: unknown): value is ChatLoadMessagesModule {
  const record = asRecord(value);
  return record !== null && asFunction(record['loadEarlierMsgs']) !== null;
}

function isMediaBlobCache(value: unknown): value is MediaBlobCacheModule {
  const record = asRecord(value);
  return record !== null && asFunction(record['get']) !== null;
}

function isLruMediaStore(value: unknown): value is LruMediaStoreModule {
  const record = asRecord(value);
  if (record === null) return false;
  return asFunction(record['get']) !== null && asFunction(record['put']) !== null;
}

function isMsgKeyModule(value: unknown): value is MsgKeyModule {
  return typeof value === 'function' && typeof (value as { fromString?: unknown }).fromString === 'function';
}

function isDownloadManagerModule(value: unknown): value is DownloadManagerModule {
  const record = asRecord(value);
  if (record === null) return false;
  return (
    asFunction(record['downloadAndMaybeDecrypt']) !== null ||
    asFunction(record['downloadAndDecrypt']) !== null
  );
}

function namedCandidate(root: unknown, name: string): unknown {
  const record = asRecord(root);
  if (record !== null && record[name] !== undefined) return record[name];
  return undefined;
}

/**
 * Builds a resolver around a window. `overrides` lets tests (and future
 * payloads) provide modules by name without touching the page globals.
 */
export function createModuleResolver(
  win: Window,
  overrides?: (name: string) => unknown,
): ModuleResolver {
  const rawCache = new Map<string, unknown>();

  const raw = (name: string): unknown => {
    if (rawCache.has(name)) return rawCache.get(name);
    let resolved: unknown;
    if (overrides !== undefined) {
      resolved = overrides(name);
    } else {
      resolved = undefined;
    }
    if (resolved === undefined) {
      const bag = win as unknown as UnknownRecord;
      const importNamespace = asFunction(bag['importNamespace']);
      if (importNamespace !== null) {
        try {
          resolved = importNamespace(name);
        } catch {
          resolved = undefined;
        }
      }
    }
    if (resolved === undefined) {
      const bag = win as unknown as UnknownRecord;
      const requireFn = asFunction(bag['require']);
      if (requireFn !== null) {
        try {
          resolved = requireFn(name);
        } catch {
          resolved = undefined;
        }
      }
    }
    if (resolved !== undefined && resolved !== null) rawCache.set(name, resolved);
    return resolved ?? null;
  };

  const find = <T>(name: string, predicate: (value: unknown) => value is T): T | null => {
    const root = raw(name);
    if (root === null) return null;
    // A direct named export is the cheap, common case.
    const direct = namedCandidate(root, name.slice(name.lastIndexOf('.') + 1));
    if (predicate(direct)) return direct;
    for (const candidate of unwrapCandidates(root)) {
      if (predicate(candidate)) return candidate;
    }
    return null;
  };

  const findAny = <T>(names: readonly string[], predicate: (value: unknown) => value is T): T | null => {
    for (const name of names) {
      const found = find(name, predicate);
      if (found !== null) return found;
    }
    return null;
  };

  /**
   * The probe measured `WAWebChatCollection.ChatCollection` and
   * `WAWebMsgCollection.MsgCollection` as the stable collection paths, while
   * `WAWebCollections` only sometimes exposes them. Try both shapes.
   */
  const collections = (): CollectionsModule | null => {
    const combined = find('WAWebCollections', isCollectionsModule);
    if (combined !== null) return combined;

    const chat = find('WAWebChatCollection', isCollectionLike);
    const msg = find('WAWebMsgCollection', isCollectionLike);
    if (chat !== null && msg !== null) return { Chat: chat, Msg: msg };
    return null;
  };

  const findLocal = (): FindLocalModule | null =>
    find('WAWebDBMessageFindLocal', isFindLocalModule);
  const chatLoadMessages = (): ChatLoadMessagesModule | null =>
    find('WAWebChatLoadMessages', isChatLoadMessagesModule);
  const mediaBlobCache = (): MediaBlobCacheModule | null =>
    findAny(
      ['WAWebMediaInMemoryBlobCache', 'WAWebMediaBlobCache', 'WAWebInMemoryMediaBlobCache'],
      isMediaBlobCache,
    );
  const lruMediaStore = (): LruMediaStoreModule | null =>
    findAny(
      ['WAWebLruMediaStore', 'WAWebMediaLruStore', 'WAWebMediaStore', 'WAWebLruStore'],
      isLruMediaStore,
    );
  const msgKey = (): MsgKeyModule | null => findAny(['WAWebMsgKey', 'WAWebMsgKeyImpl'], isMsgKeyModule);
  const downloadManager = (): DownloadManagerModule | null =>
    find('WAWebDownloadManager', isDownloadManagerModule);

  return {
    raw,
    find,
    async waitFor(names, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() <= deadline) {
        if (names.every((name) => raw(name) !== null)) return true;
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
      return names.every((name) => raw(name) !== null);
    },
    collections,
    findLocal,
    chatLoadMessages,
    mediaBlobCache,
    lruMediaStore,
    msgKey,
    downloadManager,
  };
}

/** Extracts a serialized JID from the several shapes WhatsApp uses. */
export function jidToString(value: unknown): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  const record = asRecord(value);
  if (record === null) return null;
  const serialized = record['_serialized'];
  if (typeof serialized === 'string' && serialized.length > 0) return serialized;
  const user = record['user'];
  const server = record['server'];
  if (typeof user === 'string' && typeof server === 'string') return `${user}@${server}`;
  try {
    const text = String(value);
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}
