/**
 * Chunked audio transport.
 *
 * A voice note is split into {@link AUDIO_CHUNK_BYTES} frames, each encoded as
 * base64, and sent as separate RPC requests. Request/response per frame gives
 * natural back-pressure and bounds message size. The receiving side reassembles
 * with {@link AudioUploadAssembler}.
 */

import { AUDIO_CHUNK_BYTES } from '../audio';
import { AppError } from '../errors';
import { base64ToBytes, bytesToBase64 } from './base64';

export interface AudioChunkPayload {
  /** Zero-based frame index. Frames may arrive out of order. */
  readonly index: number;
  readonly totalChunks: number;
  readonly dataBase64: string;
}

export interface EncodedAudioChunks {
  readonly totalChunks: number;
  readonly chunks: readonly AudioChunkPayload[];
}

export function encodeAudioChunks(
  bytes: Uint8Array,
  chunkSize: number = AUDIO_CHUNK_BYTES,
): EncodedAudioChunks {
  if (chunkSize <= 0 || !Number.isInteger(chunkSize)) {
    throw new AppError('invalid_request', 'chunkSize must be a positive integer');
  }

  const totalChunks = Math.max(1, Math.ceil(bytes.length / chunkSize));
  const chunks: AudioChunkPayload[] = [];

  for (let index = 0; index < totalChunks; index += 1) {
    const start = index * chunkSize;
    const end = Math.min(start + chunkSize, bytes.length);
    chunks.push({
      index,
      totalChunks,
      dataBase64: bytesToBase64(bytes.subarray(start, end)),
    });
  }

  return { totalChunks, chunks };
}

export interface AudioUploadAssemblerOptions {
  readonly byteLength: number;
  readonly totalChunks: number;
}

/**
 * Reassembles frames received over JSON messaging.
 *
 * Frames are validated as they arrive; `finish` only succeeds when every frame
 * is present and the total byte length matches the declared length.
 */
export class AudioUploadAssembler {
  private readonly byteLength: number;
  private readonly totalChunks: number;
  private readonly received = new Map<number, Uint8Array>();
  private receivedBytes = 0;

  constructor(options: AudioUploadAssemblerOptions) {
    if (!Number.isInteger(options.totalChunks) || options.totalChunks < 1) {
      throw new AppError('invalid_request', 'totalChunks must be a positive integer');
    }
    if (!Number.isInteger(options.byteLength) || options.byteLength < 0) {
      throw new AppError('invalid_request', 'byteLength must be a non-negative integer');
    }
    this.byteLength = options.byteLength;
    this.totalChunks = options.totalChunks;
  }

  get receivedChunkCount(): number {
    return this.received.size;
  }

  get bytesReceived(): number {
    return this.receivedBytes;
  }

  get isComplete(): boolean {
    return this.received.size === this.totalChunks && this.receivedBytes === this.byteLength;
  }

  add(chunk: AudioChunkPayload): number {
    if (chunk.totalChunks !== this.totalChunks) {
      throw new AppError('invalid_request', 'Chunk total does not match the declared upload');
    }
    if (!Number.isInteger(chunk.index) || chunk.index < 0 || chunk.index >= this.totalChunks) {
      throw new AppError('invalid_request', `Chunk index ${chunk.index} is out of range`);
    }
    if (this.received.has(chunk.index)) {
      throw new AppError('invalid_request', `Chunk ${chunk.index} was already received`);
    }

    const bytes = base64ToBytes(chunk.dataBase64);
    const next = this.receivedBytes + bytes.length;
    if (next > this.byteLength) {
      throw new AppError('invalid_request', 'Upload exceeds the declared byte length');
    }

    this.received.set(chunk.index, bytes);
    this.receivedBytes = next;
    return this.receivedBytes;
  }

  finish(): Uint8Array {
    if (!this.isComplete) {
      throw new AppError(
        'invalid_request',
        `Incomplete upload: ${this.received.size}/${this.totalChunks} chunks, ${this.receivedBytes}/${this.byteLength} bytes`,
      );
    }

    const out = new Uint8Array(this.byteLength);
    let offset = 0;
    for (let index = 0; index < this.totalChunks; index += 1) {
      const chunk = this.received.get(index);
      if (chunk === undefined) {
        throw new AppError('invalid_request', `Missing chunk ${index}`);
      }
      out.set(chunk, offset);
      offset += chunk.length;
    }

    this.received.clear();
    return out;
  }
}