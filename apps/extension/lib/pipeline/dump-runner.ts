/**
 * Chat dump orchestration, content-script side.
 *
 * Walks the open conversation back to its oldest voice note, transcribes them
 * one at a time (never in parallel: the engine is a single worker and the
 * WhatsApp client is happier with one download at a time) and reports progress
 * after each one. The background mirrors these reports and turns the terminal
 * report into the export + the single UI event.
 */

import {
  AppError,
  type DumpProgressReport,
  type DumpReport,
  type DumpRequest,
  type InlineTranscriptState,
  type TranscriptRecord,
  type VoiceMessageRef,
  type WhatsAppAdapter,
} from '@whatsapp-transcribe/core';
import type { PageClient } from './page-client';

export interface DumpRunnerOptions {
  readonly adapter: WhatsAppAdapter;
  readonly client: PageClient;
  readonly onProgress?: (report: DumpProgressReport) => void;
  /** Called with every finished record, e.g. to render the inline transcript. */
  readonly onTranscript?: (record: TranscriptRecord) => void;
  readonly onFailure?: (message: VoiceMessageRef, error: unknown) => void;
  /**
   * Notes that already have a stored transcript are not transcribed again: the
   * export reads them from the history. They still count as done.
   */
  readonly isTranscribed?: (message: VoiceMessageRef) => boolean;
}

export class DumpRunner {
  private readonly adapter: WhatsAppAdapter;
  private readonly client: PageClient;
  private readonly onProgress?: (report: DumpProgressReport) => void;
  private readonly onTranscript?: (record: TranscriptRecord) => void;
  private readonly onFailure?: (message: VoiceMessageRef, error: unknown) => void;
  private readonly isTranscribed?: (message: VoiceMessageRef) => boolean;
  private controller: AbortController | null = null;
  private current: DumpRequest | null = null;
  private currentJobId: string | null = null;

  constructor(options: DumpRunnerOptions) {
    this.adapter = options.adapter;
    this.client = options.client;
    this.onProgress = options.onProgress;
    this.onTranscript = options.onTranscript;
    this.onFailure = options.onFailure;
    this.isTranscribed = options.isTranscribed;
  }

  get running(): DumpRequest | null {
    return this.current;
  }

  /** Runs `request` to completion; never throws for per-message failures. */
  async run(request: DumpRequest): Promise<DumpReport> {
    if (this.current !== null) {
      throw new AppError('invalid_request', 'A dump is already running in this tab');
    }
    const chat = this.adapter.currentChat();
    if (request.chatId !== '' && chat?.chatId !== request.chatId) {
      throw new AppError('invalid_request', 'The requested chat is not open in this tab', {
        details: { chatId: request.chatId },
      });
    }

    const controller = new AbortController();
    this.controller = controller;
    this.current = request;
    this.currentJobId = null;

    let voiceMessagesFound = 0;
    let processed = 0;
    let transcribed = 0;
    let failed = 0;

    const report = (): DumpProgressReport => ({
      dumpId: request.dumpId,
      voiceMessagesFound,
      processed,
      transcribed,
      failed,
    });

    try {
      const enumeration = await this.adapter.enumerateVoiceMessages({
        maxVoiceMessages: request.maxVoiceMessages,
        signal: controller.signal,
        onProgress: (progress) => {
          voiceMessagesFound = progress.voiceMessagesFound;
          this.emit(report());
        },
      });
      voiceMessagesFound = enumeration.messages.length;
      this.emit(report());

      for (const message of enumeration.messages) {
        if (controller.signal.aborted) break;
        if (this.isTranscribed?.(message) === true) {
          transcribed += 1;
          processed += 1;
          this.emit(report());
          continue;
        }
        try {
          const audio = await this.adapter.readAudio(message);
          if (controller.signal.aborted) break;
          const record = await this.client.transcribe({
            audio,
            message,
            modelId: request.modelId,
            language: request.language,
            dumpId: request.dumpId,
            signal: controller.signal,
            onJobStarted: (jobId) => {
              this.currentJobId = jobId;
            },
          });
          transcribed += 1;
          processed += 1;
          this.onTranscript?.(record);
        } catch (error) {
          processed += 1;
          failed += 1;
          this.onFailure?.(message, error);
          if (controller.signal.aborted) break;
          this.renderError(message, error);
        } finally {
          this.currentJobId = null;
        }
        this.emit(report());
      }
    } finally {
      this.current = null;
      this.controller = null;
      this.currentJobId = null;
    }

    return {
      ...report(),
      cancelled: controller.signal.aborted,
    };
  }

  /** Stops the walk and cancels the message currently in flight. */
  cancel(dumpId: string): void {
    const current = this.current;
    if (current === null || current.dumpId !== dumpId) return;
    this.controller?.abort();
    const jobId = this.currentJobId;
    if (jobId !== null) this.client.cancel(jobId);
  }

  private emit(report: DumpProgressReport): void {
    this.onProgress?.(report);
    this.client.reportDumpProgress({
      dumpId: report.dumpId,
      voiceMessagesFound: report.voiceMessagesFound,
      processed: report.processed,
      transcribed: report.transcribed,
      failed: report.failed,
    });
  }

  private renderError(message: VoiceMessageRef, error: unknown): void {
    const state: InlineTranscriptState = {
      status: 'error',
      message: error instanceof AppError ? error.message : 'Falha ao transcrever o áudio',
    };
    try {
      this.adapter.renderTranscript(message, state);
    } catch {
      // The adapter may not support rendering yet; never break the walk.
    }
  }
}
