import { describe, expect, it, vi } from 'vitest';
import {
  findMessage,
  isAudioMessage,
  isViewOnceMessage,
  listChatMessages,
  messageIds,
  readMessageAudio,
  toModelMessageRef,
} from './messages';

// Measured on the real client: `msg.id` no longer exposes `_serialized`.
const audio = {
  id: { id: 'ABC', remote: { user: '123', server: 'c.us' }, fromMe: false },
  type: 'ptt',
  t: 1_738_750_000,
  duration: 7,
};

const chatIdentity = { chatId: '123@c.us', title: 'Ana', isGroup: false };

function bytesOf(size: number): ArrayBuffer {
  return new Uint8Array(size).fill(7).buffer;
}

describe('message model reading', () => {
  it('reads the bare hash, remote and direction without _serialized', () => {
    expect(messageIds(audio)).toEqual({ bare: 'ABC', remote: '123@c.us', fromMe: false });
    expect(messageIds({ id: 'true_123@c.us_ABC' })).toEqual({
      bare: 'ABC',
      remote: '123@c.us',
      fromMe: true,
    });
    // Group keys append the participant; only the segment after the remote is
    // the message hash.
    expect(messageIds({ id: 'false_123@g.us_ABC_999@c.us' })).toEqual({
      bare: 'ABC',
      remote: '123@g.us',
      fromMe: false,
    });
    expect(messageIds({ id: { id: 'ABC', fromMe: false } })).toEqual({
      bare: 'ABC',
      remote: null,
      fromMe: false,
    });
  });

  it('prefers the bare hash as the public message id', () => {
    const ref = toModelMessageRef(audio, chatIdentity);
    expect(ref?.ref.messageId).toBe('ABC');
    expect(ref?.ref.durationMs).toBe(7_000);
    expect(ref?.ref.sentAt).toBe(new Date(1_738_750_000 * 1_000).toISOString());
    expect(ref?.ref.outgoing).toBe(false);
  });

  it('refuses view-once media as audio', () => {
    expect(isViewOnceMessage({ type: 'view_once' })).toBe(true);
    expect(isAudioMessage({ ...audio, isViewOnce: true })).toBe(false);
    expect(isAudioMessage({ ...audio, mediaData: { isViewOnce: true } })).toBe(false);
    expect(isAudioMessage({ type: 'view_once', duration: 3 })).toBe(false);
  });

  it('accepts audio mime types and rejects text', () => {
    expect(isAudioMessage({ type: 'audio', mimetype: 'audio/ogg; codecs=opus' })).toBe(true);
    expect(isAudioMessage({ type: 'chat', body: 'oi' })).toBe(false);
    expect(isAudioMessage(null)).toBe(false);
  });
});

