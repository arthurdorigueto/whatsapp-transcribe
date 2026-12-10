/**
 * Content-script side of the `wts:page` protocol.
 *
 * Uploads one voice note at a time, chunk by chunk (awaiting each `audio.chunk`
 * so a slow background applies back-pressure), then follows the job until its
 * single terminal event. All audio stays on this hop as base64; nothing here
 * knows about the engine or the model store.
 */

import {
  AppError,
  RPC_PROTOCOL_VERSION,
  baseMimeType,
  deserializeError,
  encodeAudioChunks,
  type EngineStatus,
  type InstalledModelInfo,
  type LanguageCode,
  type ModelId,
  type PageEvents,
  type PageMethods,
  type RuntimePortLike,
  type SerializedError,
  type TranscribeProgress,
  type TranscriptRecord,
  type VoiceMessageRef,
} from '@whatsapp-transcribe/core';
import { readBlobBytes } from '@whatsapp-transcribe/whatsapp';
import { createRpcPeerFromPort } from './peer';

export interface TranscribeOptions {
  readonly message: VoiceMessageRef;
  readonly audio: Blob;
  readonly modelId?: ModelId;
  readonly language?: LanguageCode | 'auto';
  /** Groups this upload under a chat dump in the background. */
  readonly dumpId?: string;
  readonly onProgress?: (progress: TranscribeProgress) => void;
  /** Called once `audio.end` returned, so the caller can offer cancel. */
  readonly onJobStarted?: (jobId: string) => void;
  readonly signal?: AbortSignal;
}

interface PendingJob {
  readonly onProgress?: (progress: TranscribeProgress) => void;
  readonly resolve: (record: TranscriptRecord) => void;
  readonly reject: (error: unknown) => void;
}

const PAGE_RPC_TIMEOUT_MS = 60_000;
/**
 * A ping is answered from the background's memory, so a slow answer means the
 * port is gone (or a stale peer is answering), never that work is in progress.
 * Waiting the full request timeout hides a dead service worker for a minute.
 */
const PING_TIMEOUT_MS = 5_000;

export class PageClient {
  private readonly peer: ReturnType<typeof createRpcPeerFromPort<PageMethods, PageEvents>>;
  private readonly pending = new Map<string, PendingJob>();
  /** Stages seen before the caller subscribed, replayed by `waitFor`. */
  private readonly earlyProgress = new Map<string, TranscribeProgress[]>();
  private readonly disposers: Array<() => void> = [];
  private readonly closeListeners = new Set<(error: AppError) => void>();
  private closed = false;

  constructor(port: RuntimePortLike) {
    this.peer = createRpcPeerFromPort<PageMethods, PageEvents>(port, {
      idPrefix: 'page',
      // Never wait forever on a background that went away: a hung request would
      // freeze the whole transcription queue without any error.
      timeoutMs: PAGE_RPC_TIMEOUT_MS,
    });

    this.disposers.push(
      this.peer.on('transcribe.progress', (progress) => {
        const pending = this.pending.get(progress.jobId);
        if (pending === undefined) {
          const buffered = this.earlyProgress.get(progress.jobId) ?? [];
          buffered.push(progress);
          this.earlyProgress.set(progress.jobId, buffered);
        } else {
          pending.onProgress?.(progress);
        }
      }),
      this.peer.on('transcribe.completed', ({ jobId, record }) => {
        const job = this.take(jobId);
        job?.resolve(record);
      }),
      this.peer.on('transcribe.failed', ({ jobId, error }) => {
        const job = this.take(jobId);
        job?.reject(deserializeError(error));
      }),
    );

    // The runtime fires this when the other side goes away: the service worker
    // was replaced or evicted, or the background crashed. The port can never be
    // used again, so the client has to fail whatever is in flight instead of
    // waiting for events that will never arrive.
    const disconnect = port.onDisconnect;
    if (disconnect !== undefined) {
      const onDisconnect = (): void => {
        disconnect.removeListener(onDisconnect);
        this.close(new AppError('network_error', 'The extension background went away'));
      };
      disconnect.addListener(onDisconnect);
      this.disposers.push(() => disconnect.removeListener(onDisconnect));
    }
  }

  static connect(port: RuntimePortLike): PageClient {
    return new PageClient(port);
  }

  on<K extends keyof PageEvents & string>(
    event: K,
    listener: (payload: PageEvents[K]) => void,
  ): () => void {
    return this.peer.on(event, listener);
  }

  async ping(): Promise<{ protocol: number; extensionVersion: string }> {
    return this.peer.request(
      'page.ping',
      { protocol: RPC_PROTOCOL_VERSION },
      { timeoutMs: PING_TIMEOUT_MS },
    );
  }

