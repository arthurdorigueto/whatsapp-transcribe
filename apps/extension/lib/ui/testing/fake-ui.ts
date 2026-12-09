/**
 * In-memory implementation of the `wts:ui` port, for the browser harness and
 * for tests. It is intentionally small: enough models, downloads, dumps and
 * transcripts to exercise every screen without the background agent.
 */

import {
  DEFAULT_SETTINGS,
  type CatalogRefreshResult,
  type DumpStatus,
  type EngineStatus,
  type ExportedFile,
  type ExportFormat,
  type InstalledModelInfo,
  type ModelDescriptor,
  type ModelStorageUsage,
  type SerializedError,
  type Settings,
  type TranscriptRecord,
  type UiEvents,
  type UiMethods,
  withDefaultSettings,
} from '@whatsapp-transcribe/core';
import { loadBundledCatalog, toModelDescriptors } from '@whatsapp-transcribe/models';
import type { UiTransport } from '../client';

const GiB = 1024 ** 3;

/**
 * The real catalog: the snapshot `@whatsapp-transcribe/models` bundles (the
 * Handy catalog, about 80 speech-to-text models), mapped the same way the
 * inference host does. The harness therefore shows the picker at its true
 * length, with real names, sizes, languages and licences.
 */
export const FAKE_CATALOG: readonly ModelDescriptor[] = toModelDescriptors(loadBundledCatalog());

/** Models the "mixed" scenario installs and downloads (real catalog ids). */
const INSTALLED_MODEL_ID = 'whisper-base';
const DOWNLOADING_MODEL_ID = 'cohere-transcribe-2.0-nano';
const DOWNLOADING_FRACTION = 0.42;

function error(code: SerializedError['code'], message: string): SerializedError {
  return { code, message };
}

function iso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function makeTranscript(
  index: number,
  chatId: string,
  chatTitle: string,
  senderName: string,
  text: string,
  offsetMs: number,
): TranscriptRecord {
  return {
    id: `rec-${index}`,
    chatId,
    chatTitle,
    messageId: `msg-${index}`,
    senderName,
    sentAt: iso(offsetMs),
    outgoing: senderName === 'Eu',
    createdAt: iso(offsetMs + 60_000),
    text,
    segments: [{ text, startMs: 0, endMs: 4_200 }],
    language: 'pt',
    durationMs: 4_200,
    inferenceMs: 900,
    modelId: 'cohere-transcribe-2.0-nano',
  };
}

function seedTranscripts(): TranscriptRecord[] {
  return [
    makeTranscript(
      1,
      'chat-1',
      'Equipe Produto',
      'Marina',
      'Oi, gente! A reunião de amanhã mudou para as dez da manhã. Podem confirmar?',
      -3_600_000 * 5,
    ),
    makeTranscript(
      2,
      'chat-1',
      'Equipe Produto',
      'Eu',
      'Confirmado, consigo participar. Vou levar o resumo da semana.',
      -3_600_000 * 4,
    ),
    makeTranscript(
      3,
      'chat-2',
      'Família',
      'Vó Alice',
      'Filho, o almoço de domingo vai ser lá em casa, às onze e meia. Traga o bolo!',
      -3_600_000 * 26,
    ),
    makeTranscript(
      4,
      'chat-2',
      'Família',
      'Eu',
      'Combinado, vó. Levo o bolo de cenoura que você gosta.',
      -3_600_000 * 25,
    ),
  ];
}

const FORMAT_EXTENSION: Record<ExportFormat, string> = {
  txt: 'txt',
  md: 'md',
  json: 'json',
  srt: 'srt',
  vtt: 'vtt',
};

const FORMAT_MIME: Record<ExportFormat, string> = {
  txt: 'text/plain;charset=utf-8',
  md: 'text/markdown;charset=utf-8',
  json: 'application/json;charset=utf-8',
  srt: 'application/x-subrip;charset=utf-8',
  vtt: 'text/vtt;charset=utf-8',
};

function srtTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const hours = String(Math.floor(total / 3_600_000)).padStart(2, '0');
  const minutes = String(Math.floor(total / 60_000) % 60).padStart(2, '0');
  const seconds = String(Math.floor(total / 1000) % 60).padStart(2, '0');
  const millis = String(total % 1000).padStart(3, '0');
  return `${hours}:${minutes}:${seconds},${millis}`;
}

function clock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function buildExport(format: ExportFormat, records: readonly TranscriptRecord[]): ExportedFile {
  const title = records[0]?.chatTitle ?? 'Conversa';
  let contents: string;
  switch (format) {
    case 'json':
      contents = JSON.stringify(records, null, 2);
      break;
    case 'md':
      contents = `# ${title}\n\n${records
        .map((record) => `**${record.senderName ?? 'Participante'}**\n\n${record.text}`)
        .join('\n\n---\n\n')}\n`;
      break;
    case 'srt': {
      let cursor = 0;
      contents = records
        .map((record, index) => {
          const start = cursor;
          cursor += record.durationMs;
          return `${index + 1}\n${srtTime(start)} --> ${srtTime(cursor)}\n${record.text}\n`;
        })
        .join('\n');
      break;
    }
    case 'vtt': {
      let cursor = 0;
      contents = `WEBVTT\n\n${records
        .map((record) => {
          const start = cursor;
          cursor += record.durationMs;
          return `${clock(start)}.000 --> ${clock(cursor)}.000\n${record.text}\n`;
        })
        .join('\n')}`;
      break;
    }
    default:
      contents = records
        .map(
          (record) =>
            `[${new Date(record.sentAt ?? record.createdAt).toLocaleString('pt-BR')}] ${
              record.senderName ?? 'Participante'
            }:\n${record.text}\n`,
        )
        .join('\n');
      break;
  }
  const date = new Date().toISOString().slice(0, 10);
  return {
    filename: `whatsapp-${date}.${FORMAT_EXTENSION[format]}`,
    mimeType: FORMAT_MIME[format],
    contents,
  };
}

export interface FakeUiOptions {
  /** Simulated round-trip for every request, in milliseconds. */
  readonly latencyMs?: number;
  /** Tick length for downloads and dumps, in milliseconds. */
  readonly tickMs?: number;
  /** Seeds the settings, so screenshots can show a specific order/grouping. */
  readonly settings?: Partial<Settings>;
  /**
   * `fresh` starts with nothing installed (first run). `mixed` has one model
   * installed and in use plus one download stuck at a fixed percentage, so the
   * picker can be judged with every state on screen.
   */
  readonly scenario?: 'fresh' | 'mixed';
  /** Makes `catalog.refresh` report "nothing new", like a real no-op refresh. */
  readonly catalogUpToDate?: boolean;
}
export class FakeUi implements UiTransport {
  private readonly latencyMs: number;
  private readonly tickMs: number;
  private readonly catalogUpToDate: boolean;
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();
  private readonly disconnectListeners = new Set<() => void>();
  private readonly downloadTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly dumpTimers = new Map<string, ReturnType<typeof setInterval>>();
  private disposed = false;

  private catalog: ModelDescriptor[] = [...FAKE_CATALOG];
  private installed: InstalledModelInfo[] = [];
  private settings: Settings = withDefaultSettings(DEFAULT_SETTINGS);
  private engine: EngineStatus = {
    state: 'uninitialized',
    backend: null,
    threads: 1,
    simd: true,
    modelId: null,
  };
  private transcripts: TranscriptRecord[] = seedTranscripts();
  private dumps: DumpStatus[] = [];

  constructor(options: FakeUiOptions = {}) {
    this.latencyMs = options.latencyMs ?? 40;
    this.tickMs = options.tickMs ?? 120;
    this.catalogUpToDate = options.catalogUpToDate ?? false;
    if (options.settings !== undefined) {
      this.settings = withDefaultSettings({ ...DEFAULT_SETTINGS, ...options.settings });
    }
    if (options.scenario === 'mixed') this.seedMixed();
  }

