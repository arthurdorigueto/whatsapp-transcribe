import { describe, expect, it } from 'vitest';
import { AppError } from '@whatsapp-transcribe/core';
import { downloadVerified, type DownloadTarget, type FetchLike } from './download-stream.js';
import { sha256Hex } from './sha256.js';

function makeBytes(length: number, seed = 1): Uint8Array {
  const result = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    result[index] = (index * 17 + seed) % 251;
  }
  return result;
}

class ArrayTarget implements DownloadTarget {
  private committed: Uint8Array;
  private buffered: Uint8Array[] = [];
  private bufferedBytes = 0;
  closed = false;
  discarded = false;

  constructor(initial: Uint8Array = new Uint8Array()) {
    this.committed = Uint8Array.from(initial);
  }

  get existingBytes(): number {
    return this.committed.byteLength;
  }

  async *readExisting(): AsyncIterable<Uint8Array> {
    if (this.committed.byteLength > 0) yield this.committed;
  }

  async write(chunk: Uint8Array): Promise<void> {
    this.buffered.push(Uint8Array.from(chunk));
    this.bufferedBytes += chunk.byteLength;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const result = new Uint8Array(this.committed.byteLength + this.bufferedBytes);
    result.set(this.committed, 0);
    let cursor = this.committed.byteLength;
    for (const chunk of this.buffered) {
      result.set(chunk, cursor);
      cursor += chunk.byteLength;
    }
    this.committed = result;
    this.buffered = [];
    this.bufferedBytes = 0;
  }

  async discard(): Promise<void> {
    this.discarded = true;
    this.committed = new Uint8Array();
    this.buffered = [];
    this.bufferedBytes = 0;
  }

  get bytes(): Uint8Array {
    return Uint8Array.from(this.committed);
  }
}

function bytesResponse(
  body: Uint8Array,
  init: ResponseInit = {},
  streamed = false,
): Response {
  if (!streamed) return new Response(Uint8Array.from(body), init);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.from(body));
      controller.close();
    },
  });
  return new Response(stream as unknown as BodyInit, init);
}

function baseOptions(body: Uint8Array, target: ArrayTarget) {
  return {
    url: 'https://huggingface.co/acme/tiny-gguf/resolve/aaa/tiny.gguf',
    expectedSize: body.byteLength,
    expectedSha256: sha256Hex(body),
    target,
    fetchImpl: (async () => bytesResponse(body)) as FetchLike,
  };
}

