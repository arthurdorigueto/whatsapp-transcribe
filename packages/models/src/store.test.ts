import { describe, expect, it } from 'vitest';
import type { Catalog } from './catalog/schema.js';
import { createMemoryFileSystem, quotaError } from './test/memory-storage.js';
import { makeTestCatalog, TEST_REVISION, type TestCatalog } from './test/fixtures.js';
import { createModelStore } from './store.js';
import { sha256Hex } from './sha256.js';
import type { FetchLike } from './download-stream.js';

function responseOf(bytes: Uint8Array): Response {
  return new Response(Uint8Array.from(bytes));
}

function byteServer(
  bytes: Uint8Array,
  ranges: string[] = [],
): FetchLike {
  return async (_url, init) => {
    const headers = new Headers(init?.headers);
    const range = headers.get('range');
    if (range !== null) ranges.push(range);
    const start = range === null ? 0 : Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? 0);
    const body = bytes.slice(start);
    return new Response(Uint8Array.from(body), {
      status: start > 0 ? 206 : 200,
      headers:
        start > 0
          ? { 'content-range': `bytes ${start}-${bytes.byteLength - 1}/${bytes.byteLength}` }
          : {},
    });
  };
}

function makeStore(
  fixture: TestCatalog,
  fs: ReturnType<typeof createMemoryFileSystem>,
  fetchImpl: FetchLike,
  extra: { engineVersion?: string; now?: Date } = {},
) {
  return createModelStore({
    catalog: fixture.catalog,
    fileSystem: fs,
    fetchImpl,
    catalogUrl: 'https://cdn.jsdelivr.net/npm/@handy-computer/models@latest/catalog.json',
    engineVersion: extra.engineVersion ?? '0.6.0',
    now: () => extra.now ?? new Date('2026-12-09T12:00:00Z'),
  });
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('HandyModelStore catalog', () => {
  it('lists only runnable ASR models and reports engine availability', async () => {
    const fixture = makeTestCatalog();
    const store = makeStore(fixture, createMemoryFileSystem(), byteServer(fixture.bytes));

    const available = await store.listAvailable();
    expect(available.map((descriptor) => descriptor.id)).toEqual(['tiny-test']);

    const entries = await store.listCatalogEntries();
    expect(entries.map((entry) => entry.model.id)).toEqual(['tiny-test', 'future-test']);
    expect(entries[0]?.quants).toEqual(['Q8_0', 'F16']);
    expect(entries[0]?.availability).toEqual({ available: true, reason: null, minEngine: null });
    expect(entries[1]?.availability).toEqual({
      available: false,
      reason: 'unsupported_engine',
      minEngine: '9.9.9',
    });
  });

  it('honours a newer bundled engine version', async () => {
    const fixture = makeTestCatalog();
    const store = makeStore(fixture, createMemoryFileSystem(), byteServer(fixture.bytes), {
      engineVersion: '10.0.0',
    });
    const entries = await store.listCatalogEntries();
    expect(entries[1]?.availability.available).toBe(true);
  });

  it('refuses to download a model that needs a newer engine', async () => {
    const fixture = makeTestCatalog();
    const store = makeStore(fixture, createMemoryFileSystem(), byteServer(fixture.bytes));
    await expect(store.download('future-test')).rejects.toMatchObject({
      code: 'model_download_failed',
      details: { reason: 'unsupported_engine', minEngine: '9.9.9' },
    });
  });

  it('rejects unknown ids', async () => {
    const fixture = makeTestCatalog();
    const store = makeStore(fixture, createMemoryFileSystem(), byteServer(fixture.bytes));
    await expect(store.download('../etc/passwd')).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(store.isInstalled('../etc/passwd')).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(store.open('nope')).rejects.toMatchObject({ code: 'model_not_installed' });
  });
});

describe('HandyModelStore download', () => {
  it('downloads, verifies and opens a model', async () => {
    const fixture = makeTestCatalog();
    const fs = createMemoryFileSystem();
    const store = makeStore(fixture, fs, byteServer(fixture.bytes));
    const progress: Array<{ receivedBytes: number; totalBytes: number }> = [];

    const info = await store.download('tiny-test', {
      onProgress: (event) => progress.push(event),
    });

    expect(info.descriptor.id).toBe('tiny-test');
    expect(info.quant).toBe('Q8_0');
    expect(info.bytes).toBe(fixture.bytes.byteLength);
    expect(info.installedAt).toBe('2026-12-09T12:00:00.000Z');
    expect(progress.at(-1)).toEqual({
      modelId: 'tiny-test',
      receivedBytes: fixture.bytes.byteLength,
      totalBytes: fixture.bytes.byteLength,
    });

    expect(await store.isInstalled('tiny-test')).toBe(true);
    const file = await store.open('tiny-test');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(fixture.bytes);

    const installed = await store.listInstalled();
    expect(installed).toHaveLength(1);
    expect(installed[0]?.descriptor.name).toBe('Tiny Test');

    expect(await store.storageUsage()).toEqual({
      usedBytes: fixture.bytes.byteLength,
      quotaBytes: null,
    });
  });

  it('downloads a non-default quantization and replaces the installed one', async () => {
    const fixture = makeTestCatalog();
    const fs = createMemoryFileSystem();
    const urls: string[] = [];
    const store = makeStore(fixture, fs, async (url, init) => {
      urls.push(url);
      const body = url.endsWith('/tiny-f16.gguf') ? fixture.altBytes : fixture.bytes;
      return byteServer(body)(url, init);
    });

    const alt = await store.download('tiny-test', { quant: 'F16' });
    expect(alt.quant).toBe('F16');
    expect(alt.bytes).toBe(fixture.altBytes.byteLength);
    expect(new Uint8Array(await (await store.open('tiny-test')).arrayBuffer())).toEqual(fixture.altBytes);

    const normal = await store.download('tiny-test');
    expect(normal.quant).toBe('Q8_0');
    expect(urls.at(-1)).toContain('/tiny.gguf');
    expect(new Uint8Array(await (await store.open('tiny-test')).arrayBuffer())).toEqual(fixture.bytes);
  });

  it('resumes a partial file after a network failure', async () => {
    const fixture = makeTestCatalog();
    const fs = createMemoryFileSystem();
    const ranges: string[] = [];
    let attempt = 0;
    const store = makeStore(fixture, fs, async (_url, init) => {
      attempt += 1;
      const headers = new Headers(init?.headers);
      const range = headers.get('range');
      if (range !== null) ranges.push(range);
      if (attempt === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Uint8Array.from(fixture.bytes.slice(0, 1_024)));
          },
          pull(controller) {
            controller.error(new Error('connection reset'));
          },
        });
        return new Response(stream as unknown as BodyInit);
      }
      const start = Number(/^bytes=(\d+)-$/.exec(range ?? '')?.[1] ?? 0);
      return new Response(Uint8Array.from(fixture.bytes.slice(start)), {
        status: 206,
        headers: {
          'content-range': `bytes ${start}-${fixture.bytes.byteLength - 1}/${fixture.bytes.byteLength}`,
        },
      });
    });

    await expect(store.download('tiny-test')).rejects.toMatchObject({ code: 'network_error' });
    expect(await store.isInstalled('tiny-test')).toBe(false);
    expect(fs.snapshot().get('tiny-test/data')?.byteLength).toBe(1_024);

    const info = await store.download('tiny-test');
    expect(info.bytes).toBe(fixture.bytes.byteLength);
    expect(ranges).toContain('bytes=1024-');
    expect(new Uint8Array(await (await store.open('tiny-test')).arrayBuffer())).toEqual(fixture.bytes);
  });

  it('does not fetch after an abort and can resume later', async () => {
    const fixture = makeTestCatalog();
    const fs = createMemoryFileSystem();
    const controller = new AbortController();
    controller.abort();
    let called = false;
    const store = makeStore(fixture, fs, async () => {
      called = true;
      return responseOf(fixture.bytes);
    });

    await expect(
      store.download('tiny-test', { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(called).toBe(false);
    expect(await store.isInstalled('tiny-test')).toBe(false);

    const info = await store.download('tiny-test');
    expect(info.bytes).toBe(fixture.bytes.byteLength);
  });

  it('deletes a checksum mismatch instead of promoting it', async () => {
    const fixture = makeTestCatalog();
    const fs = createMemoryFileSystem();
    const wrong = Uint8Array.from(fixture.bytes);
    wrong[0] = (wrong[0] ?? 0) ^ 0xff;
    const store = makeStore(fixture, fs, async () => responseOf(wrong));

    await expect(store.download('tiny-test')).rejects.toMatchObject({ code: 'checksum_mismatch' });
    expect(await store.isInstalled('tiny-test')).toBe(false);
    expect(fs.snapshot().has('tiny-test/data')).toBe(false);
    expect(fs.snapshot().has('tiny-test/download.json')).toBe(false);
    expect(fs.snapshot().has('tiny-test/installed.json')).toBe(false);
  });

  it('rejects before the network when the quota is too small', async () => {
    const fixture = makeTestCatalog();
    const fs = createMemoryFileSystem({ estimate: { usageBytes: 1_000, quotaBytes: 2_000 } });
    let called = false;
    const store = makeStore(fixture, fs, async () => {
      called = true;
      return responseOf(fixture.bytes);
    });

    await expect(store.download('tiny-test')).rejects.toMatchObject({
      code: 'storage_error',
      details: { reason: 'quota_exceeded' },
    });
    expect(called).toBe(false);
  });

  it('maps a quota error during the write to storage_error and cleans up', async () => {
    const fixture = makeTestCatalog();
    const fs = createMemoryFileSystem({
      writeError: (key) => (key.endsWith('/data') ? quotaError() : null),
    });
    const store = makeStore(fixture, fs, byteServer(fixture.bytes));

    await expect(store.download('tiny-test')).rejects.toMatchObject({ code: 'storage_error' });
    expect(fs.snapshot().has('tiny-test/data')).toBe(false);
    expect(fs.snapshot().has('tiny-test/download.json')).toBe(false);
  });

  it('rejects a concurrent download of the same model', async () => {
    const fixture = makeTestCatalog();
    const started = deferred();
    const gate = deferred();
    const store = makeStore(fixture, createMemoryFileSystem(), async () => {
      started.resolve();
      await gate.promise;
      return responseOf(fixture.bytes);
    });

    const first = store.download('tiny-test');
    await started.promise;
    await expect(store.download('tiny-test')).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'download_in_progress' },
    });
    gate.resolve();
    await expect(first).resolves.toMatchObject({ quant: 'Q8_0' });
  });

  it('removes installed files and tolerates removing twice', async () => {
    const fixture = makeTestCatalog();
    const fs = createMemoryFileSystem();
    const store = makeStore(fixture, fs, byteServer(fixture.bytes));
    await store.download('tiny-test');
    await store.remove('tiny-test');
    expect(await store.isInstalled('tiny-test')).toBe(false);
    await expect(store.remove('tiny-test')).resolves.toBeUndefined();
    await expect(store.open('tiny-test')).rejects.toMatchObject({ code: 'model_not_installed' });
  });

  it('ignores corrupt installed metadata', async () => {
    const fixture = makeTestCatalog();
    const fs = createMemoryFileSystem();
    const store = makeStore(fixture, fs, byteServer(fixture.bytes));
    await store.download('tiny-test');
    await fs.writeText('tiny-test/installed.json', '{not json');
    expect(await store.isInstalled('tiny-test')).toBe(false);
    expect(await store.listInstalled()).toHaveLength(0);
  });
});

