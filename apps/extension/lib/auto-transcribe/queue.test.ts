import { describe, expect, it } from 'vitest';
import type { VoiceMessageRef } from '@whatsapp-transcribe/core';
import {
  AUTO_BACKLOG_LIMIT,
  AUTO_QUEUE_MAX,
  AUTO_QUEUE_VERSION,
  EMPTY_SNAPSHOT,
  beginNext,
  clearPending,
  finishRunning,
  isWithinWindow,
  mergeIntoQueue,
  orderQueue,
  parseControl,
  parseSnapshot,
  pendingCount,
  planBacklog,
  promoteToManual,
  queueKey,
  removePending,
  requeueEntry,
  resumeInterrupted,
  selectBacklog,
  setBlocked,
  setPaused,
  toEntry,
  type QueueEntry,
  type QueueSnapshot,
} from './queue';

const NOW = Date.parse('2026-12-09T20:00:00.000Z');
const HOUR = 3_600_000;

function ref(id: string, sentAt: string | null, overrides: Partial<VoiceMessageRef> = {}): VoiceMessageRef {
  return {
    chatId: 'chat-1',
    messageId: id,
    chatTitle: 'Equipe Produto',
    senderName: 'Maria',
    sentAt,
    durationMs: 12_000,
    outgoing: false,
    ...overrides,
  };
}

function entry(id: string, sentAt: string | null, reason: QueueEntry['reason'] = 'backlog', queuedAt = NOW): QueueEntry {
  return toEntry(ref(id, sentAt), reason, queuedAt);
}

function snapshot(items: readonly QueueEntry[]): QueueSnapshot {
  return { ...EMPTY_SNAPSHOT, items, updatedAt: new Date(NOW).toISOString() };
}

describe('queueKey', () => {
  it('is stable per conversation and message', () => {
    expect(queueKey({ chatId: 'chat-1', messageId: 'msg-2' })).toBe('chat-1:msg-2');
  });
});

describe('window edges', () => {
  it('includes a note exactly at the start of the window and excludes the one before', () => {
    expect(isWithinWindow(new Date(NOW - 24 * HOUR).toISOString(), NOW, 24)).toBe(true);
    expect(isWithinWindow(new Date(NOW - 24 * HOUR - 1).toISOString(), NOW, 24)).toBe(false);
  });

  it('keeps notes with no usable sentAt out of the backlog', () => {
    expect(isWithinWindow(null, NOW, 24)).toBe(false);
    expect(isWithinWindow('not a date', NOW, 24)).toBe(false);
  });

  it('tolerates a minute of clock skew but not a note from tomorrow', () => {
    expect(isWithinWindow(new Date(NOW + 30_000).toISOString(), NOW, 24)).toBe(true);
    expect(isWithinWindow(new Date(NOW + 5 * 60_000).toISOString(), NOW, 24)).toBe(false);
  });

  it('clamps the window to the supported range', () => {
    const twoHoursAgo = new Date(NOW - 2 * HOUR).toISOString();
    expect(isWithinWindow(twoHoursAgo, NOW, 0)).toBe(false);
    expect(isWithinWindow(twoHoursAgo, NOW, 3)).toBe(true);
    expect(isWithinWindow(twoHoursAgo, NOW, Number.NaN)).toBe(false);
  });
});

