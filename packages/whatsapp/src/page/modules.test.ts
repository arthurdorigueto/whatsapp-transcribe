import { describe, expect, it, vi } from 'vitest';
import { createModuleResolver, jidToString } from './modules';

const chat = { get: vi.fn() };
const msg = { getModelsArray: vi.fn() };

describe('module resolver', () => {
  it('unwraps default/namespace wrappers and finds capabilities, not names', () => {
    const loader = vi.fn((name: string) => {
      if (name === 'WAWebCollections') {
        return { default: { __esModule: true, default: { Chat: chat, Msg: msg } } };
      }
      if (name === 'WAWebDBMessageFindLocal') {
        return { msgFindMedia: vi.fn() };
      }
      return undefined;
    });
    const resolver = createModuleResolver({} as Window, loader);
    expect(resolver.collections()).not.toBeNull();
    expect(resolver.findLocal()).not.toBeNull();
    expect(resolver.chatLoadMessages()).toBeNull();
    expect(loader).toHaveBeenCalledWith('WAWebCollections');
  });

  it('never trusts a partial export and returns null instead of throwing', () => {
    const resolver = createModuleResolver({} as Window, (name) =>
      name === 'WAWebCollections' ? { Chat: {} } : undefined,
    );
    expect(resolver.collections()).toBeNull();
    expect(resolver.findLocal()).toBeNull();
  });

  it('skips DOM nodes and thenables while unwrapping', () => {
    const fakeNode = { nodeType: 1, Chat: chat, Msg: msg };
    const resolver = createModuleResolver({} as Window, () => ({
      node: fakeNode,
      thenable: { then: () => undefined, Chat: chat, Msg: msg },
      actual: { Chat: chat, Msg: msg },
    }));
    expect(resolver.collections()).not.toBeNull();
  });

  it('resolves the individual collection modules measured on current builds', () => {
    const loader = (name: string): unknown => {
      if (name === 'WAWebChatCollection') return { ChatCollection: { get: () => undefined, getModelsArray: () => [] } };
      if (name === 'WAWebMsgCollection') return { MsgCollection: { get: () => undefined, getModelsArray: () => [] } };
      return undefined;
    };
    const resolver = createModuleResolver({} as Window, loader);
    const collections = resolver.collections();
    expect(collections?.Chat).toBeDefined();
    expect(collections?.Msg).toBeDefined();
  });

  it('finds media caches, the key class and the download manager by capability', () => {
    const loader = (name: string): unknown => {
      if (name === 'WAWebMediaInMemoryBlobCache') {
        return { InMemoryMediaBlobCache: { has: () => true, get: () => new Blob() } };
      }
      if (name === 'WAWebLruMediaStore') {
        return { LruMediaStore: { get: async () => new ArrayBuffer(1), put: () => undefined } };
      }
      if (name === 'WAWebMsgKey') {
        return { MsgKey: Object.assign(function MsgKey() {}, { fromString: (text: string) => ({ text }) }) };
      }
      if (name === 'WAWebDownloadManager') {
        return { DownloadManager: { downloadAndMaybeDecrypt: async () => ({}) } };
      }
      if (name === 'WAWebDBMessageFindLocal') {
        return { msgFindByDirection: async () => ({ messages: [], status: 404 }) };
      }
      return undefined;
    };
    const resolver = createModuleResolver({} as Window, loader);
    expect(resolver.mediaBlobCache()?.get?.('FH')).toBeInstanceOf(Blob);
    expect(resolver.lruMediaStore()?.get?.('FH')).toBeInstanceOf(Promise);
    expect(resolver.msgKey()?.fromString?.('false_1@c.us_A')).toEqual({ text: 'false_1@c.us_A' });
    expect(resolver.downloadManager()?.downloadAndMaybeDecrypt).toBeTypeOf('function');
    // Only msgFindByDirection: msgFindMedia is not needed for the dump.
    expect(resolver.findLocal()?.msgFindByDirection).toBeTypeOf('function');
  });

  it('normalises JIDs from the shapes WhatsApp uses', () => {
    expect(jidToString('123@c.us')).toBe('123@c.us');
    expect(jidToString({ _serialized: '123@c.us' })).toBe('123@c.us');
    expect(jidToString({ user: '123', server: 'c.us' })).toBe('123@c.us');
    expect(jidToString(null)).toBeNull();
  });
});
