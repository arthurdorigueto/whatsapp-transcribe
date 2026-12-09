import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type DumpStatus } from '@whatsapp-transcribe/core';
import {
  Store,
  createInitialState,
  isDownloading,
  isEngineLoading,
  withDownload,
  withDump,
  withInstalled,
  withError,
  withoutDownload,
  withoutError,
} from './state';

function dump(id: string, state: DumpStatus['state'] = 'running'): DumpStatus {
  return {
    dumpId: id,
    chatId: 'chat-1',
    chatTitle: 'Conversa',
    state,
    voiceMessagesFound: 3,
    processed: 1,
    transcribed: 1,
    failed: 0,
    startedAt: '2026-12-08T10:00:00.000Z',
    finishedAt: null,
  };
}

describe('downloads', () => {
  it('tracks progress and removes it immutably', () => {
    const initial = createInitialState();
    const running = withDownload(initial, { modelId: 'm1', receivedBytes: 10, totalBytes: 100 });
    expect(isDownloading(running, 'm1')).toBe(true);
    expect(initial.downloads).toEqual({});
    expect(running.downloads.m1).toEqual({ receivedBytes: 10, totalBytes: 100 });

    const cancelled = withoutDownload(running, 'm1');
    expect(isDownloading(cancelled, 'm1')).toBe(false);
    expect(withoutDownload(cancelled, 'm1')).toBe(cancelled);
  });
});

describe('dumps', () => {
  it('inserts new dumps first and updates in place', () => {
    const initial = createInitialState();
    const first = withDump(initial, dump('a'));
    const second = withDump(first, dump('b'));
    expect(second.dumps.map((entry) => entry.dumpId)).toEqual(['b', 'a']);

    const finished = withDump(second, { ...dump('a'), state: 'completed', processed: 3 });
    expect(finished.dumps.map((entry) => entry.state)).toEqual(['running', 'completed']);
    expect(finished.dumps[1]?.processed).toBe(3);
  });
});

describe('inline errors', () => {
  it('keeps one error per scope and clears it', () => {
    let state = createInitialState();
    state = withError(state, 'model:a', { text: 'falhou' });
    state = withError(state, 'model:a', { text: 'falhou de novo' });
    state = withError(state, 'catalog', { text: 'sem rede' });
    expect(Object.keys(state.errors)).toEqual(['model:a', 'catalog']);
    expect(state.errors['model:a']?.text).toBe('falhou de novo');
    state = withoutError(state, 'model:a');
    expect(Object.keys(state.errors)).toEqual(['catalog']);
    expect(withoutError(state, 'nope')).toBe(state);
  });
});

describe('engine helpers', () => {
  it('detects a loading engine from either status or the busy model', () => {
    const initial = createInitialState();
    expect(isEngineLoading(initial)).toBe(false);
    expect(isEngineLoading({ ...initial, engineBusyModelId: 'm1' })).toBe(true);
    expect(
      isEngineLoading({
        ...initial,
        engine: { state: 'loading-model', backend: null, threads: 1, simd: true, modelId: 'm1' },
      }),
    ).toBe(true);
  });
});

describe('Store', () => {
  it('notifies subscribers with the merged state', () => {
    const store = new Store(createInitialState());
    const seen: boolean[] = [];
    const unsubscribe = store.subscribe((state) => seen.push(state.catalogBusy));
    store.set({ catalogBusy: true });
    store.set({ connection: 'ready' });
    unsubscribe();
    store.set({ catalogBusy: false });
    expect(seen).toEqual([true, true]);
    expect(store.get().connection).toBe('ready');
  });
});

describe('installed models', () => {
  it('replaces the list', () => {
    const initial = createInitialState(DEFAULT_SETTINGS);
    expect(withInstalled(initial, []).installed).toEqual([]);
  });
});
