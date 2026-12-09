/**
 * In-memory registries owned by the background.
 *
 * The background is the only context that knows about uploads, jobs and dumps
 * as a whole; the inference host is stateless between jobs and the content
 * script only follows the job it started. Everything here is pure bookkeeping
 * (no `browser`, no DOM, no engine), so it is unit tested without a browser.
 *
 * Two invariants matter and are tested:
 *  - a job settles exactly once (`settle` returns `null` afterwards), because
 *    the protocol promises one terminal event per job;
 *  - an upload belongs to the session that created it: another tab cannot
 *    append frames or abort it.
 */

import { AppError } from '@whatsapp-transcribe/core';
import type {
  AudioChunkPayload,
  AudioUploadStart,
  LanguageCode,
  ModelId,
  VoiceMessageRef,
} from '@whatsapp-transcribe/core';

/** `byteLength` of a base64 payload, without decoding it. */
export function base64ByteLength(value: string): number {
  const length = value.length;
  if (length === 0) return 0;
  if (length % 4 !== 0) {
    throw new AppError('invalid_request', 'Invalid base64 frame: length is not a multiple of 4');
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (length / 4) * 3 - padding;
}

/** Total bytes the background may hold for pending uploads before it refuses. */
export const MAX_PENDING_UPLOAD_BYTES = 96 * 1024 * 1024;

export interface PendingUpload {
  readonly uploadId: string;
  readonly sessionId: string;
  readonly start: AudioUploadStart;
  readonly frames: Map<number, string>;
  receivedBytes: number;
}

export interface UploadRegistryOptions {
  readonly newId: () => string;
  /** Total buffered bytes across every pending upload. */
  readonly maxBufferedBytes?: number;
  /** Pending uploads allowed at once, so one tab cannot exhaust memory. */
  readonly maxUploadsPerSession?: number;
}

export class UploadRegistry {
  private readonly uploads = new Map<string, PendingUpload>();
  private readonly newId: () => string;
  private readonly maxBufferedBytes: number;
  private readonly maxUploadsPerSession: number;
  private bufferedBytes = 0;

  constructor(options: UploadRegistryOptions) {
    this.newId = options.newId;
    this.maxBufferedBytes = options.maxBufferedBytes ?? MAX_PENDING_UPLOAD_BYTES;
    this.maxUploadsPerSession = options.maxUploadsPerSession ?? 4;
  }

  get size(): number {
    return this.uploads.size;
  }

  get bytes(): number {
    return this.bufferedBytes;
  }

  create(sessionId: string, start: AudioUploadStart): PendingUpload {
    if (!Number.isInteger(start.totalChunks) || start.totalChunks < 1) {
      throw new AppError('invalid_request', 'totalChunks must be a positive integer');
    }
    if (!Number.isInteger(start.byteLength) || start.byteLength < 0) {
      throw new AppError('invalid_request', 'byteLength must be a non-negative integer');
    }

    const open = [...this.uploads.values()].filter(
      (upload) => upload.sessionId === sessionId,
    ).length;
    if (open >= this.maxUploadsPerSession) {
      throw new AppError('invalid_request', 'Too many uploads in progress for this tab', {
        details: { uploads: open },
      });
    }

    const upload: PendingUpload = {
      uploadId: this.newId(),
      sessionId,
      start,
      frames: new Map(),
      receivedBytes: 0,
    };
    this.uploads.set(upload.uploadId, upload);
    return upload;
  }

  /** Validates and stores one frame; returns the bytes received so far. */
  addChunk(uploadId: string, sessionId: string, chunk: AudioChunkPayload): number {
    const upload = this.require(uploadId, sessionId);

    if (chunk.totalChunks !== upload.start.totalChunks) {
      throw new AppError('invalid_request', 'Chunk total does not match the declared upload');
    }
    if (!Number.isInteger(chunk.index) || chunk.index < 0 || chunk.index >= chunk.totalChunks) {
      throw new AppError('invalid_request', `Chunk index ${chunk.index} is out of range`);
    }
    if (upload.frames.has(chunk.index)) {
      throw new AppError('invalid_request', `Chunk ${chunk.index} was already received`);
    }

    const bytes = base64ByteLength(chunk.dataBase64);
    const next = upload.receivedBytes + bytes;
    if (next > upload.start.byteLength) {
      throw new AppError('invalid_request', 'Upload exceeds the declared byte length');
    }
    if (this.bufferedBytes + bytes > this.maxBufferedBytes) {
      throw new AppError('storage_error', 'Too much audio buffered in the background', {
        details: { bufferedBytes: this.bufferedBytes, limit: this.maxBufferedBytes },
      });
    }

    upload.frames.set(chunk.index, chunk.dataBase64);
    upload.receivedBytes = next;
    this.bufferedBytes += bytes;
    return next;
  }

  /** Removes and returns a complete upload; throws when frames are missing. */
  take(uploadId: string, sessionId: string): PendingUpload {
    const upload = this.require(uploadId, sessionId);
    const missing = upload.start.totalChunks - upload.frames.size;
    if (missing !== 0 || upload.receivedBytes !== upload.start.byteLength) {
      throw new AppError(
        'invalid_request',
        `Incomplete upload: ${upload.frames.size}/${upload.start.totalChunks} chunks, ` +
          `${upload.receivedBytes}/${upload.start.byteLength} bytes`,
      );
    }
    this.remove(upload);
    return upload;
  }

  /** Frames of a complete upload, in index order. */
  static orderFrames(upload: PendingUpload): readonly AudioChunkPayload[] {
    const frames: AudioChunkPayload[] = [];
    for (let index = 0; index < upload.start.totalChunks; index += 1) {
      const dataBase64 = upload.frames.get(index);
      if (dataBase64 === undefined) {
        throw new AppError('invalid_request', `Missing chunk ${index} in upload ${upload.uploadId}`);
      }
      frames.push({ index, totalChunks: upload.start.totalChunks, dataBase64 });
    }
    return frames;
  }

  abort(uploadId: string, sessionId: string): void {
    const upload = this.uploads.get(uploadId);
    if (upload === undefined) return;
    if (upload.sessionId !== sessionId) {
      throw new AppError('invalid_request', 'Upload belongs to another tab');
    }
    this.remove(upload);
  }

  /** Drops every upload of a tab that disconnected. */
  dropSession(sessionId: string): void {
    for (const upload of [...this.uploads.values()]) {
      if (upload.sessionId === sessionId) this.remove(upload);
    }
  }

  private require(uploadId: string, sessionId: string): PendingUpload {
    const upload = this.uploads.get(uploadId);
    if (upload === undefined) {
      throw new AppError('invalid_request', `Unknown upload ${uploadId}`);
    }
    if (upload.sessionId !== sessionId) {
      throw new AppError('invalid_request', 'Upload belongs to another tab');
    }
    return upload;
  }

  private remove(upload: PendingUpload): void {
    this.uploads.delete(upload.uploadId);
    this.bufferedBytes = Math.max(0, this.bufferedBytes - upload.receivedBytes);
    // Frames are deliberately kept: `take` hands them over to the caller.
  }

  /** Drops the buffered frames of a taken upload once they were uploaded. */
  static release(upload: PendingUpload): void {
    upload.frames.clear();
    upload.receivedBytes = 0;
  }
}

export interface JobRecord {
  readonly jobId: string;
  readonly sessionId: string;
  readonly uploadId: string;
  readonly message: VoiceMessageRef;
  readonly dumpId: string | null;
  readonly modelId: ModelId;
  readonly language: LanguageCode | 'auto';
  readonly startedAt: string;
  /** `false` until a terminal event was forwarded to the page. */
  settled: boolean;
  cancelled: boolean;
}

export class JobRegistry {
  private readonly jobs = new Map<string, JobRecord>();

  get size(): number {
    return this.jobs.size;
  }

  add(record: Omit<JobRecord, 'settled' | 'cancelled'>): JobRecord {
    const job: JobRecord = { ...record, settled: false, cancelled: false };
    this.jobs.set(job.jobId, job);
    return job;
  }

  get(jobId: string): JobRecord | undefined {
    return this.jobs.get(jobId);
  }

  /** Marks the job settled and forgets it; `null` when it already settled. */
  settle(jobId: string): JobRecord | null {
    const job = this.jobs.get(jobId);
    if (job === undefined || job.settled) return null;
    job.settled = true;
    this.jobs.delete(jobId);
    return job;
  }

  markCancelled(jobId: string): JobRecord | undefined {
    const job = this.jobs.get(jobId);
    if (job === undefined) return undefined;
    job.cancelled = true;
    return job;
  }

  /** Jobs to cancel when a tab goes away; they stay registered until settled. */
  bySession(sessionId: string): readonly JobRecord[] {
    return [...this.jobs.values()].filter((job) => job.sessionId === sessionId);
  }

  dropSession(sessionId: string): readonly JobRecord[] {
    const dropped = this.bySession(sessionId);
    for (const job of dropped) this.jobs.delete(job.jobId);
    return dropped;
  }
}
