import { describe, expect, it } from 'vitest';
import {
  AppError,
  RpcPeer,
  channelFromRuntimePort,
  createLoopbackChannels,
  type EngineWorkerEvents,
  type EngineWorkerMethods,
  type InferenceEvents,
  type InferenceMethods,
  type RuntimePortLike,
  type TranscribeProgress,
  type TranscriptionEngine,
  type UiEvents,
  type UiMethods,
} from '@whatsapp-transcribe/core';
import { serveEngineWorker } from '@whatsapp-transcribe/engine';
import { PipelineService, UiSession } from './background-service';
import { createFakeEngine, createFakeModelStore } from './fake-engine';
import type { EngineClient } from './inference-host';
import { serveInferenceHost } from './inference-host';
import {
  PortBoundInferenceLink,
  createLocalInferenceLink,
  type InferenceLink,
} from './inference-link';
import { createPageConnection } from './page-connection';
import { PageClient } from './page-client';
import { createRpcPeerFromPort } from './peer';
import { createMemoryKeyValueStore, createSettingsStore, createTranscriptStore } from './storage';

/** A port pair whose ends can go away, like a service worker being replaced. */
interface TestPort extends RuntimePortLike {
  /** Closes both ends and notifies the other side, like the runtime does. */
  disconnect(): void;
}

/**
 * Two `runtime.Port` stand-ins wired to each other.
 * `queueMicrotask` mirrors the async delivery of a real port, and posting on a
 * disconnected port throws the same message Chrome throws.
 */
function createPortPair(): [TestPort, TestPort] {
  type Side = 'left' | 'right';
  const messages: Record<Side, Set<(message: unknown) => void>> = {
    left: new Set(),
    right: new Set(),
  };
  const disconnects: Record<Side, Set<() => void>> = { left: new Set(), right: new Set() };
  const open = { left: true, right: true };
  const otherOf = (side: Side): Side => (side === 'left' ? 'right' : 'left');
  const make = (self: Side): TestPort => {
    const other = otherOf(self);
    return {
      postMessage: (message: unknown) => {
        if (!open[self] || !open[other]) {
          throw new Error('Attempting to use a disconnected port object');
        }
        queueMicrotask(() => {
          for (const listener of [...messages[other]]) listener(message);
        });
      },
      onMessage: {
        addListener: (listener) => messages[self].add(listener),
        removeListener: (listener) => messages[self].delete(listener),
      },
      onDisconnect: {
        addListener: (listener) => disconnects[self].add(listener),
        removeListener: (listener) => disconnects[self].delete(listener),
      },
      disconnect: () => {
        if (!open[self]) return;
        open.left = false;
        open.right = false;
        const notified = [...disconnects[other]];
        disconnects.left.clear();
        disconnects.right.clear();
        messages.left.clear();
        messages.right.clear();
        for (const listener of notified) listener();
      },
    };
  };
  return [make('left'), make('right')];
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
  readonly background: TestPort;
}

type ServiceExporterFactory = () => never | {
  format: 'txt';
  extension: string;
  mimeType: string;
  serialize: () => string;
};

const missingExporter: ServiceExporterFactory = () => {
  throw new AppError('not_implemented', "exporters are another agent's surface");
};

