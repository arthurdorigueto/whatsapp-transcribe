// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountApp, type MountedApp } from './app';
import { PRODUCT_NAME, PRODUCT_SHORT_NAME } from '../product';
import { createFakeUi } from './testing/fake-ui';

function confirmDialogButton(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('.dialog button')].find((b) => b.textContent === label);
  if (found === undefined) throw new Error(`dialog button ${label} not found`);
  return found;
}

vi.mock('wxt/browser', () => ({ browser: {} }));

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function catalogStatus(): string {
  return document.querySelector('.catalog-status')?.textContent ?? '';
}

describe('catalog refresh feedback', () => {
  let mounted: MountedApp | null = null;

  afterEach(() => {
    mounted?.dispose();
    mounted = null;
    document.body.replaceChildren();
  });

  async function openModels(catalogUpToDate: boolean): Promise<HTMLButtonElement> {
    const root = document.createElement('div');
    document.body.append(root);
    mounted = mountApp(root, {
        transport: createFakeUi({ latencyMs: 0, tickMs: 5, catalogUpToDate }),
    });
    await waitFor(() => document.querySelectorAll('.model').length > 0);
    const button = [...document.querySelectorAll('button')].find(
      (entry) => entry.textContent === 'Atualizar lista',
    );
    if (button === undefined) throw new Error('refresh button not found');
    return button;
  }

  it('shows the result inline, once, and no floating message', async () => {
    const button = await openModels(true);
    button.click();
    await waitFor(() => catalogStatus() !== '');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(catalogStatus()).toBe('Atualizada há instantes');
    expect(document.querySelectorAll('.catalog-status')).toHaveLength(1);
    expect(document.querySelector('.toast, .toasts')).toBeNull();
  });

  it('says the same when the catalog did change', async () => {
    const button = await openModels(false);
    button.click();
    await waitFor(() => catalogStatus() !== '');
    expect(catalogStatus()).toBe('Atualizada há instantes');
  });

  it('still resets the busy state and reloads the list when the event arrives', async () => {
    const button = await openModels(true);
    button.click();
    await waitFor(() => catalogStatus() !== '');
    await waitFor(() => !button.disabled);
    expect(button.textContent).toBe('Atualizar lista');
  });

  it('shows a failed refresh inline with a retry', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const ui = createFakeUi({ latencyMs: 0, tickMs: 5 });
    const original = ui.request.bind(ui);
    let fail = true;
    ui.request = (async (method: string, params: unknown) => {
      if (method === 'catalog.refresh' && fail) throw new Error('Sem rede.');
      return original(method as never, params as never);
    }) as typeof ui.request;
    mounted = mountApp(root, { transport: ui });
    await waitFor(() => document.querySelectorAll('.model').length > 0);
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Atualizar lista')?.click();
    await waitFor(() => document.querySelector('.catalog-error .inline-error') !== null);
    expect(document.querySelector('.catalog-error')?.textContent).toContain('Sem rede.');
    fail = false;
    [...document.querySelectorAll<HTMLButtonElement>('.catalog-error button')].find((b) => b.textContent === 'Tentar de novo')?.click();
    await waitFor(() => catalogStatus() !== '');
    expect(document.querySelector('.catalog-error .inline-error')).toBeNull();
  });
});

