// @vitest-environment jsdom
/**
 * The popup's quick screen: model download/selection in one click and the live
 * automatic queue, both without opening the options page.
 */

import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type ModelDescriptor, type Settings } from '@whatsapp-transcribe/core';
import { createQueueChannel } from '../../auto-transcribe/channel';
import type { QueueSnapshot } from '../../auto-transcribe/queue';
import { createInitialState, withInstalled } from '../state';
import type { UiActions } from '../ui-actions';
import type { ViewContext } from '../view';
import { createQuickView } from './quick';

const model: ModelDescriptor = {
  id: 'cohere-transcribe-2.0-nano',
  name: 'Cohere Transcribe 2 Nano',
  family: 'cohere_v2',
  role: 'asr',
  languages: ['pt', 'en'],
  capabilities: {
    streaming: false,
    translate: false,
    languageDetection: true,
    timestamps: true,
    diarize: false,
  },
  defaultQuant: 'Q8_0',
  sizeBytes: 527_797_280,
  license: 'apache-2.0',
};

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

function context(overrides: Partial<UiActions> = {}): ViewContext {
  return {
    actions: { ...actions(), ...overrides },
    overlay: document.createElement('div'),
  };
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find((entry) =>
    entry.textContent?.includes(text),
  );
  if (found === undefined) throw new Error(`button "${text}" not found`);
  return found;
}

function memoryChannel(snapshot?: QueueSnapshot) {
  const area = new Map<string, unknown>();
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
  });
  if (snapshot !== undefined) void channel.writeSnapshot(snapshot);
  return channel;
}

