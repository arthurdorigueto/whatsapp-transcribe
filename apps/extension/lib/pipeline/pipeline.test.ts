import { describe, expect, it } from 'vitest';
import {
  AppError,
  RpcPeer,
  createLoopbackChannels,
  type EngineWorkerEvents,
  type EngineWorkerMethods,
  type RuntimePortLike,
  type TranscribeProgress,
  type TranscriptionEngine,
  type UiEvents,
  type UiMethods,
} from '@whatsapp-transcribe/core';
import { serveEngineWorker } from '@whatsapp-transcribe/engine';
import { PipelineService } from './background-service';
import { createFakeEngine, createFakeModelStore } from './fake-engine';
import type { EngineClient } from './inference-host';
import { serveInferenceHost } from './inference-host';
import { createLocalInferenceLink, type InferenceLink } from './inference-link';
import { PageClient } from './page-client';
import { createRpcPeerFromPort } from './peer';
import { createMemoryKeyValueStore, createSettingsStore, createTranscriptStore } from './storage';

/**
 * Two `runtime.Port` stand-ins wired to each other.
 * `queueMicrotask` mirrors the async delivery of a real port.
 */
function createPortPair(): [RuntimePortLike, RuntimePortLike] {
  const listeners: Record<'left' | 'right', Set<(message: unknown) => void>> = {
    left: new Set(),
    right: new Set(),
  };
  const make = (self: 'left' | 'right', other: 'left' | 'right'): RuntimePortLike => ({
    postMessage: (message: unknown) => {
      queueMicrotask(() => {
        for (const listener of [...listeners[other]]) listener(message);
      });
    },
    onMessage: {
      addListener: (listener) => listeners[self].add(listener),
      removeListener: (listener) => listeners[self].delete(listener),
    },
  });
  return [make('left', 'right'), make('right', 'left')];
}

function createEngineClient(engine = createFakeEngine()): EngineClient {
  const [hostChannel, workerChannel] = createLoopbackChannels();
  serveEngineWorker(engine, workerChannel);
  const peer = new RpcPeer<EngineWorkerMethods, EngineWorkerEvents>(hostChannel, {
    idPrefix: 'engine-test',
    timeoutMs: 0,
  });
  return {
    request: (method, params, options) =>
      peer.request(method, params, options === undefined ? {} : options),
    on: (event, listener) => peer.on(event, listener),
    terminate: () => peer.dispose(),
  };
}

type PipelineServiceExporter = ConstructorParameters<typeof PipelineService>[0]['createExporter'];

interface Harness {
  readonly service: PipelineService;
  readonly client: PageClient;
  readonly transcripts: ReturnType<typeof createTranscriptStore>;
  readonly link: InferenceLink;
  readonly settings: ReturnType<typeof createSettingsStore>;
}

function createHarness(engine?: TranscriptionEngine, createExporter?: () => never | { format: 'txt'; extension: string; mimeType: string; serialize: () => string }): Harness {
  const link = createLocalInferenceLink(
    (channel) => {
      serveInferenceHost(channel, {
        store: createFakeModelStore(),
        decode: async () => ({
          samples: new Float32Array(16_000).fill(0.05),
          sampleRate: 16_000,
          durationMs: 1_000,
        }),
        createEngine: () => createEngineClient(engine),
        idPrefix: 'fake-host',
      });
    },
    { idPrefix: 'test-link' },
  );

  const kv = createMemoryKeyValueStore();
  const settings = createSettingsStore(kv);
  const transcripts = createTranscriptStore(kv);
  const service = new PipelineService({
    link,
    settings,
    transcripts,
    version: 'test',
    createExporter:
      (createExporter as PipelineServiceExporter | undefined) ??
      (() => {
        throw new AppError('not_implemented', 'exporters are another agent\'s surface');
      }),
  });

  const [pagePort, backgroundPort] = createPortPair();
  service.attachPage(backgroundPort);
  const client = new PageClient(pagePort);
  return { service, client, transcripts, link, settings };
}

const MESSAGE = {
  chatId: 'chat-1',
  messageId: 'msg-1',
  chatTitle: 'Chat',
  senderName: 'Ana',
  sentAt: '2026-01-01T10:00:00.000Z',
  durationMs: 1_000,
  outgoing: false,
} as const;

const AUDIO = new Blob([new Uint8Array(2_048)], { type: 'audio/ogg' });

