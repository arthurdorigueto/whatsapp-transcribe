import { describe, expect, it } from 'vitest';
import {
  MAX_STORED_TRANSCRIPTS,
  createMemoryKeyValueStore,
  createSettingsStore,
  createTranscriptStore,
} from './storage';
import {
  DEFAULT_SETTINGS,
  SETTINGS_KEY,
  type TranscriptRecord,
} from '@whatsapp-transcribe/core';

function record(overrides: Partial<TranscriptRecord> = {}): TranscriptRecord {
  return {
    id: 'tr-1',
    chatId: 'chat-1',
    chatTitle: 'Chat',
    messageId: 'msg-1',
    senderName: null,
    sentAt: null,
    outgoing: false,
    createdAt: new Date(0).toISOString(),
    text: 'olá',
    segments: [],
    language: 'pt',
    durationMs: 1_000,
    inferenceMs: 10,
    modelId: 'fake-tiny',
    ...overrides,
  };
}

describe('createSettingsStore', () => {
  it('merges stored values with the defaults', async () => {
    const kv = createMemoryKeyValueStore({
      [SETTINGS_KEY]: { modelId: 'fake-tiny', keepHistory: false },
    });
    const settings = await createSettingsStore(kv).get();

    expect(settings.modelId).toBe('fake-tiny');
    expect(settings.keepHistory).toBe(false);
    expect(settings.autoTranscribe).toBe(DEFAULT_SETTINGS.autoTranscribe);
    expect(settings.exportFormat).toBe(DEFAULT_SETTINGS.exportFormat);
  });

  it('writes back and caches the merged value', async () => {
    const kv = createMemoryKeyValueStore();
    const store = createSettingsStore(kv);

    const next = await store.set({ exportFormat: 'srt' });
    expect(next.exportFormat).toBe('srt');
    expect((await store.get()).exportFormat).toBe('srt');
    expect((await kv.get(SETTINGS_KEY)) as { exportFormat: string }).toMatchObject({
      exportFormat: 'srt',
    });
  });
});

describe('createTranscriptStore', () => {
  it('keeps the newest record per voice note', async () => {
    const store = createTranscriptStore(createMemoryKeyValueStore());
    await store.put(record({ createdAt: '2026-01-01T00:00:00.000Z', text: 'antigo' }));
    await store.put(record({ id: 'tr-2', createdAt: '2026-01-02T00:00:00.000Z', text: 'novo' }));

    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.text).toBe('novo');
  });

  it('lists newest first and filters by chat', async () => {
    const store = createTranscriptStore(createMemoryKeyValueStore());
    await store.put(record({ id: 'tr-1', messageId: 'a', createdAt: '2026-01-01T00:00:00.000Z' }));
    await store.put(record({ id: 'tr-2', messageId: 'b', createdAt: '2026-01-03T00:00:00.000Z' }));
    await store.put(
      record({ id: 'tr-3', chatId: 'chat-2', messageId: 'c', createdAt: '2026-01-02T00:00:00.000Z' }),
    );

    expect((await store.list()).map((entry) => entry.id)).toEqual(['tr-2', 'tr-3', 'tr-1']);
    expect((await store.list('chat-1')).map((entry) => entry.id)).toEqual(['tr-2', 'tr-1']);
    expect(await store.count()).toBe(3);
  });

  it('caps the history and clears per chat', async () => {
    const store = createTranscriptStore(createMemoryKeyValueStore(), { maxRecords: 2 });
    await store.put(record({ id: 'tr-1', messageId: 'a', createdAt: '2026-01-01T00:00:00.000Z' }));
    await store.put(record({ id: 'tr-2', messageId: 'b', createdAt: '2026-01-02T00:00:00.000Z' }));
    await store.put(record({ id: 'tr-3', messageId: 'c', createdAt: '2026-01-03T00:00:00.000Z' }));

    expect((await store.list()).map((entry) => entry.id)).toEqual(['tr-3', 'tr-2']);

    await store.put(
      record({
        id: 'tr-4',
        chatId: 'chat-2',
        messageId: 'd',
        createdAt: '2026-01-04T00:00:00.000Z',
      }),
    );
    expect(await store.clear('chat-2')).toBe(1);
    expect((await store.list()).map((entry) => entry.id)).toEqual(['tr-3']);
    expect(await store.clear()).toBe(1);
    expect(MAX_STORED_TRANSCRIPTS).toBeGreaterThan(0);
  });
});
