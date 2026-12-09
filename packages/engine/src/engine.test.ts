import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError, type EngineInitOptions, type ModelDescriptor } from '@whatsapp-transcribe/core';
import { createTranscriptionEngine } from './engine.js';
import { loadWasmBackend, type WasmBindings, type WasmModelInfo } from './wasm.js';

const GGUF = new TextEncoder().encode('GGUF\x03\x00\x00\x00');

const DESCRIPTOR: ModelDescriptor = {
  id: 'cohere-nano',
  name: 'Cohere Nano',
  family: 'cohere',
  role: 'asr',
  languages: ['pt', 'en'],
  capabilities: {
    streaming: false,
    translate: false,
    languageDetection: true,
    timestamps: true,
    diarize: false,
  },
  defaultQuant: 'Q4_K_M',
  sizeBytes: 1,
  license: null,
};

const INFO: WasmModelInfo = {
  arch: 'cohere_v2',
  variant: 'cohere-transcribe-2.0-nano',
  languageCount: 14,
  nativeSampleRate: 16_000,
  maxAudioMs: 0,
};

interface FakeOptions {
  readonly maxAudioMs?: number;
  readonly loadError?: Error;
  readonly transcribeError?: Error;
}

function fakeBindings(options: FakeOptions = {}) {
  const model = { ptr: 1 };
  const session = { ptr: 2, threads: 1 };
  const transcribe = vi.fn((_session, pcm: Float32Array, opts: { language?: string }) => {
    if (options.transcribeError) throw options.transcribeError;
    return {
      text: opts.language === 'pt' ? 'olá mundo' : 'hello world',
      rawText: 'olá mundo',
      detectedLanguage: 'pt',
      returnedTimestamps: 1,
      segments: [
        { t0Ms: 0, t1Ms: Math.min(1000, (pcm.length / 16_000) * 1000), text: 'olá', speakerId: 0 },
      ],
      timings: { loadMs: 1, melMs: 2, encodeMs: 30, decodeMs: 4 },
    };
  });
  const bindings: WasmBindings = {
    module: { HEAPU8: new Uint8Array(4096) },
    loadModelFromBlob: vi.fn(async (blob, { onProgress } = {}) => {
      if (options.loadError) throw options.loadError;
      onProgress?.(blob.size / 2, blob.size);
      onProgress?.(blob.size, blob.size);
      return model;
    }),
    loadModelFromArrayBuffer: vi.fn(() => {
      if (options.loadError) throw options.loadError;
      return model;
    }),
    modelInfo: vi.fn(() => ({ ...INFO, maxAudioMs: options.maxAudioMs ?? 0 })),
    createSession: vi.fn(() => session),
    transcribe,
    freeSession: vi.fn(),
    freeModel: vi.fn(),
    dispose: vi.fn(),
  };
  return { bindings, model, session, transcribe };
}

function engineWith(
  fake: ReturnType<typeof fakeBindings>,
  init: EngineInitOptions = {},
  overrides: Partial<Parameters<typeof createTranscriptionEngine>[0]> = {},
) {
  const backendLoader = vi.fn(async () => ({
    bindings: fake.bindings,
    threads: 1,
    threaded: false,
    dispose: vi.fn(),
  }));
  const engine = createTranscriptionEngine({ assetBaseUrl: 'file:///engine/', ...init, backendLoader, ...overrides });
  return { engine, backendLoader };
}