describe('audio bytes', () => {
  const fakeWindow = {
    Blob,
    FileReader: undefined,
  } as unknown as Window;

  it('reads the blob attached to mediaObject (a promise on current builds)', async () => {
    const payload = bytesOf(64);
    const model = {
      id: audio.id,
      type: 'ptt',
      mediaData: { filehash: 'FH', mimetype: 'audio/ogg; codecs=opus' },
      mediaObject: {
        filehash: 'FH',
        mediaBlob: { forceToBlob: () => Promise.resolve(new Blob([payload], { type: 'audio/ogg' })) },
      },
      downloadMedia: vi.fn(async () => undefined),
    };
    const result = await readMessageAudio(fakeWindow, model, { timeoutMs: 1_000 });
    expect(result.bytes.byteLength).toBe(64);
    expect(result.mimeType).toBe('audio/ogg');
    expect(model.downloadMedia).not.toHaveBeenCalled();
  });

  it('falls back to the caches keyed by filehash', async () => {
    const payload = bytesOf(32);
    const model = {
      id: audio.id,
      type: 'ptt',
      mediaData: { filehash: 'FH', mimetype: 'audio/ogg' },
      downloadMedia: vi.fn(async () => undefined),
    };
    const result = await readMessageAudio(fakeWindow, model, {
      timeoutMs: 1_000,
      media: { lruStore: { get: async () => payload } },
    });
    expect(result.bytes.byteLength).toBe(32);
    expect(model.downloadMedia).not.toHaveBeenCalled();
  });

  it('reads the in-memory blob cache after downloadMedia resolves', async () => {
    const payload = bytesOf(16);
    const cache = new Map<string, Blob>();
    const model = {
      id: audio.id,
      type: 'ptt',
      mediaData: { filehash: 'FH', mimetype: 'audio/ogg' },
      downloadMedia: vi.fn(async () => {
        cache.set('FH', new Blob([payload], { type: 'audio/ogg' }));
      }),
    };
    const result = await readMessageAudio(fakeWindow, model, {
      timeoutMs: 1_000,
      media: {
        blobCache: {
          has: (filehash: string) => cache.has(filehash),
          get: (filehash: string) => cache.get(filehash),
        },
      },
    });
    expect(result.bytes.byteLength).toBe(16);
    expect(model.downloadMedia).toHaveBeenCalledTimes(1);
  });

  it('hands media keys to the page download manager as a last resort', async () => {
    const payload = bytesOf(8);
    const model = {
      id: audio.id,
      type: 'ptt',
      mediaData: {
        filehash: 'FH',
        directPath: '/v/t62.7117-24/abc',
        mediaKey: 'secret-key-material',
        mimetype: 'audio/ogg',
      },
      downloadMedia: vi.fn(async () => undefined),
    };
    const downloadAndMaybeDecrypt = vi.fn(async (_params: Record<string, unknown>) => ({
      decrypted: payload,
    }));
    const downloader = { downloadAndMaybeDecrypt };
    const result = await readMessageAudio(fakeWindow, model, { timeoutMs: 1_000, media: { downloader } });
    expect(result.bytes.byteLength).toBe(8);
    expect(downloadAndMaybeDecrypt).toHaveBeenCalledTimes(1);
    expect(downloadAndMaybeDecrypt.mock.calls[0]?.[0]).toMatchObject({
      filehash: 'FH',
      directPath: '/v/t62.7117-24/abc',
    });
  });

  it('still reaches the manager when the model has no downloadMedia', async () => {
    const payload = bytesOf(8);
    const downloader = {
      downloadAndMaybeDecrypt: vi.fn(async (_params: Record<string, unknown>) => payload),
    };
    const result = await readMessageAudio(
      fakeWindow,
      {
        id: audio.id,
        type: 'ptt',
        mediaData: { filehash: 'FH', directPath: '/v/x', mediaKey: 'k', mimetype: 'audio/ogg' },
      },
      { timeoutMs: 1_000, media: { downloader } },
    );
    expect(result.bytes.byteLength).toBe(8);
    expect(downloader.downloadAndMaybeDecrypt).toHaveBeenCalledTimes(1);
  });

  it('does not leak media keys into the result', async () => {
    const payload = bytesOf(4);
    const downloader = { downloadAndMaybeDecrypt: async () => payload };
    const result = await readMessageAudio(
      fakeWindow,
      {
        id: audio.id,
        type: 'ptt',
        mediaData: { filehash: 'FH', directPath: '/v/x', mediaKey: 'k', mimetype: 'audio/ogg' },
        downloadMedia: async () => undefined,
      },
      { timeoutMs: 1_000, media: { downloader } },
    );
    expect(Object.keys(result).sort()).toEqual(['blob', 'bytes', 'durationMs', 'mimeType']);
    expect(JSON.stringify(Object.keys(result))).not.toContain('mediaKey');
  });
});

