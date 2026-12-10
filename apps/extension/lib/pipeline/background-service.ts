/**
 * The background service: the one context that knows every other one.
 *
 * It owns the job queue, the transcript store, the settings and the dumps; it
 * forwards page traffic to the inference host and mirrors host events back to
 * the page and to the popup/options UI. Nothing here touches the DOM or the
 * engine directly, so it is unit tested with a fake inference host.
 *
 * Protocol invariants (docs/ARCHITECTURE.md §5):
 *  - every job produces exactly one terminal page event (`transcribe.completed`
 *    or `transcribe.failed`, with code `cancelled` for cancels);
 *  - the record is persisted before `transcribe.completed` is emitted;
 *  - every dump produces exactly one terminal UI event.
 */

import {
  AppError,
  RPC_PROTOCOL_VERSION,
  clampDumpMaxVoiceMessages,
  createExporter,
  type DumpProgressReport,
  type DumpReport,
  type DumpRequest,
  type DumpStatus,
  type ExportDocument,
  type ExportFormat,
  type ExporterFactory,
  type LanguageCode,
  type ModelId,
  type PageEvents,
  type PageMethods,
  type RuntimePortLike,
  type Settings,
  type TranscriptRecord,
  type TranscribeProgress,
  type TranscriptionResult,
  type UiEvents,
  type UiMethods,
  type ExportedFile,
  type SerializedError,
  exportFileName,
  exportMimeType,
  serializeError,
} from '@whatsapp-transcribe/core';
import type { InferenceLink } from './inference-link';
import { createRpcPeerFromPort } from './peer';
import { JobRegistry, UploadRegistry, type PendingUpload } from './registry';
import type { SettingsStore, TranscriptStore } from './storage';

/** How long a dump may take to report first progress before we give up. */
export const DUMP_START_TIMEOUT_MS = 10_000;

export interface PipelineServiceOptions {
  readonly link: InferenceLink;
  readonly settings: SettingsStore;
  readonly transcripts: TranscriptStore;
  readonly version: string;
  readonly now?: () => string;
  readonly newId?: (prefix?: string) => string;
  readonly createExporter?: ExporterFactory;
}

interface DumpEntry {
  readonly request: DumpRequest;
  readonly exportFormat: ExportFormat;
  status: DumpStatus;
  /** Session handling it; `null` until the content script reports progress. */
  sessionId: string | null;
  startTimer: ReturnType<typeof setTimeout> | null;
  cancelRequested: boolean;
  finished: boolean;
}

/** A port that may expose `onDisconnect` (browser runtime ports do). */
interface PortWithDisconnect extends RuntimePortLike {
  readonly onDisconnect?: {
    addListener(listener: () => void): void;
    removeListener(listener: () => void): void;
  };
}

export class PipelineService {
  private readonly link: InferenceLink;
  private readonly settings: SettingsStore;
  private readonly transcripts: TranscriptStore;
  private readonly version: string;
  private readonly now: () => string;
  private readonly newId: (prefix?: string) => string;
  private readonly exporterFactory: ExporterFactory;
  private readonly uploads: UploadRegistry;
  private readonly jobs = new JobRegistry();
  private readonly dumps = new Map<string, DumpEntry>();
  private readonly pages = new Map<string, PageSession>();
  private readonly uis = new Set<UiSession>();
  private readonly disposers: Array<() => void> = [];
  private sessionCounter = 0;

  constructor(options: PipelineServiceOptions) {
    this.link = options.link;
    this.settings = options.settings;
    this.transcripts = options.transcripts;
    this.version = options.version;
    this.now = options.now ?? (() => new Date().toISOString());
    let counter = 0;
    this.newId = options.newId ?? ((prefix = 'id') => `${prefix}-${(counter += 1).toString(36)}`);
    this.exporterFactory = options.createExporter ?? createExporter;
    this.uploads = new UploadRegistry({ newId: () => this.newId('upload') });
    this.bindHostEvents();
  }

