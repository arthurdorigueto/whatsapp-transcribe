/**
 * Transcripts organised by conversation (default) or by person, newest first
 * (default) or oldest first, plus the "download every voice note of this chat"
 * (chat dump) card.
 */

import type { DumpStartOptions, ExportFormat, TranscriptRecord } from '@whatsapp-transcribe/core';
import { EXPORT_FORMATS, MAX_DUMP_VOICE_MESSAGES } from '@whatsapp-transcribe/core';
import {
  dumpProgress,
  dumpStateLabel,
  errorMessage,
  exportFormatLabel,
  formatBytes,
  formatDateTime,
  groupScope,
  groupTranscripts,
  searchTranscriptGroups,
  senderLabel,
  type TranscriptGroup,
  type TranscriptGroupKind,
} from '../format';
import { badge, copyButton, field, inlineError, progressBar } from '../components';
import { h, options } from '../dom';
import { createKeyedList } from '../reconcile';
import type { AppState } from '../state';
import type { View, ViewContext } from '../view';

const DEFAULT_MAX_MESSAGES = 200;

const ORDER_LABELS = [
  { value: 'newest', label: 'Recentes primeiro' },
  { value: 'oldest', label: 'Antigos primeiro' },
];

const GROUP_BY_LABELS = [
  { value: 'chat', label: 'Por conversa' },
  { value: 'sender', label: 'Por pessoa' },
];