function audio(seconds: number): Float32Array {
  return new Float32Array(Math.round(seconds * 16_000));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createTranscriptionEngine', () => {
  it('probes the environment and loads the wasm backend once', async () => {
    const fake = fakeBindings();
    const { engine, backendLoader } = engineWith(fake);

    const status = await engine.init({ maxThreads: 4 });

    expect(status.backend).toBe('wasm');
    expect(status.simd).toBe(true);
    // Node has SharedArrayBuffer but is not cross-origin isolated.
    expect(status.threads).toBe(1);
    expect(status.memoryBytes).toBe(4096);
    expect(backendLoader).toHaveBeenCalledTimes(1);

    await engine.init({ maxThreads: 2 });
    expect(backendLoader).toHaveBeenCalledTimes(1);
    await engine.dispose();
  });

  it('loads a model from a File and reports progress', async () => {
    const fake = fakeBindings();
    const { engine } = engineWith(fake);
    await engine.init();
    const progress: number[] = [];

    const status = await engine.loadModel({
      descriptor: DESCRIPTOR,
      data: { kind: 'file', file: new File([GGUF], 'model.gguf') },
      onProgress: ({ fraction }) => progress.push(fraction),
    });

    expect(status.state).toBe('ready');
    expect(status.modelId).toBe('cohere-nano');
    expect(fake.bindings.loadModelFromBlob).toHaveBeenCalledTimes(1);
    expect(progress).toEqual([0.5, 1]);
    await engine.dispose();
  });

  it('rejects a non-GGUF payload with a Portuguese model error', async () => {
    const fake = fakeBindings();
    const { engine } = engineWith(fake);
    await engine.init();

    await expect(
      engine.loadModel({
        descriptor: DESCRIPTOR,
        data: { kind: 'bytes', bytes: new TextEncoder().encode('NOPE').buffer, filename: 'x.bin' },
      }),
    ).rejects.toMatchObject({ code: 'model_load_failed' });
    expect(engine.status().state).toBe('error');
    expect(engine.status().error?.message).toMatch(/GGUF/);
    await engine.dispose();
  });

  it('rejects non-ASR models and empty audio before touching wasm', async () => {
    const fake = fakeBindings();
    const { engine } = engineWith(fake);
    await engine.init();

    await expect(
      engine.loadModel({
        descriptor: { ...DESCRIPTOR, role: 'vad' },
        data: { kind: 'bytes', bytes: GGUF.buffer, filename: 'x.gguf' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });

    await engine.loadModel({
      descriptor: DESCRIPTOR,
      data: { kind: 'bytes', bytes: GGUF.buffer, filename: 'x.gguf' },
    });
    await expect(
      engine.transcribe({ jobId: 'j1', audio: new Float32Array(0), sampleRate: 16_000, language: 'pt' }),
    ).rejects.toMatchObject({ code: 'unsupported_audio' });
    await expect(
      engine.transcribe({ jobId: 'j2', audio: audio(1), sampleRate: 44_100, language: 'pt' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fake.transcribe).not.toHaveBeenCalled();
    await engine.dispose();
  });

  it('maps wasm results to the contract, passing the language through', async () => {
    const fake = fakeBindings();
    const { engine } = engineWith(fake);
    await engine.init();
    await engine.loadModel({ descriptor: DESCRIPTOR, data: { kind: 'bytes', bytes: GGUF.buffer, filename: 'x.gguf' } });

    const result = await engine.transcribe({
      jobId: 'j1',
      audio: audio(2),
      sampleRate: 16_000,
      language: 'pt',
    });

    expect(fake.transcribe).toHaveBeenCalledWith(fake.session, expect.any(Float32Array), { language: 'pt' });
    expect(result).toMatchObject({
      text: 'olá mundo',
      language: 'pt',
      durationMs: 2000,
      inferenceMs: 36,
      modelId: 'cohere-nano',
    });
    expect(result.segments).toEqual([{ text: 'olá', startMs: 0, endMs: 1000 }]);

    await engine.transcribe({ jobId: 'j2', audio: audio(1), sampleRate: 16_000, language: 'auto' });
    expect(fake.transcribe).toHaveBeenLastCalledWith(fake.session, expect.any(Float32Array), { language: '' });
    await engine.dispose();
  });

  it('splits audio for models with a finite window and offsets timestamps', async () => {
    const fake = fakeBindings({ maxAudioMs: 1000 });
    const { engine } = engineWith(fake);
    await engine.init();
    await engine.loadModel({ descriptor: DESCRIPTOR, data: { kind: 'bytes', bytes: GGUF.buffer, filename: 'x.gguf' } });

    const result = await engine.transcribe({
      jobId: 'j1',
      audio: audio(2.5),
      sampleRate: 16_000,
      language: 'pt',
    });

    const windows = fake.transcribe.mock.calls.map((call) => (call[1] as Float32Array).length);
    expect(windows).toEqual([16_000, 16_000, 8_000]);
    expect(result.segments.map((s) => s.startMs)).toEqual([0, 1000, 2000]);
    await engine.dispose();
  });

  it('cancels a queued job without calling wasm', async () => {
    const fake = fakeBindings();
    const { engine } = engineWith(fake);
    await engine.init();
    await engine.loadModel({ descriptor: DESCRIPTOR, data: { kind: 'bytes', bytes: GGUF.buffer, filename: 'x.gguf' } });

    engine.cancel?.('queued');
    await expect(
      engine.transcribe({ jobId: 'queued', audio: audio(1), sampleRate: 16_000, language: 'pt' }),
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(fake.transcribe).not.toHaveBeenCalled();
    await engine.dispose();
  });

  it('reports out-of-memory in Portuguese', async () => {
    const fake = fakeBindings({ loadError: new Error('out of wasm memory allocating 8388608 bytes') });
    const { engine } = engineWith(fake);
    await engine.init();

    await expect(
      engine.loadModel({ descriptor: DESCRIPTOR, data: { kind: 'bytes', bytes: GGUF.buffer, filename: 'x.gguf' } }),
    ).rejects.toMatchObject({ code: 'model_load_failed' });
    expect(engine.status().error?.message).toMatch(/Memória insuficiente/);
    await engine.dispose();
  });

  it('releases the model after the idle period but keeps the wasm module', async () => {
    vi.useFakeTimers();
    const fake = fakeBindings();
    const { engine } = engineWith(fake, { idleUnloadMs: 1000 });
    await engine.init();
    await engine.loadModel({ descriptor: DESCRIPTOR, data: { kind: 'bytes', bytes: GGUF.buffer, filename: 'x.gguf' } });
    expect(engine.status().state).toBe('ready');

    await vi.advanceTimersByTimeAsync(1_000);

    expect(fake.bindings.freeSession).toHaveBeenCalledTimes(1);
    expect(fake.bindings.freeModel).toHaveBeenCalledTimes(1);
    expect(engine.status()).toMatchObject({ state: 'uninitialized', modelId: null, backend: 'wasm' });
    await engine.dispose();
  });

  it('does not reuse a disposed engine', async () => {
    const fake = fakeBindings();
    const { engine } = engineWith(fake);
    await engine.init();
    await engine.dispose();
    await engine.dispose();
    await expect(engine.init()).rejects.toBeInstanceOf(AppError);
  });
});

describe('loadWasmBackend', () => {
  it('explains how to stage missing artifacts', async () => {
    await expect(
      loadWasmBackend({ assetBaseUrl: 'file:///nonexistent-engine-assets/', threads: 1 }),
    ).rejects.toMatchObject({
      code: 'engine_not_ready',
      message: expect.stringContaining('stage-wasm.mjs'),
    });
  });
});