  attachPage(port: RuntimePortLike): PageSession {
    // The runtime can report one port more than once (a worker restart that
    // replays the connection). Two sessions on one port would both answer the
    // same request, so hand back the live session for that port instead.
    for (const session of this.pages.values()) {
      if (session.port === port && !session.closed) return session;
    }
    this.sessionCounter += 1;
    const session = new PageSession(this, port, `page-${this.sessionCounter}`);
    this.pages.set(session.id, session);
    return session;
  }

  attachUi(port: RuntimePortLike): UiSession {
    for (const session of this.uis) {
      if (session.port === port && !session.closed) return session;
    }
    this.sessionCounter += 1;
    const session = new UiSession(this, port, `ui-${this.sessionCounter}`);
    this.uis.add(session);
    return session;
  }

  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose();
    for (const page of [...this.pages.values()]) page.close();
    for (const ui of [...this.uis]) ui.close();
    for (const dump of this.dumps.values()) {
      if (dump.startTimer !== null) clearTimeout(dump.startTimer);
    }
    this.dumps.clear();
  }

  // ------------------------------------------------------------- host events

  private bindHostEvents(): void {
    this.disposers.push(
      this.link.on('infer.progress', (progress) => this.onProgress(progress)),
      this.link.on('infer.completed', ({ jobId, result }) => {
        void this.onCompleted(jobId, result);
      }),
      this.link.on('infer.failed', ({ jobId, error }) => this.onFailed(jobId, error)),
      this.link.on('engine.status', (status) => {
        this.broadcastPage('engine.status', status);
        this.broadcastUi('engine.status', status);
      }),
      this.link.on('models.installed-changed', (models) =>
        this.broadcastUi('models.installed-changed', models),
      ),
      this.link.on('models.download-progress', (progress) =>
        this.broadcastUi('models.download-progress', progress),
      ),
      this.link.on('models.download-completed', (info) => {
        this.broadcastUi('models.download-completed', info);
        void this.activateSoleModel();
      }),
      this.link.on('models.download-failed', (payload) =>
        this.broadcastUi('models.download-failed', payload),
      ),
      this.link.on('engine.load-progress', () => undefined),
    );
  }

  /**
   * A download finished while no model is active and it is the only one
   * installed: make it the active model and load it, same rule as the popup's
   * first-run card. This is what makes a download that completes with the popup
   * closed usable right away. With a popup open, the popup does it itself (so
   * the model is not loaded twice).
   */
  private async activateSoleModel(): Promise<void> {
    if (this.uis.size > 0) return;
    try {
      const current = await this.settings.get();
      if (current.modelId !== null) return;
      const installed = await this.link.request('models.installed', {});
      const only = installed[0];
      if (only === undefined || installed.length !== 1) return;
      await this.settings.set({ modelId: only.descriptor.id });
      await this.link.request('engine.ensure', { modelId: only.descriptor.id });
    } catch {
      // Best effort: the popup repeats the rule the next time it opens.
    }
  }

  private onProgress(progress: TranscribeProgress): void {
    const job = this.jobs.get(progress.jobId);
    if (job === undefined || job.cancelled) return;
    this.pages.get(job.sessionId)?.emit('transcribe.progress', progress);
  }

  private async onCompleted(jobId: string, result: TranscriptionResult): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job === undefined) return;
    if (job.cancelled) {
      this.jobs.settle(jobId);
      return;
    }

    const record: TranscriptRecord = {
      id: this.newId('tr'),
      chatId: job.message.chatId,
      chatTitle: job.message.chatTitle,
      messageId: job.message.messageId,
      senderName: job.message.senderName,
      sentAt: job.message.sentAt,
      outgoing: job.message.outgoing,
      createdAt: this.now(),
      text: result.text,
      segments: [...result.segments],
      language: result.language,
      durationMs: result.durationMs,
      inferenceMs: result.inferenceMs,
      modelId: result.modelId,
    };

    try {
      const settings = await this.settings.get();
      if (settings.keepHistory) await this.transcripts.put(record);
    } catch (error) {
      if (this.jobs.settle(jobId) !== null) {
        this.pages
          .get(job.sessionId)
          ?.emit('transcribe.failed', { jobId, error: serializeError(error) });
      }
      return;
    }

    if (this.jobs.settle(jobId) === null) return;
    this.pages.get(job.sessionId)?.emit('transcribe.completed', { jobId, record });
    this.broadcastUi('transcripts.changed', { chatId: record.chatId });
  }

  private onFailed(jobId: string, error: SerializedError): void {
    const job = this.jobs.get(jobId);
    const sessionId = job?.sessionId;
    if (this.jobs.settle(jobId) === null) return;
    if (sessionId === undefined) return;
    this.pages.get(sessionId)?.emit('transcribe.failed', { jobId, error });
  }

  // -------------------------------------------------------------------- pages

  async handlePageMethod<K extends keyof PageMethods & string>(
    sessionId: string,
    method: K,
    params: PageMethods[K]['params'],
  ): Promise<PageMethods[K]['result']> {
    switch (method) {
      case 'page.ping': {
        const handshake = params as { protocol?: number };
        if (handshake.protocol !== RPC_PROTOCOL_VERSION) {
          throw new AppError('invalid_request', 'Protocol version mismatch', {
            details: { expected: RPC_PROTOCOL_VERSION, received: handshake.protocol },
          });
        }
        return {
          protocol: RPC_PROTOCOL_VERSION,
          extensionVersion: this.version,
        } as PageMethods[K]['result'];
      }

      case 'audio.begin': {
        const upload = this.uploads.create(
          sessionId,
          params as Parameters<UploadRegistry['create']>[1],
        );
        return { uploadId: upload.uploadId } as PageMethods[K]['result'];
      }

      case 'audio.chunk': {
        const chunk = params as {
          uploadId: string;
          index: number;
          totalChunks: number;
          dataBase64: string;
        };
        const receivedBytes = this.uploads.addChunk(chunk.uploadId, sessionId, chunk);
        return { receivedBytes } as PageMethods[K]['result'];
      }

      case 'audio.abort':
        this.uploads.abort((params as { uploadId: string }).uploadId, sessionId);
        return {} as PageMethods[K]['result'];

      case 'audio.end':
        return (await this.startJob(
          sessionId,
          params as {
            uploadId: string;
            modelId?: ModelId;
            language?: LanguageCode | 'auto';
          },
        )) as PageMethods[K]['result'];

      case 'job.cancel':
        this.cancelJob(sessionId, (params as { jobId: string }).jobId);
        return {} as PageMethods[K]['result'];

      case 'engine.status':
        return (await this.link.request('engine.status', {})) as PageMethods[K]['result'];

      case 'models.installed':
        return (await this.link.request('models.installed', {})) as PageMethods[K]['result'];

      case 'transcripts.list':
        return (await this.transcripts.list(
          (params as { chatId?: string }).chatId,
        )) as PageMethods[K]['result'];

      case 'transcripts.clear':
        return (await this.clearTranscripts(params as { chatId?: string })) as PageMethods[K]['result'];

      case 'dump.progress':
        this.onDumpProgress(sessionId, params as DumpProgressReport);
        return {} as PageMethods[K]['result'];

      case 'dump.finished':
        return (await this.onDumpFinished(
          sessionId,
          params as DumpReport,
        )) as PageMethods[K]['result'];

      case 'dump.status':
        return this.runningDumpRequest(
          sessionId,
          (params as { dumpId: string }).dumpId,
        ) as PageMethods[K]['result'];

      default:
        throw new AppError('unhandled_method', `Unhandled page method: ${method}`);
    }
  }

  private async startJob(
    sessionId: string,
    end: { uploadId: string; modelId?: ModelId; language?: LanguageCode | 'auto' },
  ): Promise<{ jobId: string }> {
    const upload = this.uploads.take(end.uploadId, sessionId);
    const settings = await this.settings.get();
    let modelId = end.modelId ?? settings.modelId;
    if (modelId === null) {
      // Contract: fall back to the first installed model, so a fresh install
      // works as soon as a model exists.
      const installed = await this.link.request('models.installed', {});
      modelId = installed[0]?.descriptor.id ?? null;
    }
    if (modelId === null) {
      throw new AppError('model_not_installed', 'No transcription model is installed', {
        details: { reason: 'no-model-installed' },
      });
    }
    const language = end.language ?? settings.sourceLanguage;

    const jobId = this.newId('job');
    this.jobs.add({
      jobId,
      sessionId,
      uploadId: upload.uploadId,
      message: upload.start.message,
      dumpId: upload.start.dumpId ?? null,
      modelId,
      language,
      startedAt: this.now(),
    });

    try {
      await this.link.request('infer.begin', {
        jobId,
        modelId,
        language,
        mimeType: upload.start.mimeType,
        byteLength: upload.start.byteLength,
        totalChunks: upload.start.totalChunks,
      });
      for (const frame of UploadRegistry.orderFrames(upload)) {
        await this.link.request('infer.chunk', {
          jobId,
          index: frame.index,
          totalChunks: frame.totalChunks,
          dataBase64: frame.dataBase64,
        });
      }
      UploadRegistry.release(upload);
      await this.link.request('infer.run', { jobId });
    } catch (error) {
      this.jobs.settle(jobId);
      throw error;
    }

    return { jobId };
  }

  private cancelJob(sessionId: string, jobId: string): void {
    const job = this.jobs.get(jobId);
    if (job === undefined) return;
    if (job.sessionId !== sessionId) {
      throw new AppError('invalid_request', 'Job belongs to another tab');
    }
    this.jobs.markCancelled(jobId);
    void this.link.request('infer.cancel', { jobId }).catch(() => undefined);
    if (this.jobs.settle(jobId) === null) return;
    this.pages.get(sessionId)?.emit('transcribe.failed', {
      jobId,
      error: serializeError(new AppError('cancelled', 'Transcription cancelled')),
    });
  }

  private async clearTranscripts(params: { chatId?: string }): Promise<{ removed: number }> {
    const removed = await this.transcripts.clear(params.chatId);
    this.broadcastUi('transcripts.changed', { chatId: params.chatId ?? null });
    return { removed };
  }

  detachPage(sessionId: string): void {
    this.pages.delete(sessionId);
    this.uploads.dropSession(sessionId);
    for (const job of this.jobs.dropSession(sessionId)) {
      void this.link.request('infer.cancel', { jobId: job.jobId }).catch(() => undefined);
    }
    for (const dump of this.dumps.values()) {
      if (dump.sessionId === sessionId && !dump.finished) {
        this.finishDump(dump, 'failed', new AppError('internal', 'The WhatsApp tab went away'));
      }
    }
  }

  broadcastPage<K extends keyof PageEvents & string>(event: K, payload: PageEvents[K]): void {
    for (const page of this.pages.values()) page.emit(event, payload);
  }

  private broadcastUi<K extends keyof UiEvents & string>(event: K, payload: UiEvents[K]): void {
    for (const ui of this.uis) ui.emit(event, payload);
  }

  pageSessions(): readonly PageSession[] {
    return [...this.pages.values()];
  }

  // -------------------------------------------------------------------- dumps

  async startDump(options: {
    chatId?: string;
    modelId?: ModelId;
    language?: LanguageCode | 'auto';
    exportFormat?: ExportFormat;
    maxVoiceMessages?: number;
  }): Promise<DumpStatus> {
    const settings = await this.settings.get();
    let modelId = options.modelId ?? settings.modelId;
    if (modelId === null) {
      const installed = await this.link.request('models.installed', {});
      modelId = installed[0]?.descriptor.id ?? null;
    }
    if (modelId === null) {
      throw new AppError('model_not_installed', 'No transcription model is installed');
    }
    const chosenModelId: ModelId = modelId;

    const pages = [...this.pages.values()];
    if (pages.length === 0) {
      throw new AppError('invalid_request', 'No WhatsApp tab is open', {
        details: { reason: 'no-whatsapp-tab' },
      });
    }

    const chatKey = options.chatId ?? '';
    for (const entry of this.dumps.values()) {
      if (!entry.finished && entry.request.chatId === chatKey) {
        throw new AppError('invalid_request', 'A dump is already running for this chat', {
          details: { dumpId: entry.request.dumpId },
        });
      }
    }

    const request: DumpRequest = {
      dumpId: this.newId('dump'),
      chatId: chatKey,
      modelId: chosenModelId,
      language: options.language ?? settings.sourceLanguage,
      maxVoiceMessages: clampDumpMaxVoiceMessages(options.maxVoiceMessages),
    };
    const entry: DumpEntry = {
      request,
      exportFormat: options.exportFormat ?? settings.exportFormat,
      status: {
        dumpId: request.dumpId,
        chatId: request.chatId,
        chatTitle: null,
        state: 'running',
        voiceMessagesFound: 0,
        processed: 0,
        transcribed: 0,
        failed: 0,
        startedAt: this.now(),
        finishedAt: null,
      },
      sessionId: null,
      startTimer: null,
      cancelRequested: false,
      finished: false,
    };
    entry.startTimer = setTimeout(() => {
      if (entry.finished || entry.sessionId !== null) return;
      this.finishDump(
        entry,
        'failed',
        new AppError('invalid_request', 'No open WhatsApp tab picked up the dump', {
          details: { reason: 'no-whatsapp-tab' },
        }),
      );
    }, DUMP_START_TIMEOUT_MS);
    this.dumps.set(request.dumpId, entry);

    if (options.chatId === undefined) {
      this.mostRecentPage()?.emit('dump.request', request);
    } else {
      for (const page of pages) page.emit('dump.request', request);
    }
    this.broadcastUi('dump.progress', entry.status);
    return entry.status;
  }

  cancelDump(dumpId: string): DumpStatus {
    const entry = this.dumps.get(dumpId);
    if (entry === undefined) {
      throw new AppError('invalid_request', `Unknown dump ${dumpId}`);
    }
    if (entry.finished) return entry.status;
    entry.cancelRequested = true;
    if (entry.sessionId === null) {
      this.finishDump(entry, 'cancelled', null);
      return entry.status;
    }
    this.pages.get(entry.sessionId)?.emit('dump.cancel', { dumpId });
    return entry.status;
  }

  dumpStatus(dumpId: string): DumpStatus | null {
    return this.dumps.get(dumpId)?.status ?? null;
  }

  listDumps(): readonly DumpStatus[] {
    return [...this.dumps.values()]
      .map((entry) => entry.status)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  private onDumpProgress(sessionId: string, report: DumpProgressReport): void {
    const entry = this.dumps.get(report.dumpId);
    if (entry === undefined || entry.finished) return;
    if (entry.sessionId === null) {
      entry.sessionId = sessionId;
      if (entry.startTimer !== null) {
        clearTimeout(entry.startTimer);
        entry.startTimer = null;
      }
    } else if (entry.sessionId !== sessionId) {
      return;
    }
    entry.status = {
      ...entry.status,
      voiceMessagesFound: report.voiceMessagesFound,
      processed: report.processed,
      transcribed: report.transcribed,
      failed: report.failed,
    };
    this.broadcastUi('dump.progress', entry.status);
    if (entry.cancelRequested) {
      this.pages.get(sessionId)?.emit('dump.cancel', { dumpId: report.dumpId });
    }
  }

  private async onDumpFinished(
    sessionId: string,
    report: DumpReport,
  ): Promise<{ exportQueued: boolean }> {
    const entry = this.dumps.get(report.dumpId);
    if (entry === undefined || entry.finished) return { exportQueued: false };
    if (entry.sessionId !== null && entry.sessionId !== sessionId) {
      return { exportQueued: false };
    }
    entry.sessionId ??= sessionId;
    entry.status = {
      ...entry.status,
      voiceMessagesFound: report.voiceMessagesFound,
      processed: report.processed,
      transcribed: report.transcribed,
      failed: report.failed,
    };
    if (report.cancelled) {
      this.finishDump(entry, 'cancelled', null);
      return { exportQueued: false };
    }
    const file = await this.exportDump(entry);
    this.finishDump(entry, 'completed', null, file);
    return { exportQueued: file !== null };
  }

  private async exportDump(entry: DumpEntry): Promise<ExportedFile | null> {
    try {
      const chatId = entry.status.chatId;
      const records = await this.transcripts.list(chatId === '' ? undefined : chatId);
      if (records.length === 0) return null;
      const doc: ExportDocument = {
        chatTitle: entry.status.chatTitle ?? records[0]?.chatTitle ?? null,
        generatedAt: this.now(),
        modelName: entry.request.modelId,
        records,
      };
      const exporter = this.exporterFactory(entry.exportFormat);
      return {
        filename: exportFileName(exporter.format, doc.generatedAt),
        mimeType: exportMimeType(exporter.format),
        contents: exporter.serialize(doc),
      };
    } catch {
      // The exporters are another agent's surface; a missing one must not turn
      // a finished dump into a failure.
      return null;
    }
  }

  private finishDump(
    entry: DumpEntry,
    state: 'completed' | 'cancelled' | 'failed',
    error: AppError | null,
    file: ExportedFile | null = null,
  ): void {
    if (entry.finished) return;
    entry.finished = true;
    if (entry.startTimer !== null) {
      clearTimeout(entry.startTimer);
      entry.startTimer = null;
    }
    entry.status = {
      ...entry.status,
      state,
      finishedAt: this.now(),
      ...(error === null ? {} : { error: serializeError(error) }),
    };
    if (state === 'failed') {
      this.broadcastUi('dump.failed', {
        status: entry.status,
        error: serializeError(error ?? new AppError('internal', 'The dump failed')),
      });
      return;
    }
    if (state === 'cancelled') {
      this.broadcastUi('dump.cancelled', { status: entry.status });
      return;
    }
    // The popup is usually closed by now (it closes on any click elsewhere), so
    // the tab that ran the dump saves the file itself.
    if (file !== null && entry.sessionId !== null) {
      this.pages.get(entry.sessionId)?.emit('dump.file', { dumpId: entry.request.dumpId, file });
    }
    this.broadcastUi('dump.completed', { status: entry.status, file });
  }

  private runningDumpRequest(sessionId: string, dumpId: string): DumpRequest | null {
    const entry = this.dumps.get(dumpId);
    if (entry === undefined || entry.finished) return null;
    if (entry.sessionId !== null && entry.sessionId !== sessionId) return null;
    return entry.request;
  }

  private mostRecentPage(): PageSession | undefined {
    let best: PageSession | undefined;
    for (const page of this.pages.values()) {
      if (best === undefined || page.lastSeenAt > best.lastSeenAt) best = page;
    }
    return best;
  }

  // ----------------------------------------------------------------------- ui

  async handleUiMethod<K extends keyof UiMethods & string>(
    method: K,
    params: UiMethods[K]['params'],
  ): Promise<UiMethods[K]['result']> {
    switch (method) {
      case 'ui.ping': {
        const handshake = params as { protocol?: number };
        if (handshake.protocol !== RPC_PROTOCOL_VERSION) {
          throw new AppError('invalid_request', 'Protocol version mismatch', {
            details: { expected: RPC_PROTOCOL_VERSION, received: handshake.protocol },
          });
        }
        return {
          protocol: RPC_PROTOCOL_VERSION,
          extensionVersion: this.version,
        } as UiMethods[K]['result'];
      }
      case 'models.available':
        return (await this.link.request('models.available', {})) as UiMethods[K]['result'];
      case 'models.installed':
        return (await this.link.request('models.installed', {})) as UiMethods[K]['result'];
      case 'models.storage':
        return (await this.link.request('models.storage', {})) as UiMethods[K]['result'];
      case 'models.download': {
        const download = params as { modelId: ModelId; quant?: string };
        return (await this.link.request('models.download', {
          modelId: download.modelId,
          ...(download.quant === undefined ? {} : { quant: download.quant }),
        })) as UiMethods[K]['result'];
      }
      case 'models.cancel-download':
        return (await this.link.request('models.cancel-download', {
          modelId: (params as { modelId: ModelId }).modelId,
        })) as UiMethods[K]['result'];
      case 'models.remove':
        return (await this.link.request('models.remove', {
          modelId: (params as { modelId: ModelId }).modelId,
        })) as UiMethods[K]['result'];
      case 'catalog.refresh': {
        const result = await this.link.request('models.refresh-catalog', {});
        this.broadcastUi('catalog.refreshed', result);
        return result as UiMethods[K]['result'];
      }
      case 'engine.status':
        return (await this.link.request('engine.status', {})) as UiMethods[K]['result'];
      case 'engine.load':
        return (await this.link.request('engine.ensure', {
          modelId: (params as { modelId: ModelId }).modelId,
        })) as UiMethods[K]['result'];
      case 'engine.unload':
        return (await this.link.request('engine.unload', {})) as UiMethods[K]['result'];
      case 'settings.get':
        return (await this.settings.get()) as UiMethods[K]['result'];
      case 'settings.set':
        return (await this.settings.set(
          params as Partial<Settings>,
        )) as UiMethods[K]['result'];
      case 'transcripts.list':
        return (await this.transcripts.list(
          (params as { chatId?: string }).chatId,
        )) as UiMethods[K]['result'];
      case 'transcripts.clear':
        return (await this.clearTranscripts(params as { chatId?: string })) as UiMethods[K]['result'];
      case 'transcripts.export': {
        const query = params as { format: ExportFormat; chatId?: string };
        return (await this.exportTranscripts(
          query.format,
          query.chatId,
        )) as UiMethods[K]['result'];
      }
      case 'dump.start':
        return (await this.startDump(
          params as {
            chatId?: string;
            modelId?: ModelId;
            language?: LanguageCode | 'auto';
            exportFormat?: ExportFormat;
            maxVoiceMessages?: number;
          },
        )) as UiMethods[K]['result'];
      case 'dump.cancel':
        return this.cancelDump((params as { dumpId: string }).dumpId) as UiMethods[K]['result'];
      case 'dump.status':
        return this.dumpStatus((params as { dumpId: string }).dumpId) as UiMethods[K]['result'];
      case 'dump.list':
        return this.listDumps() as UiMethods[K]['result'];
      default:
        throw new AppError('unhandled_method', `Unhandled UI method: ${method}`);
    }
  }

  private async exportTranscripts(format: ExportFormat, chatId?: string): Promise<ExportedFile> {
    const records = await this.transcripts.list(chatId);
    const settings = await this.settings.get();
    const doc: ExportDocument = {
      chatTitle: records[0]?.chatTitle ?? null,
      generatedAt: this.now(),
      modelName: settings.modelId,
      records,
    };
    const exporter = this.exporterFactory(format);
    return {
      filename: exportFileName(exporter.format, doc.generatedAt),
      mimeType: exportMimeType(exporter.format),
      contents: exporter.serialize(doc),
    };
  }

  detachUi(session: UiSession): void {
    this.uis.delete(session);
  }
}