  /** True once the port went away or `dispose` was called. Never revived. */
  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Notified once when this client stops being usable: the caller disposed it,
   * or the port disconnected because the background went away. Whoever owns the
   * connection uses this to build a new client instead of reusing a dead port.
   */
  onClosed(listener: (error: AppError) => void): () => void {
    this.closeListeners.add(listener);
    if (this.closed) listener(new AppError('cancelled', 'Page client is already closed'));
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  modelsInstalled(): Promise<readonly InstalledModelInfo[]> {
    return this.peer.request('models.installed', {});
  }

  engineStatus(): Promise<EngineStatus> {
    return this.peer.request('engine.status', {});
  }

  listTranscripts(chatId?: string): Promise<readonly TranscriptRecord[]> {
    return this.peer.request(
      'transcripts.list',
      chatId === undefined ? {} : { chatId },
    );
  }

  clearTranscripts(chatId?: string): Promise<{ removed: number }> {
    return this.peer.request('transcripts.clear', chatId === undefined ? {} : { chatId });
  }

  /** Uploads the audio and resolves with the persisted record. */
  async transcribe(options: TranscribeOptions): Promise<TranscriptRecord> {
    const { message, audio, signal } = options;
    if (signal?.aborted) throw new AppError('cancelled', 'Upload cancelled');
    if (this.closed) {
      // Transient on purpose: the queue retries instead of failing the note.
      throw new AppError('network_error', 'The extension background is not connected');
    }

    // Own-realm copy: in Firefox `Blob.arrayBuffer()` returns a foreign buffer
    // whose views cannot be sliced (see `realm.ts` in the whatsapp package).
    const bytes = await readBlobBytes(audio);
    const mimeType = baseMimeType(audio.type === '' ? 'audio/ogg' : audio.type);
    const { totalChunks, chunks } = encodeAudioChunks(bytes);

    const { uploadId } = await this.peer.request('audio.begin', {
      mimeType,
      byteLength: bytes.byteLength,
      totalChunks,
      message,
      ...(options.dumpId === undefined ? {} : { dumpId: options.dumpId }),
    });

    const abort = (): void => {
      void this.peer.request('audio.abort', { uploadId }).catch(() => undefined);
    };
    signal?.addEventListener('abort', abort, { once: true });

    let jobId: string;
    try {
      for (const chunk of chunks) {
        if (signal?.aborted) throw new AppError('cancelled', 'Upload cancelled');
        await this.peer.request('audio.chunk', { uploadId, ...chunk });
      }
      const end = await this.peer.request('audio.end', {
        uploadId,
        ...(options.modelId === undefined ? {} : { modelId: options.modelId }),
        ...(options.language === undefined ? {} : { language: options.language }),
      });
      jobId = end.jobId;
    } finally {
      signal?.removeEventListener('abort', abort);
    }

    const record = this.waitFor(jobId, options.onProgress);
    options.onJobStarted?.(jobId);
    if (signal?.aborted) this.cancel(jobId);
    return record;
  }

  cancel(jobId: string): void {
    void this.peer.request('job.cancel', { jobId }).catch(() => undefined);
  }

  reportDumpProgress(report: {
    dumpId: string;
    voiceMessagesFound: number;
    processed: number;
    transcribed: number;
    failed: number;
  }): void {
    void this.peer.request('dump.progress', report).catch(() => undefined);
  }

  async reportDumpFinished(report: {
    dumpId: string;
    voiceMessagesFound: number;
    processed: number;
    transcribed: number;
    failed: number;
    cancelled: boolean;
  }): Promise<{ exportQueued: boolean }> {
    return this.peer.request('dump.finished', report);
  }

  dumpStatus(dumpId: string): Promise<PageEvents['dump.request'] | null> {
    return this.peer.request('dump.status', { dumpId });
  }

  dispose(): void {
    this.close(new AppError('cancelled', 'Page client disposed'));
  }

  private close(reason: AppError): void {
    if (this.closed) return;
    this.closed = true;
    for (const dispose of this.disposers.splice(0)) dispose();
    for (const job of this.pending.values()) job.reject(reason);
    this.pending.clear();
    this.earlyProgress.clear();
    this.peer.dispose();
    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of listeners) listener(reason);
  }

  private waitFor(
    jobId: string,
    onProgress?: (progress: TranscribeProgress) => void,
  ): Promise<TranscriptRecord> {
    return new Promise<TranscriptRecord>((resolve, reject) => {
      this.pending.set(jobId, {
        ...(onProgress === undefined ? {} : { onProgress }),
        resolve,
        reject,
      });
      // `audio.end` starts the job, so its first stage can arrive before the
      // caller subscribed to this job.
      const early = this.earlyProgress.get(jobId);
      if (early !== undefined) {
        this.earlyProgress.delete(jobId);
        for (const progress of early) onProgress?.(progress);
      }
    });
  }

  private take(jobId: string): PendingJob | undefined {
    const job = this.pending.get(jobId);
    this.pending.delete(jobId);
    this.earlyProgress.delete(jobId);
    return job;
  }
}

/** Narrow helper for panels that show a failed job. */
export function describeJobError(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const payload = error as SerializedError;
    return payload.code;
  }
  return 'internal';
}
