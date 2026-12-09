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

export class PageClient {
  private readonly peer: ReturnType<typeof createRpcPeerFromPort<PageMethods, PageEvents>>;
  private readonly pending = new Map<string, PendingJob>();
  /** Stages seen before the caller subscribed, replayed by `waitFor`. */
  private readonly earlyProgress = new Map<string, TranscribeProgress[]>();
  private readonly disposers: Array<() => void> = [];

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
    return this.peer.request('page.ping', { protocol: RPC_PROTOCOL_VERSION });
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
    for (const dispose of this.disposers.splice(0)) dispose();
    for (const job of this.pending.values()) {
      job.reject(new AppError('cancelled', 'Page client disposed'));
    }
    this.pending.clear();
    this.peer.dispose();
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
