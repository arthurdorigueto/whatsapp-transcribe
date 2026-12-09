import { describe, expect, it } from 'vitest';
import { createQueueChannel, type QueueStorageArea } from './channel';
import {
  AUTO_CONTROL_KEY,
  AUTO_QUEUE_KEY,
  EMPTY_SNAPSHOT,
  toEntry,
  type QueueSnapshot,
} from './queue';

const NOW = Date.parse('2026-12-09T20:00:00.000Z');

interface MemoryArea extends QueueStorageArea {
  readonly data: Map<string, unknown>;
  readonly listeners: Set<(key: string) => void>;
  notify(key: string): void;
}

function memoryArea(): MemoryArea {
  const data = new Map<string, unknown>();
  const listeners = new Set<(key: string) => void>();
  return {
    data,
    listeners,
    async get(key: string): Promise<unknown> {
      return data.get(key);
    },
    async set(key: string, value: unknown): Promise<void> {
      data.set(key, value);
    },
    notify(key: string): void {
      for (const listener of listeners) listener(key);
    },
  };
}

function state(): QueueSnapshot {
  return {
    ...EMPTY_SNAPSHOT,
    items: [toEntry({ chatId: 'chat-1', messageId: 'msg-1', chatTitle: null, senderName: null, sentAt: null, durationMs: null, outgoing: false }, 'backlog', NOW)],
    updatedAt: new Date(NOW).toISOString(),
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('queue channel', () => {
  it('reads empty defaults when nothing was stored', async () => {
    const channel = createQueueChannel({ area: memoryArea(), now: () => NOW });
    expect(await channel.readSnapshot()).toEqual(EMPTY_SNAPSHOT);
    expect((await channel.readControl()).paused).toBe(false);
  });

  it('persists the snapshot and reads it back', async () => {
    const area = memoryArea();
    const channel = createQueueChannel({ area, now: () => NOW });
    await channel.writeSnapshot(state());
    expect(area.data.has(AUTO_QUEUE_KEY)).toBe(true);
    expect((await channel.readSnapshot()).items).toHaveLength(1);
  });

  it('writes pause and clear requests into the control key only', async () => {
    const area = memoryArea();
    const channel = createQueueChannel({ area, now: () => NOW });

    const paused = await channel.setPaused(true);
    expect(paused.paused).toBe(true);
    expect(area.data.has(AUTO_CONTROL_KEY)).toBe(true);
    expect(area.data.has(AUTO_QUEUE_KEY)).toBe(false);
    expect((await channel.readControl()).paused).toBe(true);

    const cleared = await channel.clear();
    expect(cleared.clearedAt).toBe(new Date(NOW).toISOString());
    expect((await channel.readControl()).paused).toBe(true);
  });

  it('notifies subscribers about external changes', async () => {
    const area = memoryArea();
    const channel = createQueueChannel({
      area,
      now: () => NOW,
      subscribe: (listener) => {
        area.listeners.add(listener);
        return () => area.listeners.delete(listener);
      },
    });

    const seen: string[] = [];
    const unsubscribe = channel.subscribe((change) => {
      if (change.control) seen.push(`control:${change.control.paused ? 'paused' : 'running'}`);
      if (change.snapshot) seen.push(`queue:${change.snapshot.items.length}`);
    });

    area.data.set(AUTO_CONTROL_KEY, { paused: true, clearedAt: null, updatedAt: new Date(NOW).toISOString() });
    area.notify(AUTO_CONTROL_KEY);
    await flush();

    area.data.set(AUTO_QUEUE_KEY, state());
    area.notify(AUTO_QUEUE_KEY);
    await flush();

    area.notify('unrelated-key');
    await flush();

    expect(seen).toEqual(['control:paused', 'queue:1']);

    unsubscribe();
    area.notify(AUTO_CONTROL_KEY);
    await flush();
    expect(seen).toHaveLength(2);
  });

  it('survives a storage area that throws', async () => {
    const channel = createQueueChannel({
      area: {
        get: async () => {
          throw new Error('storage unavailable');
        },
        set: async () => {
          throw new Error('storage unavailable');
        },
      },
      now: () => NOW,
    });
    expect(await channel.readSnapshot()).toEqual(EMPTY_SNAPSHOT);
    expect((await channel.readControl()).paused).toBe(false);
  });
});