describe('model download and removal', () => {
  let mounted: MountedApp | null = null;

  afterEach(() => {
    mounted?.dispose();
    mounted = null;
    document.body.replaceChildren();
  });

  it('keeps row nodes stable across many progress events', async () => {
    const ui = createFakeUi({ latencyMs: 0, tickMs: 1000, scenario: 'mixed' });
    const root = document.createElement('div');
    document.body.append(root);
    mounted = mountApp(root, { transport: ui });
    await waitFor(() => document.querySelectorAll('.model').length > 0);

    const language = document.querySelector('select.select') as HTMLSelectElement;
    language.value = 'all';
    language.dispatchEvent(new Event('change'));
    await waitFor(() => document.querySelector('.model[data-downloading="true"]') !== null);
    const rows = [...document.querySelectorAll('.model')];
    const downloading = document.querySelector('.model[data-downloading="true"]');
    expect(downloading).not.toBeNull();
    const modelId = (downloading as HTMLElement).dataset.modelId;

    const emit = (ui as unknown as { emit(event: string, payload: unknown): void }).emit.bind(ui);
    for (let step = 1; step <= 20; step += 1) {
      emit('models.download-progress', { modelId, receivedBytes: step * 1_000_000, totalBytes: 600_000_000 });
    }
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(document.querySelector('.toast, .toasts')).toBeNull();
    expect([...document.querySelectorAll('.model')]).toEqual(rows);
    expect(document.querySelector('.model[data-downloading="true"] .model__progress-text')?.textContent).toContain('%');
  });

  it('deletes the active model after confirming and leaves the UI consistent', async () => {
    const ui = createFakeUi({ latencyMs: 0, tickMs: 1000, scenario: 'mixed' });
    const root = document.createElement('div');
    document.body.append(root);
    mounted = mountApp(root, { transport: ui });
    await waitFor(() => document.querySelector('.model[data-active="true"]') !== null);

    const row = document.querySelector('.model[data-active="true"]') as HTMLElement;
    const remove = [...row.querySelectorAll('button')].find((b) => b.textContent === 'Excluir');
    expect(remove?.disabled).toBe(false);
    remove?.click();
    await waitFor(() => document.querySelector('.dialog') !== null);
    expect(document.querySelector('.dialog__message')?.textContent).toContain('modelo ativo');
    confirmDialogButton('Excluir').click();

    await waitFor(() => document.querySelector('.model[data-active="true"]') === null);
    expect(document.querySelector('.toast, .toasts')).toBeNull();
    expect(document.querySelector('.model[data-installed="true"]')).toBeNull();
    // Nothing installed again: the first-run card is back.
    await waitFor(() => document.querySelector('.quick__card--model') !== null);
  });
});

describe('first run flow', () => {
  let mounted: MountedApp | null = null;

  afterEach(() => {
    mounted?.dispose();
    mounted = null;
    document.body.replaceChildren();
  });

  function activeTab(): string | undefined {
    return document.querySelector<HTMLElement>('.tab--active')?.dataset.tab;
  }

  it('shows the card on Transcrições, then the downloaded model becomes active by itself', async () => {
    const ui = createFakeUi({ latencyMs: 0, tickMs: 5, scenario: 'fresh' });
    const root = document.createElement('div');
    document.body.append(root);
    mounted = mountApp(root, { transport: ui });

    await waitFor(() => document.querySelector('.quick__card--model') !== null);
    expect(activeTab()).toBe('transcripts');
    expect(document.body.textContent).not.toContain('Não instalado');
    expect(document.querySelector('.quick__card--model .quick__value')?.textContent).toBeTruthy();

    const download = [...document.querySelectorAll<HTMLButtonElement>('.quick__card--model button')].find(
      (b) => b.textContent === 'Baixar',
    );
    download?.click();
    await waitFor(() => document.querySelector('.quick__card--model') === null, 5_000);

    const installed = ui.snapshot().installed;
    expect(installed).toHaveLength(1);
    // Real flow: the UI asked the background to load it and to remember it.
    await waitFor(() => ui.snapshot().settings.modelId === installed[0], 5_000);
    expect(ui.snapshot().settings.autoTranscribe).toBe('auto');
    expect(activeTab()).toBe('transcripts');

    // One model: no "Usar este modelo" in the Models tab.
    document.querySelector<HTMLButtonElement>('.tab[data-tab="models"]')?.click();
    const language = document.querySelector('.view--models select.select') as HTMLSelectElement;
    language.value = 'all';
    language.dispatchEvent(new Event('change'));
    expect(document.querySelectorAll('.model:not(.model--skeleton)').length).toBeGreaterThan(1);
    expect([...document.querySelectorAll('button')].some((b) => b.textContent === 'Usar este modelo')).toBe(false);
  });

  it('offers "Usar este modelo" once a second model is installed', async () => {
    const ui = createFakeUi({ latencyMs: 0, tickMs: 5, scenario: 'mixed' });
    const root = document.createElement('div');
    document.body.append(root);
    mounted = mountApp(root, { transport: ui });
    await waitFor(() => document.querySelector('.model[data-active="true"]') !== null);

    document.querySelector<HTMLButtonElement>('.tab[data-tab="models"]')?.click();
    const language = document.querySelector('.view--models select.select') as HTMLSelectElement;
    language.value = 'all';
    language.dispatchEvent(new Event('change'));
    expect([...document.querySelectorAll('button')].some((b) => b.textContent === 'Usar este modelo')).toBe(false);

    const another = [...document.querySelectorAll<HTMLElement>('.model')].find(
      (row) => row.dataset.modelId === 'whisper-small' && row.dataset.installed === undefined && row.dataset.downloading === undefined && row.querySelector('.model__warning') === null && row.querySelector('button')?.textContent === 'Baixar',
    );
    const id = another?.dataset.modelId as string;
    another?.querySelector('button')?.click();
    await waitFor(() => ui.snapshot().installed.length === 2, 5_000);
    await waitFor(() => [...document.querySelectorAll('button')].some((b) => b.textContent === 'Usar este modelo'));
    // The active one did not change by itself.
    expect(ui.snapshot().settings.modelId).not.toBe(id);
  });
});

