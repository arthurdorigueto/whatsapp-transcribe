// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DumpStatus, TranscriptRecord } from '@whatsapp-transcribe/core';
import { createInitialState } from '../state';
import type { UiActions } from '../ui-actions';
import { createTranscriptsView } from './transcripts';

function record(id: string, chatId: string, text: string): TranscriptRecord {
  return {
    id,
    chatId,
    chatTitle: chatId === 'chat-1' ? 'Equipe Produto' : 'Família',
    messageId: `msg-${id}`,
    senderName: 'Marina',
    sentAt: '2026-12-08T10:00:00.000Z',
    outgoing: false,
    createdAt: '2026-12-08T10:00:05.000Z',
    text,
    segments: [{ text, startMs: 0, endMs: 3_000 }],
    language: 'pt',
    durationMs: 3_000,
    inferenceMs: 500,
    modelId: 'cohere-transcribe-2.0-nano',
  };
}

function actions(): UiActions {
  return {
    setTab: vi.fn(),
    reportError: vi.fn(),
    clearError: vi.fn(),
    startDownload: vi.fn(),
    cancelDownload: vi.fn(),
    cancelLoad: vi.fn(),
    removeModel: vi.fn(),
    useModel: vi.fn(),
    refreshCatalog: vi.fn(),
    updateSettings: vi.fn(),
    copyTranscript: vi.fn(async () => true),
    copyTranscripts: vi.fn(async () => true),
    downloadTranscripts: vi.fn(),
    clearTranscripts: vi.fn(),
    startDump: vi.fn(),
    cancelDump: vi.fn(),
  };
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find((entry) => entry.textContent === text);
  if (found === undefined) throw new Error(`button "${text}" not found`);
  return found as HTMLButtonElement;
}

