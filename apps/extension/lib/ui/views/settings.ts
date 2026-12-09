/**
 * Settings: spoken language, when voice notes are transcribed on their own,
 * history and the default export format.
 */

import {
  EXPORT_FORMATS,
  MAX_AUTO_TRANSCRIBE_WINDOW_HOURS,
  MIN_AUTO_TRANSCRIBE_WINDOW_HOURS,
  type AutoTranscribeMode,
  type ExportFormat,
} from '@whatsapp-transcribe/core';
import { exportFormatLabel, languageLabel, settingsLanguages } from '../format';
import { card, field, inlineError } from '../components';
import { h, options } from '../dom';
import type { View, ViewContext } from '../view';

export function createSettingsView(ctx: ViewContext): View {
  const languageSelect = h('select', {
    class: 'select',
    on: {
      change: () => {
        const value = languageSelect.value;
        ctx.actions.updateSettings({ sourceLanguage: value });
      },
    },
  });

  const modeSelect = h('select', {
    class: 'select',
    on: {
      change: () => {
        ctx.actions.updateSettings({ autoTranscribe: modeSelect.value as AutoTranscribeMode });
      },
    },
  });
  modeSelect.replaceChildren(
    ...options([
      { value: 'manual', label: 'Manual' },
      { value: 'auto', label: 'Automático' },
    ]),
  );

  const windowInput = h('input', {
    class: 'input input--number',
    type: 'number',
    min: String(MIN_AUTO_TRANSCRIBE_WINDOW_HOURS),
    max: String(MAX_AUTO_TRANSCRIBE_WINDOW_HOURS),
    step: '1',
    on: {
      change: () => {
        const hours = Number.parseInt(windowInput.value, 10);
        ctx.actions.updateSettings({ autoTranscribeWindowHours: hours });
      },
    },
  });

  const allChatsToggle = h('input', {
    class: 'switch__input',
    type: 'checkbox',
    on: {
      change: () => ctx.actions.updateSettings({ autoTranscribeAllChats: allChatsToggle.checked }),
    },
  });

  const historyToggle = h('input', {
    class: 'switch__input',
    type: 'checkbox',
    on: {
      change: () => ctx.actions.updateSettings({ keepHistory: historyToggle.checked }),
    },
  });

  const formatSelect = h('select', {
    class: 'select',
    on: {
      change: () => {
        const value = formatSelect.value as ExportFormat;
        ctx.actions.updateSettings({ exportFormat: value });
      },
    },
  });
  formatSelect.replaceChildren(
    ...options(EXPORT_FORMATS.map((format) => ({ value: format, label: exportFormatLabel(format) }))),
  );

  const note = h('p', { class: 'settings-note' });
  const errorHost = h('div', { class: 'error-host' });
  let errorSig = '';

  const el = h(
    'section',
    { class: 'view view--settings' },
    errorHost,
    card(
      'Transcrição',
      field('Idioma falado nas mensagens', languageSelect, 'O modelo escolhido precisa entender este idioma.'),
      field(
        'Quando transcrever sozinha',
        modeSelect,
        'Manual: só a mensagem em que você tocar em transcrever. Automático: a extensão baixa o áudio pelo WhatsApp Web sozinha, um de cada vez, sem clique seu. Nada sai do computador e o áudio é apagado depois; mensagens de visualização única nunca entram.',
      ),
      field(
        'Janela de tempo',
        windowInput,
        'No modo automático, entram só as mensagens de voz enviadas nas últimas horas indicadas. Uma mensagem nova entra na frente da fila.',
      ),
      toggleRow(
        'Todas as conversas (em segundo plano)',
        'Desligado (padrão): só a conversa aberta entra na fila. Ligado: a extensão lê a lista de conversas do WhatsApp Web (sem abrir nenhuma) e baixa, em segundo plano, as mensagens de voz de todas as conversas dentro da janela de tempo, uma a uma e com pausas. Atenção: isso baixa muitos áudios pelo WhatsApp Web e pode parecer incomum para o WhatsApp.',
        allChatsToggle,
      ),
    ),
    card(
      'Histórico',
      toggleRow(
        'Guardar transcrições neste computador',
        'As transcrições ficam no armazenamento local da extensão para você copiar e baixar depois. Desligado, nada fica salvo: o texto só aparece na página enquanto ela estiver aberta, a lista de Transcrições não recebe as novas e, no modo automático, as mensagens da janela são transcritas de novo quando o WhatsApp Web é recarregado.',
        historyToggle,
      ),
    ),
    card(
      'Exportação',
      field('Formato padrão', formatSelect, 'Usado nos botões de baixar e no início de uma conversa completa.'),
    ),
    card(
      'Privacidade',
      h('p', {
        text: 'O áudio é decodificado e transcrito dentro do seu navegador. A extensão não tem servidor, telemetria nem analytics. As únicas conexões de rede são o download do modelo (Hugging Face) e, se você pedir, a atualização da lista de modelos.',
      }),
      note,
    ),
  );

  function toggleRow(label: string, hint: string, input: HTMLInputElement): HTMLElement {
    const id = `toggle-${Math.random().toString(36).slice(2, 9)}`;
    input.id = id;
    const textLabel = h('label', { class: 'switch-row__label', text: label });
    textLabel.htmlFor = id;
    return h(
      'div',
      { class: 'switch-row' },
      h(
        'div',
        { class: 'switch-row__text' },
        textLabel,
        h('p', { class: 'switch-row__hint', text: hint }),
      ),
      h('label', { class: 'switch', title: label }, input, h('span', { class: 'switch__track' })),
    );
  }

  return {
    el,
    update(next) {
      // Rebuild the language list only when the pool of models changes, so an
      // open select is never yanked from under the user.
      const installedIds = next.installed.map((entry) => entry.descriptor.id).join(',');
      const modelIds = next.models.map((entry) => entry.id).join(',');
      const poolKey = `${installedIds}|${modelIds}`;
      if (languageSelect.dataset.poolKey !== poolKey) {
        languageSelect.dataset.poolKey = poolKey;
        const languages = settingsLanguages(
          next.installed.map((entry) => entry.descriptor),
          next.models,
        );
        const entries = [
          { value: 'auto', label: 'Detectar automaticamente' },
          ...languages.map((code) => ({ value: code, label: languageLabel(code) })),
        ];
        languageSelect.replaceChildren(...options(entries));
      }
      languageSelect.value = next.settings.sourceLanguage;

      const mode = next.settings.autoTranscribe;
      modeSelect.value = mode;
      windowInput.value = String(next.settings.autoTranscribeWindowHours);
      windowInput.disabled = mode !== 'auto';
      allChatsToggle.checked = next.settings.autoTranscribeAllChats;
      allChatsToggle.disabled = mode !== 'auto';
      historyToggle.checked = next.settings.keepHistory;
      formatSelect.value = next.settings.exportFormat;

      const failure = next.errors.settings;
      if ((failure?.text ?? '') !== errorSig) {
        errorSig = failure?.text ?? '';
        errorHost.replaceChildren(
          ...(failure === undefined ? [] : [inlineError(failure, () => ctx.actions.clearError('settings'))]),
        );
      }

      const version = next.extensionVersion ? `Versão ${next.extensionVersion}. ` : '';
      note.textContent = `${version}Feito para o WhatsApp Web em português do Brasil.`;
    },
  };
}