describe('errors are inline, never floating', () => {
  let mounted: MountedApp | null = null;

  afterEach(() => {
    mounted?.dispose();
    mounted = null;
    document.body.replaceChildren();
  });

  it('a failed first download shows a quiet line with a retry on the card', async () => {
    const ui = createFakeUi({ latencyMs: 0, tickMs: 5, scenario: 'fresh' });
    const root = document.createElement('div');
    document.body.append(root);
    mounted = mountApp(root, { transport: ui });
    await waitFor(() => document.querySelector('.quick__card--model') !== null);

    const modelId = (document.querySelector('.quick__card--model') as HTMLElement).dataset.modelId;
    expect(modelId).toBeTruthy();
    const emit = (ui as unknown as { emit(event: string, payload: unknown): void }).emit.bind(ui);
    emit('models.download-failed', {
      modelId,
      error: { code: 'model_download_failed', message: 'Sem espaço em disco.' },
    });
    await waitFor(() => document.querySelector('.quick__card--model .inline-error') !== null);
    expect(document.querySelector('.quick__card--model .inline-error')?.textContent).toContain('Tentar de novo');
    expect(document.querySelector('.toast, .toasts')).toBeNull();
    // Retry starts the download again and the error goes away.
    [...document.querySelectorAll<HTMLButtonElement>('.quick__card--model .inline-error button')][0]?.click();
    await waitFor(() => document.querySelector('.quick__card--model .inline-error') === null);
  });

  it('a user cancel is not an error', async () => {
    const ui = createFakeUi({ latencyMs: 0, tickMs: 50, scenario: 'fresh' });
    const root = document.createElement('div');
    document.body.append(root);
    mounted = mountApp(root, { transport: ui });
    await waitFor(() => document.querySelector('.quick__card--model') !== null);
    [...document.querySelectorAll<HTMLButtonElement>('.quick__card--model button')].find((b) => b.textContent === 'Baixar')?.click();
    await waitFor(() => document.querySelector('.quick__card--model .progress') !== null);
    [...document.querySelectorAll<HTMLButtonElement>('.quick__card--model button')].find((b) => b.textContent === 'Cancelar')?.click();
    await waitFor(() => document.querySelector('.quick__card--model .progress') === null);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(document.querySelector('.inline-error')).toBeNull();
  });
});

