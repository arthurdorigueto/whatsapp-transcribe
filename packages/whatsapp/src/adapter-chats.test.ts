// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWhatsAppAdapter } from './adapter';
import { mountPageBridge } from './page/bridge';

const disposers: Array<() => void> = [];
const NOW_S = 1_800_000_000;
const HOUR_S = 3_600;

const wid = (user: string, server: string) => ({ user, server });
const key = (hash: string, user: string, server: string) => ({
  id: hash,
  remote: wid(user, server),
  fromMe: false,
});

/**
 * Collections shaped like the measured client: Wid objects for ids, seconds for
 * `t`, a chat collection that also holds status, broadcast and channels, and a
 * second chat whose messages are not loaded in memory (database only).
 */
function installFakeClient() {
  const loadEarlier = vi.fn(async () => undefined);
  const dbCalls: unknown[] = [];

  const openAudio = { id: key('OPEN1', '111', 'c.us'), type: 'ptt', t: NOW_S - HOUR_S, duration: 5 };
  const open = {
    id: wid('111', 'c.us'),
    formattedTitle: 'Chat Aberto',
    t: NOW_S - 60,
    lastReceivedKey: openAudio.id,
    msgs: { getModelsArray: () => [openAudio] },
    loadEarlierMsgs: loadEarlier,
  };
  const recent = { id: key('GRP2', '222', 'g.us'), type: 'ptt', t: NOW_S - 2 * HOUR_S, duration: 9 };
  const textOnly = { id: key('GRP1', '222', 'g.us'), type: 'chat', t: NOW_S - 3 * HOUR_S, body: 'oi' };
  const tooOld = { id: key('GRP0', '222', 'g.us'), type: 'ptt', t: NOW_S - 100 * HOUR_S, duration: 4 };
  const group = {
    id: wid('222', 'g.us'),
    formattedTitle: 'Grupo Teste',
    t: NOW_S - 2 * HOUR_S,
    lastReceivedKey: recent.id,
    msgs: { getModelsArray: () => [] },
    loadEarlierMsgs: loadEarlier,
  };
  const stale = {
    id: wid('333', 'c.us'),
    formattedTitle: 'Conversa Antiga',
    t: NOW_S - 400 * HOUR_S,
    msgs: { getModelsArray: () => [] },
  };
  const status = { id: wid('status', 'broadcast'), t: NOW_S, msgs: { getModelsArray: () => [] } };
  const channel = { id: wid('999', 'newsletter'), t: NOW_S - 5, msgs: { getModelsArray: () => [] } };
  const chats = [stale, group, status, open, channel];

  (window as unknown as Record<string, unknown>)['importNamespace'] = (name: string): unknown => {
    if (name === 'WAWebChatCollection') {
      return {
        ChatCollection: {
          getModelsArray: () => chats,
          get: (id: string) =>
            chats.find((chat) => `${chat.id.user}@${chat.id.server}` === id) ?? null,
        },
      };
    }
    if (name === 'WAWebMsgCollection') {
      return { MsgCollection: { get: () => null, getModelsArray: () => [openAudio] } };
    }
    if (name === 'WAWebDBMessageFindLocal') {
      return {
        msgFindByDirection: async (params: Record<string, unknown>) => {
          dbCalls.push(params);
          // Oldest first, like the real database page.
          return { messages: [tooOld, textOnly, recent], status: 200 };
        },
      };
    }
    return undefined;
  };
  return { loadEarlier, dbCalls };
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  delete (window as unknown as Record<string, unknown>)['importNamespace'];
  document.body.innerHTML = '';
});

function startAdapter() {
  document.body.innerHTML = '<div id="app"></div>';
  disposers.push(mountPageBridge(window));
  const adapter = createWhatsAppAdapter({
    document,
    timing: { scanDebounceMs: 0, scrollSettleMs: 0, bridgeRequestTimeoutMs: 2_000, captureTimeoutMs: 1_000 },
  });
  disposers.push(() => adapter.stop());
  adapter.start();
  return adapter;
}

async function waitForModules(adapter: ReturnType<typeof startAdapter>): Promise<void> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      await adapter.listChats();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

describe('listing and scanning chats without opening them', () => {
  it('lists groups and individual chats, newest first, without status or channels', async () => {
    installFakeClient();
    const adapter = startAdapter();
    await waitForModules(adapter);

    const chats = await adapter.listChats();
    expect(chats.map((chat) => chat.chatId)).toEqual(['111@c.us', '222@g.us', '333@c.us']);
    expect(chats.map((chat) => chat.isGroup)).toEqual([false, true, false]);
    expect(chats[0]).toMatchObject({ title: 'Chat Aberto', lastActivityMs: (NOW_S - 60) * 1_000 });
  });

  it('only lists chats with activity inside the window', async () => {
    installFakeClient();
    const adapter = startAdapter();
    await waitForModules(adapter);

    const chats = await adapter.listChats({ sinceMs: (NOW_S - 24 * HOUR_S) * 1_000 });
    expect(chats.map((chat) => chat.chatId)).toEqual(['111@c.us', '222@g.us']);
    expect(await adapter.listChats({ limit: 1 })).toHaveLength(1);
  });

  it('reads the voice notes of a chat that is not open, inside the window only', async () => {
    const client = installFakeClient();
    const adapter = startAdapter();
    await waitForModules(adapter);
    const [, group] = await adapter.listChats();

    const found = await adapter.scanChat(group!, { sinceMs: (NOW_S - 24 * HOUR_S) * 1_000 });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      chatId: '222@g.us',
      messageId: 'GRP2',
      chatTitle: 'Grupo Teste',
      durationMs: 9_000,
    });
    // Pure local read: the chat is never asked to load earlier messages, and
    // paging stopped once it reached back past the window.
    expect(client.loadEarlier).not.toHaveBeenCalled();
    expect(client.dbCalls).toHaveLength(1);
  });

  it('returns nothing for an aborted scan', async () => {
    installFakeClient();
    const adapter = startAdapter();
    await waitForModules(adapter);
    const [, group] = await adapter.listChats();
    const controller = new AbortController();
    controller.abort();
    expect(await adapter.scanChat(group!, { sinceMs: 0, signal: controller.signal })).toEqual([]);
  });

  it('refuses to list chats when the page modules are missing', async () => {
    document.body.innerHTML = '<div id="app"></div>';
    disposers.push(mountPageBridge(window));
    const adapter = createWhatsAppAdapter({
      document,
      timing: { scanDebounceMs: 0, scrollSettleMs: 0, bridgeRequestTimeoutMs: 1_000, captureTimeoutMs: 1_000 },
    });
    disposers.push(() => adapter.stop());
    adapter.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect(adapter.listChats()).rejects.toBeTruthy();
  });
});
