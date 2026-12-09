/**
 * The queue is the part users notice: it must transcribe one note at a time,
 * newest first, never twice, survive a reload, and stop when there is no model.
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  ChatEnumerationResult,
  Settings,
  TranscriptRecord,
  VoiceMessageRef,
} from '@whatsapp-transcribe/core';
import { DEFAULT_SETTINGS } from '@whatsapp-transcribe/core';
import { createQueueChannel, type QueueChannel } from './channel';
import { AUTO_BACKLOG_LIMIT, AUTO_QUEUE_KEY, queueKey, toEntry, type QueueEntry } from './queue';
import { createQueueRunner, type QueueRunnerAdapter, type QueueRunnerOptions } from './runner';

const NOW = Date.parse('2026-12-09T20:00:00.000Z');
const HOUR = 3_600_000;

function ref(id: string, sentAt: number | null, overrides: Partial<VoiceMessageRef> = {}): VoiceMessageRef {
  return {
    chatId: 'chat-1',
    messageId: id,
    chatTitle: 'Equipe Produto',
    senderName: 'Marina Lopes',
    sentAt: sentAt === null ? null : new Date(sentAt).toISOString(),
    durationMs: 21_000,
    outgoing: false,
    ...overrides,
  };
}

function recordFor(message: VoiceMessageRef): TranscriptRecord {
  return {
    id: `t-${message.messageId}`,
    chatId: message.chatId,
    chatTitle: message.chatTitle,
    messageId: message.messageId,
    senderName: message.senderName,
    sentAt: message.sentAt,
    outgoing: message.outgoing,
    createdAt: new Date(NOW).toISOString(),
    text: `texto ${message.messageId}`,
    segments: [],
    language: 'pt',
    durationMs: 21_000,
    inferenceMs: 1_000,
    modelId: 'cohere-transcribe-2.0-nano',
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

interface Job {
  readonly message: VoiceMessageRef;
  readonly resolve: () => void;
  readonly fail: (error: unknown) => void;
}

interface Harness {
  readonly runner: ReturnType<typeof createQueueRunner>;
  readonly channel: QueueChannel;
  readonly jobs: Job[];
  readonly done: string[];
  readonly skipped: Array<{ key: string; error: unknown }>;
  readonly adapter: QueueRunnerAdapter & { audioError: Map<string, unknown>; enumerated: number };
  readonly settings: Settings;
  setSettings(next: Partial<Settings>): void;
}

function setup(options: {
  messages?: readonly VoiceMessageRef[];
  settings?: Partial<Settings>;
  transcribed?: readonly string[];
  modelAvailable?: QueueRunnerOptions['modelAvailable'];
  extra?: Partial<QueueRunnerOptions>;
  readError?: Readonly<Record<string, unknown>>;
  seed?: unknown;
} = {}): Harness {
  const area = new Map<string, unknown>();
  if (options.seed !== undefined) area.set(AUTO_QUEUE_KEY, options.seed);
  const listeners = new Set<(key: string) => void>();
  const channel = createQueueChannel({
    area: {
      get: async (key) => area.get(key),
      set: async (key, value) => {
        area.set(key, value);
        for (const listener of listeners) listener(key);
      },
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    now: () => NOW,
  });

  const jobs: Job[] = [];
  const done: string[] = [];
  const skipped: Array<{ key: string; error: unknown }> = [];
  const audioError = new Map<string, unknown>(Object.entries(options.readError ?? {}));
  const transcribed = new Set(options.transcribed ?? []);
  // Three hours by default here, so the fixtures below can span a couple of them.
  let settings: Settings = { ...DEFAULT_SETTINGS, autoTranscribeWindowHours: 3, ...options.settings };

  const adapter: QueueRunnerAdapter & { audioError: Map<string, unknown>; enumerated: number } = {
    audioError,
    enumerated: 0,
    async enumerateVoiceMessages(): Promise<ChatEnumerationResult> {
      adapter.enumerated += 1;
      return {
        chatId: 'chat-1',
        chatTitle: 'Equipe Produto',
        messages: (options.messages ?? []).filter((message) => {
          const open = options.extra?.currentChat?.() ?? null;
          return open === null || message.chatId === open;
        }),
        truncated: false,
        reachedStart: true,
      };
    },
    async readAudio(message) {
      const failure = audioError.get(message.messageId);
      if (failure !== undefined) throw failure;
      return new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/ogg' });
    },
  };

  const runner = createQueueRunner({
    adapter,
    channel,
    settings: () => settings,
    isTranscribed: (key) => transcribed.has(key),
    now: () => NOW,
    sleep: async () => undefined,
    retryMs: 5,
    ...(options.modelAvailable === undefined
      ? {}
      : { modelAvailable: options.modelAvailable }),
    transcribe: (message) =>
      new Promise<TranscriptRecord>((resolve, reject) => {
        jobs.push({
          message,
          resolve: () => {
            done.push(message.messageId);
            transcribed.add(queueKey(message));
            resolve(recordFor(message));
          },
          fail: reject,
        });
      }),
    onSkipped: (entry: QueueEntry, error: unknown) => skipped.push({ key: entry.key, error }),
    ...options.extra,
  });

  return {
    runner,
    channel,
    jobs,
    done,
    skipped,
    adapter,
    get settings() {
      return settings;
    },
    setSettings(next) {
      settings = { ...settings, ...next };
    },
  };
}

describe('queue runner', () => {
  it('transcribes the chat window one note at a time, newest first', async () => {
    const messages = [ref('c', NOW - 10 * 60_000), ref('b', NOW - HOUR), ref('a', NOW - 2 * HOUR)];
    const harness = setup({ messages });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();

    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['c']);
    harness.jobs[0]?.resolve();
    await flush();
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['c', 'b']);
    harness.jobs[1]?.resolve();
    await flush();
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['c', 'b', 'a']);
    harness.jobs[2]?.resolve();
    await flush();

    expect(harness.done).toEqual(['c', 'b', 'a']);
    expect(harness.runner.snapshot().running).toBeNull();
    expect(harness.runner.snapshot().items).toEqual([]);
    harness.runner.dispose();
  });

  it('leaves out what is outside the window and what already has a transcript', async () => {
    const messages = [
      ref('fresh', NOW - 20 * 60_000),
      ref('known', NOW - 30 * 60_000),
      ref('old', NOW - 30 * HOUR),
      ref('undated', null),
    ];
    const harness = setup({ messages, transcribed: ['chat-1:known'] });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();

    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['fresh']);
    harness.runner.dispose();
  });

  it('does not enqueue anything at all in manual mode', async () => {
    const messages = [ref('a', NOW - 60_000)];
    const harness = setup({ messages, settings: { autoTranscribe: 'manual' } });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await harness.runner.offerVisible(messages);
    await flush();

    expect(harness.adapter.enumerated).toBe(0);
    expect(harness.jobs).toHaveLength(0);
    harness.runner.dispose();
  });

  it('gives a note that just arrived priority over the backlog', async () => {
    const backlog = [ref('a', NOW - 2 * HOUR), ref('b', NOW - HOUR)];
    const harness = setup({ messages: backlog });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();

    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['b']);
    const arrived = ref('new', NOW - 5_000);
    await harness.runner.offerVisible([arrived, ref('b', NOW - HOUR)]);
    await flush();

    expect(harness.runner.snapshot().items.map((entry) => entry.messageId)).toEqual(['new', 'a']);
    harness.jobs[0]?.resolve();
    await flush();
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['b', 'new']);
    harness.runner.dispose();
  });

  it('never queues the same note twice', async () => {
    const messages = [ref('a', NOW - HOUR)];
    const harness = setup({ messages });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await harness.runner.queueChat('chat-1');
    await harness.runner.offerVisible(messages);
    await flush();

    expect(harness.jobs).toHaveLength(1);
    harness.runner.dispose();
  });

  it('waits while paused and resumes from the persisted control', async () => {
    const messages = [ref('a', NOW - HOUR)];
    const harness = setup({ messages });
    await harness.channel.setPaused(true);
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();

    expect(harness.jobs).toHaveLength(0);
    expect(harness.runner.snapshot().items.map((entry) => entry.messageId)).toEqual(['a']);

    await harness.channel.setPaused(false);
    await flush();
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['a']);
    harness.runner.dispose();
  });

  it('lets an explicit request through a pause', async () => {
    const harness = setup();
    await harness.channel.setPaused(true);
    await harness.runner.start();
    await harness.runner.requestManual(ref('a', NOW - 60_000));
    await flush();

    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['a']);
    harness.runner.dispose();
  });

  it('drops the pending entries when the user clears the queue', async () => {
    const messages = [ref('a', NOW - 2 * HOUR), ref('b', NOW - HOUR)];
    const harness = setup({ messages });
    await harness.channel.setPaused(true);
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();
    expect(harness.runner.snapshot().items).toHaveLength(2);

    await harness.channel.clear();
    await flush();
    expect(harness.runner.snapshot().items).toEqual([]);
    harness.runner.dispose();
  });

  it('resumes the note a reload interrupted instead of losing it', async () => {
    const harness = setup({
      seed: {
        version: 1,
        running: JSON.parse(JSON.stringify(toEntry(ref('interrupted', NOW - HOUR), 'backlog', NOW))),
        items: [],
        blocked: null,
        updatedAt: new Date(NOW).toISOString(),
      },
    });
    await harness.runner.start();
    await flush();

    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['interrupted']);
    expect(harness.runner.snapshot().running?.messageId).toBe('interrupted');
    harness.runner.dispose();
  });

  it('blocks with a clear reason when no model is installed, then recovers', async () => {
    let hasModel = false;
    const messages = [ref('a', NOW - HOUR)];
    const harness = setup({ messages, modelAvailable: () => hasModel });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();

    expect(harness.runner.snapshot().blocked).toBe('model');
    expect(harness.jobs).toHaveLength(0);
    expect(harness.runner.snapshot().items.map((entry) => entry.messageId)).toEqual(['a']);

    hasModel = true;
    await harness.runner.offerVisible([ref('b', NOW - 60_000)]);
    await flush();
    expect(harness.runner.snapshot().blocked).toBeNull();
    // The note that just arrived has priority; the queued one waits its turn.
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['b']);
    expect(harness.runner.snapshot().items.map((entry) => entry.messageId)).toEqual(['a']);
    harness.runner.dispose();
  });

  it('skips a note whose audio is gone and keeps going', async () => {
    const messages = [ref('gone', NOW - HOUR), ref('ok', NOW - 2 * HOUR)];
    const harness = setup({
      messages,
      readError: { gone: Object.assign(new Error('sem áudio'), { code: 'unsupported_audio' }) },
    });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();

    expect(harness.done).toEqual([]);
    expect(harness.skipped.map((entry) => entry.key)).toEqual(['chat-1:gone']);
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['ok']);
    harness.runner.dispose();
  });

  it('stops on a missing model reported by the first job', async () => {
    const messages = [ref('a', NOW - 2 * HOUR), ref('b', NOW - HOUR)];
    const harness = setup({ messages, extra: { retryMs: 60_000 } });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();

    harness.jobs[0]?.fail(Object.assign(new Error('instale um modelo'), { code: 'model_not_installed' }));
    await flush();

    expect(harness.runner.snapshot().blocked).toBe('model');
    // The note that hit the missing model is kept, not marked as failed.
    expect(harness.runner.snapshot().items.map((entry) => entry.messageId)).toEqual(['b', 'a']);
    expect(harness.skipped).toEqual([]);
    expect(harness.jobs).toHaveLength(1);
    harness.runner.dispose();
  });

  it('stops working once disposed', async () => {
    const messages = [ref('a', NOW - HOUR)];
    const harness = setup({ messages });
    await harness.runner.start();
    harness.runner.dispose();
    await harness.runner.queueChat('chat-1');
    await flush();
    expect(harness.jobs).toHaveLength(0);
  });

  it('reports the running entry for the inline indicator', async () => {
    const running = vi.fn();
    const messages = [ref('a', NOW - HOUR)];
    const harness = setup({ messages });
    const runner = createQueueRunner({
      adapter: harness.adapter,
      channel: harness.channel,
      settings: () => harness.settings,
      isTranscribed: () => false,
      now: () => NOW,
      sleep: async () => undefined,
      onRunning: running,
      transcribe: async (message) => recordFor(message),
    });
    await runner.start();
    await runner.queueChat('chat-1');
    await flush();

    expect(running.mock.calls.map((call) => (call[0] as QueueEntry | null)?.messageId ?? null)).toEqual([
      'a',
      null,
    ]);
    runner.dispose();
  });

  it('moves a note that is already queued to the front when the user clicks it', async () => {
    const messages = [ref('a', NOW - 3 * HOUR), ref('b', NOW - 2 * HOUR), ref('c', NOW - HOUR)];
    const harness = setup({ messages });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['c']);

    // The oldest note, last in line, jumps to the front when clicked.
    await harness.runner.requestManual(messages[0] as VoiceMessageRef);
    expect(harness.runner.snapshot().items.map((entry) => entry.messageId)).toEqual(['a', 'b']);
    harness.jobs[0]?.resolve();
    await flush();
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['c', 'a']);
    harness.runner.dispose();
  });

  it('retries a note the user clicks after it failed before', async () => {
    const messages = [ref('a', NOW - HOUR)];
    const harness = setup({ messages, readError: { a: Object.assign(new Error('x'), { code: 'unsupported_audio' }) } });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();
    expect(harness.skipped).toHaveLength(1);

    harness.adapter.audioError.clear();
    await harness.runner.requestManual(messages[0] as VoiceMessageRef);
    await flush();
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['a']);
    harness.runner.dispose();
  });

  it('treats a note seen after the chat was opened as new, an older one as backlog', async () => {
    const harness = setup({ messages: [ref('old', NOW - 2 * HOUR)], settings: { autoTranscribeWindowHours: 3 } });
    await harness.channel.setPaused(true);
    await harness.runner.start();
    await harness.runner.chatChanged('chat-1');
    await harness.runner.offerVisible([ref('scrolled', NOW - HOUR), ref('live', NOW + 5_000)]);
    await flush();
    const items = harness.runner.snapshot().items;
    expect(items.map((entry) => [entry.messageId, entry.reason])).toEqual([
      ['live', 'new'],
      ['scrolled', 'backlog'],
      ['old', 'backlog'],
    ]);
    harness.runner.dispose();
  });

  it('works only on the open chat unless all conversations is on', async () => {
    let open: string | null = 'chat-1';
    const messages = [ref('a', NOW - HOUR)];
    const harness = setup({ messages, settings: { autoTranscribeAllChats: false }, extra: { currentChat: () => open } });
    await harness.channel.setPaused(true);
    await harness.runner.start();
    await harness.runner.chatChanged('chat-1');
    expect(harness.runner.snapshot().items).toHaveLength(1);

    open = 'chat-2';
    await harness.runner.chatChanged('chat-2');
    // The note of the other conversation is not processed from here.
    expect(harness.runner.snapshot().items).toEqual([]);
    harness.runner.dispose();

    const all = setup({ messages, settings: { autoTranscribeAllChats: true }, extra: { currentChat: () => open } });
    await all.channel.setPaused(true);
    await all.runner.start();
    open = 'chat-1';
    await all.runner.chatChanged('chat-1');
    open = 'chat-2';
    await all.runner.chatChanged('chat-2');
    expect(all.runner.snapshot().items.map((entry) => entry.chatId)).toEqual(['chat-1']);
    all.runner.dispose();
  });

  it('drops the automatic entries when the user switches to manual, keeping clicks', async () => {
    const messages = [ref('a', NOW - 2 * HOUR), ref('b', NOW - HOUR)];
    const harness = setup({ messages });
    await harness.channel.setPaused(true);
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await harness.runner.requestManual(ref('click', NOW - 30 * 60_000));
    harness.setSettings({ autoTranscribe: 'manual' });
    await harness.runner.settingsChanged();
    await flush();
    // The click ran (a pause does not stop it); the automatic ones are gone.
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['click']);
    expect(harness.runner.snapshot().items).toEqual([]);
    harness.runner.dispose();
  });

  it('does not queue anything before the stored transcripts are loaded', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const messages = [ref('known', NOW - HOUR), ref('fresh', NOW - 30 * 60_000)];
    const harness = setup({ messages, transcribed: ['chat-1:known'], extra: { ready: () => gate } });
    await harness.runner.start();
    const scanning = harness.runner.queueChat('chat-1');
    await flush();
    expect(harness.adapter.enumerated).toBe(0);
    release();
    await scanning;
    await flush();
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['fresh']);
    harness.runner.dispose();
  });

  it('waits quietly while the extension is unreachable, without blocking on a model', async () => {
    let state: 'offline' | 'ready' = 'offline';
    const messages = [ref('a', NOW - HOUR)];
    const harness = setup({ messages, modelAvailable: () => state });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();
    expect(harness.runner.snapshot().blocked).toBeNull();
    expect(harness.jobs).toHaveLength(0);

    state = 'ready';
    harness.runner.resume();
    await flush();
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['a']);
    harness.runner.dispose();
  });

  it('retries by itself once a model shows up', async () => {
    let state: 'missing' | 'ready' = 'missing';
    const harness = setup({ messages: [ref('a', NOW - HOUR)], modelAvailable: () => state });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();
    expect(harness.runner.snapshot().blocked).toBe('model');

    state = 'ready';
    await new Promise((resolve) => setTimeout(resolve, 30));
    await flush();
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['a']);
    expect(harness.runner.snapshot().blocked).toBeNull();
    harness.runner.dispose();
  });

  it('puts a note back and tries again when the connection dropped mid-job', async () => {
    const harness = setup({ messages: [ref('a', NOW - HOUR)] });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await flush();

    harness.jobs[0]?.fail(Object.assign(new Error('desconectou'), { code: 'cancelled' }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await flush();
    expect(harness.skipped).toEqual([]);
    expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['a', 'a']);
    harness.runner.dispose();
  });

  it('gives up on a note that keeps failing for a transient reason', async () => {
    const harness = setup({ messages: [ref('a', NOW - HOUR)] });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      await flush();
      harness.jobs[attempt]?.fail(Object.assign(new Error('x'), { code: 'timeout' }));
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    await flush();
    expect(harness.jobs).toHaveLength(3);
    expect(harness.skipped.map((entry) => entry.key)).toEqual(['chat-1:a']);
    harness.runner.dispose();
  });

  it('retries a note whose job never settles instead of freezing the queue', async () => {
    const harness = setup({ messages: [ref('a', NOW - HOUR)], extra: { jobTimeoutMs: 20 } });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await new Promise((resolve) => setTimeout(resolve, 80));
    await flush();
    // The first job was never resolved; the queue moved on and tried again.
    expect(harness.jobs.length).toBeGreaterThan(1);
    expect(harness.runner.snapshot().running).toBeNull();
    harness.runner.dispose();
  });

  it('does not bring back a note the user cleared', async () => {
    const messages = [ref('a', NOW - 2 * HOUR), ref('b', NOW - HOUR)];
    const harness = setup({ messages });
    await harness.channel.setPaused(true);
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    await harness.channel.clear();
    await flush();
    await harness.runner.queueChat('chat-1');
    expect(harness.runner.snapshot().items).toEqual([]);
    harness.runner.dispose();
  });

  it('scans the chat again when the window held more than one burst', async () => {
    const many = Array.from({ length: AUTO_BACKLOG_LIMIT + 3 }, (_, index) =>
      ref(`m${String(index).padStart(2, '0')}`, NOW - (AUTO_BACKLOG_LIMIT + 3 - index) * 60_000),
    );
    const finished = new Set<string>();
    const harness = setup({
      messages: many,
      extra: {
        currentChat: () => 'chat-1',
        isTranscribed: (key) => finished.has(key),
        transcribe: async (message) => {
          finished.add(queueKey(message));
          return recordFor(message);
        },
      },
    });
    await harness.runner.start();
    await harness.runner.queueChat('chat-1');
    for (let i = 0; i < 30 && finished.size < many.length; i += 1) await flush();
    expect(finished.size).toBe(many.length);
    harness.runner.dispose();
  });
  describe('failures are visible and never marked as done', () => {
    const gone = (): Error => Object.assign(new Error('Não foi possível ler o áudio'), { code: 'unsupported_audio' });

    it('keeps a failed automatic note with its reason instead of dropping it silently', async () => {
      const harness = setup({ messages: [ref('a', NOW - HOUR)], readError: { a: gone() } });
      await harness.runner.start();
      await harness.runner.queueChat('chat-1');
      await flush();

      const snapshot = harness.runner.snapshot();
      expect(snapshot.items).toEqual([]);
      expect(snapshot.failed).toHaveLength(1);
      expect(snapshot.failed[0]).toMatchObject({
        key: 'chat-1:a',
        message: 'Não foi possível ler o áudio',
        code: 'unsupported_audio',
        failures: 1,
      });
      expect(snapshot.failed[0]?.retryAt).not.toBeNull();
      expect(harness.done).toEqual([]);

      // The failure is persisted for the popup, which reads it from storage.
      const stored = await harness.channel.readSnapshot();
      expect(stored.failed.map((entry) => entry.key)).toEqual(['chat-1:a']);
      harness.runner.dispose();
    });

    it('does not requeue a failed note on every scan, only when its retry time comes', async () => {
      let clock = NOW;
      const harness = setup({
        messages: [ref('a', NOW - HOUR)],
        readError: { a: gone() },
        extra: { now: () => clock },
      });
      await harness.runner.start();
      await harness.runner.queueChat('chat-1');
      await flush();
      expect(harness.adapter.audioError.size).toBe(1);

      await harness.runner.queueChat('chat-1');
      await flush();
      expect(harness.runner.snapshot().items).toEqual([]);
      expect(harness.runner.snapshot().failed).toHaveLength(1);

      // The audio is back and the wait is over: the note is retried and finishes.
      harness.adapter.audioError.clear();
      clock += 3 * 60_000;
      harness.runner.resume();
      await flush();
      expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['a']);
      harness.jobs[0]?.resolve();
      await flush();
      expect(harness.done).toEqual(['a']);
      expect(harness.runner.snapshot().failed).toEqual([]);
      harness.runner.dispose();
    });

    it('gives up after repeated failures but still lists the note as failed', async () => {
      let clock = NOW;
      const harness = setup({
        messages: [ref('a', NOW - HOUR)],
        readError: { a: gone() },
        extra: { now: () => clock },
      });
      await harness.runner.start();
      await harness.runner.queueChat('chat-1');
      await flush();
      for (let round = 0; round < 3; round += 1) {
        clock += 11 * 60_000;
        harness.runner.resume();
        await flush();
      }

      const entry = harness.runner.snapshot().failed[0];
      expect(entry?.failures).toBe(3);
      expect(entry?.retryAt).toBeNull();
      expect(harness.done).toEqual([]);

      clock += 60 * 60_000;
      harness.runner.resume();
      await flush();
      expect(harness.runner.snapshot().failed[0]?.failures).toBe(3);
      harness.runner.dispose();
    });

    it('retries every failed note right away when the user presses "Tentar de novo"', async () => {
      const harness = setup({ messages: [ref('a', NOW - HOUR)], readError: { a: gone() } });
      await harness.runner.start();
      await harness.runner.queueChat('chat-1');
      await flush();
      expect(harness.runner.snapshot().failed).toHaveLength(1);
      expect(harness.jobs).toEqual([]);

      // Still inside the wait, but the user does not want to wait.
      harness.adapter.audioError.clear();
      await harness.channel.retryFailed();
      await flush();
      expect(harness.jobs.map((job) => job.message.messageId)).toEqual(['a']);
      harness.jobs[0]?.resolve();
      await flush();
      expect(harness.done).toEqual(['a']);
      expect(harness.runner.snapshot().failed).toEqual([]);
      harness.runner.dispose();
    });

    it('clears the failure when the user asks for the note again', async () => {
      const harness = setup({ messages: [ref('a', NOW - HOUR)], readError: { a: gone() } });
      await harness.runner.start();
      await harness.runner.queueChat('chat-1');
      await flush();
      expect(harness.runner.snapshot().failed).toHaveLength(1);

      harness.adapter.audioError.clear();
      await harness.runner.requestManual(ref('a', NOW - HOUR));
      await flush();
      expect(harness.runner.snapshot().failed).toEqual([]);
      harness.runner.dispose();
    });
  });
});