describe('planBacklog', () => {
  it('returns the in-window notes newest first and skips transcribed ones', () => {
    const refs = [
      ref('now', new Date(NOW - 10 * 60_000).toISOString()),
      ref('old', new Date(NOW - 2 * HOUR).toISOString()),
      ref('done', new Date(NOW - 3 * HOUR).toISOString()),
      ref('outside', new Date(NOW - 30 * HOUR).toISOString()),
    ];
    const plan = planBacklog(refs, {
      now: NOW,
      windowHours: 24,
      skip: (key) => key === queueKey(refs[2] as VoiceMessageRef),
    });
    expect(plan.map((item) => item.messageId)).toEqual(['now', 'old']);
    expect(plan.every((item) => item.reason === 'backlog')).toBe(true);
    expect(plan[0]?.queuedAt).toBe(new Date(NOW).toISOString());
    expect(plan[0]?.chatTitle).toBe('Equipe Produto');
  });

  it('deduplicates repeated refs from the walk', () => {
    const duplicated = [ref('a', new Date(NOW - HOUR).toISOString()), ref('a', new Date(NOW - HOUR).toISOString())];
    expect(planBacklog(duplicated, { now: NOW, windowHours: 24 })).toHaveLength(1);
  });

  it('caps the burst to the most recent notes and orders them newest first', () => {
    const refs = Array.from({ length: AUTO_BACKLOG_LIMIT + 5 }, (_unused, index) =>
      ref(`m${index}`, new Date(NOW - (AUTO_BACKLOG_LIMIT + 5 - index) * 60_000).toISOString()),
    );
    const plan = planBacklog(refs, { now: NOW, windowHours: 24 });
    expect(plan).toHaveLength(AUTO_BACKLOG_LIMIT);
    expect(plan[0]?.messageId).toBe(`m${AUTO_BACKLOG_LIMIT + 4}`);
    expect(plan.at(-1)?.messageId).toBe('m5');
  });

  it('honours an explicit limit and an empty result', () => {
    const refs = [ref('a', new Date(NOW - HOUR).toISOString()), ref('b', new Date(NOW - 2 * HOUR).toISOString())];
    expect(planBacklog(refs, { now: NOW, windowHours: 24, limit: 1 }).map((item) => item.messageId)).toEqual(['a']);
    expect(planBacklog(refs, { now: NOW, windowHours: 24, limit: 0 })).toEqual([]);
    expect(planBacklog([], { now: NOW, windowHours: 24 })).toEqual([]);
  });
});

describe('orderQueue', () => {
  it('puts manual first, then new (newest first), then the backlog (newest first)', () => {
    const ordered = orderQueue([
      entry('backlog-old', new Date(NOW - 5 * HOUR).toISOString()),
      entry('backlog-new', new Date(NOW - 1 * HOUR).toISOString()),
      entry('new-older', new Date(NOW - 20 * 60_000).toISOString(), 'new'),
      entry('new-newer', new Date(NOW - 60_000).toISOString(), 'new'),
      entry('manual', new Date(NOW - 3 * HOUR).toISOString(), 'manual'),
    ]);
    expect(ordered.map((item) => item.messageId)).toEqual([
      'manual',
      'new-newer',
      'new-older',
      'backlog-new',
      'backlog-old',
    ]);
  });

  it('keeps entries without sentAt last inside their group', () => {
    const ordered = orderQueue([entry('undated', null), entry('dated', new Date(NOW - HOUR).toISOString())]);
    expect(ordered.map((item) => item.messageId)).toEqual(['dated', 'undated']);
  });
});

describe('mergeIntoQueue', () => {
  it('deduplicates by message id, including the running entry', () => {
    const running = entry('running', new Date(NOW - HOUR).toISOString());
    const state: QueueSnapshot = { ...snapshot([entry('a', new Date(NOW - HOUR).toISOString())]), running };
    const { snapshot: next, added } = mergeIntoQueue(
      state,
      [running, entry('a', new Date(NOW - HOUR).toISOString()), entry('b', new Date(NOW - 2 * HOUR).toISOString())],
      NOW,
    );
    expect(added).toBe(1);
    expect(next.items.map((item) => item.messageId)).toEqual(['a', 'b']);
  });

  it('returns the same snapshot when nothing is new', () => {
    const state = snapshot([entry('a', new Date(NOW - HOUR).toISOString())]);
    const result = mergeIntoQueue(state, [entry('a', new Date(NOW - HOUR).toISOString())], NOW);
    expect(result.added).toBe(0);
    expect(result.snapshot).toBe(state);
  });

  it('places a priority note in front of the backlog', () => {
    const state = snapshot([entry('backlog', new Date(NOW - 5 * HOUR).toISOString())]);
    const { snapshot: next } = mergeIntoQueue(state, [entry('fresh', new Date(NOW).toISOString(), 'new')], NOW);
    expect(next.items.map((item) => item.messageId)).toEqual(['fresh', 'backlog']);
  });

  it('caps the queue and keeps the most urgent entries', () => {
    const backlog = Array.from({ length: AUTO_QUEUE_MAX }, (_unused, index) =>
      entry(`b${index}`, new Date(NOW - (AUTO_QUEUE_MAX - index) * 60_000).toISOString()),
    );
    const { snapshot: next } = mergeIntoQueue(snapshot(backlog), [entry('manual', null, 'manual')], NOW);
    expect(next.items).toHaveLength(AUTO_QUEUE_MAX);
    expect(next.items[0]?.messageId).toBe('manual');
    expect(next.items.at(-1)?.messageId).not.toBe(backlog.at(-1)?.messageId);
  });
});