describe('pipeline end to end (fake engine, real RPC hops)', () => {
  it('transcribes a voice note, reports progress and persists the record', async () => {
    const harness = createHarness();
    await harness.client.ping();

    const stages: string[] = [];
    const record = await harness.client.transcribe({
      audio: AUDIO,
      message: MESSAGE,
      onProgress: (progress: TranscribeProgress) => stages.push(progress.stage),
    });

    expect(record.text).toContain('transcrito pelo motor de teste');
    expect(record.language).toBe('pt');
    expect(record.modelId).toBe('fake-tiny');
    expect(record.chatId).toBe(MESSAGE.chatId);
    expect(record.durationMs).toBe(1_000);
    expect(stages).toContain('decoding');
    expect(stages).toContain('loading-model');
    expect(stages).toContain('transcribing');

    const stored = await harness.transcripts.list('chat-1');
    expect(stored).toHaveLength(1);
    expect(stored[0]?.text).toBe(record.text);
    harness.client.dispose();
    harness.link.dispose();
  });

  it('reloads the model when the engine released it on its own after being idle', async () => {
    const engine = createFakeEngine();
    const harness = createHarness(engine);
    await harness.client.ping();
    await harness.client.transcribe({ audio: AUDIO, message: MESSAGE });
    expect(engine.status().modelId).toBe('fake-tiny');

    // What the real engine's idle timer does: no event reaches the host.
    await engine.unloadModel();
    expect(engine.status().modelId).toBeNull();

    const record = await harness.client.transcribe({
      audio: AUDIO,
      message: { ...MESSAGE, messageId: 'msg-2' },
    });
    expect(record.text).toContain('transcrito pelo motor de teste');
    expect(engine.status().modelId).toBe('fake-tiny');
    expect((await harness.client.engineStatus()).modelId).toBe('fake-tiny');
  });

  it('reports a cancelled job through the page protocol', async () => {
    const harness = createHarness();
    await harness.client.ping();
    const failures: string[] = [];
    harness.client.on('transcribe.failed', ({ error }) => failures.push(error.code));

    harness.client.cancel('job-that-does-not-exist');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(failures).toEqual([]);

    const dump = await harness.service.startDump({ chatId: 'chat-1' });
    expect(dump.state).toBe('running');
    expect(harness.service.dumpStatus(dump.dumpId)?.state).toBe('running');
    harness.service.cancelDump(dump.dumpId);
    expect(harness.service.dumpStatus(dump.dumpId)?.state).toBe('cancelled');
    harness.client.dispose();
    harness.link.dispose();
  });

  it('drives a dump: request to the tab, progress, terminal report', async () => {
    const harness = createHarness();
    await harness.client.ping();

    const requests: string[] = [];
    harness.client.on('dump.request', (request) => requests.push(request.dumpId));

    const started = await harness.service.startDump({ chatId: 'chat-1' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(requests).toEqual([started.dumpId]);

    await harness.client.reportDumpProgress({
      dumpId: started.dumpId,
      voiceMessagesFound: 3,
      processed: 1,
      transcribed: 1,
      failed: 0,
    });
    expect(harness.service.dumpStatus(started.dumpId)?.transcribed).toBe(1);

    const finished = await harness.client.reportDumpFinished({
      dumpId: started.dumpId,
      voiceMessagesFound: 3,
      processed: 3,
      transcribed: 2,
      failed: 1,
      cancelled: false,
    });
    expect(finished.exportQueued).toBe(false);
    const status = harness.service.dumpStatus(started.dumpId);
    expect(status?.state).toBe('completed');
    expect(status?.transcribed).toBe(2);
    expect(status?.failed).toBe(1);
    harness.client.dispose();
    harness.link.dispose();
  });

  it('hands the finished dump file to the tab that ran it, popup open or not', async () => {
    const harness = createHarness(undefined, () => ({
      format: 'txt',
      extension: 'txt',
      mimeType: 'text/plain',
      serialize: () => 'conteudo do arquivo',
    }));
    await harness.client.ping();
    await harness.transcripts.put({
      id: 't1',
      chatId: 'chat-1',
      chatTitle: 'Chat',
      messageId: 'msg-1',
      senderName: 'Ana',
      sentAt: '2026-01-01T10:00:00.000Z',
      outgoing: false,
      createdAt: '2026-01-01T10:05:00.000Z',
      text: 'oi',
      segments: [],
      language: 'pt',
      durationMs: 1_000,
      inferenceMs: 10,
      modelId: 'fake',
    });
    const files: Array<{ dumpId: string; contents: string; filename: string }> = [];
    harness.client.on('dump.file', ({ dumpId, file }) =>
      files.push({ dumpId, contents: file.contents, filename: file.filename }),
    );

    const started = await harness.service.startDump({ chatId: 'chat-1' });
    const finished = await harness.client.reportDumpFinished({
      dumpId: started.dumpId,
      voiceMessagesFound: 1,
      processed: 1,
      transcribed: 1,
      failed: 0,
      cancelled: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(finished.exportQueued).toBe(true);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ dumpId: started.dumpId, contents: 'conteudo do arquivo' });
    expect(files[0]?.filename).toMatch(/\.txt$/);
    harness.client.dispose();
    harness.link.dispose();
  });

  it('refuses a dump with no WhatsApp tab open', async () => {
    const link = createLocalInferenceLink((channel) => {
      serveInferenceHost(channel, {
        store: createFakeModelStore(),
        decode: async () => ({
          samples: new Float32Array(1_600),
          sampleRate: 16_000,
          durationMs: 100,
        }),
        createEngine: () => createEngineClient(),
      });
    });
    const kv = createMemoryKeyValueStore();
    const service = new PipelineService({
      link,
      settings: createSettingsStore(kv),
      transcripts: createTranscriptStore(kv),
      version: 'test',
    });

    await expect(service.startDump({})).rejects.toMatchObject({ code: 'invalid_request' });
    link.dispose();
  });
});


describe('engine.unload through the real background code path', () => {
  function attachUiClient(harness: Harness): ReturnType<typeof createRpcPeerFromPort<UiMethods, UiEvents>> {
    const [uiPort, backgroundPort] = createPortPair();
    harness.service.attachUi(backgroundPort);
    return createRpcPeerFromPort<UiMethods, UiEvents>(uiPort, { idPrefix: 'ui-test', timeoutMs: 0 });
  }

  it('unloads a loaded model: popup -> background -> inference host -> engine worker', async () => {
    const harness = createHarness();
    const ui = attachUiClient(harness);

    const loaded = await ui.request('engine.load', { modelId: 'fake-tiny' });
    expect(loaded.state).toBe('ready');
    expect(loaded.modelId).toBe('fake-tiny');

    await ui.request('engine.unload', {});
    const status = await ui.request('engine.status', {});
    expect(status.modelId).toBeNull();
    expect(status.state).toBe('uninitialized');
  });

  it('cancelling a load that is still running leaves the engine unloaded once it ends', async () => {
    let releaseLoad: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    let loadStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      loadStarted = resolve;
    });
    const engine = createFakeEngine();
    const realLoad = engine.loadModel.bind(engine);
    engine.loadModel = async (request) => {
      loadStarted();
      await gate;
      return realLoad(request);
    };

    const harness = createHarness(engine);
    const ui = attachUiClient(harness);

    const loading = ui.request('engine.load', { modelId: 'fake-tiny' }).catch(() => undefined);
    await started;

    // What "Cancelar" does in the options page while the model is loading.
    await ui.request('engine.unload', {});
    releaseLoad();
    await loading;
    await new Promise((resolve) => setTimeout(resolve, 20));

    const status = await ui.request('engine.status', {});
    expect(status.modelId).toBeNull();
    expect(status.state).toBe('uninitialized');
  });
});