  /** One installed + active model and one download parked at a fixed fraction. */
  private seedMixed(): void {
    const installed = this.catalog.find((entry) => entry.id === INSTALLED_MODEL_ID);
    if (installed !== undefined) {
      this.installed = [
        {
          descriptor: installed,
          installedAt: iso(-86_400_000 * 3),
          bytes: installed.sizeBytes,
          quant: installed.defaultQuant,
        },
      ];
      this.settings = { ...this.settings, modelId: installed.id };
      this.engine = { state: 'ready', backend: 'wasm', threads: 4, simd: true, modelId: installed.id };
    }

    const downloading = this.catalog.find((entry) => entry.id === DOWNLOADING_MODEL_ID);
    if (downloading !== undefined) {
      const receivedBytes = Math.round(downloading.sizeBytes * DOWNLOADING_FRACTION);
      // Re-emitted so a page that connects late still sees the download.
      const timer = globalThis.setInterval(() => {
        this.emit('models.download-progress', {
          modelId: downloading.id,
          receivedBytes,
          totalBytes: downloading.sizeBytes,
        });
      }, 400);
      this.downloadTimers.set(downloading.id, timer);
    }
  }

  /* ---- UiTransport ---------------------------------------------------- */

  async request<K extends keyof UiMethods & string>(
    method: K,
    params: UiMethods[K]['params'],
  ): Promise<UiMethods[K]['result']> {
    await this.wait(this.latencyMs);
    if (this.disposed) throw error('internal', 'Conexão encerrada.');
    const result = await this.handle(method, params);
    return result as UiMethods[K]['result'];
  }

