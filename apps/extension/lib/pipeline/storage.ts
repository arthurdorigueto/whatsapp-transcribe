/**
 * Local persistence owned by the background: settings and transcript history.
 *
 * Both live in `browser.storage.local` (the manifest grants `storage`), never in
 * the inference host and never in the content script's tab storage, so a
 * reopened popup and a remounted WhatsApp tab see the same data. The KV
 * interface keeps the logic testable without a browser.
 */

import {
  SETTINGS_KEY,
  withDefaultSettings,
  type Settings,
  type TranscriptRecord,
} from '@whatsapp-transcribe/core';

export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

/** Structural shape of `browser.storage.local` (only what we use). */
export interface StorageAreaLike {
  get(keys: string | readonly string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | readonly string[]): Promise<void>;
}

export function createBrowserKeyValueStore(area: StorageAreaLike): KeyValueStore {
  return {
    async get<T>(key: string): Promise<T | undefined> {
      const items = await area.get(key);
      return items[key] as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      await area.set({ [key]: value });
    },
    async remove(key: string): Promise<void> {
      await area.remove(key);
    },
  };
}

/** In-memory store used by tests and as a fallback when storage is missing. */
export function createMemoryKeyValueStore(initial: Record<string, unknown> = {}): KeyValueStore {
  const items = new Map<string, unknown>(Object.entries(initial));
  return {
    get: async <T>(key: string) => items.get(key) as T | undefined,
    set: async (key, value) => {
      items.set(key, value);
    },
    remove: async (key) => {
      items.delete(key);
    },
  };
}

export interface SettingsStore {
  get(): Promise<Settings>;
  set(patch: Partial<Settings>): Promise<Settings>;
}

/**
 * Settings are merged with `DEFAULT_SETTINGS` on every read, so a new field
 * added later reaches existing installs without a migration.
 */
export function createSettingsStore(kv: KeyValueStore): SettingsStore {
  let cache: Settings | null = null;

  const read = async (): Promise<Settings> => {
    if (cache !== null) return cache;
    const stored = await kv.get<Partial<Settings>>(SETTINGS_KEY);
    cache = withDefaultSettings(stored);
    return cache;
  };

  return {
    get: read,
    async set(patch: Partial<Settings>): Promise<Settings> {
      const current = await read();
      const merged: Settings = { ...current, ...stripUndefined(patch) };
      await kv.set(SETTINGS_KEY, merged);
      cache = merged;
      return merged;
    },
  };
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) (out as Record<string, unknown>)[key] = entry;
  }
  return out;
}

export const TRANSCRIPTS_KEY = 'wts:transcripts';

/** Upper bound on stored records; the oldest are evicted first. */
export const MAX_STORED_TRANSCRIPTS = 5_000;

export interface TranscriptStore {
  /** Newest first, optionally restricted to one chat. */
  list(chatId?: string): Promise<readonly TranscriptRecord[]>;
  /** Inserts or replaces the record of the same `chatId`/`messageId`. */
  put(record: TranscriptRecord): Promise<void>;
  clear(chatId?: string): Promise<number>;
  count(): Promise<number>;
}

/**
 * Transcripts are a local convenience, not a database: one array, newest
 * first, bounded in size. `keepHistory` is checked by the caller, so a user who
 * turned history off still gets the inline transcript for the session.
 */
export function createTranscriptStore(
  kv: KeyValueStore,
  options: { maxRecords?: number } = {},
): TranscriptStore {
  const maxRecords = options.maxRecords ?? MAX_STORED_TRANSCRIPTS;

  const read = async (): Promise<readonly TranscriptRecord[]> => {
    const stored = await kv.get<TranscriptRecord[]>(TRANSCRIPTS_KEY);
    return Array.isArray(stored) ? stored : [];
  };

  return {
    list: async (chatId?: string) => {
      const records = [...(await read())].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return chatId === undefined ? records : records.filter((r) => r.chatId === chatId);
    },

    async put(record: TranscriptRecord): Promise<void> {
      const records = await read();
      const next = records.filter(
        (candidate) =>
          !(candidate.chatId === record.chatId && candidate.messageId === record.messageId),
      );
      next.push(record);
      next.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      await kv.set(TRANSCRIPTS_KEY, next.slice(0, maxRecords));
    },

    async clear(chatId?: string): Promise<number> {
      const records = await read();
      if (chatId === undefined) {
        await kv.remove(TRANSCRIPTS_KEY);
        return records.length;
      }
      const kept = records.filter((record) => record.chatId !== chatId);
      await kv.set(TRANSCRIPTS_KEY, kept);
      return records.length - kept.length;
    },

    async count(): Promise<number> {
      return (await read()).length;
    },
  };
}