describe('running the queue', () => {
  it('takes the head as running and leaves the rest pending', () => {
    const state = snapshot([entry('first', new Date(NOW - 2 * HOUR).toISOString()), entry('second', null)]);
    const { snapshot: next, entry: running } = beginNext(state, NOW);
    expect(running?.messageId).toBe('first');
    expect(next.running?.messageId).toBe('first');
    expect(next.items.map((item) => item.messageId)).toEqual(['second']);
    expect(pendingCount(next)).toBe(1);
  });

  it('does not start a second entry while one is running or the queue is blocked', () => {
    const busy = { ...snapshot([entry('second', null)]), running: entry('first', null) };
    expect(beginNext(busy, NOW).entry).toBeNull();
    expect(beginNext(setBlocked(snapshot([entry('a', null)]), 'model', NOW), NOW).entry).toBeNull();
    expect(beginNext(snapshot([]), NOW).entry).toBeNull();
  });

  it('finishes the running entry and moves on', () => {
    const state = { ...snapshot([entry('next', null)]), running: entry('first', null) };
    const done = finishRunning(state, NOW);
    expect(done.running).toBeNull();
    expect(beginNext(done, NOW).entry?.messageId).toBe('next');
  });

  it('puts an interrupted entry back in its priority band on reload', () => {
    const state = {
      ...snapshot([entry('a', null), entry('b', null, 'new')]),
      running: entry('running', null, 'manual'),
    };
    const resumed = resumeInterrupted(state, NOW);
    expect(resumed.running).toBeNull();
    expect(resumed.items.map((item) => item.messageId)).toEqual(['running', 'b', 'a']);
  });

  it('clears the pending entries but keeps what is running', () => {
    const state = { ...snapshot([entry('a', null), entry('b', null)]), running: entry('running', null) };
    const cleared = clearPending(state, NOW);
    expect(cleared.items).toEqual([]);
    expect(cleared.running?.messageId).toBe('running');
  });
});

describe('persistence', () => {
  it('round-trips through JSON', () => {
    const state: QueueSnapshot = {
      ...snapshot([entry('a', null), entry('b', new Date(NOW - HOUR).toISOString(), 'new')]),
      running: entry('running', null),
      blocked: 'model',
    };
    const restored = parseSnapshot(JSON.parse(JSON.stringify(state)));
    // `running` survives a read; it is only demoted to the queue by the page
    // that owns execution (see `resumeInterrupted`).
    expect(restored.running?.messageId).toBe('running');
    expect(restored.items.map((item) => item.messageId)).toEqual(['b', 'a']);
    expect(restored.blocked).toBe('model');
    expect(restored.version).toBe(AUTO_QUEUE_VERSION);
  });

  it('resumes an interrupted running entry at the front of the queue', () => {
    const stored = {
      version: 1,
      running: JSON.parse(JSON.stringify(entry('interrupted', null))),
      items: [JSON.parse(JSON.stringify(entry('pending', null)))],
    };
    const restored = parseSnapshot(stored);
    expect(restored.running?.messageId).toBe('interrupted');
    const resumed = resumeInterrupted(restored);
    expect(resumed.running).toBeNull();
    expect(resumed.items.map((item) => item.messageId)).toEqual(['interrupted', 'pending']);
  });

  it('drops corrupt entries and unknown fields instead of throwing', () => {
    const restored = parseSnapshot({
      version: 99,
      items: [
        { chatId: 'chat-1', messageId: 'ok', reason: 'weird' },
        { chatId: '', messageId: 'no-chat' },
        null,
        'garbage',
        { chatId: 'chat-1', messageId: 'ok' },
      ],
      blocked: 'engine',
      updatedAt: 42,
      extra: true,
    });
    expect(restored.items).toHaveLength(1);
    expect(restored.items[0]?.reason).toBe('backlog');
    expect(restored.items[0]?.key).toBe('chat-1:ok');
    expect(restored.blocked).toBeNull();
    expect(restored.version).toBe(AUTO_QUEUE_VERSION);
  });

  it('falls back to the empty snapshot for anything unusable', () => {
    expect(parseSnapshot(undefined)).toBe(EMPTY_SNAPSHOT);
    expect(parseSnapshot('nope')).toBe(EMPTY_SNAPSHOT);
    expect(parseSnapshot({ items: 'nope' }).items).toEqual([]);
  });
});

