import { describe, expect, it } from 'vitest';
import { AppError } from '@whatsapp-transcribe/core';
import { loadBundledCatalog } from './bundled-catalog.js';
import { requireFile, resolveDownloadUrl } from './download.js';
import type { FetchLike } from './download-stream.js';
import { Sha256, toHex } from './sha256.js';
import { createModelStore } from './store.js';
import { createMemoryFileSystem } from './test/memory-storage.js';

const RUN_REAL = process.env.MODELS_REAL_DOWNLOAD === '1';

interface Attempt {
  readonly url: string;
  readonly range: string | null;
  readonly status: number;
  readonly redirected: boolean;
  readonly finalUrl: string;
}

/**
 * Opt-in network test: proves the real Hugging Face URL, the CDN redirect, a
 * Range resume and the incremental checksum. It is skipped by default.
 */
describe.skipIf(!RUN_REAL)('real Hugging Face download', () => {
  it('resumes with Range, follows the CDN redirect and verifies SHA-256', async () => {
    const catalog = loadBundledCatalog();
    const model = catalog.models.find((candidate) => candidate.id === 'whisper-tiny');
    if (model === undefined) throw new Error('whisper-tiny missing from the bundled catalog');
    const quant = 'Q8_0';
    const file = requireFile(model, quant);

    const attempts: Attempt[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const response = await globalThis.fetch(input, init);
      const headers = new Headers(init?.headers);
      attempts.push({
        url: input,
        range: headers.get('range'),
        status: response.status,
        redirected: response.redirected,
        finalUrl: response.url,
      });
      return response;
    };

    const fileSystem = createMemoryFileSystem();
    const store = createModelStore({ catalog, fileSystem, fetchImpl });

    const first = new AbortController();
    let abortedAt = 0;
    let firstError: unknown;
    try {
      await store.download(model.id, {
        quant,
        signal: first.signal,
        onProgress: (progress) => {
          if (progress.receivedBytes >= 1_000_000 && !first.signal.aborted) {
            abortedAt = progress.receivedBytes;
            first.abort();
          }
        },
      });
    } catch (error) {
      firstError = error;
    }

    expect(firstError).toBeInstanceOf(AppError);
    expect((firstError as AppError).code).toBe('cancelled');

    expect(abortedAt).toBeGreaterThanOrEqual(1_000_000);
    expect(await store.isInstalled(model.id)).toBe(false);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.range).toBeNull();

    const installed = await store.download(model.id, { quant });
    expect(installed.bytes).toBe(file.size);
    expect(installed.descriptor.id).toBe(model.id);
    expect(installed.quant).toBe(quant);
    expect(await store.isInstalled(model.id)).toBe(true);

    expect(attempts).toHaveLength(2);
    const resumed = attempts[1];
    expect(resumed?.range).toMatch(/^bytes=\d+-$/);
    const offset = Number(resumed?.range?.match(/^bytes=(\d+)-$/)?.[1]);
    expect(offset).toBeGreaterThan(0);
    expect(offset).toBeLessThan(file.size);
    expect(resumed?.status).toBe(206);
    expect(resumed?.redirected).toBe(true);
    expect(resumed?.url).toBe(resolveDownloadUrl(model.repository, model.revision, file.filename));
    expect(resumed?.finalUrl).not.toBe(resumed?.url);

    const stored = await store.open(model.id);
    const hasher = new Sha256();
    let bytes = 0;
    const reader = stored.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hasher.update(value);
      bytes += value.byteLength;
    }
    expect(bytes).toBe(file.size);
    expect(toHex(hasher.digest())).toBe(file.sha256);
    expect(await store.storageUsage()).toMatchObject({ usedBytes: file.size });
  }, 240_000);
});