describe('a download that finishes with the popup closed', () => {
  async function settled(check: () => Promise<boolean>): Promise<boolean> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (await check()) return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
  }

  it('makes the only installed model active and loads it in the background', async () => {
    const harness = createHarness();
    expect((await harness.settings.get()).modelId).toBeNull();

    await harness.link.request('models.download', { modelId: 'fake-tiny' });

    expect(await settled(async () => (await harness.settings.get()).modelId === 'fake-tiny')).toBe(true);
    expect(
      await settled(async () => {
        const status = await harness.link.request('engine.status', {});
        return status.state === 'ready' && status.modelId === 'fake-tiny';
      }),
    ).toBe(true);
  });

  it('leaves an already chosen model alone', async () => {
    const harness = createHarness();
    await harness.settings.set({ modelId: 'some-other-model' });

    await harness.link.request('models.download', { modelId: 'fake-tiny' });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect((await harness.settings.get()).modelId).toBe('some-other-model');
    const status = await harness.link.request('engine.status', {});
    expect(status.modelId).toBeNull();
  });

  it('does not load the model a second time while a popup is open (the popup does it)', async () => {
    const harness = createHarness();
    const [, backgroundPort] = createPortPair();
    harness.service.attachUi(backgroundPort);

    await harness.link.request('models.download', { modelId: 'fake-tiny' });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect((await harness.settings.get()).modelId).toBeNull();
  });
});