describe('downloadVerified', () => {
  it('streams the full file, reports progress and closes the target', async () => {
    const body = makeBytes(10_000);
    const target = new ArrayTarget();
    const progress: Array<[number, number]> = [];

    await downloadVerified({
      ...baseOptions(body, target),
      onProgress: (received, total) => progress.push([received, total]),
    });

    expect(target.bytes).toEqual(body);
    expect(target.closed).toBe(true);
    expect(progress[0]).toEqual([0, body.byteLength]);
    expect(progress.at(-1)).toEqual([body.byteLength, body.byteLength]);
    for (let index = 1; index < progress.length; index += 1) {
      expect(progress[index]![0]).toBeGreaterThanOrEqual(progress[index - 1]![0]);
    }
  });

  it('resumes with a Range request and validates Content-Range', async () => {
    const body = makeBytes(8_000, 3);
    const offset = 2_000;
    const target = new ArrayTarget(body.slice(0, offset));
    const seen: string[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const headers = new Headers(init?.headers);
      seen.push(headers.get('range') ?? '');
      return bytesResponse(body.slice(offset), {
        status: 206,
        headers: { 'content-range': `bytes ${offset}-${body.byteLength - 1}/${body.byteLength}` },
      });
    };

    await downloadVerified({
      url: 'https://huggingface.co/acme/tiny-gguf/resolve/aaa/tiny.gguf',
      expectedSize: body.byteLength,
      expectedSha256: sha256Hex(body),
      target,
      fetchImpl,
    });

    expect(seen).toEqual([`bytes=${offset}-`]);
    expect(target.bytes).toEqual(body);
  });

  it('restarts from zero when the server ignores Range', async () => {
    const body = makeBytes(4_000, 5);
    const first = new ArrayTarget(body.slice(0, 500));
    let restarted = 0;

    await downloadVerified({
      url: 'https://huggingface.co/acme/tiny-gguf/resolve/aaa/tiny.gguf',
      expectedSize: body.byteLength,
      expectedSha256: sha256Hex(body),
      target: first,
      fetchImpl: async () => bytesResponse(body),
      restart: async () => {
        restarted += 1;
        return new ArrayTarget();
      },
    });

    expect(restarted).toBe(1);
    expect(first.discarded).toBe(true);
    expect(first.bytes).toHaveLength(0);
  });

  it('fails cleanly when Range is ignored and no restart is provided', async () => {
    const body = makeBytes(2_000);
    const target = new ArrayTarget(body.slice(0, 100));
    const promise = downloadVerified({
      ...baseOptions(body, target),
      fetchImpl: async () => bytesResponse(body),
    });
    await expect(promise).rejects.toMatchObject({ code: 'model_download_failed' });
    await expect(promise).rejects.toMatchObject({ details: { reason: 'range_ignored' } });
    expect(target.closed).toBe(true);
  });

  it('rejects a resumed response with a wrong Content-Range', async () => {
    const body = makeBytes(2_000);
    const target = new ArrayTarget(body.slice(0, 100));
    const promise = downloadVerified({
      ...baseOptions(body, target),
      fetchImpl: async () =>
        bytesResponse(body.slice(100), {
          status: 206,
          headers: { 'content-range': `bytes 0-1899/${body.byteLength}` },
        }),
    });
    await expect(promise).rejects.toMatchObject({
      code: 'model_download_failed',
      details: { reason: 'size_mismatch' },
    });
  });

  it('rejects a checksum mismatch', async () => {
    const expected = makeBytes(3_000, 1);
    const served = makeBytes(3_000, 2);
    const target = new ArrayTarget();
    const promise = downloadVerified({
      ...baseOptions(expected, target),
      fetchImpl: async () => bytesResponse(served),
    });
    await expect(promise).rejects.toMatchObject({
      code: 'checksum_mismatch',
      details: { expectedSha256: sha256Hex(expected), actualSha256: sha256Hex(served) },
    });
  });

  it('rejects a body longer than the expected size', async () => {
    const body = makeBytes(1_000);
    const target = new ArrayTarget();
    const promise = downloadVerified({
      ...baseOptions(body, target),
      fetchImpl: async () => bytesResponse(makeBytes(1_001)),
    });
    await expect(promise).rejects.toMatchObject({
      code: 'model_download_failed',
      details: { reason: 'size_mismatch' },
    });
  });

  it('rejects a body shorter than the expected size', async () => {
    const body = makeBytes(1_000);
    const target = new ArrayTarget();
    const promise = downloadVerified({
      ...baseOptions(body, target),
      fetchImpl: async () => bytesResponse(body.slice(0, 999)),
    });
    await expect(promise).rejects.toMatchObject({
      code: 'model_download_failed',
      details: { reason: 'size_mismatch' },
    });
  });

  it('maps fetch failures to network_error and commits nothing', async () => {
    const body = makeBytes(1_000);
    const target = new ArrayTarget();
    const promise = downloadVerified({
      ...baseOptions(body, target),
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    await expect(promise).rejects.toMatchObject({ code: 'network_error' });
    expect(target.closed).toBe(true);
    expect(target.bytes).toHaveLength(0);
  });

  it('cancels while streaming and keeps the committed prefix', async () => {
    const body = makeBytes(4_000);
    const target = new ArrayTarget();
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(Uint8Array.from(body.slice(0, 300)));
      },
      pull(streamController) {
        streamController.error(new DOMException('Aborted', 'AbortError'));
      },
    });
    const promise = downloadVerified({
      ...baseOptions(body, target),
      fetchImpl: async () => new Response(stream as unknown as BodyInit),
      signal: controller.signal,
      onProgress: (received) => {
        if (received > 0) controller.abort();
      },
    });
    await expect(promise).rejects.toMatchObject({ code: 'cancelled' });
    expect(target.closed).toBe(true);
    expect(target.bytes).toEqual(body.slice(0, 300));
  });

  it('does not call fetch when already aborted', async () => {
    const body = makeBytes(100);
    const target = new ArrayTarget();
    let called = false;
    const promise = downloadVerified({
      ...baseOptions(body, target),
      signal: AbortSignal.abort(),
      fetchImpl: async () => {
        called = true;
        return bytesResponse(body);
      },
    });
    await expect(promise).rejects.toMatchObject({ code: 'cancelled' });
    expect(called).toBe(false);
  });

  it('discards the target on a quota error while writing', async () => {
    const body = makeBytes(500);
    const target = new ArrayTarget();
    target.write = async () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    };
    const promise = downloadVerified(baseOptions(body, target));
    await expect(promise).rejects.toMatchObject({ code: 'storage_error' });
    expect(target.discarded).toBe(true);
  });

  it('rejects invalid expectations without touching the network', async () => {
    const body = makeBytes(10);
    const target = new ArrayTarget();
    let called = false;
    const promise = downloadVerified({
      ...baseOptions(body, target),
      expectedSha256: 'nope',
      fetchImpl: async () => {
        called = true;
        return bytesResponse(body);
      },
    });
    await expect(promise).rejects.toBeInstanceOf(AppError);
    expect(called).toBe(false);
  });
});