describe('chat enumeration', () => {
  const loaded = { id: { id: 'H2', remote: { user: '123', server: 'c.us' }, fromMe: false }, type: 'ptt', t: 30 };
  const chat = {
    id: { user: '123', server: 'c.us' },
    formattedTitle: 'Ana',
    lastReceivedKey: { id: 'H2', remote: { user: '123', server: 'c.us' }, fromMe: false },
    msgs: { getModelsArray: () => [loaded] },
  };
  const collections = {
    Chat: { get: (id: unknown) => (id === '123@c.us' ? chat : null), getModelsArray: () => [chat] },
    Msg: {
      getModelsArray: () => [loaded],
      modelClass: class {
        constructor(readonly data: Record<string, unknown>) {}
        downloadMedia(): Promise<void> {
          return Promise.resolve();
        }
        get id(): unknown {
          return this.data['id'];
        }
        get t(): unknown {
          return this.data['t'];
        }
      },
    },
  };
  const dbMessages = [
    { id: { id: 'H1', remote: { user: '123', server: 'c.us' }, fromMe: false }, type: 'ptt', t: 20 },
    { id: { id: 'H0', remote: { user: '123', server: 'c.us' }, fromMe: false }, type: 'chat', t: 10, body: 'oi' },
  ];

  it('pages through msgFindByDirection and includes unloaded messages', async () => {
    const calls: unknown[] = [];
    const result = await listChatMessages(
      {
        collections,
        search: {
          msgFindByDirection: async (params) => {
            calls.push(params);
            const anchorValue = params['anchor'];
            const serialized =
              typeof anchorValue === 'string'
                ? anchorValue
                : (anchorValue as { id?: string } | null)?.id ?? '';
            const anchor = serialized.split('_').pop() ?? '';
            if (anchor === 'H2') return { messages: [dbMessages[0]], status: 200 };
            if (anchor === 'H1') return { messages: [dbMessages[1]], status: 200 };
            return { messages: [], status: 200 };
          },
        },
      },
      { chatId: '123@c.us', maxMessages: 100, loadOlder: true },
    );
    expect(result.messages).toHaveLength(3);
    expect(result.messages.map((model) => messageIds(model).bare)).toEqual(['H0', 'H1', 'H2']);
    expect(result.chatTitle).toBe('Ana');
    expect(result.truncated).toBe(false);
    expect(calls.length).toBeGreaterThan(0);
    // The raw record is hydrated into the model class when one is available.
    expect(typeof (result.messages[0] as { downloadMedia?: unknown }).downloadMedia).toBe('function');
  });

  it('stops at maxMessages and reports truncation', async () => {
    const result = await listChatMessages(
      {
        collections,
        search: {
          msgFindByDirection: async () => ({ messages: [dbMessages[0]], status: 200 }),
        },
      },
      { chatId: '123@c.us', maxMessages: 2, loadOlder: true },
    );
    expect(result.messages).toHaveLength(2);
    expect(result.truncated).toBe(true);
  });

  it('keeps the participant segment when paging group messages', async () => {
    const groupId = '123@g.us';
    const participant = { user: '9', server: 'c.us' };
    const older = { id: { id: 'G1', remote: { user: '123', server: 'g.us' }, fromMe: false, participant }, type: 'ptt', t: 1 };
    const chat = {
      id: { user: '123', server: 'g.us' },
      formattedTitle: 'Grupo',
      lastReceivedKey: {
        id: 'G2',
        remote: { user: '123', server: 'g.us' },
        fromMe: false,
        participant,
      },
      msgs: { getModelsArray: () => [] },
    };
    const anchors: unknown[] = [];
    const getKeys: unknown[] = [];
    const result = await listChatMessages(
      {
        collections: {
          Chat: { get: (id: unknown) => (id === groupId ? chat : null), getModelsArray: () => [chat] },
          Msg: {
            get: (key: unknown) => {
              getKeys.push(key);
              return undefined;
            },
            getModelsArray: () => [],
          },
        },
        search: {
          msgFindByDirection: async (params) => {
            anchors.push(params['anchor']);
            return anchors.length === 1
              ? { messages: [older], status: 200 }
              : { messages: [], status: 200 };
          },
        },
      },
      { chatId: groupId, maxMessages: 10, loadOlder: true },
    );
    expect(result.messages).toHaveLength(1);
    // The MsgKey objects flow through untouched: `serializedMessageId` cannot
    // carry `participant`, so rebuilding a string would lose the group key.
    expect(anchors[0]).toBe(chat.lastReceivedKey);
    expect(anchors[1]).toBe(older.id);
    expect(getKeys[0]).toBe(older.id);
  });

  it('uses the loaded collection when the local database is absent', async () => {
    const result = await listChatMessages({ collections }, { chatId: '123@c.us', maxMessages: 10 });
    expect(result.messages).toHaveLength(1);
    expect(result.chatTitle).toBe('Ana');
  });
});

describe('message lookup', () => {
  const model = {
    id: { id: 'ABC', remote: { user: '123', server: 'c.us' }, fromMe: false },
    type: 'ptt',
  };

  it('uses the collection paths and a serialized key, without _serialized', () => {
    const seen: unknown[] = [];
    const collections = {
      Chat: { get: () => ({ msgs: { get: (key: unknown) => (seen.push(key), model) } }) },
      Msg: { get: () => undefined },
    };
    expect(findMessage({ collections }, '123@c.us', 'ABC')).toBe(model);
    expect(seen[0]).toBe('false_123@c.us_ABC');
  });

  it('prefers a MsgKey object when the module is available', () => {
    const seen: unknown[] = [];
    const collections = {
      Chat: { get: () => null },
      Msg: { get: (key: unknown) => (seen.push(key), model) },
    };
    const found = findMessage(
      { collections, msgKey: { fromString: (text: string) => ({ text }) } },
      '123@c.us',
      'ABC',
    );
    expect(found).toBe(model);
    expect(seen[0]).toEqual({ text: 'false_123@c.us_ABC' });
  });

  it('finds loaded models by bare hash when the key misses', () => {
    const collections = {
      Chat: { get: () => null },
      Msg: { get: () => undefined, getModelsArray: () => [model] },
    };
    expect(findMessage({ collections }, '123@c.us', 'ABC')).toBe(model);
    expect(findMessage({ collections }, '123@c.us', 'NOPE')).toBeNull();
  });
});