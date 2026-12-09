/**
 * "Todas as conversas" must read the chat list from the data layer and queue the
 * voice notes of chats the user never opened, newest first, without opening any.
 */

import { describe, expect, it } from 'vitest';
import type {
  ChatEnumerationResult,
  ChatListEntry,
  Settings,
  TranscriptRecord,
  VoiceMessageRef,
} from '@whatsapp-transcribe/core';
import { DEFAULT_SETTINGS } from '@whatsapp-transcribe/core';
import { createQueueChannel } from './channel';
import { AUTO_BACKLOG_LIMIT, AUTO_QUEUE_MAX, queueKey } from './queue';
import { createQueueRunner, type QueueRunnerAdapter } from './runner';

const NOW = Date.parse('2026-12-09T20:00:00.000Z');
const HOUR = 3_600_000;

function ref(chatId: string, id: string, sentAt: number): VoiceMessageRef {
  return {
    chatId,
    messageId: id,
    chatTitle: null,
    senderName: null,
    sentAt: new Date(sentAt).toISOString(),
    durationMs: 5_000,
    outgoing: false,
  };
}

function chatEntry(chatId: string, lastActivityMs: number): ChatListEntry {
  return { chatId, title: `titulo-${chatId}`, isGroup: chatId.endsWith('@g.us'), lastActivityMs };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

interface World {
  chats: ChatListEntry[];
  messages: Record<string, VoiceMessageRef[]>;
  scanned: string[];
  opened: number;
}

const writtenScans: Array<{ done: number; total: number }> = [];

function setup(
  world: World,
  options: { settings?: Partial<Settings>; seed?: unknown; withScan?: boolean } = {},
) {
  const area = new Map<string, unknown>();
  if (options.seed !== undefined) area.set('wts:auto-queue', options.seed);
  const listeners = new Set<(key: string) => void>();
  const channel = createQueueChannel({
    area: {
      get: async (k) => area.get(k),
      set: async (k, v) => {
        area.set(k, v);
        const scan = (v as { scan?: { done: number; total: number } | null } | null)?.scan;
        if (k === 'wts:auto-queue' && scan !== undefined && scan !== null) writtenScans.push(scan);
        for (const listener of listeners) listener(k);
      },
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    now: () => NOW,
  });
  const transcribed = new Set<string>();
  const jobs: VoiceMessageRef[] = [];
  const adapter: QueueRunnerAdapter = {
    async enumerateVoiceMessages(): Promise<ChatEnumerationResult> {
      world.opened += 1;
      return { chatId: 'x', chatTitle: null, messages: [], truncated: false, reachedStart: true };
    },
    async readAudio() {
      return new Blob([new Uint8Array([1])], { type: 'audio/ogg' });
    },
    ...(options.withScan === false
      ? {}
      : {
          async listChats(listOptions) {
            return world.chats
              .filter((chat) => chat.lastActivityMs >= (listOptions?.sinceMs ?? 0))
              .sort((a, b) => b.lastActivityMs - a.lastActivityMs);
          },
          async scanChat(chat, scan) {
            world.scanned.push(chat.chatId);
            return (world.messages[chat.chatId] ?? []).filter(
              (message) => Date.parse(message.sentAt ?? '') >= scan.sinceMs,
            );
          },
        }),
  };
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    autoTranscribeWindowHours: 24,
    autoTranscribeAllChats: true,
    ...options.settings,
  };
  const runner = createQueueRunner({
    adapter,
    channel,
    settings: () => settings,
    isTranscribed: (key) => transcribed.has(key),
    now: () => NOW,
    sleep: async () => undefined,
    pollMs: 0,
    retryMs: 5,
    currentChat: () => null,
    // The first model check never answers, so the queue holds what the scan adds.
    modelAvailable: () => new Promise(() => undefined),
    transcribe: async (message) => {
      jobs.push(message);
      transcribed.add(queueKey(message));
      return { id: message.messageId } as unknown as TranscriptRecord;
    },
  });
  return { runner, channel, jobs, transcribed, settings, writtenScans };
}

const world = (): World => ({ chats: [], messages: {}, scanned: [], opened: 0 });

describe('all conversations scan', () => {
  it('queues voice notes of chats that were never opened, newest chat first', async () => {
    const w = world();
    w.chats = [chatEntry('a@c.us', NOW - 3 * HOUR), chatEntry('b@g.us', NOW - HOUR), chatEntry('c@c.us', NOW - 2 * HOUR)];
    w.messages = {
      'a@c.us': [ref('a@c.us', 'a1', NOW - 3 * HOUR)],
      'b@g.us': [ref('b@g.us', 'b1', NOW - HOUR), ref('b@g.us', 'b2', NOW - 2 * HOUR)],
      'c@c.us': [ref('c@c.us', 'c1', NOW - 2.5 * HOUR)],
    };
    const { runner } = setup(w);
    await runner.start();
    await flush();

    expect(w.scanned).toEqual(['b@g.us', 'c@c.us', 'a@c.us']);
    // No chat was opened or walked through the UI.
    expect(w.opened).toBe(0);
    expect(runner.snapshot().items.map((entry) => entry.messageId)).toEqual(['b1', 'b2', 'c1', 'a1']);
    expect(runner.snapshot().items.every((entry) => entry.reason === 'backlog')).toBe(true);
    runner.dispose();
  });

  it('ignores chats and notes outside the window', async () => {
    const w = world();
    w.chats = [chatEntry('a@c.us', NOW - 30 * HOUR), chatEntry('b@c.us', NOW - HOUR)];
    w.messages = {
      'a@c.us': [ref('a@c.us', 'a1', NOW - 30 * HOUR)],
      'b@c.us': [ref('b@c.us', 'b1', NOW - HOUR), ref('b@c.us', 'b0', NOW - 25 * HOUR)],
    };
    const { runner } = setup(w);
    await runner.start();
    await flush();
    expect(w.scanned).toEqual(['b@c.us']);
    expect(runner.snapshot().items.map((entry) => entry.messageId)).toEqual(['b1']);
    runner.dispose();
  });

  it('skips notes that already have a transcript and never queues one twice', async () => {
    const w = world();
    w.chats = [chatEntry('a@c.us', NOW - HOUR)];
    w.messages = { 'a@c.us': [ref('a@c.us', 'a1', NOW - HOUR), ref('a@c.us', 'a2', NOW - 2 * HOUR)] };
    const { runner, transcribed } = setup(w);
    transcribed.add('a@c.us:a1');
    await runner.start();
    await flush();
    await runner.scanChats();
    await flush();
    expect(runner.snapshot().items.map((entry) => entry.messageId)).toEqual(['a2']);
    runner.dispose();
  });

  it('caps the burst per chat and keeps the most recent notes', async () => {
    const w = world();
    w.chats = [chatEntry('a@c.us', NOW - 60_000)];
    w.messages = {
      'a@c.us': Array.from({ length: AUTO_BACKLOG_LIMIT + 5 }, (_, index) =>
        ref('a@c.us', `m${String(index).padStart(2, '0')}`, NOW - (index + 1) * 60_000),
      ),
    };
    const { runner } = setup(w);
    await runner.start();
    await flush();
    const items = runner.snapshot().items;
    expect(items).toHaveLength(AUTO_BACKLOG_LIMIT);
    expect(items[0]?.messageId).toBe('m00');
    expect(items.length).toBeLessThanOrEqual(AUTO_QUEUE_MAX);
    runner.dispose();
  });

  it('does nothing while the switch is off or in manual mode', async () => {
    const w = world();
    w.chats = [chatEntry('a@c.us', NOW - HOUR)];
    w.messages = { 'a@c.us': [ref('a@c.us', 'a1', NOW - HOUR)] };
    const off = setup(w, { settings: { autoTranscribeAllChats: false } });
    await off.runner.start();
    await flush();
    const manual = setup(w, { settings: { autoTranscribe: 'manual' } });
    await manual.runner.start();
    await flush();
    expect(w.scanned).toEqual([]);
    expect(off.runner.snapshot().items).toEqual([]);
    expect(manual.runner.snapshot().items).toEqual([]);
    off.runner.dispose();
    manual.runner.dispose();
  });

  it('does not scan when the adapter cannot list chats (DOM fallback)', async () => {
    const w = world();
    const { runner } = setup(w, { withScan: false });
    await runner.start();
    await flush();
    expect(runner.snapshot().items).toEqual([]);
    expect(runner.snapshot().scan).toBeNull();
    runner.dispose();
  });

  it('reports progress while scanning and clears it afterwards', async () => {
    const w = world();
    w.chats = Array.from({ length: 12 }, (_, index) => chatEntry(`c${index}@c.us`, NOW - (index + 1) * 60_000));
    w.messages = Object.fromEntries(w.chats.map((chat) => [chat.chatId, [ref(chat.chatId, `m-${chat.chatId}`, NOW - HOUR)]]));
    const { runner, writtenScans: seen } = setup(w);
    seen.length = 0;
    await runner.start();
    await flush();
    // What the popup reads: total chats, chats read so far, ending at all of them.
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((progress) => progress.total === 12)).toBe(true);
    expect(seen[0]?.done).toBe(0);
    expect(seen[seen.length - 1]?.done).toBe(12);
    expect(runner.snapshot().scan).toBeNull();
    expect(runner.snapshot().items).toHaveLength(12);
    runner.dispose();
  });

  it('resumes from the persisted queue and drops a stale scan marker', async () => {
    const w = world();
    const seed = {
      version: 1,
      running: null,
      items: [
        {
          key: 'old@c.us:o1',
          chatId: 'old@c.us',
          messageId: 'o1',
          chatTitle: null,
          senderName: null,
          sentAt: new Date(NOW - HOUR).toISOString(),
          durationMs: 1,
          outgoing: false,
          reason: 'backlog',
          queuedAt: new Date(NOW).toISOString(),
        },
      ],
      blocked: null,
      failed: [],
      scan: { total: 9, done: 4 },
      updatedAt: new Date(NOW).toISOString(),
    };
    const { runner } = setup(w, { seed });
    await runner.start();
    await flush();
    expect(runner.snapshot().items.map((entry) => entry.key)).toEqual(['old@c.us:o1']);
    expect(runner.snapshot().scan).toBeNull();
    runner.dispose();
  });

  it('puts a voice note that arrives in any chat in front of the backlog', async () => {
    const w = world();
    w.chats = [chatEntry('a@c.us', NOW - 5 * HOUR)];
    w.messages = { 'a@c.us': [ref('a@c.us', 'old', NOW - 5 * HOUR)] };
    let clock = NOW;
    const { runner } = setup(w);
    await runner.start();
    await flush();
    expect(runner.snapshot().items.map((entry) => entry.messageId)).toEqual(['old']);

    // A note arrives in another chat, sent just now.
    w.chats = [chatEntry('z@g.us', clock), chatEntry('a@c.us', NOW - 5 * HOUR)];
    w.messages['z@g.us'] = [ref('z@g.us', 'fresh', clock)];
    await runner.pollChats();
    await flush();
    const items = runner.snapshot().items;
    expect(items.map((entry) => entry.messageId)).toEqual(['fresh', 'old']);
    expect(items[0]?.reason).toBe('new');
    // The poll only read the chat that changed.
    expect(w.scanned).toEqual(['a@c.us', 'z@g.us']);
    runner.dispose();
  });

  it('rescans when the switch is turned on or the window changes', async () => {
    const w = world();
    w.chats = [chatEntry('a@c.us', NOW - 30 * HOUR)];
    w.messages = { 'a@c.us': [ref('a@c.us', 'a1', NOW - 30 * HOUR)] };
    const { runner, settings } = setup(w);
    await runner.start();
    await flush();
    expect(runner.snapshot().items).toEqual([]);

    (settings as { autoTranscribeWindowHours: number }).autoTranscribeWindowHours = 48;
    await runner.settingsChanged();
    await flush();
    expect(runner.snapshot().items.map((entry) => entry.messageId)).toEqual(['a1']);
    runner.dispose();
  });

  it('keeps cleared notes out of later scans', async () => {
    const w = world();
    w.chats = [chatEntry('a@c.us', NOW - HOUR)];
    w.messages = { 'a@c.us': [ref('a@c.us', 'a1', NOW - HOUR)] };
    const { runner, channel } = setup(w);
    await runner.start();
    await flush();
    expect(runner.snapshot().items).toHaveLength(1);
    await channel.clear();
    await flush();
    expect(runner.snapshot().items).toEqual([]);
    await runner.scanChats();
    await flush();
    expect(runner.snapshot().items).toEqual([]);
    runner.dispose();
  });
});
