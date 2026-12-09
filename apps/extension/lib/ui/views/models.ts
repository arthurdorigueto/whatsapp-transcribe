/**
 * Model picker, in the spirit of the Handy app: one scannable row per model,
 * grouped as in use / recommended / installed / others (Portuguese-capable
 * models first), with search, a language filter (Portuguese preselected),
 * a state and a single action per row, and progress for a running download.
 * "Usar este modelo" only exists with more than one model installed: a single
 * installed model is simply the one in use.
 */

import type { InstalledModelInfo, ModelDescriptor } from '@whatsapp-transcribe/core';
import {
  LANGUAGE_FILTER_ALL,
  availableLanguages,
  formatBytes,
  formatPercent,
  isRecommended,
  languageLabel,
  licenseLabel,
  modelLanguageSummary,
  modelRisk,
  visibleModels,
} from '../format';
import { badge, field, inlineError, progressBar, setProgress } from '../components';
import { h, options } from '../dom';
import { createKeyedList, setText, type KeyedItem } from '../reconcile';
import type { AppState, DownloadState } from '../state';
import type { View, ViewContext } from '../view';

export function createModelsView(ctx: ViewContext): View {
  let state: AppState | null = null;
  let query = '';
  let language = 'pt';
  let languageTouched = false;

  const search = h('input', {
    class: 'input input--search',
    type: 'search',
    placeholder: 'Buscar modelo…',
    on: {
      input: () => {
        query = search.value;
        renderList();
      },
    },
  });

  const languageSelect = h('select', {
    class: 'select',
    on: {
      change: () => {
        language = languageSelect.value;
        languageTouched = true;
        renderList();
      },
    },
  });

  const refreshButton = h('button', {
    class: 'button button--quiet button--small',
    type: 'button',
    text: 'Atualizar lista',
    title: 'Busca a lista de modelos mais recente do catálogo.',
    on: { click: () => ctx.actions.refreshCatalog() },
  });

  const storageLine = h('p', { class: 'storage-line' });
  const catalogStatus = h('span', { class: 'catalog-status' });
  const catalogError = h('div', { class: 'catalog-error' });
  let catalogErrorSig = '';
  const resultCount = h('p', { class: 'result-count' });
  resultCount.setAttribute('aria-live', 'polite');
  const list = h('ul', { class: 'model-list' });
  const keyedList = createKeyedList(list);

  const el = h(
    'section',
    { class: 'view view--models' },
    h(
      'div',
      { class: 'toolbar toolbar--models' },
      field('Buscar modelo', search),
      field('Idioma', languageSelect),
    ),
    h('div', { class: 'list-meta' }, resultCount, storageLine, catalogStatus, refreshButton),
    catalogError,
    list,
  );

  /** The refresh result sits quietly next to the button; a failure gets a retry line. */
  function renderCatalogFeedback(current: AppState): void {
    const text = current.catalogStatus ?? '';
    if (catalogStatus.textContent !== text) catalogStatus.textContent = text;
    const failure = current.errors.catalog;
    const sig = failure?.text ?? '';
    if (sig === catalogErrorSig) return;
    catalogErrorSig = sig;
    catalogError.replaceChildren(
      ...(failure === undefined ? [] : [inlineError(failure, () => ctx.actions.clearError('catalog'))]),
    );
  }

  function renderStorage(current: AppState): void {
    const installedBytes = current.installed.reduce((sum, model) => sum + model.bytes, 0);
    const count = current.installed.length;
    storageLine.textContent =
      count === 0
        ? 'Nenhum modelo instalado'
        : `${count} instalado${count === 1 ? '' : 's'} · ${formatBytes(installedBytes)} no disco`;
  }

  function rebuildLanguages(current: AppState): void {
    const codes = availableLanguages(current.models);
    const entries = [
      { value: 'pt', label: 'Português' },
      ...codes
        .filter((code) => code !== 'pt')
        .map((code) => ({ value: code, label: languageLabel(code) })),
      { value: LANGUAGE_FILTER_ALL, label: 'Todos os idiomas' },
    ];
    if (!codes.includes('pt')) entries.shift();
    const previous = language;
    languageSelect.replaceChildren(...options(entries));
    const stillValid =
      previous === LANGUAGE_FILTER_ALL || entries.some((entry) => entry.value === previous);
    if (!languageTouched && codes.includes('pt')) language = 'pt';
    else language = stillValid ? previous : codes.includes('pt') ? 'pt' : LANGUAGE_FILTER_ALL;
    languageSelect.value = language;
  }

  function installedFor(current: AppState, modelId: string): InstalledModelInfo | undefined {
    return current.installed.find((entry) => entry.descriptor.id === modelId);
  }

  function capabilities(model: ModelDescriptor): string[] {
    // Only what tells models apart: nearly all of them detect the language and
    // give timestamps, so listing that on every row would just be noise.
    return [
      model.capabilities.streaming ? 'Ao vivo' : null,
      model.capabilities.translate ? 'Traduz' : null,
    ].filter((entry): entry is string => entry !== null);
  }

  type Group = 'active' | 'recommended' | 'installed' | 'other';

  const GROUP_TITLES: Readonly<Record<Group, string>> = {
    active: 'Em uso',
    recommended: 'Recomendados para português',
    installed: 'Instalados',
    other: 'Outros modelos',
  };

  function groupOf(current: AppState, model: ModelDescriptor): Group {
    const activeId = current.settings.modelId ?? current.engine?.modelId ?? null;
    if (activeId === model.id) return 'active';
    if (isRecommended(model)) return 'recommended';
    if (installedFor(current, model.id) !== undefined) return 'installed';
    return 'other';
  }

  /** Live download numbers; the only part of a row that changes while it downloads. */
  function patchRow(progress: HTMLElement, download: DownloadState | undefined): void {
    if (download === undefined) return;
    const fraction = download.totalBytes > 0 ? download.receivedBytes / download.totalBytes : null;
    const bar = progress.querySelector<HTMLElement>('.progress');
    if (bar !== null) setProgress(bar, fraction);
    const text = progress.querySelector('.model__progress-text');
    if (text !== null) {
      setText(
        text,
        download.totalBytes > 0
          ? `${formatPercent(fraction) ?? ''} · ${formatBytes(download.receivedBytes)} de ${formatBytes(download.totalBytes)}`
          : formatBytes(download.receivedBytes),
      );
    }
  }

  function modelRow(current: AppState, model: ModelDescriptor, group: Group): HTMLElement {
    const installed = installedFor(current, model.id);
    const active = group === 'active';
    const download = current.downloads[model.id];
    const risk = modelRisk(model.sizeBytes);
    const busy = current.engineBusyModelId === model.id;

    const state: HTMLElement[] = [];
    if (installed && !active) state.push(badge('Instalado', 'muted'));
    if (risk !== 'ok') state.push(badge('Pesado', 'warning'));

    const actions = h('div', { class: 'model__actions' });
    if (download || busy) {
      // Downloading or loading this very model: the only action is to stop it.
      actions.append(
        h('button', {
          class: 'button button--quiet button--small',
          type: 'button',
          text: 'Cancelar',
          title: download ? `Cancelar o download de ${model.name}` : `Cancelar o carregamento de ${model.name}`,
          on: {
            click: () =>
              download ? ctx.actions.cancelDownload(model.id) : ctx.actions.cancelLoad(model.id),
          },
        }),
      );
    } else if (installed) {
      if (!active && current.installed.length > 1) {
        actions.append(
          h('button', {
            class: 'button button--primary button--small',
            type: 'button',
            text: 'Usar este modelo',
            on: { click: () => ctx.actions.useModel(model.id) },
          }),
        );
      }
      actions.append(
        h('button', {
          class: 'button button--quiet button--small',
          type: 'button',
          text: 'Excluir',
          title: active
            ? 'Excluir o modelo em uso (pede confirmação)'
            : 'Apagar o modelo do computador',
          on: { click: () => ctx.actions.removeModel(model.id) },
        }),
      );
    } else {
      actions.append(
        h('button', {
          class: 'button button--secondary button--small',
          type: 'button',
          text: 'Baixar',
          title: `Baixar ${model.name} (${formatBytes(model.sizeBytes)})`,
          on: { click: () => ctx.actions.startDownload(model.id) },
        }),
      );
    }

    const progress = download
      ? h(
          'div',
          { class: 'model__progress' },
          progressBar(null, { label: `Download de ${model.name}` }),
          h('span', { class: 'model__progress-text' }),
        )
      : null;
    if (progress !== null) patchRow(progress, download);

    const warning =
      risk === 'unsupported'
        ? 'Grande demais para o motor atual rodar no navegador; deve falhar ao carregar.'
        : risk === 'risky'
          ? 'Acima de 1,5 GB pode faltar memória no navegador. Prefira um modelo menor.'
          : null;

    const caps = capabilities(model);
    const failure = current.errors[`model:${model.id}`];

    return h(
      'li',
      {
        class: `model model--${group}`,
        dataset: {
          modelId: model.id,
          ...(active ? { active: 'true' } : {}),
          ...(installed ? { installed: 'true' } : {}),
          ...(download ? { downloading: 'true' } : {}),
        },
      },
      h(
        'div',
        { class: 'model__main' },
        h(
          'div',
          { class: 'model__head' },
          h('h3', { class: 'model__name', text: model.name }),
          state.length > 0 ? h('div', { class: 'model__badges' }, ...state) : null,
        ),
        h(
          'p',
          { class: 'model__meta' },
          h('span', { class: 'model__size', text: formatBytes(model.sizeBytes) }),
          h('span', { class: 'model__value', text: modelLanguageSummary(model, 3) }),
          h('span', { class: 'model__license', text: licenseLabel(model.license) }),
        ),
        caps.length > 0
          ? h('div', { class: 'model__chips' }, ...caps.map((cap) => h('span', { class: 'chip', text: cap })))
          : null,
        warning !== null ? h('p', { class: 'model__warning', text: warning }) : null,
      ),
      actions,
      progress,
      failure === undefined
        ? null
        : h('div', { class: 'model__error' }, inlineError(failure, () => ctx.actions.clearError(`model:${model.id}`))),
    );
  }

  /** Everything a row shows except live download numbers (those are patched). */
  function rowSig(current: AppState, model: ModelDescriptor, group: Group): string {
    const download = current.downloads[model.id];
    return [
      group,
      installedFor(current, model.id) !== undefined,
      download === undefined ? 'idle' : download.totalBytes > 0 ? 'known' : 'unknown',
      current.engineBusyModelId === model.id,
      model.name,
      model.sizeBytes,
      model.license,
      modelLanguageSummary(model, 3),
      capabilities(model).join(','),
      current.errors[`model:${model.id}`]?.text ?? '',
    ].join('|');
  }

  function renderList(): void {
    const current = state;
    if (current === null) return;

    const installedIds = current.installed.map((entry) => entry.descriptor.id);
    const activeId = current.settings.modelId ?? current.engine?.modelId ?? null;
    const matches = visibleModels(current.models, { query, language, installedIds, activeId });

    setText(
      resultCount,
      matches.length === current.models.length
        ? `${current.models.length} modelos`
        : `${matches.length} de ${current.models.length} modelos`,
    );

    if (current.models.length === 0 && current.connection === 'connecting') {
      // Same footprint as the real rows, so nothing jumps when the catalog lands.
      keyedList.sync(
        Array.from({ length: 5 }, (_, index) => ({
          key: `skeleton:${index}`,
          sig: 'skeleton',
          build: () => h('li', { class: 'model model--skeleton', ariaLabel: 'Carregando' }),
        })),
      );
      setText(resultCount, 'Carregando modelos…');
      return;
    }

    if (current.models.length === 0) {
      keyedList.sync([
        {
          key: 'empty:catalog',
          sig: String(current.catalogBusy),
          build: () =>
            h(
              'li',
              { class: 'empty-state' },
              h('p', { class: 'empty-state__title', text: 'Catálogo ainda vazio' }),
              h('p', {
                class: 'empty-state__text',
                text: 'Os modelos vêm do mesmo catálogo do app Handy. Toque no botão para buscar a lista.',
              }),
              h(
                'div',
                { class: 'empty-state__actions' },
                h('button', {
                  class: 'button button--primary',
                  type: 'button',
                  text: 'Atualizar lista',
                  disabled: current.catalogBusy,
                  on: { click: () => ctx.actions.refreshCatalog() },
                }),
              ),
            ),
        },
      ]);
      return;
    }

    if (matches.length === 0) {
      const noText =
        language === LANGUAGE_FILTER_ALL
          ? 'Tente outra busca.'
          : `Nenhum modelo em ${languageLabel(language)} corresponde à busca.`;
      keyedList.sync([
        {
          key: 'empty:filters',
          sig: noText,
          build: () =>
            h(
              'li',
              { class: 'empty-state' },
              h('p', { class: 'empty-state__title', text: 'Nenhum modelo com esses filtros' }),
              h('p', { class: 'empty-state__text', text: noText }),
              h(
                'div',
                { class: 'empty-state__actions' },
                h('button', {
                  class: 'button button--secondary',
                  type: 'button',
                  text: 'Limpar filtros',
                  on: {
                    click: () => {
                      query = '';
                      search.value = '';
                      language = LANGUAGE_FILTER_ALL;
                      languageSelect.value = language;
                      renderList();
                    },
                  },
                }),
              ),
            ),
        },
      ]);
      return;
    }

    // `visibleModels` already sorts by group, so each heading is emitted once.
    const counts = new Map<Group, number>();
    const grouped = matches.map((model) => ({ model, group: groupOf(current, model) }));
    for (const { group } of grouped) counts.set(group, (counts.get(group) ?? 0) + 1);

    const items: KeyedItem[] = [];
    let lastGroup: Group | null = null;
    for (const { model, group } of grouped) {
      if (group !== lastGroup) {
        const count = counts.get(group) ?? 0;
        items.push({
          key: `group:${group}`,
          sig: `${group}|${count}`,
          build: () =>
            h(
              'li',
              { class: 'model-group', role: 'presentation' },
              h('span', { class: 'model-group__title', text: GROUP_TITLES[group] }),
              group === 'active' ? null : h('span', { class: 'model-group__count', text: String(count) }),
            ),
        });
        lastGroup = group;
      }
      items.push({
        key: `model:${model.id}`,
        sig: rowSig(current, model, group),
        build: () => modelRow(current, model, group),
        patch: (row) => {
          const progress = row.querySelector<HTMLElement>('.model__progress');
          if (progress !== null) patchRow(progress, current.downloads[model.id]);
        },
      });
    }
    keyedList.sync(items);
  }

  return {
    el,
    update(next) {
      const modelsChanged =
        state === null ||
        state.models !== next.models ||
        state.installed !== next.installed ||
        state.settings.modelId !== next.settings.modelId;

      state = next;
      if (modelsChanged) rebuildLanguages(next);
      renderStorage(next);
      refreshButton.disabled = next.catalogBusy;
      renderCatalogFeedback(next);
      refreshButton.textContent = next.catalogBusy ? 'Atualizando…' : 'Atualizar lista';
      renderList();
    },
  };
}