  on<K extends keyof UiEvents & string>(event: K, listener: (payload: UiEvents[K]) => void): () => void {
    let bucket = this.listeners.get(event);
    if (bucket === undefined) {
      bucket = new Set();
      this.listeners.set(event, bucket);
    }
    const wrapped = listener as (payload: unknown) => void;
    bucket.add(wrapped);
    return () => bucket.delete(wrapped);
  }

  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.downloadTimers.values()) clearInterval(timer);
    for (const timer of this.dumpTimers.values()) clearInterval(timer);
    this.downloadTimers.clear();
    this.dumpTimers.clear();
    for (const listener of [...this.disconnectListeners]) listener();
    this.disconnectListeners.clear();
  }

  /** Simulates the background going away, so the offline state can be seen. */
  disconnect(): void {
    this.dispose();
  }

  /** Read-only peek for the harness self-test. */
  snapshot(): {
    readonly settings: Settings;
    readonly installed: readonly string[];
    readonly transcripts: number;
    readonly dumps: readonly DumpStatus[];
  } {
    return {
      settings: this.settings,
      installed: this.installed.map((entry) => entry.descriptor.id),
      transcripts: this.transcripts.length,
      dumps: [...this.dumps],
    };
  }

  /* ---- Dispatch -------------------------------------------------------- */

  private async handle(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'ui.ping':
        return { protocol: 1, extensionVersion: '0.0.0-fake' };

      case 'models.available':
        return [...this.catalog];
      case 'models.installed':
        return [...this.installed];
      case 'models.storage':
        return this.storage();
      case 'models.download':
        return this.startDownload(params as UiMethods['models.download']['params']);
      case 'models.cancel-download':
        return this.cancelDownload(params as UiMethods['models.cancel-download']['params']);
      case 'models.remove':
        return this.removeModel(params as UiMethods['models.remove']['params']);
      case 'catalog.refresh':
        return this.refreshCatalog();

      case 'engine.status':
        return this.engine;
      case 'engine.load':
        return this.loadModel(params as UiMethods['engine.load']['params']);
      case 'engine.unload':
        return this.unloadModel();

      case 'settings.get':
        return this.settings;
      case 'settings.set':
        return this.updateSettings(params as Partial<Settings>);

      case 'transcripts.list': {
        const query = params as UiMethods['transcripts.list']['params'];
        const records =
          query.chatId === undefined
            ? [...this.transcripts]
            : this.transcripts.filter((record) => record.chatId === query.chatId);
        return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      }
      case 'transcripts.clear': {
        const query = params as UiMethods['transcripts.clear']['params'];
        const before = this.transcripts.length;
        this.transcripts =
          query.chatId === undefined
            ? []
            : this.transcripts.filter((record) => record.chatId !== query.chatId);
        this.emit('transcripts.changed', { chatId: query.chatId ?? '' });
        return { removed: before - this.transcripts.length };
      }
      case 'transcripts.export': {
        const query = params as UiMethods['transcripts.export']['params'];
        const records =
          query.chatId === undefined
            ? this.transcripts
            : this.transcripts.filter((record) => record.chatId === query.chatId);
        return buildExport(query.format, records);
      }

      case 'dump.start':
        return this.startDump(params as UiMethods['dump.start']['params']);
      case 'dump.cancel':
        return this.cancelDump(params as UiMethods['dump.cancel']['params']);
      case 'dump.status': {
        const query = params as UiMethods['dump.status']['params'];
        return this.dumps.find((dump) => dump.dumpId === query.dumpId) ?? null;
      }
      case 'dump.list':
        return [...this.dumps].sort((a, b) => b.startedAt.localeCompare(a.startedAt));

      default:
        throw error('unhandled_method', `Método falso não implementado: ${method}`);
    }
  }

  private emit<K extends keyof UiEvents & string>(event: K, payload: UiEvents[K]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(payload);
  }

  private storage(): ModelStorageUsage {
    return {
      usedBytes: this.installed.reduce((sum, entry) => sum + entry.bytes, 0),
      quotaBytes: 8 * GiB,
    };
  }

  /* ---- Models ---------------------------------------------------------- */

  private startDownload(params: UiMethods['models.download']['params']): { modelId: string } {
    const model = this.catalog.find((entry) => entry.id === params.modelId);
    if (model === undefined) throw error('invalid_request', 'Modelo desconhecido.');
    if (this.installed.some((entry) => entry.descriptor.id === model.id)) {
      throw error('model_download_failed', 'Este modelo já está instalado.');
    }
    if (this.downloadTimers.has(model.id)) return { modelId: model.id };

    const total = model.sizeBytes;
    let received = 0;
    const timer = globalThis.setInterval(() => {
      received = Math.min(total, received + Math.max(1, Math.round(total / 8)));
      this.emit('models.download-progress', {
        modelId: model.id,
        receivedBytes: received,
        totalBytes: total,
      });
      if (received < total) return;
      clearInterval(timer);
      this.downloadTimers.delete(model.id);
      const installed: InstalledModelInfo = {
        descriptor: model,
        installedAt: new Date().toISOString(),
        bytes: total,
        quant: model.defaultQuant,
      };
      this.installed = [...this.installed.filter((entry) => entry.descriptor.id !== model.id), installed];
      this.emit('models.download-completed', installed);
      this.emit('models.installed-changed', [...this.installed]);
    }, this.tickMs);
    this.downloadTimers.set(model.id, timer);
    return { modelId: model.id };
  }

  private cancelDownload(params: UiMethods['models.cancel-download']['params']): Record<string, never> {
    const timer = this.downloadTimers.get(params.modelId);
    if (timer !== undefined) {
      clearInterval(timer);
      this.downloadTimers.delete(params.modelId);
      this.emit('models.download-failed', {
        modelId: params.modelId,
        error: error('cancelled', 'Download cancelado.'),
      });
    }
    return {};
  }

  private removeModel(params: UiMethods['models.remove']['params']): Record<string, never> {
    this.installed = this.installed.filter((entry) => entry.descriptor.id !== params.modelId);
    if (this.settings.modelId === params.modelId) {
      this.settings = { ...this.settings, modelId: null };
    }
    if (this.engine.modelId === params.modelId) {
      this.engine = { state: 'uninitialized', backend: null, threads: 1, simd: true, modelId: null };
      this.emit('engine.status', this.engine);
    }
    this.emit('models.installed-changed', [...this.installed]);
    return {};
  }

  private refreshCatalog(): CatalogRefreshResult {
    const result: CatalogRefreshResult = {
      updated: !this.catalogUpToDate,
      models: this.catalog.length,
      updatedAt: new Date().toISOString(),
    };
    this.emit('catalog.refreshed', result);
    return result;
  }

  /* ---- Engine and settings -------------------------------------------- */

  private async loadModel(params: UiMethods['engine.load']['params']): Promise<EngineStatus> {
    const installed = this.installed.find((entry) => entry.descriptor.id === params.modelId);
    if (installed === undefined) throw error('model_not_installed', 'Instale o modelo antes de usá-lo.');
    this.emit('engine.status', { ...this.engine, state: 'loading-model', modelId: params.modelId });
    await this.wait(700);
    this.engine = {
      state: 'ready',
      backend: 'wasm',
      threads: 4,
      simd: true,
      modelId: params.modelId,
    };
    this.settings = { ...this.settings, modelId: params.modelId };
    this.emit('engine.status', this.engine);
    return this.engine;
  }

  private unloadModel(): EngineStatus {
    this.engine = { state: 'uninitialized', backend: null, threads: 1, simd: true, modelId: null };
    this.emit('engine.status', this.engine);
    return this.engine;
  }

  private updateSettings(patch: Partial<Settings>): Settings {
    this.settings = withDefaultSettings({ ...this.settings, ...patch });
    return this.settings;
  }

  /* ---- Dump ------------------------------------------------------------ */

  private newDump(params: UiMethods['dump.start']['params']): DumpStatus {
    const chatId = params.chatId ?? 'chat-1';
    const existing = this.transcripts.find((record) => record.chatId === chatId);
    const chatTitle = existing?.chatTitle ?? 'Conversa aberta';
    const found = chatId === 'chat-2' ? 3 : 6;
    return {
      dumpId: `dump-${this.dumps.length + 1}`,
      chatId,
      chatTitle,
      state: 'running',
      voiceMessagesFound: found,
      processed: 0,
      transcribed: 0,
      failed: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
  }

  private startDump(params: UiMethods['dump.start']['params']): DumpStatus {
    const dump = this.newDump(params);
    this.dumps = [dump, ...this.dumps];
    this.emit('dump.progress', dump);

    let current = dump;
    const timer = globalThis.setInterval(() => {
      const processed = Math.min(current.voiceMessagesFound, current.processed + 1);
      const record = makeTranscript(
        100 + processed,
        current.chatId,
        current.chatTitle ?? 'Conversa',
        processed % 2 === 0 ? 'Contato' : 'Eu',
        `Mensagem de voz ${processed} transcrita localmente.`,
        -processed * 60_000,
      );
      this.transcripts = [...this.transcripts, record];
      current = {
        ...current,
        processed,
        transcribed: processed,
        state: processed >= current.voiceMessagesFound ? 'completed' : 'running',
        finishedAt: processed >= current.voiceMessagesFound ? new Date().toISOString() : null,
      };
      this.dumps = this.dumps.map((entry) => (entry.dumpId === current.dumpId ? current : entry));
      this.emit('transcripts.changed', { chatId: current.chatId });

      if (current.state === 'completed') {
        clearInterval(timer);
        this.dumpTimers.delete(current.dumpId);
        const file = buildExport(
          params.exportFormat ?? this.settings.exportFormat,
          this.transcripts.filter((entry) => entry.chatId === current.chatId),
        );
        this.emit('dump.completed', { status: current, file });
      } else {
        this.emit('dump.progress', current);
      }
    }, Math.max(150, this.tickMs * 2));
    this.dumpTimers.set(dump.dumpId, timer);
    return dump;
  }

  private cancelDump(params: UiMethods['dump.cancel']['params']): Record<string, never> {
    const timer = this.dumpTimers.get(params.dumpId);
    if (timer !== undefined) {
      clearInterval(timer);
      this.dumpTimers.delete(params.dumpId);
    }
    const dump = this.dumps.find((entry) => entry.dumpId === params.dumpId);
    if (dump !== undefined && dump.state === 'running') {
      const cancelled: DumpStatus = {
        ...dump,
        state: 'cancelled',
        finishedAt: new Date().toISOString(),
      };
      this.dumps = this.dumps.map((entry) => (entry.dumpId === cancelled.dumpId ? cancelled : entry));
      this.emit('dump.cancelled', { status: cancelled });
    }
    return {};
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
  }
}

export function createFakeUi(options: FakeUiOptions = {}): FakeUi {
  return new FakeUi(options);
}