function state(settings: Partial<Settings> = {}, installed = false) {
  const base = createInitialState({ ...DEFAULT_SETTINGS, ...settings });
  const withModels = { ...base, hydrated: true, models: [model] };
  return installed
    ? withInstalled(withModels, [
        {
          descriptor: model,
          installedAt: '2026-12-08T10:00:00.000Z',
          bytes: model.sizeBytes,
          quant: 'Q8_0',
        },
      ])
    : withModels;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('quick view', () => {
  it('first run: one card with the recommended model, its size and a single Baixar', () => {
    const startDownload = vi.fn();
    const view = createQuickView(context({ startDownload }), null);
    view.update(state());

    const card = view.el.querySelector('.quick__card--model') as HTMLElement;
    expect(card.textContent).toContain('Modelo recomendado');
    expect(card.textContent).toContain('Cohere Transcribe 2 Nano');
    expect(card.textContent).toContain('MB');
    expect(card.querySelectorAll('button')).toHaveLength(1);
    expect(view.el.textContent).not.toContain('Não instalado');
    buttonByText(card, 'Baixar').click();
    expect(startDownload).toHaveBeenCalledWith('cohere-transcribe-2.0-nano');
    view.dispose();
  });

  it('does not flash the card before the installed list is known', () => {
    const view = createQuickView(context(), null);
    view.update({ ...state(), hydrated: false });
    expect(view.el.querySelector('.quick__card--model')).toBeNull();
    view.dispose();
  });

  it('while downloading: bar, percent, sizes and Cancelar, with no "baixando" label', () => {
    const cancelDownload = vi.fn();
    const view = createQuickView(context({ cancelDownload }), null);
    view.update({
      ...state(),
      downloads: { 'cohere-transcribe-2.0-nano': { receivedBytes: 100_000_000, totalBytes: 400_000_000 } },
    });

    const card = view.el.querySelector('.quick__card--model') as HTMLElement;
    expect(card.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(card.textContent).toContain('de');
    expect(card.textContent).toContain('%');
    expect(card.textContent?.toLowerCase()).not.toContain('baixando');
    expect([...card.querySelectorAll('button')].some((b) => b.textContent === 'Baixar')).toBe(false);
    buttonByText(card, 'Cancelar').click();
    expect(cancelDownload).toHaveBeenCalledWith('cohere-transcribe-2.0-nano');
    view.dispose();
  });

  it('the card is gone once a model is installed', () => {
    const view = createQuickView(context(), null);
    view.update(state({ modelId: 'cohere-transcribe-2.0-nano' }, true));
    expect(view.el.querySelector('.quick__card--model')).toBeNull();
    expect(view.el.textContent).not.toContain('Em uso');
    view.dispose();
  });

  it('turns automatic transcription on from the quick screen', async () => {
    const updateSettings = vi.fn();
    const view = createQuickView(context({ updateSettings }), memoryChannel());
    view.update(state({ autoTranscribe: 'manual' }));
    await flush();

    expect(view.el.textContent).toContain('Manual');
    buttonByText(view.el, 'Ativar automático').click();
    expect(updateSettings).toHaveBeenCalledWith({ autoTranscribe: 'auto' });
    view.dispose();
  });

  it('shows the running note and pauses the persisted queue', async () => {
    const channel = memoryChannel({
      version: 1,
      running: {
        key: 'chat-1:msg-2',
        chatId: 'chat-1',
        messageId: 'msg-2',
        chatTitle: 'Marina Lopes',
        senderName: 'Marina Lopes',
        sentAt: '2026-12-08T17:52:00.000Z',
        durationMs: 42_000,
        outgoing: false,
        reason: 'new',
        queuedAt: '2026-12-08T17:59:00.000Z',
      },
      items: [],
      blocked: null,
      scan: null,
      failed: [],
      updatedAt: '2026-12-08T17:59:00.000Z',
    });
    const view = createQuickView(context(), channel);
    view.update(state({ autoTranscribe: 'auto' }));
    await flush();

    expect(view.el.textContent).toContain('Transcrevendo: Marina Lopes');
    buttonByText(view.el, 'Pausar').click();
    await flush();
    expect((await channel.readControl()).paused).toBe(true);
    expect(view.el.textContent).toContain('Pausada');
    view.dispose();
  });

  it('lists the notes that failed with the reason instead of hiding them', async () => {
    const channel = memoryChannel({
      version: 1,
      running: null,
      items: [],
      blocked: null,
      scan: null,
      failed: [
        {
          key: 'chat-1:msg-3',
          chatId: 'chat-1',
          messageId: 'msg-3',
          chatTitle: 'Marina Lopes',
          senderName: 'Marina Lopes',
          sentAt: '2026-12-08T17:52:00.000Z',
          durationMs: 42_000,
          outgoing: false,
          reason: 'backlog',
          queuedAt: '2026-12-08T17:59:00.000Z',
          message: 'Não foi possível ler o áudio',
          code: 'unsupported_audio',
          failures: 1,
          failedAt: '2026-12-08T18:00:00.000Z',
          retryAt: '2026-12-08T18:02:00.000Z',
        },
      ],
      updatedAt: '2026-12-08T18:00:00.000Z',
    });
    const view = createQuickView(context(), channel);
    view.update(state({ autoTranscribe: 'auto' }));
    await flush();

    expect(view.el.textContent).toContain('1 mensagem falhou');
    expect(view.el.textContent).toContain('Não foi possível ler o áudio');
    expect(view.el.textContent).toContain('tenta de novo mais tarde');

    buttonByText(view.el, 'Tentar de novo').click();
    await flush();
    expect((await channel.readControl()).retryRequestedAt).not.toBeNull();
    view.dispose();
  });

  it('says how many chats are being scanned and how many notes are queued', async () => {
    const entry = (id: string) => ({
      key: `chat-1:${id}`,
      chatId: 'chat-1',
      messageId: id,
      chatTitle: null,
      senderName: null,
      sentAt: '2026-12-08T17:52:00.000Z',
      durationMs: 1_000,
      outgoing: false,
      reason: 'backlog' as const,
      queuedAt: '2026-12-08T17:59:00.000Z',
    });
    const channel = memoryChannel({
      version: 1,
      running: null,
      items: [entry('a'), entry('b'), entry('c')],
      blocked: null,
      scan: { total: 40, done: 12 },
      failed: [],
      updatedAt: '2026-12-08T18:00:00.000Z',
    });
    const view = createQuickView(context(), channel);
    view.update(state({ autoTranscribe: 'auto', autoTranscribeAllChats: true }));
    await flush();
    expect(view.el.querySelector('.quick__scan')?.textContent).toBe(
      'Varrendo 40 conversas (12 lidas) / 3 áudios na fila',
    );
    view.dispose();
  });
});