export function createTranscriptsView(ctx: ViewContext): View {
  let state: AppState | null = null;
  let query = '';
  let groupFilter = '';
  let format: ExportFormat = 'txt';
  let dumpChat = '';
  let dumpModel = '';
  let dumpMax = String(DEFAULT_MAX_MESSAGES);
  let dumpFormat: ExportFormat = 'txt';
  let groupPoolKey = '';
  /**
   * Groups the user opened by hand. Memory only: every popup opening starts
   * with all groups collapsed, and updates never reset or auto-open anything.
   */
  const opened = new Set<string>();

  const search = h('input', {
    class: 'input input--search',
    type: 'search',
    placeholder: 'Buscar no texto, no contato ou na conversa…',
    on: {
      input: () => {
        query = search.value;
        renderGroups();
      },
    },
  });

  const orderSelect = h('select', {
    class: 'select',
    on: {
      change: () => {
        void ctx.actions.updateSettings({ transcriptsOrder: orderSelect.value === 'oldest' ? 'oldest' : 'newest' });
      },
    },
  });
  orderSelect.replaceChildren(...options(ORDER_LABELS));

  const groupBySelect = h('select', {
    class: 'select',
    on: {
      change: () => {
        void ctx.actions.updateSettings({
          transcriptsGroupBy: groupBySelect.value === 'sender' ? 'sender' : 'chat',
        });
      },
    },
  });
  groupBySelect.replaceChildren(...options(GROUP_BY_LABELS));

  const groupSelect = h('select', {
    class: 'select',
    on: {
      change: () => {
        groupFilter = groupSelect.value;
        renderGroups();
      },
    },
  });

  const formatSelect = h('select', {
    class: 'select',
    on: {
      change: () => {
        format = formatSelect.value as ExportFormat;
        renderExportLabel();
      },
    },
  });
  formatSelect.replaceChildren(
    ...options(EXPORT_FORMATS.map((entry) => ({ value: entry, label: exportFormatLabel(entry) }))),
  );

  const downloadAll = h('button', {
    class: 'button button--secondary',
    type: 'button',
    on: { click: () => ctx.actions.downloadTranscripts(format) },
  });

  const copyAll = copyButton({
    className: 'button button--secondary',
    text: 'Copiar tudo',
    title: 'Copia todas as transcrições como texto, na mesma ordem da lista.',
    copy: () => ctx.actions.copyTranscripts(),
  });

  const clearAll = h('button', {
    class: 'button button--danger',
    type: 'button',
    text: 'Limpar tudo',
    on: { click: () => ctx.actions.clearTranscripts() },
  });

  const groupsHost = h('div', { class: 'chat-groups' });
  const groupsList = createKeyedList(groupsHost);
  const historyWarning = h('div', { class: 'banner banner--warning' });
  historyWarning.hidden = true;

  /* ---- Dump card -------------------------------------------------------- */

  const dumpChatSelect = h('select', {
    class: 'select',
    on: {
      change: () => {
        dumpChat = dumpChatSelect.value;
      },
    },
  });
  const dumpModelSelect = h('select', {
    class: 'select',
    on: {
      change: () => {
        dumpModel = dumpModelSelect.value;
      },
    },
  });
  const dumpMaxInput = h('input', {
    class: 'input input--number',
    type: 'number',
    min: 1,
    max: MAX_DUMP_VOICE_MESSAGES,
    step: 1,
    value: dumpMax,
    on: {
      input: () => {
        dumpMax = dumpMaxInput.value;
      },
    },
  });
  const dumpFormatSelect = h('select', {
    class: 'select',
    on: {
      change: () => {
        dumpFormat = dumpFormatSelect.value as ExportFormat;
      },
    },
  });
  dumpFormatSelect.replaceChildren(
    ...options(EXPORT_FORMATS.map((entry) => ({ value: entry, label: exportFormatLabel(entry) }))),
  );

  const dumpHint = h('p', { class: 'field__hint' });
  const dumpErrorHost = h('div', { class: 'error-host' });
  const transcriptsErrorHost = h('div', { class: 'error-host' });
  const errorSigs = new Map<HTMLElement, string>();
  const startDump = h('button', {
    class: 'button button--primary',
    type: 'button',
    text: 'Baixar todos os áudios desta conversa',
    on: { click: () => startDumpFlow() },
  });
  const dumpStatusHost = h('div', { class: 'dump-statuses' });

  const dumpCard = h(
    'details',
    { class: 'card card--dump' },
    h('summary', { class: 'card__title', text: 'Baixar todos os áudios de uma conversa' }),
    h(
      'div',
      { class: 'card__body' },
      h('p', {
        class: 'card__lead',
        text: 'A extensão percorre o histórico da conversa, transcreve cada mensagem de voz uma de cada vez e no fim a aba do WhatsApp salva um arquivo com tudo na sua pasta de Downloads, mesmo que você feche este painel. A aba do WhatsApp precisa continuar aberta e a conversa escolhida precisa estar aberta nela. Mensagens que já foram transcritas não são refeitas. Pode demorar; dá para cancelar.',
      }),
      h(
        'div',
        { class: 'dump-form' },
        field('Conversa', dumpChatSelect, 'Por padrão usa a conversa aberta na aba do WhatsApp Web.'),
        field('Modelo', dumpModelSelect, 'Só aparecem modelos instalados.'),
        field('Mensagens de voz', dumpMaxInput, `Entre 1 e ${MAX_DUMP_VOICE_MESSAGES}.`),
        field('Formato do arquivo', dumpFormatSelect),
      ),
      dumpHint,
      h('div', { class: 'dump-form__actions' }, startDump),
      dumpErrorHost,
      dumpStatusHost,
    ),
  );

  const el = h(
    'section',
    { class: 'view view--transcripts' },
    historyWarning,
    transcriptsErrorHost,
    h(
      'div',
      { class: 'toolbar-block' },
      field('Buscar', search),
      // The popup has little room, so the sorting controls fold away there.
      h(
        'details',
        { class: 'toolbar-more' },
        h('summary', { class: 'toolbar-more__summary', text: 'Ordenar, filtrar e exportar' }),
        h(
          'div',
          { class: 'toolbar toolbar--wrap' },
          field('Ordem', orderSelect),
          field('Agrupar por', groupBySelect),
          field('Filtro', groupSelect),
          field('Formato', formatSelect),
        ),
        h('div', { class: 'transcript-actions' }, downloadAll, copyAll, clearAll),
      ),
    ),
    groupsHost,
    // Last block: the list of finished transcriptions comes first.
    dumpCard,
  );

  function renderError(host: HTMLElement, scope: string, current: AppState): void {
    const failure = current.errors[scope];
    const sig = failure?.text ?? '';
    if ((errorSigs.get(host) ?? '') === sig) return;
    errorSigs.set(host, sig);
    host.replaceChildren(...(failure === undefined ? [] : [inlineError(failure, () => ctx.actions.clearError(scope))]));
  }

  function renderExportLabel(): void {
    downloadAll.textContent = `Baixar todas (${format})`;
  }

  function startDumpFlow(): void {
    const current = state;
    if (current === null) return;
    const max = Number.parseInt(dumpMax, 10);
    const options_: DumpStartOptions = {
      ...(dumpChat === '' ? {} : { chatId: dumpChat }),
      ...(dumpModel === '' ? {} : { modelId: dumpModel }),
      ...(dumpFormat === current.settings.exportFormat ? {} : { exportFormat: dumpFormat }),
      maxVoiceMessages: Number.isFinite(max) ? max : DEFAULT_MAX_MESSAGES,
    };
    ctx.actions.startDump(options_);
  }

  function groupsOf(current: AppState, by?: TranscriptGroupKind): TranscriptGroup[] {
    return groupTranscripts(current.transcripts, {
      by: by ?? current.settings.transcriptsGroupBy,
      order: current.settings.transcriptsOrder,
    });
  }

  function rebuildSelects(current: AppState): void {
    orderSelect.value = current.settings.transcriptsOrder;
    groupBySelect.value = current.settings.transcriptsGroupBy;

    const kind = current.settings.transcriptsGroupBy;
    const all = groupsOf(current, kind);
    const key = `${kind}|${all.map((group) => `${group.key}:${group.records.length}`).join('|')}`;
    if (key === groupPoolKey) return;
    groupPoolKey = key;

    const filterEntries = [
      { value: '', label: kind === 'chat' ? 'Todas as conversas' : 'Todas as pessoas' },
      ...all.map((group) => ({
        value: group.key,
        label: `${group.title} (${group.records.length})`,
      })),
    ];
    groupSelect.replaceChildren(...options(filterEntries));
    groupSelect.value = filterEntries.some((entry) => entry.value === groupFilter) ? groupFilter : '';
    groupFilter = groupSelect.value;

    // The dump card always works per conversation, whatever the page shows.
    const chatGroups = groupsOf(current, 'chat');
    const dumpEntries = [
      { value: '', label: 'Conversa aberta no WhatsApp' },
      ...chatGroups.map((group) => ({ value: group.chatId ?? group.key, label: group.title })),
    ];
    dumpChatSelect.replaceChildren(...options(dumpEntries));
    dumpChatSelect.value = dumpEntries.some((entry) => entry.value === dumpChat) ? dumpChat : '';
    dumpChat = dumpChatSelect.value;
  }

  function renderDumpForm(current: AppState): void {
    const installed = current.installed;
    const modelEntries =
      installed.length === 0
        ? [{ value: '', label: 'Nenhum modelo instalado' }]
        : [
            {
              value: '',
              label: current.settings.modelId
                ? `Usar o modelo das configurações`
                : 'Escolha um modelo instalado',
            },
            ...installed.map((entry) => ({
              value: entry.descriptor.id,
              label: `${entry.descriptor.name} (${formatBytes(entry.bytes)})`,
            })),
          ];
    dumpModelSelect.replaceChildren(...options(modelEntries));
    dumpModelSelect.value = modelEntries.some((entry) => entry.value === dumpModel) ? dumpModel : '';
    dumpModel = dumpModelSelect.value;

    dumpFormatSelect.value = dumpFormat;
    dumpMaxInput.max = String(MAX_DUMP_VOICE_MESSAGES);
    startDump.disabled = installed.length === 0 || current.connection !== 'ready';
    dumpHint.textContent =
      installed.length === 0
        ? 'Instale um modelo primeiro, na aba Modelos, para poder baixar uma conversa completa.'
        : current.settings.modelId === null
          ? 'Nenhum modelo está selecionado nas configurações; escolha um acima.'
          : 'A conversa é percorrida do mais recente ao mais antigo, sem ler áudio fora da aba do WhatsApp.';
  }

  function renderHistoryWarning(current: AppState): void {
    const visible = !current.settings.keepHistory;
    historyWarning.hidden = visible === false;
    if (visible) {
      historyWarning.replaceChildren(
        h('strong', { text: 'O histórico está desligado.' }),
        h('span', {
          text: ' As transcrições novas não ficam salvas. Ligue “Guardar transcrições” nas configurações para vê-las aqui depois.',
        }),
      );
    }
  }

  function renderGroups(): void {
    const current = state;
    if (current === null) return;

    const all = groupsOf(current);
    const filtered = groupFilter === '' ? all : all.filter((group) => group.key === groupFilter);
    const visible = searchTranscriptGroups(filtered, query);

    // Until the background answers, an empty list means "not loaded yet", not
    // "no transcripts": showing the empty state would flash on every open.
    if (current.transcripts.length === 0 && current.connection !== 'ready') {
      groupsList.sync([]);
      return;
    }

    if (current.transcripts.length === 0) {
      groupsList.sync([
        {
          key: 'empty',
          sig: 'empty',
          build: () =>
            h(
              'div',
              { class: 'empty-state' },
              h('p', { class: 'empty-state__title', text: 'Nenhuma transcrição ainda.' }),
              h('p', {
                class: 'empty-state__text',
                text: 'Abra uma conversa no WhatsApp Web e toque em transcrever numa mensagem de voz. O texto aparece aqui e fica só no seu computador.',
              }),
            ),
        },
      ]);
      return;
    }

    if (visible.length === 0) {
      groupsList.sync([
        {
          key: 'no-match',
          sig: 'no-match',
          build: () => h('div', { class: 'empty-state', text: 'Nada encontrado com essa busca.' }),
        },
      ]);
      return;
    }

    const newestFirst = current.settings.transcriptsOrder === 'newest';
    const noun = current.settings.transcriptsGroupBy === 'chat' ? 'conversa' : 'pessoa';

    // While searching, matching groups are shown expanded without touching
    // the user's own open set.
    const searching = query !== '';
    groupsList.sync(
      visible.map((group) => ({
        key: `group:${group.key}`,
        sig: JSON.stringify([
          group.title,
          group.subtitle,
          group.chatId,
          group.lastAt,
          newestFirst,
          format,
          noun,
          searching,
          group.records.map((record) => [record.id, record.text, record.sentAt, record.createdAt, senderLabel(record)]),
        ]),
        build: () => buildGroup(group, searching, newestFirst, noun),
      })),
    );
  }

  function buildGroup(
    group: ReturnType<typeof groupsOf>[number],
    searching: boolean,
    newestFirst: boolean,
    noun: string,
  ): HTMLElement {
    {
      {
        const records = group.records;
        const open = searching || opened.has(group.key);
        const details = h(
          'details',
          { class: 'chat-group', open },
          h(
            'summary',
            { class: 'chat-group__summary' },
            h('span', { class: 'chat-group__title', text: group.title }),
            group.subtitle === null ? null : badge(group.subtitle, 'muted'),
            badge(`${records.length} transcriç${records.length === 1 ? 'ão' : 'ões'}`, 'muted'),
            h('span', { class: 'chat-group__date', text: formatDateTime(group.lastAt) }),
          ),
          h(
            'div',
            { class: 'chat-group__actions' },
            copyButton({
              text: 'Copiar tudo',
              title: `Copia esta ${noun} como texto, ${newestFirst ? 'das mais recentes para as mais antigas' : 'das mais antigas para as mais recentes'}.`,
              copy: () => ctx.actions.copyTranscripts(groupScope(group)),
            }),
            h('button', {
              class: 'button button--quiet button--small',
              type: 'button',
              text: `Baixar ${format}`,
              on: { click: () => ctx.actions.downloadTranscripts(format, groupScope(group)) },
            }),
            group.chatId === null
              ? null
              : h('button', {
                  class: 'button button--danger button--small',
                  type: 'button',
                  text: 'Limpar esta conversa',
                  on: { click: () => ctx.actions.clearTranscripts(group.chatId ?? undefined) },
                }),
          ),
          h('ul', { class: 'transcript-list' }, ...records.map(recordItem)),
        );
        details.addEventListener('toggle', () => {
          // Searching forces groups open: that is not the user's choice.
          if (searching) return;
          if (details.open) opened.add(group.key);
          else opened.delete(group.key);
        });
        return details;
      }
    }
  }

  function recordItem(record: TranscriptRecord): HTMLElement {
    const copy = copyButton({ text: 'Copiar', copy: () => ctx.actions.copyTranscript(record) });
    return h(
      'li',
      { class: 'transcript' },
      h(
        'div',
        { class: 'transcript__head' },
        h('span', { class: 'transcript__sender', text: senderLabel(record) }),
        h('span', { class: 'transcript__time', text: formatDateTime(record.sentAt ?? record.createdAt) }),
        copy,
      ),
      h('p', { class: 'transcript__text', text: record.text }),
    );
  }

  function renderDumpStatuses(current: AppState): void {
    const recent = current.dumps.slice(0, 5);
    if (recent.length === 0) {
      dumpStatusHost.replaceChildren();
      return;
    }
    dumpStatusHost.replaceChildren(
      ...recent.map((dump) => {
        const fraction = dumpProgress(dump);
        const running = dump.state === 'running';
        const summary = `${dump.transcribed} transcrita${dump.transcribed === 1 ? '' : 's'}${
          dump.failed > 0 ? `, ${dump.failed} com falha` : ''
        }${dump.voiceMessagesFound > 0 ? ` de ${dump.voiceMessagesFound} encontradas` : ''}`;

        return h(
          'div',
          { class: `dump-status dump-status--${dump.state}` },
          h(
            'div',
            { class: 'dump-status__head' },
            h('span', { class: 'dump-status__title', text: dump.chatTitle ?? dump.chatId }),
            badge(dumpStateLabel(dump.state), running ? 'accent' : dump.state === 'completed' ? 'success' : 'warning'),
          ),
          running ? progressBar(fraction, { label: 'Progresso da conversa' }) : null,
          h(
            'div',
            { class: 'dump-status__row' },
            h('span', { class: 'muted', text: summary }),
            running
              ? h('button', {
                  class: 'button button--danger button--small',
                  type: 'button',
                  text: 'Cancelar',
                  on: { click: () => ctx.actions.cancelDump(dump.dumpId) },
                })
              : dump.state === 'completed'
                ? copyButton({
                    text: 'Copiar tudo',
                    title: 'Copia as transcrições desta conversa como texto.',
                    copy: () => ctx.actions.copyTranscripts({ chatId: dump.chatId }),
                  })
                : null,
          ),
          dump.error !== undefined
            ? h('p', { class: 'dump-status__error', text: errorMessage(dump.error) })
            : null,
        );
      }),
    );
  }

  return {
    el,
    update(next) {
      // Download progress touches none of this view: skip it, so open
      // dropdowns, scroll and focus survive a model download.
      const previous = state;
      state = next;
      if (
        previous !== null &&
        previous.transcripts === next.transcripts &&
        previous.settings === next.settings &&
        previous.installed === next.installed &&
        previous.models === next.models &&
        previous.dumps === next.dumps &&
        previous.errors === next.errors &&
        previous.connection === next.connection
      ) {
        return;
      }
      if (next.settings.exportFormat !== (formatSelect.dataset.lastSettings ?? '')) {
        formatSelect.dataset.lastSettings = next.settings.exportFormat;
        format = next.settings.exportFormat;
        dumpFormat = next.settings.exportFormat;
        formatSelect.value = format;
        dumpFormatSelect.value = dumpFormat;
      }

      rebuildSelects(next);
      renderDumpForm(next);
      renderHistoryWarning(next);
      renderExportLabel();
      renderError(transcriptsErrorHost, 'transcripts', next);
      renderError(dumpErrorHost, 'dump', next);
      clearAll.disabled = next.transcripts.length === 0;
      downloadAll.disabled = next.transcripts.length === 0;
      copyAll.disabled = next.transcripts.length === 0;
      renderGroups();
      renderDumpStatuses(next);
      if (next.dumps.some((dump) => dump.state === 'running')) dumpCard.open = true;
    },
  };
}