/**
 * Popup controller: layout, tabs, status strip, events and every
 * `UiActions` implementation. Views stay dumb; all background traffic goes
 * through the injected `UiTransport`.
 */

import {
  RPC_PROTOCOL_VERSION,
  createOrderedExporter,
  exportFileName,
  type ExportDocument,
  type ExportFormat,
  type ExportedFile,
  type InstalledModelInfo,
  type ModelDescriptor,
  type SerializedError,
  type Settings,
  type TranscriptRecord,
  type UiEvents,
  type UiMethods,
  type UiHandshake,
} from '@whatsapp-transcribe/core';
import type { QueueChannel } from '../auto-transcribe/channel';
import { PRODUCT_NAME } from '../product';
import { copyText, downloadFile } from './browser-actions';
import { confirmDialog } from './components';
import { connectRuntimeUi, type UiTransport } from './client';
import { h } from './dom';
import { setText } from './reconcile';
import {
  errorMessage,
  formatBytes,
  modelRisk,
  selectTranscripts,
  sortTranscripts,
  type TranscriptScope,
} from './format';
import {
  Store,
  createInitialState,
  cacheState,
  restoreCachedState,
  withDump,
  withDownload,
  withInstalled,
  withoutDownload,
  withError,
  withoutError,
  type AppState,
  type TabId,
} from './state';
import {
  applyTheme,
  loadThemePreference,
  nextTheme,
  saveThemePreference,
  themeButtonLabel,
  themeButtonTitle,
  type ThemePreference,
} from './theme';
import type { UiActions } from './ui-actions';
import { createModelsView } from './views/models';
import { createQuickView } from './views/quick';
import { createSettingsView } from './views/settings';
import { createTranscriptsView } from './views/transcripts';

const CATALOG_STATUS_TTL_MS = 8_000;
const TABS: readonly { id: TabId; label: string }[] = [
  { id: 'transcripts', label: 'Transcrições' },
  { id: 'models', label: 'Modelos' },
  { id: 'settings', label: 'Configurações' },
];

export interface MountOptions {
  /** In-memory fake for development; omitted means the real background port. */
  readonly transport?: UiTransport;
  /**
   * Persisted transcription queue, shown on the popup's first screen. The popup
   * passes the browser-backed channel; the harness passes a memory one.
   */
  readonly queue?: QueueChannel;
  /**
   * Where the last known models/settings are kept, so reopening the popup paints
   * them before the background answers. Omitted (tests) means no cache.
   */
  readonly cache?: Storage | null;
}

export interface MountedApp {
  dispose(): void;
}

