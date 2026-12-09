/**
 * Above the tabs: the first-run card (recommended model, one Baixar button,
 * gone once a model is installed and loaded) and the live automatic queue.
 */

import type { ModelDescriptor } from '@whatsapp-transcribe/core';
import type { QueueChannel } from '../../auto-transcribe/channel';
import {
  DEFAULT_CONTROL,
  EMPTY_SNAPSHOT,
  failedCount,
  pendingCount,
  type QueueControl,
  type FailedEntry,
  type QueueEntry,
  type QueueSnapshot,
} from '../../auto-transcribe/queue';
import { badge, inlineError, progressBar, setProgress } from '../components';
import { h } from '../dom';
import { createKeyedList, setText, type KeyedItem } from '../reconcile';
import {
  clampFraction,
  formatBytes,
  formatDateTime,
  formatPercent,
  modelLanguageSummary,
  pickRecommended,
  supportsLanguage,
} from '../format';
import { needsFirstRunCard, type AppState } from '../state';
import type { View, ViewContext } from '../view';

export interface QuickView extends View {
  dispose(): void;
}

function failureLine(entry: FailedEntry): string {
  const outcome = entry.retryAt === null ? 'desistiu' : 'tenta de novo mais tarde';
  return `${entryLabel(entry)} — ${entry.message} (${outcome})`;
}

function entryLabel(entry: QueueEntry): string {
  const who = entry.senderName?.trim() || entry.chatTitle?.trim() || 'mensagem de voz';
  const when = formatDateTime(entry.sentAt ?? entry.queuedAt);
  return `${who} · ${when}`;
}