const dump: DumpStatus = {
  dumpId: 'dump-1',
  chatId: 'chat-2',
  chatTitle: 'Família',
  state: 'completed',
  voiceMessagesFound: 4,
  processed: 4,
  transcribed: 4,
  failed: 0,
  startedAt: '2026-12-08T09:00:00.000Z',
  finishedAt: '2026-12-08T09:05:00.000Z',
};

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('copy all from the transcripts view', () => {
  it('copies a single conversation from the group actions', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createTranscriptsView(ctx);
    view.update({
      ...createInitialState(),
      connection: 'ready',
      transcripts: [record('1', 'chat-1', 'Bom dia.'), record('2', 'chat-2', 'Almoço no domingo.')],
    });
    document.body.append(view.el);

    const group = [...view.el.querySelectorAll('.chat-group')].find((entry) =>
      entry.textContent?.includes('Equipe Produto'),
    );
    expect(group).toBeDefined();
    if (group === undefined) return;
    buttonByText(group, 'Copiar tudo').click();
    expect(ctx.actions.copyTranscripts).toHaveBeenCalledWith({ chatId: 'chat-1' });
  });

  it('copies every conversation from the toolbar and disables it when empty', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createTranscriptsView(ctx);
    view.update({ ...createInitialState(), connection: 'ready', transcripts: [record('1', 'chat-1', 'Oi.')] });
    document.body.append(view.el);

    const toolbar = view.el.querySelector('.transcript-actions');
    expect(toolbar).not.toBeNull();
    if (toolbar === null) return;
    buttonByText(toolbar, 'Copiar tudo').click();
    expect(ctx.actions.copyTranscripts).toHaveBeenCalledWith();

    view.update({ ...createInitialState(), connection: 'ready', transcripts: [] });
    expect(buttonByText(toolbar, 'Copiar tudo').disabled).toBe(true);
  });

  it('places the dump card after the transcript list, collapsed', () => {
    const ctx = { actions: actions(), overlay: document.body };
    for (const transcripts of [[record('1', 'chat-2', 'Almoço no domingo.')], []]) {
      const view = createTranscriptsView(ctx);
      view.update({ ...createInitialState(), connection: 'ready', transcripts });
      const children = [...view.el.children];
      const list = children.findIndex((child) => child.classList.contains('chat-groups'));
      const card = children.findIndex((child) => child.classList.contains('card--dump'));
      expect(list).toBeGreaterThanOrEqual(0);
      expect(card).toBe(children.length - 1);
      expect(card).toBeGreaterThan(list);
      expect((children[card] as HTMLDetailsElement).open).toBe(false);
    }
  });

  describe('group open state', () => {
    const three = [
      record('1', 'chat-1', 'Reunião de planejamento.'),
      record('2', 'chat-2', 'Almoço no domingo.'),
    ];
    const groups = (el: HTMLElement): HTMLDetailsElement[] => [...el.querySelectorAll<HTMLDetailsElement>('.chat-group')];
    const toggle = (details: HTMLDetailsElement, open: boolean): void => {
      details.open = open;
      details.dispatchEvent(new Event('toggle'));
    };
    const mount = (transcripts: TranscriptRecord[]) => {
      const view = createTranscriptsView({ actions: actions(), overlay: document.body });
      view.update({ ...createInitialState(), connection: 'ready', transcripts });
      document.body.append(view.el);
      return view;
    };

    it('starts with every group collapsed, even a single one', () => {
      expect(groups(mount(three).el).map((entry) => entry.open)).toEqual([false, false]);
      expect(groups(mount([three[0] as TranscriptRecord]).el).map((entry) => entry.open)).toEqual([false]);
    });

    it('keeps a group the user opened across updates and reuses its node', () => {
      const view = mount(three);
      const [first, second] = groups(view.el);
      if (first === undefined || second === undefined) throw new Error('missing groups');
      toggle(second, true);
      view.update({ ...createInitialState(), connection: 'ready', transcripts: three, catalogStatus: 'x' });
      const after = groups(view.el);
      expect(after[1]).toBe(second);
      expect(after.map((entry) => entry.open)).toEqual([false, true]);
    });

    it('does not open a collapsed group when a new transcript arrives', () => {
      const view = mount(three);
      view.update({
        ...createInitialState(),
        connection: 'ready',
        transcripts: [...three, record('3', 'chat-1', 'Mais uma nota de voz.')],
      });
      expect(groups(view.el).map((entry) => entry.open)).toEqual([false, false]);
      expect(view.el.textContent).toContain('2 transcrições');
    });

    it('forgets open groups when the popup opens again', () => {
      const first = mount(three);
      const opened = groups(first.el)[0];
      if (opened === undefined) throw new Error('missing group');
      toggle(opened, true);
      first.el.remove();
      expect(groups(mount(three).el).map((entry) => entry.open)).toEqual([false, false]);
    });

    it('expands matches while searching and returns to the open set afterwards', () => {
      const view = mount(three);
      const search = view.el.querySelector<HTMLInputElement>('input[type="search"]');
      if (search === null) throw new Error('missing search');
      const type = (value: string): void => {
        search.value = value;
        search.dispatchEvent(new Event('input'));
      };
      const before = groups(view.el)[1];
      if (before === undefined) throw new Error('missing group');
      toggle(before, true);

      type('planejamento');
      expect(groups(view.el).map((entry) => entry.open)).toEqual([true]);

      type('');
      expect(groups(view.el).map((entry) => entry.open)).toEqual([false, true]);
    });
  });

  it('offers copy all for a finished chat dump', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createTranscriptsView(ctx);
    view.update({
      ...createInitialState(),
      connection: 'ready',
      transcripts: [record('1', 'chat-2', 'Almoço no domingo.')],
      dumps: [dump],
    });
    document.body.append(view.el);

    const status = view.el.querySelector('.dump-status');
    expect(status).not.toBeNull();
    if (status === null) return;
    buttonByText(status, 'Copiar tudo').click();
    expect(ctx.actions.copyTranscripts).toHaveBeenCalledWith({ chatId: 'chat-2' });
  });

  it('does not offer copy all while the dump is still running', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createTranscriptsView(ctx);
    view.update({
      ...createInitialState(),
      connection: 'ready',
      transcripts: [record('1', 'chat-2', 'Oi.')],
      dumps: [{ ...dump, state: 'running', processed: 2, transcribed: 2, finishedAt: null }],
    });
    document.body.append(view.el);
    const status = view.el.querySelector('.dump-status');
    expect(status?.textContent).not.toContain('Copiar tudo');
  });
});