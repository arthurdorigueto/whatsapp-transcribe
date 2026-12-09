/**
 * IndexedDB fallback for chat identity.
 *
 * On the real client every `data-id` is a bare message hash, so the DOM alone
 * cannot tell us which chat is open. WhatsApp's own `model-storage` database
 * has a `message` store whose records carry `id.remote` and a `chat` store with
 * the chat name — enough to map a few visible hashes to a JID without touching
 * any network or module.
 *
 * Everything here is best effort and bounded: the database is large (34k
 * messages in the probe), so the scan stops at a deadline or a record cap and
 * never creates a missing database.
 */

import { asRecord } from './modules';
import { parseSerializedMessageId } from './messages';

export interface ChatIdentity {
  readonly chatId: string;
  readonly title: string | null;
  readonly isGroup: boolean;
}

export interface ChatLookupParams {
  readonly title?: string;
  readonly visibleIds?: readonly string[];
}

const DB_NAME = 'model-storage';
const MESSAGE_STORE = 'message';
const CHAT_STORE = 'chat';
const SCAN_DEADLINE_MS = 2_500;
const MAX_MESSAGE_RECORDS = 30_000;
const MAX_CHAT_RECORDS = 8_000;

type IdbWindow = Window & { indexedDB?: IDBFactory };

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

async function openExistingDatabase(win: Window): Promise<IDBDatabase | null> {
  const factory = (win as IdbWindow).indexedDB;
  if (factory === undefined) return null;

  if (typeof factory.databases === 'function') {
    try {
      const databases = await factory.databases();
      if (!databases.some((entry) => entry.name === DB_NAME)) return null;
    } catch {
      // `databases()` is optional; fall through to a guarded open.
    }
  }

  return withTimeout(
    new Promise<IDBDatabase | null>((resolve) => {
      let settled = false;
      const finish = (value: IDBDatabase | null): void => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      let request: IDBOpenDBRequest;
      try {
        request = factory.open(DB_NAME);
      } catch {
        finish(null);
        return;
      }
      request.onupgradeneeded = () => {
        // Never create an empty database in the page's origin.
        try {
          request.transaction?.abort();
        } catch {
          // ignore
        }
        finish(null);
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
    }),
    3_000,
    null,
  );
}

function bareIdOfRecord(record: Record<string, unknown>): string | null {
  const id = record['id'];
  if (typeof id === 'string') {
    const parsed = parseSerializedMessageId(id);
    if (parsed?.bare !== undefined && parsed.bare !== null) return parsed.bare;
    const parts = id.split('_');
    const last = parts[parts.length - 1];
    return last !== undefined && last.length > 0 ? last : id;
  }
  const idRecord = asRecord(id);
  if (idRecord !== null) {
    const inner = idRecord['id'];
    if (typeof inner === 'string' && inner.length > 0) return inner;
  }
  return null;
}

function remoteOfRecord(record: Record<string, unknown>): string | null {
  const id = asRecord(record['id']);
  if (id === null) return null;
  const remote = id['remote'];
  if (typeof remote === 'string' && remote.includes('@')) return remote;
  const remoteRecord = asRecord(remote);
  if (remoteRecord === null) return null;
  const serialized = remoteRecord['_serialized'];
  if (typeof serialized === 'string' && serialized.includes('@')) return serialized;
  const user = remoteRecord['user'];
  const server = remoteRecord['server'];
  if (typeof user === 'string' && typeof server === 'string') return `${user}@${server}`;
  return null;
}

function titleOfChat(record: Record<string, unknown>): string | null {
  for (const key of ['formattedTitle', 'name', 'title']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  const contact = asRecord(record['contact']);
  if (contact !== null) {
    const name = contact['name'];
    if (typeof name === 'string' && name.trim().length > 0) return name.trim();
  }
  return null;
}

function isGroupId(chatId: string): boolean {
  return chatId.endsWith('@g.us');
}

interface IdbScanResult {
  votes: Map<string, number>;
  seen: number;
  matched: number;
}

async function scanMessagesForHashes(
  db: IDBDatabase,
  hashes: ReadonlySet<string>,
): Promise<IdbScanResult> {
  const votes = new Map<string, number>();
  const result: IdbScanResult = { votes, seen: 0, matched: 0 };
  if (hashes.size === 0 || !db.objectStoreNames.contains(MESSAGE_STORE)) return result;

  return new Promise<IdbScanResult>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(result);
    };
    const deadline = setTimeout(() => {
      try {
        transaction.abort();
      } catch {
        // ignore
      }
      finish();
    }, SCAN_DEADLINE_MS);

    let transaction: IDBTransaction;
    try {
      transaction = db.transaction(MESSAGE_STORE, 'readonly');
    } catch {
      clearTimeout(deadline);
      resolve(result);
      return;
    }

    transaction.oncomplete = () => finish();
    transaction.onerror = () => finish();
    transaction.onabort = () => finish();

    const store = transaction.objectStore(MESSAGE_STORE);
    const request = store.openCursor();
    request.onerror = () => finish();
    request.onsuccess = () => {
      if (settled) return;
      const cursor = request.result;
      if (cursor === null) {
        finish();
        return;
      }
      result.seen += 1;
      const record = asRecord(cursor.value);
      if (record !== null) {
        const bare = bareIdOfRecord(record);
        if (bare !== null && hashes.has(bare)) {
          const remote = remoteOfRecord(record);
          if (remote !== null) {
            votes.set(remote, (votes.get(remote) ?? 0) + 1);
            result.matched += 1;
          }
        }
      }

      if (result.matched >= hashes.size || result.seen >= MAX_MESSAGE_RECORDS) {
        try {
          transaction.abort();
        } catch {
          // ignore
        }
        finish();
        return;
      }
      cursor.continue();
    };
  });
}