export function createQuickView(ctx: ViewContext, channel: QueueChannel | null): QuickView {
  let state: AppState | null = null;
  let snapshot: QueueSnapshot = EMPTY_SNAPSHOT;
  let control: QueueControl = DEFAULT_CONTROL;
  let disposed = false;
  // Until the persisted queue is read, "Fila vazia" would be a lie that flashes.
  let queueLoaded = channel === null;

  const root = h('section', { class: 'quick quick--popup', ariaLabel: 'Estado da transcrição' });

  const unsubscribe =
    channel === null
      ? () => undefined
      : channel.subscribe((change) => {
          if (disposed) return;
          if (change.snapshot !== undefined) {
            snapshot = change.snapshot;
            queueLoaded = true;
          }
          if (change.control !== undefined) control = change.control;
          render();
        });

  if (channel !== null) {
    void Promise.all([channel.readSnapshot(), channel.readControl()])
      .then(([nextSnapshot, nextControl]) => {
        if (disposed) return;
        snapshot = nextSnapshot;
        control = nextControl;
        queueLoaded = true;
        render();
      })
      .catch(() => undefined);
  }

  async function setPaused(paused: boolean): Promise<void> {
    if (channel === null) return;
    try {
      control = await channel.setPaused(paused);
      render();
    } catch {
      ctx.actions.reportError('queue', 'Não foi possível mudar a pausa da fila.', () => void setPaused(paused));
    }
  }

  async function retryFailed(): Promise<void> {
    if (channel === null) return;
    try {
      control = await channel.retryFailed();
      render();
    } catch {
      ctx.actions.reportError('queue', 'Não foi possível tentar de novo.', () => void retryFailed());
    }
  }

  async function clearQueue(): Promise<void> {
    if (channel === null) return;
    try {
      control = await channel.clear();
      render();
    } catch {
      ctx.actions.reportError('queue', 'Não foi possível limpar a fila.', () => void clearQueue());
    }
  }

  /** The model the first-run card is about: the one being set up, else the top recommendation. */
  function subjectModel(current: AppState): ModelDescriptor | null {
    const busyId = current.engineBusyModelId;
    const busy = busyId === null ? undefined : current.models.find((entry) => entry.id === busyId);
    if (busy !== undefined) return busy;
    const downloading = current.models.find((entry) => entry.id in current.downloads);
    return downloading ?? pickRecommended(current.models);
  }

  /**
   * Shown only until a model is installed and loaded. No badges: the button is
   * the call to action and the bar is the download indicator.
   */
  function modelCard(current: AppState): KeyedItem | null {
    if (!needsFirstRunCard(current)) return null;
    const model = subjectModel(current);
    if (model === null) return null;

    const download = current.downloads[model.id];
    const preparing = download === undefined && current.engineBusyModelId === model.id;
    const meta = `${formatBytes(model.sizeBytes)} · ${
      supportsLanguage(model, 'pt') ? 'Entende português' : modelLanguageSummary(model, 2)
    }`;

    const action =
      download !== undefined
        ? h(
            'div',
            { class: 'quick__download' },
            progressBar(0, { label: `Baixando ${model.name}` }),
            h(
              'div',
              { class: 'quick__download-row' },
              h('span', { class: 'quick__hint quick__download-text' }),
              h('button', {
                class: 'button button--quiet button--small',
                type: 'button',
                text: 'Cancelar',
                title: `Cancelar o download de ${model.name}`,
                on: { click: () => ctx.actions.cancelDownload(model.id) },
              }),
            ),
          )
        : preparing
          ? h('span', { class: 'quick__hint', text: 'Preparando o modelo…' })
          : h('button', {
              class: 'button button--primary',
              type: 'button',
              text: 'Baixar',
              title: `Baixa ${model.name} (${formatBytes(model.sizeBytes)}) e passa a usá-lo.`,
              on: { click: () => ctx.actions.startDownload(model.id) },
            });

    const failure = current.errors[`model:${model.id}`];
    const card = h(
      'div',
      { class: 'quick__card quick__card--model', dataset: { modelId: model.id } },
      h('span', { class: 'quick__label', text: 'Modelo recomendado' }),
      h('span', { class: 'quick__value', text: model.name }),
      h('span', { class: 'quick__hint', text: meta }),
      action,
      failure === undefined ? null : inlineError(failure, () => ctx.actions.clearError(`model:${model.id}`)),
    );
    const patch = (element: HTMLElement): void => {
      const live = current.downloads[model.id];
      if (live === undefined) return;
      const bar = element.querySelector<HTMLElement>('.progress');
      if (bar !== null) {
        setProgress(bar, live.totalBytes === 0 ? null : clampFraction(live.receivedBytes / live.totalBytes));
      }
      const text = element.querySelector('.quick__download-text');
      if (text !== null) {
        const percent = live.totalBytes === 0 ? '' : `${formatPercent(clampFraction(live.receivedBytes / live.totalBytes)) ?? ''} · `;
        setText(text, `${percent}${formatBytes(live.receivedBytes)} de ${formatBytes(live.totalBytes)}`);
      }
    };
    patch(card);
    // Live download numbers are patched in place and stay out of the signature.
    const sig = [model.id, model.name, model.sizeBytes, download !== undefined, preparing, failure?.text ?? ''].join('|');
    return { key: 'model', sig, build: () => card, patch };
  }

  function queueCard(current: AppState): KeyedItem {
    const mode = current.settings.autoTranscribe;
    const queueError = current.errors.queue;
    const auto = mode !== 'manual';
    const pending = pendingCount(snapshot);
    const running = snapshot.running;
    const paused = control.paused;
    const blocked = snapshot.blocked === 'model';

    const scan = snapshot.scan;
    const scanLine =
      scan === null
        ? null
        : `Varrendo ${scan.total} ${scan.total === 1 ? 'conversa' : 'conversas'} (${scan.done} lidas) / ${pending} ${pending === 1 ? 'áudio' : 'áudios'} na fila`;

    const status = blocked
      ? 'Parada: instale um modelo para continuar.'
      : paused
        ? 'Pausada.'
        : running !== null
          ? `Transcrevendo: ${entryLabel(running)}`
          : pending === 0
            ? 'Fila vazia.'
            : `${pending} na fila. A próxima começa em instantes.`;

    // Notes that failed are never silently dropped: show why, newest first.
    const queuedKeys = new Set(snapshot.items.map((entry) => entry.key));
    if (snapshot.running !== null) queuedKeys.add(snapshot.running.key);
    const failures = snapshot.failed.filter((entry) => !queuedKeys.has(entry.key));
    const failureBlock =
      failures.length === 0
        ? null
        : h(
            'div',
            { class: 'quick__failures' },
            h('span', {
              class: 'quick__value quick__value--text',
              text: `${failedCount(snapshot)} ${failures.length === 1 ? 'mensagem falhou' : 'mensagens falharam'}:`,
            }),
            ...failures.slice(0, 3).map((entry) => h('span', { class: 'quick__failure', text: failureLine(entry) })),
          );

    const actions =
      channel === null || !auto
        ? null
        : h(
            'div',
            { class: 'quick__actions' },
            h('button', {
              class: 'button button--secondary button--small',
              type: 'button',
              text: paused ? 'Retomar' : 'Pausar',
              on: { click: () => void setPaused(!paused) },
            }),
            failures.length === 0
              ? null
              : h('button', {
                  class: 'button button--secondary button--small',
                  type: 'button',
                  text: 'Tentar de novo',
                  title: 'Põe as mensagens que falharam de volta na fila agora.',
                  on: { click: () => void retryFailed() },
                }),
            h('button', {
              class: 'button button--quiet button--small',
              type: 'button',
              text: 'Limpar fila',
              title: 'Esvazia a fila e a lista de falhas. O que já foi transcrito fica.',
              disabled: pending === 0 && failures.length === 0,
              on: { click: () => void clearQueue() },
            }),
          );

    const build = (): HTMLElement => h(
      'div',
      { class: 'quick__card quick__card--queue' },
      h(
        'div',
        { class: 'quick__row' },
        h('span', { class: 'quick__label', text: 'Automático' }),
        auto
          ? badge(paused ? 'Pausado' : `${pending} na fila`, paused ? 'warning' : 'accent')
          : badge('Manual', 'muted'),
      ),
      auto
        ? h('span', { class: 'quick__value quick__value--text', text: status })
        : h('span', {
            class: 'quick__value quick__value--text',
            text: 'Desligada: só as mensagens em que você tocar em transcrever.',
          }),
      auto
        ? null
        : h('button', {
            class: 'button button--secondary button--small',
            type: 'button',
            text: 'Ativar automático',
            title: 'Passa a transcrever as mensagens de voz da conversa aberta, uma de cada vez.',
            on: { click: () => ctx.actions.updateSettings({ autoTranscribe: 'auto' }) },
          }),
      scanLine === null ? null : h('span', { class: 'quick__hint quick__scan', text: scanLine }),
      failureBlock,
      actions,
      queueError === undefined ? null : inlineError(queueError, () => ctx.actions.clearError('queue')),
    );
    const sig = [
      queueError?.text ?? '',
      mode,
      status,
      scanLine ?? '',
      paused,
      pending,
      channel === null,
      failures.map(failureLine).join('\n'),
      failedCount(snapshot),
    ].join('|');
    return { key: 'queue', sig, build };
  }

  const cards = h('div', { class: 'quick__cards' });
  const keyedCards = createKeyedList(cards);
  let attached = false;

  function render(): void {
    const current = state;
    if (current === null) return;

    const model = modelCard(current);
    keyedCards.sync([...(model === null ? [] : [model]), ...(queueLoaded ? [queueCard(current)] : [])]);
    if (!attached) {
      attached = true;
      root.append(cards);
    }
  }

  return {
    el: root,
    update(next) {
      state = next;
      render();
    },
    dispose() {
      disposed = true;
      unsubscribe();
    },
  };
}