describe('controls', () => {
  it('parses pause/clear flags defensively', () => {
    expect(parseControl(undefined).paused).toBe(false);
    expect(parseControl({ paused: 'yes' }).paused).toBe(false);
    expect(parseControl({ paused: true, clearedAt: '2026-12-09T20:00:00.000Z' })).toEqual({
      paused: true,
      clearedAt: '2026-12-09T20:00:00.000Z',
      retryRequestedAt: null,
      updatedAt: new Date(0).toISOString(),
    });
    expect(parseControl({ paused: true, clearedAt: 42 }).clearedAt).toBeNull();
    expect(parseControl({ retryRequestedAt: '2026-12-09T20:00:00.000Z' }).retryRequestedAt).toBe(
      '2026-12-09T20:00:00.000Z',
    );
    expect(parseControl({ retryRequestedAt: 7 }).retryRequestedAt).toBeNull();
  });

  it('keeps paused when set to the same value', () => {
    const control = parseControl({ paused: true });
    expect(setPaused(control, true, NOW)).toBe(control);
    expect(setPaused(control, false, NOW).paused).toBe(false);
  });
});

describe('queue helpers for clicks, scope and retries', () => {
  it('orders several manual clicks with the latest click first', () => {
    const ordered = orderQueue([
      entry('first-click', new Date(NOW - HOUR).toISOString(), 'manual', NOW),
      entry('second-click', new Date(NOW - 5 * HOUR).toISOString(), 'manual', NOW + 1_000),
    ]);
    expect(ordered.map((item) => item.messageId)).toEqual(['second-click', 'first-click']);
  });

  it('promotes a queued backlog entry to manual', () => {
    const queued = snapshot([
      entry('a', new Date(NOW - 3 * HOUR).toISOString()),
      entry('b', new Date(NOW - HOUR).toISOString()),
    ]);
    const promoted = promoteToManual(queued, 'chat-1:b', NOW + 5);
    expect(promoted.items.map((item) => [item.messageId, item.reason])).toEqual([
      ['b', 'manual'],
      ['a', 'backlog'],
    ]);
    expect(promoteToManual(promoted, 'chat-1:b', NOW + 6)).toBe(promoted);
    expect(promoteToManual(queued, 'chat-1:missing', NOW)).toBe(queued);
  });

  it('takes the first eligible entry and leaves the others in place', () => {
    const queued = snapshot([
      toEntry(ref('other', new Date(NOW - 2 * HOUR).toISOString(), { chatId: 'chat-2' }), 'backlog', NOW),
      entry('mine', new Date(NOW - HOUR).toISOString()),
    ]);
    const { snapshot: next, entry: begun } = beginNext(queued, NOW, (item) => item.chatId === 'chat-1');
    expect(begun?.messageId).toBe('mine');
    expect(next.items.map((item) => item.messageId)).toEqual(['other']);
    expect(beginNext(queued, NOW, () => false).entry).toBeNull();
  });

  it('puts a retried entry back in its band without duplicating it', () => {
    const queued = snapshot([entry('b', new Date(NOW - HOUR).toISOString())]);
    const retried = entry('a', new Date(NOW - 2 * HOUR).toISOString());
    const next = requeueEntry(queued, retried, NOW);
    expect(next.items.map((item) => item.messageId)).toEqual(['b', 'a']);
    expect(requeueEntry(next, retried, NOW)).toBe(next);
  });

  it('removes only the pending entries it is told to', () => {
    const queued = snapshot([
      entry('a', new Date(NOW - 2 * HOUR).toISOString()),
      entry('click', new Date(NOW - HOUR).toISOString(), 'manual'),
    ]);
    const next = removePending(queued, (item) => item.reason !== 'manual', NOW);
    expect(next.items.map((item) => item.messageId)).toEqual(['click']);
    expect(removePending(next, () => false, NOW)).toBe(next);
  });

  it('reports how many window notes did not fit in a burst', () => {
    const refs = Array.from({ length: 5 }, (_, index) =>
      ref(`m${index}`, new Date(NOW - (5 - index) * 60_000).toISOString()),
    );
    const { entries, overflow } = selectBacklog(refs, { now: NOW, windowHours: 24, limit: 3 });
    expect(entries.map((item) => item.messageId)).toEqual(['m4', 'm3', 'm2']);
    expect(overflow).toBe(2);
    expect(selectBacklog(refs, { now: NOW, windowHours: 24, limit: 0 }).overflow).toBe(5);
  });
});