describe('HandyModelStore.refreshCatalog', () => {
  it('persists a newer catalog and survives a reload', async () => {
    const fixture = makeTestCatalog();
    const fs = createMemoryFileSystem();
    const changed: Catalog = {
      ...fixture.catalog,
      models: fixture.catalog.models.map((model) =>
        model.id === 'tiny-test' ? { ...model, name: 'Renamed Tiny' } : model,
      ),
    };
    let calls = 0;
    const store = makeStore(fixture, fs, async () => {
      calls += 1;
      return responseOf(new TextEncoder().encode(JSON.stringify(changed)));
    });

    const result = await store.refreshCatalog();
    expect(calls).toBe(1);
    expect(result).toMatchObject({ updated: true, models: 2 });
    expect(result.updatedAt).toBe('2026-12-09T12:00:00.000Z');
    expect((await store.listAvailable())[0]?.name).toBe('Renamed Tiny');
    expect(fs.snapshot().has('catalog-cache.json')).toBe(true);

    const reloaded = makeStore(fixture, fs, async () => {
      throw new Error('must not fetch on reload');
    });
    expect((await reloaded.listAvailable())[0]?.name).toBe('Renamed Tiny');
  });

  it('keeps the current list on network errors and unknown schemas', async () => {
    const fixture = makeTestCatalog();
    const fs = createMemoryFileSystem();
    let handler: FetchLike = async () => {
      throw new TypeError('offline');
    };
    const store = makeStore(fixture, fs, (url, init) => handler(url, init));

    await expect(store.refreshCatalog()).resolves.toMatchObject({ updated: false, models: 2 });
    expect((await store.listAvailable())[0]?.name).toBe('Tiny Test');

    handler = async () =>
      responseOf(
        new TextEncoder().encode(JSON.stringify({ ...fixture.catalog, schema: 3 })),
      );
    await expect(store.refreshCatalog()).resolves.toMatchObject({ updated: false, models: 2 });
    expect((await store.listAvailable())[0]?.name).toBe('Tiny Test');
  });

  it('reports updated=false when the fetched catalog is identical', async () => {
    const fixture = makeTestCatalog();
    const store = makeStore(fixture, createMemoryFileSystem(), async () =>
      responseOf(new TextEncoder().encode(JSON.stringify(fixture.catalog))),
    );
    await expect(store.refreshCatalog()).resolves.toMatchObject({ updated: false, models: 2 });
  });

  it('falls back to the bundled catalog when the cache is corrupt', async () => {
    const fixture = makeTestCatalog();
    const fs = createMemoryFileSystem();
    await fs.writeText('catalog-cache.json', 'not json');
    const store = makeStore(fixture, fs, byteServer(fixture.bytes));
    expect((await store.listAvailable())[0]?.name).toBe('Tiny Test');
  });
});

describe('HandyModelStore URL construction', () => {
  it('uses the pinned Hugging Face resolve URL and the expected digest', async () => {
    const fixture = makeTestCatalog();
    const seen: string[] = [];
    const store = makeStore(fixture, createMemoryFileSystem(), async (url) => {
      seen.push(url);
      return responseOf(fixture.bytes);
    });
    await store.download('tiny-test');
    expect(seen).toEqual([
      `https://huggingface.co/acme/tiny-gguf/resolve/${TEST_REVISION}/tiny.gguf`,
    ]);
    expect(sha256Hex(fixture.bytes)).toMatch(/^[0-9a-f]{64}$/);
  });
});