async function findChatByTitle(db: IDBDatabase, title: string): Promise<ChatIdentity | null> {
  if (!db.objectStoreNames.contains(CHAT_STORE)) return null;
  const wanted = title.trim().toLowerCase();
  if (wanted.length === 0) return null;

  return new Promise<ChatIdentity | null>((resolve) => {
    let settled = false;
    let seen = 0;
    const finish = (value: ChatIdentity | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(value);
    };
    const deadline = setTimeout(() => finish(null), SCAN_DEADLINE_MS);

    let transaction: IDBTransaction;
    try {
      transaction = db.transaction(CHAT_STORE, 'readonly');
    } catch {
      clearTimeout(deadline);
      resolve(null);
      return;
    }
    transaction.onerror = () => finish(null);
    transaction.onabort = () => finish(null);

    const request = transaction.objectStore(CHAT_STORE).openCursor();
    request.onerror = () => finish(null);
    request.onsuccess = () => {
      if (settled) return;
      const cursor = request.result;
      if (cursor === null) {
        finish(null);
        return;
      }
      seen += 1;
      const record = asRecord(cursor.value);
      if (record !== null) {
        const name = titleOfChat(record);
        if (name !== null && name.toLowerCase() === wanted) {
          const chatId = remoteOfChatRecord(record);
          if (chatId !== null) {
            finish({ chatId, title: name, isGroup: isGroupId(chatId) });
            return;
          }
        }
      }
      if (seen >= MAX_CHAT_RECORDS) {
        finish(null);
        return;
      }
      cursor.continue();
    };
  });
}

function remoteOfChatRecord(record: Record<string, unknown>): string | null {
  const id = record['id'];
  if (typeof id === 'string' && id.includes('@')) return id;
  const idRecord = asRecord(id);
  if (idRecord !== null) {
    const serialized = idRecord['_serialized'];
    if (typeof serialized === 'string' && serialized.includes('@')) return serialized;
    const user = idRecord['user'];
    const server = idRecord['server'];
    if (typeof user === 'string' && typeof server === 'string') return `${user}@${server}`;
  }
  return null;
}

async function getChatMetadata(db: IDBDatabase, chatId: string): Promise<ChatIdentity | null> {
  if (!db.objectStoreNames.contains(CHAT_STORE)) return null;
  return new Promise<ChatIdentity | null>((resolve) => {
    let settled = false;
    const finish = (value: ChatIdentity | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(value);
    };
    const deadline = setTimeout(() => finish(null), 1_000);
    let transaction: IDBTransaction;
    try {
      transaction = db.transaction(CHAT_STORE, 'readonly');
    } catch {
      clearTimeout(deadline);
      resolve(null);
      return;
    }
    transaction.onerror = () => finish(null);
    const keys: unknown[] = [chatId];
    // Some builds key chats by a serialized object; try the plain id first and
    // then fall back to the `{_serialized}` shape.
    keys.push({ _serialized: chatId });

    const attempt = (index: number): void => {
      if (index >= keys.length) {
        finish(null);
        return;
      }
      let request: IDBRequest;
      try {
        request = transaction.objectStore(CHAT_STORE).get(keys[index] as IDBValidKey);
      } catch {
        attempt(index + 1);
        return;
      }
      request.onerror = () => attempt(index + 1);
      request.onsuccess = () => {
        const record = asRecord(request.result);
        if (record === null) {
          attempt(index + 1);
          return;
        }
        finish({ chatId, title: titleOfChat(record), isGroup: isGroupId(chatId) });
      };
    };
    attempt(0);
  });
}

/** Returns the open chat's identity, or `null` when the database cannot help. */
export async function resolveChatFromIndexedDb(
  win: Window,
  params: ChatLookupParams,
): Promise<ChatIdentity | null> {
  const db = await openExistingDatabase(win);
  if (db === null) return null;

  try {
    const hashes = new Set(params.visibleIds ?? []);
    if (hashes.size > 0) {
      const scan = await scanMessagesForHashes(db, hashes);
      let best: string | null = null;
      let bestVotes = 0;
      for (const [remote, count] of scan.votes) {
        if (count > bestVotes) {
          best = remote;
          bestVotes = count;
        }
      }
      if (best !== null) {
        const metadata = await getChatMetadata(db, best);
        return metadata ?? { chatId: best, title: params.title ?? null, isGroup: isGroupId(best) };
      }
    }

    if (params.title !== undefined) {
      const byTitle = await findChatByTitle(db, params.title);
      if (byTitle !== null) return byTitle;
    }

    return null;
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}