describe('transcripts page controls, end to end through the app', () => {
  let mounted: MountedApp | null = null;
  const saved: Array<{ blob: Blob; name: string }> = [];

  afterEach(() => {
    mounted?.dispose();
    mounted = null;
    saved.length = 0;
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  async function open(): Promise<ReturnType<typeof createFakeUi>> {
    const urls = new Map<string, Blob>();
    (URL as unknown as { createObjectURL: (blob: Blob) => string }).createObjectURL = (blob) => {
      const url = `blob:test/${urls.size}`;
      urls.set(url, blob);
      return url;
    };
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => undefined;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      const blob = urls.get(this.href);
      if (blob !== undefined) saved.push({ blob, name: this.download });
    });
    const ui = createFakeUi({ latencyMs: 0, tickMs: 1000, scenario: 'mixed' });
    const root = document.createElement('div');
    document.body.append(root);
    mounted = mountApp(root, { transport: ui });
    await waitFor(() => document.querySelectorAll('.chat-group').length > 0);
    return ui;
  }

  function button(label: string | RegExp): HTMLButtonElement {
    const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find((entry) =>
      typeof label === 'string' ? entry.textContent === label : label.test(entry.textContent ?? ''),
    );
    if (found === undefined) throw new Error(`button ${String(label)} not found`);
    return found;
  }

  it('downloads the saved transcripts in every export format', async () => {
    await open();
    const formatSelect = [...document.querySelectorAll<HTMLSelectElement>('.toolbar select')].find((select) =>
      [...select.options].some((option) => option.value === 'srt'),
    );
    if (formatSelect === undefined) throw new Error('format select not found');
    const bodies: Record<string, string> = {};
    for (const format of ['txt', 'srt', 'vtt', 'json', 'md']) {
      formatSelect.value = format;
      formatSelect.dispatchEvent(new Event('change'));
      button(`Baixar todas (${format})`).click();
      await waitFor(() => saved.length > Object.keys(bodies).length);
      const file = saved[saved.length - 1];
      expect(file?.name.endsWith(`.${format}`)).toBe(true);
      bodies[format] = (await file?.blob.text()) ?? '';
      expect(bodies[format]?.length).toBeGreaterThan(10);
    }
    expect(bodies['json']?.trim().startsWith('{') || bodies['json']?.trim().startsWith('[')).toBe(true);
    expect(bodies['srt']).toContain('-->');
    expect(bodies['vtt']?.startsWith('WEBVTT')).toBe(true);
  });

  it('copies everything as text, in the order of the list', async () => {
    await open();
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    });
    button('Copiar tudo').click();
    await waitFor(() => written.length > 0);
    expect(written[0]?.length).toBeGreaterThan(10);
  });

  it('filters by search and clears every transcript after confirming', async () => {
    const ui = await open();
    const total = ui.snapshot().transcripts;
    expect(total).toBeGreaterThan(0);

    const search = document.querySelector<HTMLInputElement>('input[type="search"]');
    if (search === null) throw new Error('search not found');
    search.value = 'zzz-nada-assim-zzz';
    search.dispatchEvent(new Event('input'));
    await waitFor(() => document.querySelectorAll('.chat-group').length === 0);
    expect(document.body.textContent).toContain('Nada encontrado com essa busca.');
    search.value = '';
    search.dispatchEvent(new Event('input'));
    await waitFor(() => document.querySelectorAll('.chat-group').length > 0);

    button('Limpar tudo').click();
    await waitFor(() => document.querySelector('.dialog') !== null);
    confirmDialogButton('Apagar').click();
    await waitFor(() => ui.snapshot().transcripts === 0);
    await waitFor(() => document.querySelectorAll('.chat-group').length === 0);
  });

  it('shows the offline banner when the extension connection drops', async () => {
    const ui = await open();
    expect(document.querySelector('.offline-banner')?.hasAttribute('hidden')).toBe(true);
    ui.disconnect();
    await waitFor(() => document.querySelector('.offline-banner')?.hasAttribute('hidden') === false);
    expect(document.querySelector('.offline-banner')?.textContent).toContain('caiu');
  });
});

describe('popup header', () => {
  let mounted: MountedApp | null = null;

  afterEach(() => {
    mounted?.dispose();
    mounted = null;
    document.body.replaceChildren();
    window.localStorage.clear();
  });

  function mountHeader(): HTMLElement {
    const root = document.createElement('div');
    document.body.append(root);
    mounted = mountApp(root, { transport: createFakeUi({ latencyMs: 0, tickMs: 5 }) });
    const header = document.querySelector<HTMLElement>('.app__header');
    if (header === null) throw new Error('header not found');
    return header;
  }

  it('shows only the short product name, with the full name as its tooltip', () => {
    const title = mountHeader().querySelector<HTMLElement>('.brand__title');
    expect(title?.textContent).toBe(PRODUCT_SHORT_NAME);
    expect(title?.textContent).not.toBe(PRODUCT_NAME);
    expect(title?.getAttribute('title')).toBe(PRODUCT_NAME);
  });

  it('has no "100% local" chip, in the header or anywhere else in the popup', () => {
    const header = mountHeader();
    expect(header.querySelector('.brand__tag')).toBeNull();
    expect(header.querySelector('.brand')?.children).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/100\s*%\s*local/i);
  });

  it('has an icon-only theme button that keeps its accessible name', () => {
    const button = mountHeader().querySelector<HTMLButtonElement>('.theme-button');
    expect(button?.textContent).toMatch(/^\S$/u);
    expect(button?.getAttribute('aria-label')).toMatch(/^Tema: (automático|claro|escuro)$/);
    expect(button?.title).toBe(button?.getAttribute('aria-label'));
    button?.click();
    expect(button?.textContent).toMatch(/^\S$/u);
    expect(button?.getAttribute('aria-label')).toBe('Tema: claro');
  });
});
