import { describe, expect, it, vi } from 'vitest';
import {
  AppError,
  createLoopbackChannels,
  RpcPeer,
  type EngineWorkerEvents,
  type EngineWorkerMethods,
  type EngineStatus,
  type TranscriptionEngine,
  type TranscriptionResult,
} from '@whatsapp-transcribe/core';
import { serveEngineWorker } from './server.js';

const READY: EngineStatus = {
  state: 'ready',
  backend: 'wasm',
  threads: 1,
  simd: true,
  modelId: 'whisper-tiny',
};

function fakeEngine(): TranscriptionEngine & { transcribeCalls: Float32Array[] } {
  const transcribeCalls: Float32Array[] = [];
  let status: EngineStatus = { ...READY, state: 'uninitialized', modelId: null };
  return {
    transcribeCalls,
    init: vi.fn(async () => {
      status = READY;
      return status;
    }),
    loadModel: vi.fn(async (request) => {
      request.onProgress?.({ fraction: 0.5 });
      request.onProgress?.({ fraction: 1 });
      status = READY;
      return status;
    }),
    unloadModel: vi.fn(async () => {
      status = { ...status, state: 'uninitialized', modelId: null };
    }),
    transcribe: vi.fn(async (request) => {
      transcribeCalls.push(request.audio);
      const result: TranscriptionResult = {
        text: 'olá',
        segments: [{ text: 'olá', startMs: 0, endMs: 500 }],
        language: 'pt',
        durationMs: 500,
        inferenceMs: 12,
        modelId: 'whisper-tiny',
      };
      return result;
    }),
    dispose: vi.fn(async () => {}),
    status: () => status,
  };
}

describe('serveEngineWorker', () => {
  it('answers engine methods and forwards progress events', async () => {
    const [workerChannel, hostChannel] = createLoopbackChannels();
    const engine = fakeEngine();
    const server = serveEngineWorker(engine, workerChannel);
    const host = new RpcPeer<EngineWorkerMethods, EngineWorkerEvents>(hostChannel);

    const fractions: number[] = [];
    host.on('engine.load-progress', (event) => fractions.push(event.fraction));

    const initialized = await host.request('engine.init', { maxThreads: 2 });
    expect(initialized.state).toBe('ready');

    const loaded = await host.request('engine.load', {
      descriptor: {
        id: 'whisper-tiny',
        name: 'Whisper Tiny',
        family: 'whisper',
        role: 'asr',
        languages: ['en'],
        capabilities: {
          streaming: false,
          translate: false,
          languageDetection: true,
          timestamps: true,
          diarize: false,
        },
        defaultQuant: 'Q8_0',
        sizeBytes: 10,
        license: 'mit',
      },
      data: { kind: 'bytes', bytes: new ArrayBuffer(4), filename: 'model.gguf' },
    });
    expect(loaded.modelId).toBe('whisper-tiny');

    const audio = new Float32Array([0.1, 0.2]);
    const result = await host.request('engine.transcribe', {
      jobId: 'job-1',
      audio,
      sampleRate: 16_000,
      language: 'auto',
    });
    expect(result.text).toBe('olá');
    expect(engine.transcribeCalls[0]).toBe(audio);

    await host.request('engine.unload', {});
    const status = await host.request('engine.status', {});
    expect(status.state).toBe('uninitialized');

    // Progress events are emitted after the load response may already be sent;
    // they are separate messages, so flush the microtask queue.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fractions).toEqual([0.5, 1]);

    server.dispose();
    host.dispose();
  });

  it('rejects non-Float32 audio and unknown methods', async () => {
    const [workerChannel, hostChannel] = createLoopbackChannels();
    const server = serveEngineWorker(fakeEngine(), workerChannel);
    const host = new RpcPeer<EngineWorkerMethods, EngineWorkerEvents>(hostChannel);

    await expect(
      host.request('engine.transcribe', {
        jobId: 'j',
        audio: 'not audio' as unknown as Float32Array,
        sampleRate: 16_000,
        language: 'auto',
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });

    await expect(
      (host as unknown as RpcPeer<EngineWorkerMethods>).request('engine.nope' as never, {} as never),
    ).rejects.toMatchObject({ code: 'unhandled_method' });

    server.dispose();
    host.dispose();
  });

  it('surfaces engine failures as serialized AppErrors', async () => {
    const [workerChannel, hostChannel] = createLoopbackChannels();
    const engine = fakeEngine();
    vi.mocked(engine.transcribe).mockRejectedValueOnce(new AppError('engine_not_ready', 'no model'));
    const server = serveEngineWorker(engine, workerChannel);
    const host = new RpcPeer<EngineWorkerMethods, EngineWorkerEvents>(hostChannel);

    await expect(
      host.request('engine.transcribe', {
        jobId: 'j',
        audio: new Float32Array(4),
        sampleRate: 16_000,
        language: 'auto',
      }),
    ).rejects.toMatchObject({ code: 'engine_not_ready', message: 'no model' });

    server.dispose();
    host.dispose();
  });
});