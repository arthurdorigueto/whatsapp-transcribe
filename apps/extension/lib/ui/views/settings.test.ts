// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { Settings } from '@whatsapp-transcribe/core';
import { DEFAULT_SETTINGS } from '@whatsapp-transcribe/core';
import { createInitialState } from '../state';
import type { UiActions } from '../ui-actions';
import type { ViewContext } from '../view';
import { createSettingsView } from './settings';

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

function mount(settings: Partial<Settings> = {}) {
  const updateSettings = vi.fn();
  const ctx: ViewContext = {
    actions: { ...actions(), updateSettings },
    overlay: document.createElement('div'),
  };
  const view = createSettingsView(ctx);
  view.update(createInitialState({ ...DEFAULT_SETTINGS, ...settings }));
  const select =
    [...view.el.querySelectorAll<HTMLSelectElement>('select')].find((entry) =>
      [...entry.options].some((option) => option.value === 'manual'),
    ) ?? null;
  const number = view.el.querySelector<HTMLInputElement>('input[type="number"]');
  return { view, updateSettings, select, number };
}

describe('settings view', () => {
  it('offers the two automatic modes and persists the chosen one', () => {
    const { select, updateSettings, view } = mount({ autoTranscribe: 'manual' });
    if (select === null) throw new Error('mode select missing');

    expect([...select.options].map((option) => option.value)).toEqual(['manual', 'auto']);
    select.value = 'auto';
    select.dispatchEvent(new Event('change'));
    expect(updateSettings).toHaveBeenCalledWith({ autoTranscribe: 'auto' });
    view.el.remove();
  });

  it('only enables the window field and the all-chats switch in auto mode', () => {
    const auto = mount({ autoTranscribe: 'auto' });
    expect(auto.number?.disabled).toBe(false);
    expect(auto.view.el.querySelectorAll<HTMLInputElement>('.switch__input')[0]?.disabled).toBe(false);

    const manual = mount({ autoTranscribe: 'manual' });
    expect(manual.number?.disabled).toBe(true);
    expect(manual.view.el.querySelectorAll<HTMLInputElement>('.switch__input')[0]?.disabled).toBe(true);
  });

  it('persists the all-chats switch', () => {
    const { view, updateSettings } = mount({ autoTranscribe: 'auto', autoTranscribeAllChats: false });
    const toggle = view.el.querySelectorAll<HTMLInputElement>('.switch__input')[0];
    if (toggle === undefined) throw new Error('all-chats switch missing');
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    expect(updateSettings).toHaveBeenCalledWith({ autoTranscribeAllChats: true });
  });

  it('shows all conversations switched on by default', () => {
    const { view } = mount({ autoTranscribe: 'auto' });
    const toggle = view.el.querySelectorAll<HTMLInputElement>('.switch__input')[0];
    expect(toggle?.checked).toBe(true);
  });

  it('words the all-chats setting exactly, with no default wording and no warning in the popup', () => {
    const { view } = mount({ autoTranscribe: 'auto' });
    const row = view.el.querySelector('.switch-row');
    expect(row?.querySelector('.switch-row__label')?.textContent).toBe('Todas as conversas');
    expect(row?.querySelector('.switch-row__hint')?.textContent).toBe(
      'Desligado: só a conversa aberta entra na fila. Ligado: a extensão lê a lista de conversas do WhatsApp Web e baixa os áudios em segundo plano.',
    );
    const text = row?.textContent ?? '';
    expect(text).not.toMatch(/padr[ãa]o/i);
    expect(text).not.toMatch(/incomum|incomuns|Atenção/i);
    expect(row?.querySelector('.switch-row__label')?.textContent).not.toMatch(/segundo plano/i);
    expect(view.el.textContent).not.toMatch(/incomum|incomuns/i);
  });

  it('persists the window in hours', () => {
    const { number, updateSettings } = mount({ autoTranscribe: 'auto' });
    if (number === null) throw new Error('window input missing');
    expect(number.value).toBe(String(DEFAULT_SETTINGS.autoTranscribeWindowHours));

    number.value = '6';
    number.dispatchEvent(new Event('change'));
    expect(updateSettings).toHaveBeenCalledWith({ autoTranscribeWindowHours: 6 });
  });
});
