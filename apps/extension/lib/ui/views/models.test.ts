// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor } from '@whatsapp-transcribe/core';
import { createInitialState } from '../state';
import type { UiActions } from '../ui-actions';
import { createModelsView } from './models';

const MiB = 1024 * 1024;

function descriptor(partial: Partial<ModelDescriptor> & Pick<ModelDescriptor, 'id' | 'name'>): ModelDescriptor {
  return {
    family: 'whisper',
    role: 'asr',
    languages: ['pt', 'en'],
    capabilities: {
      streaming: true,
      translate: false,
      languageDetection: true,
      timestamps: true,
      diarize: false,
    },
    defaultQuant: 'Q4_K_M',
    sizeBytes: 480 * MiB,
    license: 'mit',
    ...partial,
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

const CATALOG = [
  descriptor({
    id: 'cohere-transcribe-2.0-nano',
    name: 'Cohere Transcribe 2 Nano',
    family: 'cohere_v2',
    sizeBytes: 527_797_280,
    license: 'apache-2.0',
    capabilities: {
      streaming: false,
      translate: false,
      languageDetection: true,
      timestamps: true,
      diarize: false,
    },
  }),
  descriptor({
    id: 'parakeet-tdt-0.6b-v2',
    name: 'Parakeet TDT 0.6B v2',
    family: 'parakeet',
    languages: ['en'],
    sizeBytes: 729_808_896,
    license: 'cc-by-4.0',
  }),
];

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('model picker', () => {
  it('shows size, languages (Portuguese first), licence and capabilities per row', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createModelsView(ctx);
    view.update({ ...createInitialState(), connection: 'ready', models: CATALOG });
    document.body.append(view.el);

    const row = view.el.querySelector('.model') as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.querySelector('.model__name')?.textContent).toBe('Cohere Transcribe 2 Nano');
    expect(row.querySelector('.model__size')?.textContent).toContain('MB');
    expect(row.querySelector('.model__value')?.textContent?.startsWith('Português')).toBe(true);
    expect(row.querySelector('.model__license')?.textContent).toBe('Apache 2.0');
    // Real flags: this model does not stream and does not translate, and the
    // universal ones (language detection, timestamps) are not repeated per row.
    expect(row.querySelectorAll('.chip')).toHaveLength(0);

    const translating = { ...(CATALOG[0] as ModelDescriptor), id: 'w', name: 'W', capabilities: { ...(CATALOG[0] as ModelDescriptor).capabilities, translate: true } };
    view.update({ ...createInitialState(), connection: 'ready', models: [translating] });
    expect([...view.el.querySelectorAll('.chip')].map((entry) => entry.textContent)).toEqual(['Traduz']);
  });

  it('puts recommended Portuguese models under their own heading, before the rest', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createModelsView(ctx);
    view.update({ ...createInitialState(), connection: 'ready', models: CATALOG, settings: { ...createInitialState().settings } });
    document.body.append(view.el);

    const headings = [...view.el.querySelectorAll('.model-group__title')].map((entry) => entry.textContent);
    expect(headings[0]).toBe('Recomendados para português');
  });

  it('marks the active model and offers use/download actions', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createModelsView(ctx);
    view.update({ ...createInitialState(), connection: 'ready', models: CATALOG });
    document.body.append(view.el);

    const row = view.el.querySelector('.model') as HTMLElement;
    expect(row.dataset.installed).toBeUndefined();
    buttonByText(row, 'Baixar').click();
    expect(ctx.actions.startDownload).toHaveBeenCalledWith('cohere-transcribe-2.0-nano');

    view.update({
      ...createInitialState(),
      connection: 'ready',
      models: CATALOG,
      settings: { ...createInitialState().settings, modelId: 'cohere-transcribe-2.0-nano' },
      installed: [
        {
          descriptor: CATALOG[0] as ModelDescriptor,
          quant: 'Q8_0',
          bytes: 527_797_280,
          installedAt: '2026-12-08T10:00:00.000Z',
        },
      ],
    });
    const activeRow = view.el.querySelector('.model') as HTMLElement;
    expect(activeRow.dataset.active).toBe('true');
    expect(activeRow.dataset.installed).toBe('true');
    expect(view.el.querySelector('.model-group__title')?.textContent).toBe('Em uso');
    // The active model can be deleted too; app.ts asks for confirmation first.
    const remove = buttonByText(activeRow, 'Excluir');
    expect(remove.disabled).toBe(false);
    remove.click();
    expect(ctx.actions.removeModel).toHaveBeenCalledWith('cohere-transcribe-2.0-nano');
    expect([...activeRow.querySelectorAll('button')].some((b) => b.textContent === 'Usar este modelo')).toBe(false);
  });

  it('shows download progress with a cancel action', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createModelsView(ctx);
    view.update({
      ...createInitialState(),
      connection: 'ready',
      models: CATALOG,
      downloads: { 'cohere-transcribe-2.0-nano': { receivedBytes: 200 * MiB, totalBytes: 527_797_280 } },
    });
    document.body.append(view.el);

    const row = view.el.querySelector('.model') as HTMLElement;
    expect(row.dataset.downloading).toBe('true');
    expect(row.querySelector('.model__progress [role="progressbar"]')).not.toBeNull();
    expect(row.querySelector('.model__progress-text')?.textContent).toContain('de');
    expect([...row.querySelectorAll('button')].some((b) => b.textContent === 'Baixar')).toBe(false);
    buttonByText(row, 'Cancelar').click();
    expect(ctx.actions.cancelDownload).toHaveBeenCalledWith('cohere-transcribe-2.0-nano');
  });

  it('explains an empty catalog and offers to refresh it', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createModelsView(ctx);
    view.update({ ...createInitialState(), connection: 'ready', models: [] });
    document.body.append(view.el);

    const empty = view.el.querySelector('.empty-state') as HTMLElement;
    expect(empty.textContent).toContain('Catálogo ainda vazio');
    buttonByText(empty, 'Atualizar lista').click();
    expect(ctx.actions.refreshCatalog).toHaveBeenCalledTimes(1);
  });

  it('clears filters from the no-results state', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createModelsView(ctx);
    view.update({ ...createInitialState(), connection: 'ready', models: CATALOG });
    document.body.append(view.el);

    const search = view.el.querySelector('.input--search') as HTMLInputElement;
    search.value = 'inexistente';
    search.dispatchEvent(new Event('input'));
    const empty = view.el.querySelector('.empty-state') as HTMLElement;
    expect(empty.textContent).toContain('Nenhum modelo com esses filtros');

    buttonByText(empty, 'Limpar filtros').click();
    expect((view.el.querySelector('.input--search') as HTMLInputElement).value).toBe('');
    expect(view.el.querySelectorAll('.model').length).toBeGreaterThan(0);
  });

  it('disables refresh while the catalog is loading and shows the count', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createModelsView(ctx);
    view.update({ ...createInitialState(), connection: 'ready', models: CATALOG, catalogBusy: true });
    document.body.append(view.el);

    const refresh = buttonByText(view.el, 'Atualizando…');
    expect(refresh.disabled).toBe(true);
    expect(view.el.querySelector('.result-count')?.textContent).toContain('1 de 2 modelos');
  });

  it('shows Cancelar instead of Excluir while the installed model is loading', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createModelsView(ctx);
    view.update({
      ...createInitialState(),
      connection: 'ready',
      models: CATALOG,
      engineBusyModelId: 'cohere-transcribe-2.0-nano',
      installed: [
        { descriptor: CATALOG[0] as ModelDescriptor, quant: 'Q8_0', bytes: 1, installedAt: '2026-12-08T10:00:00.000Z' },
      ],
    });
    const row = view.el.querySelector('.model') as HTMLElement;
    expect([...row.querySelectorAll('button')].some((b) => b.textContent === 'Excluir')).toBe(false);
    buttonByText(row, 'Cancelar').click();
    expect(ctx.actions.cancelLoad).toHaveBeenCalledWith('cohere-transcribe-2.0-nano');
  });

  it('keeps row nodes and only patches the progress while a download runs', () => {
    const ctx = { actions: actions(), overlay: document.body };
    const view = createModelsView(ctx);
    const base = { ...createInitialState(), connection: 'ready' as const, models: CATALOG };
    view.update({ ...base, downloads: { 'parakeet-tdt-0.6b-v2': { receivedBytes: 1, totalBytes: 729_808_896 } } });
    document.body.append(view.el);
    // Portuguese filter hides the English-only model; show all languages.
    const select = view.el.querySelector('select') as HTMLSelectElement;
    select.value = 'all';
    select.dispatchEvent(new Event('change'));

    const rows = [...view.el.querySelectorAll('li')];
    const downloading = view.el.querySelector('[data-model-id="parakeet-tdt-0.6b-v2"]') as HTMLElement;
    const bar = downloading.querySelector('.progress__bar') as HTMLElement;
    const text = downloading.querySelector('.model__progress-text')?.textContent;

    for (let step = 1; step <= 20; step += 1) {
      view.update({
        ...base,
        downloads: { 'parakeet-tdt-0.6b-v2': { receivedBytes: step * 30_000_000, totalBytes: 729_808_896 } },
      });
    }

    expect([...view.el.querySelectorAll('li')]).toEqual(rows);
    expect(view.el.querySelector('[data-model-id="parakeet-tdt-0.6b-v2"]')).toBe(downloading);
    expect(downloading.querySelector('.progress__bar')).toBe(bar);
    expect(downloading.querySelector('.model__progress-text')?.textContent).not.toBe(text);
    expect(bar.style.width).toBe('82.2%');
  });
});