/** One `wts:page` port: a WhatsApp tab. */
export class PageSession {
  readonly id: string;
  readonly port: RuntimePortLike;
  private readonly service: PipelineService;
  private readonly peer: ReturnType<typeof createRpcPeerFromPort<PageMethods, PageEvents>>;
  private disposed = false;
  lastSeenAt = Date.now();

  constructor(service: PipelineService, port: RuntimePortLike, idPrefix: string) {
    this.service = service;
    this.port = port;
    this.id = `${idPrefix}-${Math.random().toString(36).slice(2, 8)}`;
    this.peer = createRpcPeerFromPort<PageMethods, PageEvents>(port, {
      idPrefix: this.id,
      timeoutMs: 0,
    });

    const handle = <K extends keyof PageMethods & string>(method: K): void => {
      this.peer.handle(method, async (params) => {
        this.lastSeenAt = Date.now();
        return this.service.handlePageMethod(this.id, method, params);
      });
    };

    handle('page.ping');
    handle('audio.begin');
    handle('audio.chunk');
    handle('audio.end');
    handle('audio.abort');
    handle('job.cancel');
    handle('engine.status');
    handle('models.installed');
    handle('transcripts.list');
    handle('transcripts.clear');
    handle('dump.progress');
    handle('dump.finished');
    handle('dump.status');

    const disconnect = (port as PortWithDisconnect).onDisconnect;
    if (disconnect !== undefined) {
      const onDisconnect = (): void => {
        disconnect.removeListener(onDisconnect);
        this.close();
      };
      disconnect.addListener(onDisconnect);
    }
  }