function describeError(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error) {
    return errorMessage(error as SerializedError);
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

export function mountApp(root: HTMLElement, options: MountOptions): MountedApp {
  const cache = options.cache ?? null;
  const store = new Store(restoreCachedState(createInitialState(), cache));
  const overlay = h('div', { class: 'overlay', ariaLabel: 'Diálogos' });
  const unsubscribers: (() => void)[] = [];
  let transport: UiTransport | null = null;
  let disposed = false;
  let catalogTimer: number | null = null;
  let theme: ThemePreference = loadThemePreference();
  /** Bumped by every load/cancel so a late `engine.load` answer can be ignored. */
  let loadToken = 0;
  /** Download progress waiting for the next flush (at most ~4 renders a second). */
  const pendingProgress = new Map<string, { modelId: string; receivedBytes: number; totalBytes: number }>();
  let progressTimer: number | null = null;

  /* ---- Actions --------------------------------------------------------- */

  /** Real failures only, shown inline in the place that owns the scope. */
  function fail(scope: string, error: unknown, retry?: () => void): void {
    store.set((state) =>
      withError(state, scope, { text: describeError(error), ...(retry === undefined ? {} : { retry }) }),
    );
  }

  function clearError(scope: string): void {
    store.set((state) => withoutError(state, scope));
  }

  async function ask<K extends keyof UiMethods & string>(
    method: K,
    params: UiMethods[K]['params'],
  ): Promise<UiMethods[K]['result']> {
    if (transport === null) throw new Error('Sem conexão com o serviço da extensão.');
    return transport.request(method, params);
  }

  async function refreshSettings(): Promise<void> {
    const settings = await ask('settings.get', {});
    store.set({ settings });
  }

  async function refreshInstalled(): Promise<void> {
    const [installed, storage] = await Promise.all([
      ask('models.installed', {}),
      ask('models.storage', {}),
    ]);
    store.set({ installed, storage });
  }

  async function refreshTranscripts(): Promise<void> {
    const transcripts = await ask('transcripts.list', {});
    store.set({ transcripts });
  }

  async function refreshDumps(): Promise<void> {
    const dumps = await ask('dump.list', {});
    store.set({ dumps });
  }

  async function refreshEngine(): Promise<void> {
    const engine = await ask('engine.status', {});
    store.set({ engine });
  }

  async function hydrate(): Promise<void> {
    store.set({ connection: 'connecting', connectionError: null });
    try {
      const handshake: UiHandshake = await ask('ui.ping', { protocol: RPC_PROTOCOL_VERSION });
      store.set({ connection: 'ready', connectionError: null, extensionVersion: handshake.extensionVersion });
    } catch (error) {
      store.set({ connection: 'offline', connectionError: describeError(error) });
      return;
    }

    const results = await Promise.allSettled([
      ask('settings.get', {}),
      ask('models.available', {}),
      ask('models.installed', {}),
      ask('models.storage', {}),
      ask('engine.status', {}),
      ask('transcripts.list', {}),
      ask('dump.list', {}),
    ]);
    const [settings, models, installed, storage, engine, transcripts, dumps] = results;

    store.set({
      ...(installed.status === 'fulfilled' ? { hydrated: true } : {}),
      ...(settings.status === 'fulfilled' ? { settings: settings.value } : {}),
      ...(models.status === 'fulfilled' ? { models: models.value } : {}),
      ...(installed.status === 'fulfilled' ? { installed: installed.value } : {}),
      ...(storage.status === 'fulfilled' ? { storage: storage.value } : {}),
      ...(engine.status === 'fulfilled' ? { engine: engine.value } : {}),
      ...(transcripts.status === 'fulfilled' ? { transcripts: transcripts.value } : {}),
      ...(dumps.status === 'fulfilled' ? { dumps: dumps.value } : {}),
    });

    activateSoleModel();

    const failed = results.filter((result) => result.status === 'rejected');
    if (failed.length === results.length) {
      const first = failed[0] as PromiseRejectedResult;
      store.set({ connection: 'offline', connectionError: describeError(first.reason) });
    }
  }

  function modelById(id: string): ModelDescriptor | undefined {
    return store.get().models.find((model) => model.id === id);
  }

  async function startDownload(modelId: string, model: ModelDescriptor | undefined): Promise<void> {
    const risk = modelRisk(model?.sizeBytes ?? 0);
    const name = model?.name ?? modelId;
    const size = formatBytes(model?.sizeBytes ?? 0);

    if (risk === 'unsupported') {
      const proceed = await confirmDialog(overlay, {
        title: 'Modelo grande demais para o navegador',
        message: `${name} ocupa ${size}. Navegadores não conseguem carregar modelos acima de ~3,5 GB na memória; o download provavelmente não vai servir para transcrever. Baixar mesmo assim?`,
        confirmLabel: 'Baixar mesmo assim',
        danger: true,
      });
      if (!proceed) return;
    } else if (risk === 'risky') {
      const proceed = await confirmDialog(overlay, {
        title: 'Modelo pesado',
        message: `${name} ocupa ${size}. Pode ficar lento, consumir muita memória ou não carregar neste navegador. Se der problema, escolha um modelo menor. Continuar?`,
        confirmLabel: 'Continuar',
      });
      if (!proceed) return;
    }

    try {
      clearError(`model:${modelId}`);
      store.set((state) => withDownload(state, { modelId, receivedBytes: 0, totalBytes: model?.sizeBytes ?? 0 }));
      await ask('models.download', { modelId });
    } catch (error) {
      dropPendingProgress(modelId);
      store.set((state) => withoutDownload(state, modelId));
      fail(`model:${modelId}`, error, () => void startDownload(modelId, model));
    }
  }

  async function removeModel(modelId: string): Promise<void> {
    const model = modelById(modelId);
    const name = model?.name ?? modelId;
    const before = store.get();
    const active = before.settings.modelId === modelId || before.engine?.modelId === modelId;
    const remaining = before.installed.filter((entry) => entry.descriptor.id !== modelId).length;
    const proceed = await confirmDialog(overlay, {
      title: 'Excluir modelo',
      message: active
        ? remaining === 1
          ? `${name} é o modelo ativo. Excluir agora troca para o outro modelo instalado. Excluir?`
          : `${name} é o modelo ativo. Excluir agora descarrega o motor e as transcrições param até você escolher outro modelo. Excluir?`
        : `Excluir ${name} do computador? Você pode baixar de novo depois.`,
      confirmLabel: 'Excluir',
      danger: true,
    });
    if (!proceed) return;

    try {
      const current = store.get();
      if (current.settings.modelId === modelId || current.engine?.modelId === modelId || current.engineBusyModelId === modelId) {
        // Stop any pending load and free the engine before the files go away.
        loadToken += 1;
        await ask('engine.unload', {}).catch(() => undefined);
        store.set({ engineBusyModelId: null });
      }
      await ask('models.remove', { modelId });
      if (store.get().settings.modelId === modelId) {
        const settings = await ask('settings.set', { modelId: null });
        store.set({ settings });
      }
    } catch (error) {
      fail(`model:${modelId}`, error, () => void removeModel(modelId));
    } finally {
      // Whatever happened, show what the background really has now.
      await Promise.allSettled([refreshInstalled(), refreshEngine(), refreshSettings()]);
      activateSoleModel();
    }
  }

  async function cancelLoad(modelId: string): Promise<void> {
    if (store.get().engineBusyModelId !== modelId) return;
    loadToken += 1;
    store.set({ engineBusyModelId: null });
    try {
      await ask('engine.unload', {});
    } catch (error) {
      fail(`model:${modelId}`, error);
    } finally {
      await refreshEngine().catch(() => undefined);
    }
  }

  async function useModel(modelId: string, automatic = false): Promise<void> {
    const model = modelById(modelId);
    if (!automatic && model !== undefined && modelRisk(model.sizeBytes) !== 'ok') {
      const proceed = await confirmDialog(overlay, {
        title: 'Carregar modelo pesado?',
        message: `${model.name} ocupa ${formatBytes(model.sizeBytes)} e pode demorar ou falhar ao carregar no navegador. Tentar mesmo assim?`,
        confirmLabel: 'Carregar',
      });
      if (!proceed) return;
    }

    const token = ++loadToken;
    store.set({ engineBusyModelId: modelId });
    clearError(`model:${modelId}`);
    try {
      const engine = await ask('engine.load', { modelId });
      if (token !== loadToken) return; // cancelled or model removed meanwhile
      const settings = await ask('settings.set', { modelId });
      if (token !== loadToken) return;
      store.set({ engine, settings, engineBusyModelId: null });
    } catch (error) {
      if (token !== loadToken) return;
      store.set({ engineBusyModelId: null });
      fail(`model:${modelId}`, error, () => void useModel(modelId, automatic));
      await refreshEngine().catch(() => undefined);
    }
  }

  /**
   * One installed model and none active: it is the one in use by default (the
   * models tab offers no "Usar este modelo" for a single model). Covers the
   * first download, deleting down to one model, and a download that finished
   * while the popup was closed.
   */
  function activateSoleModel(): void {
    const state = store.get();
    if (state.connection !== 'ready' || state.engineBusyModelId !== null) return;
    if (state.settings.modelId !== null) return;
    const [only, ...rest] = state.installed;
    if (only === undefined || rest.length > 0) return;
    void useModel(only.descriptor.id, true);
  }

  async function refreshModels(): Promise<void> {
    const models = await ask('models.available', {});
    store.set({ models });
  }

  function showCatalogStatus(text: string | null): void {
    if (catalogTimer !== null) window.clearTimeout(catalogTimer);
    catalogTimer = null;
    store.set({ catalogStatus: text });
    if (text !== null) {
      catalogTimer = window.setTimeout(() => {
        catalogTimer = null;
        store.set({ catalogStatus: null });
      }, CATALOG_STATUS_TTL_MS);
    }
  }

  async function refreshCatalog(): Promise<void> {
    clearError('catalog');
    store.set({ catalogBusy: true });
    try {
      await ask('catalog.refresh', {});
      store.set({ catalogBusy: false });
      await refreshModels();
      showCatalogStatus('Atualizada há instantes');
    } catch (error) {
      store.set({ catalogBusy: false });
      fail('catalog', error, () => void refreshCatalog());
    }
  }

  async function updateSettings(patch: Partial<Settings>): Promise<void> {
    try {
      clearError('settings');
      const settings = await ask('settings.set', patch);
      store.set({ settings });
    } catch (error) {
      fail('settings', error, () => void updateSettings(patch));
      await refreshSettings().catch(() => undefined);
    }
  }

  /** Title shown in the header of a scoped export, matching the rendered group. */
  function scopeTitle(records: readonly TranscriptRecord[], scope?: TranscriptScope): string | null {
    const first = records[0];
    if (first === undefined || scope === undefined) return null;
    if (scope.senderKey !== undefined) {
      return first.outgoing ? 'Você' : first.senderName?.trim() || 'Participante';
    }
    return first.chatTitle?.trim() || null;
  }

  /**
   * Records selected by a scope, already in the order the transcripts page is
   * showing, so copies and downloads never disagree with what the user sees.
   */
  function transcriptSelection(scope?: TranscriptScope): {
    records: TranscriptRecord[];
    order: 'chronological' | 'reverse';
  } {
    const current = store.get();
    return {
      records: sortTranscripts(selectTranscripts(current.transcripts, scope), current.settings.transcriptsOrder),
      order: current.settings.transcriptsOrder === 'oldest' ? 'chronological' : 'reverse',
    };
  }

  function exportSelection(format: ExportFormat, scope?: TranscriptScope): ExportedFile {
    const current = store.get();
    const { records, order } = transcriptSelection(scope);
    const modelId = current.settings.modelId;
    const document: ExportDocument = {
      chatTitle: scopeTitle(records, scope),
      generatedAt: new Date().toISOString(),
      modelName: modelId === null ? null : (modelById(modelId)?.name ?? null),
      records,
    };
    const exporter = createOrderedExporter(format, order);
    return {
      filename: exportFileName(format, document.generatedAt),
      mimeType: exporter.mimeType,
      contents: exporter.serialize(document),
    };
  }

  /** Resolves true when something was copied; the button itself says "Copiado". */
  async function copyTranscripts(scope?: TranscriptScope): Promise<boolean> {
    try {
      const file = exportSelection('txt', scope);
      if (file.contents.trim() === '') return false;
      return await copyText(file.contents);
    } catch (error) {
      fail('transcripts', error);
      return false;
    }
  }

  async function downloadTranscripts(format: ExportFormat, scope?: TranscriptScope): Promise<void> {
    try {
      clearError('transcripts');
      downloadFile(exportSelection(format, scope));
    } catch (error) {
      fail('transcripts', error, () => void downloadTranscripts(format, scope));
    }
  }

  async function clearTranscripts(chatId?: string): Promise<void> {
    const proceed = await confirmDialog(overlay, {
      title: chatId === undefined ? 'Apagar todas as transcrições' : 'Apagar esta conversa',
      message:
        chatId === undefined
          ? 'Todas as transcrições salvas neste computador serão apagadas. Os áudios não são apagados do WhatsApp. Continuar?'
          : 'As transcrições salvas desta conversa serão apagadas. Os áudios continuam no WhatsApp. Continuar?',
      confirmLabel: 'Apagar',
      danger: true,
    });
    if (!proceed) return;

    try {
      const result = await ask('transcripts.clear', chatId === undefined ? {} : { chatId });
      store.set((state) => ({
        transcripts: chatId === undefined ? [] : state.transcripts.filter((record) => record.chatId !== chatId),
      }));
      void result;
      await refreshTranscripts().catch(() => undefined);
    } catch (error) {
      fail('transcripts', error, () => void clearTranscripts(chatId));
    }
  }

  async function startDump(startOptions: UiMethods['dump.start']['params']): Promise<void> {
    try {
      clearError('dump');
      const dump = await ask('dump.start', startOptions);
      store.set((state) => withDump(state, dump));
    } catch (error) {
      fail('dump', error, () => void startDump(startOptions));
    }
  }

  async function cancelDump(dumpId: string): Promise<void> {
    try {
      await ask('dump.cancel', { dumpId });
      await refreshDumps();
    } catch (error) {
      fail('dump', error);
    }
  }

  const PROGRESS_FLUSH_MS = 250;

  function flushProgress(): void {
    if (progressTimer !== null) window.clearTimeout(progressTimer);
    progressTimer = null;
    if (pendingProgress.size === 0 || disposed) return;
    const batch = [...pendingProgress.values()];
    pendingProgress.clear();
    store.set((state) => batch.reduce((next, progress) => withDownload(next, progress), state));
  }

  function dropPendingProgress(modelId: string): void {
    pendingProgress.delete(modelId);
    if (pendingProgress.size === 0 && progressTimer !== null) {
      window.clearTimeout(progressTimer);
      progressTimer = null;
    }
  }

  /** Progress events arrive far faster than anyone can read; render ~4 a second. */
  function onProgress(progress: { modelId: string; receivedBytes: number; totalBytes: number }): void {
    if (!(progress.modelId in store.get().downloads)) {
      store.set((state) => withDownload(state, progress)); // first one shows right away
      return;
    }
    pendingProgress.set(progress.modelId, progress);
    if (progressTimer === null) progressTimer = window.setTimeout(flushProgress, PROGRESS_FLUSH_MS);
  }

  const actions: UiActions = {
    setTab(tab) {
      setTab(tab);
    },
    reportError: fail,
    clearError,

    startDownload(modelId) {
      void startDownload(modelId, modelById(modelId));
    },
    cancelDownload(modelId) {
      void (async () => {
        dropPendingProgress(modelId);
        try {
          await ask('models.cancel-download', { modelId });
        } catch (error) {
          fail(`model:${modelId}`, error);
        } finally {
          store.set((state) => withoutDownload(state, modelId));
        }
      })();
    },
    cancelLoad(modelId) {
      void cancelLoad(modelId);
    },
    removeModel(modelId) {
      void removeModel(modelId);
    },
    useModel(modelId) {
      void useModel(modelId);
    },
    refreshCatalog() {
      void refreshCatalog();
    },

    updateSettings(patch) {
      void updateSettings(patch);
    },

    copyTranscript(record) {
      return copyText(record.text);
    },
    copyTranscripts(scope) {
      return copyTranscripts(scope);
    },
    downloadTranscripts(format, scope) {
      void downloadTranscripts(format, scope);
    },
    clearTranscripts(chatId) {
      void clearTranscripts(chatId);
    },

    startDump(startOptions) {
      void startDump(startOptions);
    },
    cancelDump(dumpId) {
      void cancelDump(dumpId);
    },
  };

  /* ---- Layout ---------------------------------------------------------- */

  const offlineBanner = h('div', { class: 'banner banner--warning offline-banner', role: 'alert' });
  offlineBanner.hidden = true;

  const themeButton = h('button', {
    class: 'button button--quiet button--small',
    type: 'button',
    on: {
      click: () => {
        theme = nextTheme(theme);
        saveThemePreference(theme);
        applyTheme(theme);
        renderThemeButton();
      },
    },
  });
  function renderThemeButton(): void {
    themeButton.textContent = themeButtonLabel(theme);
    themeButton.title = themeButtonTitle(theme);
    themeButton.setAttribute('aria-label', themeButtonTitle(theme));
  }

  const nav = h(
    'nav',
    { class: 'tabs', role: 'tablist', ariaLabel: 'Seções' },
    ...TABS.map((tab) =>
      h('button', {
        class: 'tab',
        type: 'button',
        role: 'tab',
        dataset: { tab: tab.id },
        text: tab.label,
        on: { click: () => setTab(tab.id) },
      }),
    ),
  );

  const ctx = { actions, overlay };
  const views: Record<TabId, ReturnType<typeof createTranscriptsView>> = {
    transcripts: createTranscriptsView(ctx),
    models: createModelsView(ctx),
    settings: createSettingsView(ctx),
  };
  const quickView = createQuickView(ctx, options.queue ?? null);
  const panels = h(
    'div',
    { class: 'panels' },
    ...TABS.map((tab) => {
      const view = views[tab.id];
      view.el.dataset.panel = tab.id;
      view.el.setAttribute('role', 'tabpanel');
      return view.el;
    }),
  );

  const header = h(
    'header',
    { class: 'app__header' },
    h(
      'div',
      { class: 'brand' },
      h('h1', { class: 'brand__title', text: PRODUCT_NAME }),
      h('span', { class: 'brand__tag', text: '100% local' }),
    ),
    h('div', { class: 'app__tools' }, themeButton),
    nav,
  );

  const app = h(
    'div',
    { class: 'app app--popup' },
    header,
    offlineBanner,
    quickView.el,
    panels,
    overlay,
  );
  root.replaceChildren(app);

  /* ---- Rendering ------------------------------------------------------- */

  function setTab(tab: TabId): void {
    for (const button of nav.querySelectorAll<HTMLButtonElement>('.tab')) {
      const selected = button.dataset.tab === tab;
      button.classList.toggle('tab--active', selected);
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    for (const panel of panels.children) {
      const element = panel as HTMLElement;
      element.hidden = element.dataset.panel !== tab;
    }
  }

  /** Only the failure is worth a line: a dead connection explains an empty popup. */
  function renderConnection(state: AppState): void {
    const offline = state.connection === 'offline';
    offlineBanner.hidden = !offline;
    if (offline) setText(offlineBanner, state.connectionError ?? 'Serviço da extensão indisponível.');
  }

  function render(state: AppState): void {
    renderConnection(state);
    cacheState(state, cache);
    quickView.update(state);
    for (const tab of TABS) views[tab.id].update(state);
  }

  /* ---- Events ---------------------------------------------------------- */

  function wireEvents(activeTransport: UiTransport): void {
    activeTransport.onDisconnect(() => {
      store.set({ connection: 'offline', connectionError: 'A conexão com a extensão caiu.' });
    });

    const on = <K extends keyof UiEvents & string>(
      event: K,
      listener: (payload: UiEvents[K]) => void,
    ): void => {
      unsubscribers.push(activeTransport.on(event, listener));
    };

    on('models.download-progress', onProgress);
    on('models.download-completed', (installed: InstalledModelInfo) => {
      dropPendingProgress(installed.descriptor.id);
      store.set((state) => {
        const withoutThis = withoutDownload(state, installed.descriptor.id);
        const others = withoutThis.installed.filter(
          (entry) => entry.descriptor.id !== installed.descriptor.id,
        );
        return withInstalled(withoutThis, [...others, installed]);
      });
      activateSoleModel();
      void refreshInstalled().catch(() => undefined);
    });
    on('models.download-failed', (failure) => {
      dropPendingProgress(failure.modelId);
      store.set((state) => withoutDownload(state, failure.modelId));
      if (failure.error.code !== 'cancelled') {
        const modelId = failure.modelId;
        fail(`model:${modelId}`, failure.error, () => void startDownload(modelId, modelById(modelId)));
      }
    });
    on('models.installed-changed', (installed) => {
      store.set((state) => withInstalled(state, installed));
    });
    // The background broadcasts this to every open page, including the one
    // that asked for the refresh. That page already reports the result from
    // `refreshCatalog`, so the event only syncs state.
    on('catalog.refreshed', () => {
      store.set({ catalogBusy: false });
      void refreshModels().catch(() => undefined);
    });
    on('engine.status', (status) => {
      store.set((state) => ({
        engine: status,
        engineBusyModelId:
          status.state === 'ready' || status.state === 'error' || status.state === 'unsupported'
            ? null
            : state.engineBusyModelId,
      }));
    });
    on('transcripts.changed', () => {
      void refreshTranscripts().catch(() => undefined);
    });
    on('dump.progress', (dump) => {
      store.set((state) => withDump(state, dump));
    });
    on('dump.completed', ({ status, file }) => {
      store.set((state) => withDump(state, status));
      // The file itself is saved by the WhatsApp tab that ran the dump (the
      // popup may be closed by now); here it only needs to say when nothing came out.
      if (file === null) {
        fail('dump', 'Conversa concluída, mas nenhuma mensagem de voz foi transcrita.');
      }
    });
    on('dump.cancelled', ({ status }) => {
      store.set((state) => withDump(state, status));
    });
    on('dump.failed', ({ status }) => {
      // The status row carries the reason; no second message.
      store.set((state) => withDump(state, status));
    });
  }

  function onVisibility(): void {
    if (document.visibilityState !== 'visible' || disposed) return;
    const state = store.get();
    if (state.connection !== 'ready') return;
    void Promise.allSettled([refreshTranscripts(), refreshDumps(), refreshEngine(), refreshInstalled()]);
  }

  /* ---- Boot ------------------------------------------------------------ */

  applyTheme(theme);
  renderThemeButton();
  document.addEventListener('visibilitychange', onVisibility);
  const unsubscribeStore = store.subscribe(render);

  // Always Transcrições first, even on the very first open.
  setTab('transcripts');
  render(store.get());

  if (options.transport !== undefined) {
    transport = options.transport;
    wireEvents(transport);
    void hydrate();
  } else {
    try {
      transport = connectRuntimeUi();
      wireEvents(transport);
      void hydrate();
    } catch (error) {
      store.set({ connection: 'offline', connectionError: describeError(error) });
    }
  }

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribeStore();
      quickView.dispose();
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
      if (catalogTimer !== null) window.clearTimeout(catalogTimer);
      catalogTimer = null;
      if (progressTimer !== null) window.clearTimeout(progressTimer);
      progressTimer = null;
      pendingProgress.clear();
      transport?.dispose();
      transport = null;
      root.replaceChildren();
    },
  };
}
