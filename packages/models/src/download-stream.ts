/**
 * Streaming, resumable and verified model download.
 *
 * Kept independent of OPFS and of the DOM so it can be exercised in Node with
 * a real HTTP server (or the real Hugging Face CDN) and with fake targets.
 * The store supplies the storage target; this module only knows how to turn a
 * URL into verified bytes.
 */

import { AppError, isAppError } from '@whatsapp-transcribe/core';
import { Sha256 } from './sha256.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Destination of one download attempt.
 *
 * `existingBytes` is the number of bytes already committed during a previous
 * attempt. `readExisting()` must yield exactly those bytes so the hash can be
 * continued; `write()` appends. `close()` commits what was written (this is
 * what makes a cancelled download resumable), while `discard()` drops both the
 * old and the new bytes.
 */
export interface DownloadTarget {
  readonly existingBytes: number;
  readExisting(): AsyncIterable<Uint8Array>;
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  discard(): Promise<void>;
}

export interface VerifiedDownloadOptions {
  readonly url: string;
  readonly expectedSize: number;
  readonly expectedSha256: string;
  readonly target: DownloadTarget;
  readonly fetchImpl?: FetchLike;
  readonly signal?: AbortSignal;
  readonly onProgress?: (receivedBytes: number, totalBytes: number) => void;
  /**
   * Called when the server ignores `Range` and answers `200`. Must truncate
   * the target and return a fresh one at offset 0. Without it the attempt
   * fails with `model_download_failed` (`reason: 'range_ignored'`).
   */
  readonly restart?: () => Promise<DownloadTarget>;
}

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;