  /** True once the port is gone or the service was disposed. */
  get closed(): boolean {
    return this.disposed;
  }

  emit<K extends keyof PageEvents & string>(event: K, payload: PageEvents[K]): void {
    if (!this.disposed) this.peer.emit(event, payload);
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.peer.dispose();
    this.service.detachPage(this.id);
  }
}

/** One `wts:ui` port: popup or options page. */
export class UiSession {
  readonly peer: ReturnType<typeof createRpcPeerFromPort<UiMethods, UiEvents>>;
  readonly port: RuntimePortLike;
  private readonly service: PipelineService;
  private disposed = false;

  constructor(service: PipelineService, port: RuntimePortLike, idPrefix: string) {
    this.service = service;
    this.port = port;
    this.peer = createRpcPeerFromPort<UiMethods, UiEvents>(port, {
      idPrefix,
      timeoutMs: 0,
    });
    const handle = <K extends keyof UiMethods & string>(method: K): void => {
      this.peer.handle(method, async (params) => this.service.handleUiMethod(method, params));
    };
    handle('ui.ping');
    handle('models.available');
    handle('models.installed');
    handle('models.storage');
    handle('models.download');
    handle('models.cancel-download');
    handle('models.remove');
    handle('catalog.refresh');
    handle('engine.status');
    handle('engine.load');
    handle('engine.unload');
    handle('settings.get');
    handle('settings.set');
    handle('transcripts.list');
    handle('transcripts.clear');
    handle('transcripts.export');
    handle('dump.start');
    handle('dump.cancel');
    handle('dump.status');
    handle('dump.list');

    const disconnect = (port as PortWithDisconnect).onDisconnect;
    if (disconnect !== undefined) {
      const onDisconnect = (): void => {
        disconnect.removeListener(onDisconnect);
        this.close();
      };
      disconnect.addListener(onDisconnect);
    }
  }

  get closed(): boolean {
    return this.disposed;
  }

  emit<K extends keyof UiEvents & string>(event: K, payload: UiEvents[K]): void {
    if (!this.disposed) this.peer.emit(event, payload);
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.peer.dispose();
    this.service.detachUi(this);
  }
}

export type { PendingUpload };