function createInferenceLink(engine?: TranscriptionEngine): InferenceLink {
  return createLocalInferenceLink(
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
}

/** One background "instance": the stores outlive it, the service does not. */
function createRuntime(engine?: TranscriptionEngine, createExporter?: ServiceExporterFactory) {
  const link = createInferenceLink(engine);
  const kv = createMemoryKeyValueStore();
  const settings = createSettingsStore(kv);
  const transcripts = createTranscriptStore(kv);
  const createService = (): PipelineService =>
    new PipelineService({
      link,
      settings,
      transcripts,
      version: 'test',
      createExporter: (createExporter as PipelineServiceExporter | undefined) ?? missingExporter,
    });
  return { link, kv, settings, transcripts, createService };
}

function createHarness(engine?: TranscriptionEngine, createExporter?: ServiceExporterFactory): Harness {
  const { link, settings, transcripts, createService } = createRuntime(engine, createExporter);
  const service = createService();

  const [pagePort, backgroundPort] = createPortPair();
  service.attachPage(backgroundPort);
  const client = new PageClient(pagePort);
  return { service, client, transcripts, link, settings, background: backgroundPort };
}

/** Polls until `condition` holds: the runtime delivers on later microtasks. */
async function waitFor(condition: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`timed out waiting for ${label}`);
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

describe('service worker restarts', () => {
  /** An engine that accepts the job and never finishes it. */
  const hangingEngine = (): TranscriptionEngine => ({
    ...createFakeEngine(),
    transcribe: () => new Promise<never>(() => undefined),
  });

  it('fails work in flight instead of waiting forever when the port goes away', async () => {
    const harness = createHarness(hangingEngine());
    await harness.client.ping();

    let progressed = false;
    const job = harness.client.transcribe({
      audio: AUDIO,
      message: MESSAGE,
      onProgress: () => {
        progressed = true;
      },
    });
    const outcome = job.then(
      () => 'resolved',
      (error: unknown) => (error as { code?: string }).code,
    );
    // Let the upload finish and the job reach the engine, so the promise is
    // really waiting on the background when it goes away.
    await waitFor(() => progressed, 'the job to reach the engine');

    harness.background.disconnect();

    // The old code kept this promise pending for ever: that is the freeze.
    await expect(outcome).resolves.toBe('network_error');
    expect(harness.client.isClosed).toBe(true);
    harness.link.dispose();
  });

  it('hands the page a new client on a new port and keeps transcribing', async () => {
    const runtime = createRuntime();
    let service = runtime.createService();
    const ports: TestPort[] = [];

    const connection = createPageConnection({
      connect: () => {
        const [pagePort, backgroundPort] = createPortPair();
        ports.push(backgroundPort);
        service.attachPage(backgroundPort);
        return pagePort;
      },
      bind: () => undefined,
      delays: [0],
      heartbeatMs: 60_000,
    });

    try {
      connection.start();
      await waitFor(() => connection.client !== null, 'the first connection');
      const first = connection.client;
      expect(first).not.toBeNull();
      if (first === null) return;

      const firstRecord = await first.transcribe({ audio: AUDIO, message: MESSAGE });
      expect(firstRecord.text).toContain('transcrito pelo motor de teste');

      // The worker is evicted: its port dies and the browser tells the page.
      const oldBackground = ports[0];
      oldBackground?.disconnect();
      service.dispose();
      await waitFor(() => first.isClosed, 'the stale client to be dropped');
      expect(connection.client).toBeNull();

      // A new worker instance answers on a fresh port; the page reconnects by
      // itself, with the same stores behind it.
      service = runtime.createService();
      await waitFor(() => connection.client !== null, 'the reconnection');
      const second = connection.client;
      expect(second).not.toBeNull();
      expect(second).not.toBe(first);
      if (second === null) return;

      const secondRecord = await second.transcribe({
        audio: AUDIO,
        message: { ...MESSAGE, messageId: 'msg-2' },
      });
      expect(secondRecord.text).toContain('transcrito pelo motor de teste');

      const stored = await runtime.transcripts.list('chat-1');
      expect(stored).toHaveLength(2);
    } finally {
      connection.stop();
      service.dispose();
      runtime.link.dispose();
    }
  });

  it('stops switching ports once the content script is torn down', async () => {
    const runtime = createRuntime();
    const service = runtime.createService();
    let connects = 0;
    const connection = createPageConnection({
      connect: () => {
        connects += 1;
        const [pagePort, backgroundPort] = createPortPair();
        service.attachPage(backgroundPort);
        return pagePort;
      },
      bind: () => undefined,
      delays: [0],
    });

    connection.start();
    await waitFor(() => connection.client !== null, 'the first connection');
    connection.stop();
    expect(connection.stopped).toBe(true);
    expect(connection.client).toBeNull();

    const before = connects;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(connects).toBe(before);

    service.dispose();
    runtime.link.dispose();
  });

  it('attaches one port once, even if the runtime reports it twice', () => {
    const runtime = createRuntime();
    const service = runtime.createService();
    const [pagePort, backgroundPort] = createPortPair();

    const first = service.attachPage(backgroundPort);
    const second = service.attachPage(backgroundPort);
    expect(second).toBe(first);
    expect(service.pageSessions()).toHaveLength(1);

    const [uiPort, uiBackgroundPort] = createPortPair();
    const firstUi = service.attachUi(uiBackgroundPort);
    const secondUi = service.attachUi(uiBackgroundPort);
    expect(secondUi).toBe(firstUi);
    expect(firstUi).toBeInstanceOf(UiSession);

    pagePort.disconnect();
    uiPort.disconnect();
    service.dispose();
    runtime.link.dispose();
  });

  it('keeps the attached inference host when its port is reported twice', async () => {
    const link = new PortBoundInferenceLink({
      createHost: async () => undefined,
      connectTimeoutMs: 20,
    });
    const [hostPort, backgroundPort] = createPortPair();
    const host = new RpcPeer<InferenceMethods, InferenceEvents>(
      channelFromRuntimePort(hostPort),
      { idPrefix: 'host', timeoutMs: 0 },
    );
    host.handle('models.installed', () => []);

    try {
      link.attachPort(backgroundPort);
      const pending = link.request('models.installed', {});
      // A replayed onConnect for the same port used to dispose the live peer.
      link.attachPort(backgroundPort);

      await expect(pending).resolves.toEqual([]);
      expect(link.connected).toBe(true);
    } finally {
      host.dispose();
      link.dispose();
    }
  });

  it('lets go of the inference host when its port disconnects', async () => {
    const link = new PortBoundInferenceLink({
      createHost: async () => undefined,
      connectTimeoutMs: 20,
    });
    const [hostPort, backgroundPort] = createPortPair();
    const [staleHostPort, staleBackgroundPort] = createPortPair();
    const host = new RpcPeer<InferenceMethods, InferenceEvents>(
      channelFromRuntimePort(hostPort),
      { idPrefix: 'host', timeoutMs: 0 },
    );
    host.handle('models.installed', () => []);

    try {
      link.attachPort(backgroundPort);
      expect(link.connected).toBe(true);

      // A disconnect from another (already replaced) host must not drop this one.
      link.detach(staleBackgroundPort);
      expect(link.connected).toBe(true);

      link.detach(backgroundPort);
      expect(link.connected).toBe(false);
      await expect(link.request('models.installed', {})).rejects.toMatchObject({
        code: 'timeout',
      });
    } finally {
      host.dispose();
      hostPort.disconnect();
      staleHostPort.disconnect();
      link.dispose();
    }
  });
});