/** Downloads `url` into `target`, verifying size and SHA-256 incrementally. */
export async function downloadVerified(options: VerifiedDownloadOptions): Promise<void> {
  const {
    url,
    expectedSize,
    expectedSha256,
    target,
    fetchImpl = globalThis.fetch,
    signal,
    onProgress,
    restart,
  } = options;

  if (typeof fetchImpl !== 'function') {
    throw new AppError('internal', 'No fetch implementation available for model download');
  }
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
    throw new AppError('invalid_request', `Invalid expected size: ${expectedSize}`);
  }
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
    throw new AppError('invalid_request', 'Expected SHA-256 must be 64 lowercase hex characters');
  }

  throwIfAborted(signal);

  const hasher = new Sha256();
  let received: number;
  try {
    received = await hashExisting(target, hasher);
  } catch (error) {
    await safeClose(target);
    throw error;
  }
  if (received !== target.existingBytes) {
    throw new AppError('internal', 'Download target reported an inconsistent partial size', {
      details: { declared: target.existingBytes, read: received },
    });
  }
  if (received > expectedSize) {
    throw new AppError('model_download_failed', 'Partial download is larger than the model file', {
      details: { reason: 'size_mismatch', expectedSize, receivedBytes: received },
    });
  }

  const headers: Record<string, string> = {};
  if (received > 0) {
    headers['Range'] = `bytes=${received}-`;
  }

  onProgress?.(received, expectedSize);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'follow',
    });
  } catch (error) {
    await safeClose(target);
    throw mapNetworkError(error, signal);
  }

  if (received > 0 && response.status === 200) {
    await cancelBody(response);
    if (restart === undefined) {
      await safeClose(target);
      throw new AppError('model_download_failed', 'Server ignored the Range request', {
        details: { reason: 'range_ignored', offset: received },
      });
    }
    await target.discard();
    const fresh = await restart();
    return downloadVerified({ ...options, target: fresh, restart: undefined });
  }

  if (!response.ok) {
    await cancelBody(response);
    await safeClose(target);
    throw new AppError('network_error', `Model download failed with HTTP ${response.status}`, {
      details: { status: response.status, url },
    });
  }

  if (received > 0) {
    if (response.status !== 206) {
      await cancelBody(response);
      await safeClose(target);
      throw new AppError('network_error', `Expected a 206 response for a resumed download, got ${response.status}`, {
        details: { status: response.status, offset: received },
      });
    }
    const contentRange = response.headers.get('content-range');
    const parsed = contentRange === null ? null : CONTENT_RANGE.exec(contentRange);
    if (parsed === null) {
      await cancelBody(response);
      await safeClose(target);
      throw new AppError('network_error', 'Resumed download is missing a valid Content-Range', {
        details: { contentRange },
      });
    }
    const start = Number(parsed[1]);
    const total = parsed[3] === '*' ? expectedSize : Number(parsed[3]);
    if (start !== received || total !== expectedSize) {
      await cancelBody(response);
      await safeClose(target);
      throw new AppError('model_download_failed', 'Server returned an unexpected byte range', {
        details: {
          reason: 'size_mismatch',
          expectedSize,
          offset: received,
          contentRange,
        },
      });
    }
  }

  if (response.body === null) {
    await safeClose(target);
    throw new AppError('network_error', 'Model download response has no body');
  }

  const reader = response.body.getReader();
  try {
    for (;;) {
      throwIfAborted(signal);
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (error) {
        throw mapNetworkError(error, signal);
      }
      if (result.done) break;
      const chunk = result.value;
      if (chunk === undefined || chunk.byteLength === 0) continue;
      if (received + chunk.byteLength > expectedSize) {
        throw new AppError('model_download_failed', 'Model download exceeded the expected size', {
          details: {
            reason: 'size_mismatch',
            expectedSize,
            receivedBytes: received + chunk.byteLength,
          },
        });
      }
      try {
        await target.write(chunk);
      } catch (error) {
        throw mapStorageError(error);
      }
      hasher.update(chunk);
      received += chunk.byteLength;
      onProgress?.(received, expectedSize);
    }
  } catch (error) {
    if (isAppError(error) && error.code === 'storage_error') {
      await target.discard().catch(() => undefined);
    } else {
      await safeClose(target);
    }
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (received !== expectedSize) {
    await safeClose(target);
    throw new AppError('model_download_failed', 'Model download ended before the expected size', {
      details: { reason: 'size_mismatch', expectedSize, receivedBytes: received },
    });
  }

  const actualSha256 = hasher.hexDigest();
  if (actualSha256 !== expectedSha256) {
    await safeClose(target);
    throw new AppError('checksum_mismatch', 'Downloaded model does not match the catalog SHA-256', {
      details: { expectedSha256, actualSha256 },
    });
  }

  try {
    await target.close();
  } catch (error) {
    await target.discard().catch(() => undefined);
    throw mapStorageError(error);
  }
}

async function hashExisting(target: DownloadTarget, hasher: Sha256): Promise<number> {
  if (target.existingBytes === 0) return 0;
  let received = 0;
  try {
    for await (const chunk of target.readExisting()) {
      hasher.update(chunk);
      received += chunk.byteLength;
    }
  } catch (error) {
    throw mapStorageError(error);
  }
  return received;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new AppError('cancelled', 'Model download was cancelled');
  }
}

async function safeClose(target: DownloadTarget): Promise<void> {
  try {
    await target.close();
  } catch {
    // The caller is already handling a failure; a flush error must not mask it.
  }
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best effort; the connection is going away anyway.
  }
}

function mapStorageError(error: unknown): AppError {
  if (isAppError(error)) return error;
  const name = error instanceof Error ? error.name : '';
  if (name === 'QuotaExceededError') {
    return new AppError('storage_error', 'Not enough storage space for the model', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  return new AppError('storage_error', 'Could not write the model to storage', {
    cause: error instanceof Error ? error.message : String(error),
  });
}

function mapNetworkError(error: unknown, signal: AbortSignal | undefined): AppError {
  if (isAppError(error)) return error;
  if (signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')) {
    return new AppError('cancelled', 'Model download was cancelled');
  }
  return new AppError('network_error', 'Could not reach the model host', {
    cause: error instanceof Error ? error.message : String(error),
  });
}