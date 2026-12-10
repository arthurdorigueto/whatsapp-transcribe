import { describe, expect, it } from 'vitest';
import {
  RpcPeer,
  channelFromRuntimePort,
  createLoopbackChannels,
  type EngineWorkerEvents,
  type EngineWorkerMethods,
  type RuntimePortLike,
  type TranscriptionEngine,
} from '@whatsapp-transcribe/core';
import { serveEngineWorker } from '@whatsapp-transcribe/engine';
import { createFakeEngine, createFakeModelStore } from './fake-engine';
import type { EngineClient, InferenceHost } from './inference-host';
import { createInferenceHostState, serveInferenceHost } from './inference-host';
import { PortBoundInferenceLink } from './inference-link';

/** A port pair whose two ends can be cut, like a worker restart does. */
interface TestPort extends RuntimePortLike {
  disconnect(): void;
}

function createPortPair(): [TestPort, TestPort] {
  const listeners: Record<'left' | 'right', Set<(message: unknown) => void>> = {
    left: new Set(),
    right: new Set(),
  };
  const disconnectors: Record<'left' | 'right', Set<() => void>> = {
    left: new Set(),
    right: new Set(),
  };
  let open = true;
  const make = (self: 'left' | 'right', other: 'left' | 'right'): TestPort => ({
    postMessage: (message: unknown) => {
      if (!open) throw new Error('Attempting to use a disconnected port object');
      queueMicrotask(() => {
        if (!open) return;
        for (const listener of [...listeners[other]]) listener(message);
      });
    },
    onMessage: {
      addListener: (listener) => listeners[self].add(listener),
      removeListener: (listener) => listeners[self].delete(listener),
    },
    onDisconnect: {
      addListener: (listener) => disconnectors[self].add(listener),
      removeListener: (listener) => disconnectors[self].delete(listener),
    },
    disconnect: () => {
      if (!open) return;
      open = false;
      const notify = self === 'left' ? 'right' : 'left';
      for (const listener of [...disconnectors[notify]]) listener();
      disconnectors[notify].clear();
    },
  });
  return [make('left', 'right'), make('right', 'left')];
}

function createEngineClient(engine: TranscriptionEngine): EngineClient {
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

/** Counts how often the host actually loads a model into the engine. */
function createCountingEngine(): { engine: TranscriptionEngine; loads: () => number } {
  const base = createFakeEngine();
  let loads = 0;
  return {
    engine: {
      ...base,
      loadModel: (request) => {
        loads += 1;
        return base.loadModel(request);
      },
    },
    loads: () => loads,
  };
}

function serve(
  port: RuntimePortLike,
  state: ReturnType<typeof createInferenceHostState>,
): InferenceHost {
  return serveInferenceHost(channelFromRuntimePort(port), { state });
}

describe('inference host rebinding', () => {
  it('serves the host again after its port dies, with the model still loaded', async () => {
    const counting = createCountingEngine();
    const state = createInferenceHostState({
      store: createFakeModelStore(),
      createEngine: () => createEngineClient(counting.engine),
    });
    const link = new PortBoundInferenceLink({
      createHost: async () => undefined,
      connectTimeoutMs: 1_000,
    });

    // The first worker: the document opens a port to it and serves the host.
    const [firstHostPort, firstBackgroundPort] = createPortPair();
    const first = serve(firstHostPort, state);
    link.attachPort(firstBackgroundPort);

    const installed = await link.request('models.installed', {});
    expect(Array.isArray(installed)).toBe(true);

    // The worker is stopped: its port disconnects while the document survives.
    // The document returns its port, the new worker binds a new one.
    first.detach();
    firstHostPort.disconnect();
    link.detach(firstBackgroundPort);
    expect(link.connected).toBe(false);

    const [secondHostPort, secondBackgroundPort] = createPortPair();
    const second = serve(secondHostPort, state);
    link.attachPort(secondBackgroundPort);

    await expect(link.request('engine.ensure', {})).resolves.toMatchObject({
      state: expect.any(String),
    });
    // The point of the shared state: rebinding did not reload the model.
    expect(counting.loads()).toBe(0);

    second.dispose();
    link.dispose();
  });

  it('keeps the model when the host is re-served without a disconnect', async () => {
    const counting = createCountingEngine();
    const state = createInferenceHostState({
      store: createFakeModelStore(),
      createEngine: () => createEngineClient(counting.engine),
    });
    const link = new PortBoundInferenceLink({
      createHost: async () => undefined,
      connectTimeoutMs: 1_000,
    });

    const [hostPort, backgroundPort] = createPortPair();
    const host = serve(hostPort, state);
    link.attachPort(backgroundPort);

    const loaded = await link.request('engine.load', { modelId: 'fake-tiny' });
    expect(loaded).toMatchObject({ state: 'ready', modelId: 'fake-tiny' });
    expect(counting.loads()).toBe(1);

    // Rebinding the same state (what the offscreen document does) must not
    // throw the engine away.
    host.detach();
    const [nextHostPort, nextBackgroundPort] = createPortPair();
    const next = serve(nextHostPort, state);
    link.detach(backgroundPort);
    link.attachPort(nextBackgroundPort);

    await expect(link.request('engine.ensure', {})).resolves.toMatchObject({
      modelId: 'fake-tiny',
    });
    expect(counting.loads()).toBe(1);

    next.dispose();
    link.dispose();
  });
});

describe('PortBoundInferenceLink recycling', () => {
  it('replaces a document that exists but never attaches', async () => {
    const recycleCalls: number[] = [];
    const link = new PortBoundInferenceLink({
      // The first call is what `ensure` does when `hasDocument()` is true: no
      // document is created, so no port ever arrives.
      createHost: async () => undefined,
      recycleHost: async () => {
        recycleCalls.push(Date.now());
        const [hostPort, backgroundPort] = createPortPair();
        const host: InferenceHost = serveInferenceHost(channelFromRuntimePort(hostPort), {
          store: createFakeModelStore(),
          createEngine: () => createEngineClient(createFakeEngine()),
        });
        host.peer.handle('models.installed', async () => []);
        link.attachPort(backgroundPort);
      },
      connectTimeoutMs: 30,
    });

    await expect(link.request('models.installed', {})).resolves.toEqual([]);
    expect(recycleCalls).toHaveLength(1);
    link.dispose();
  });

  it('gives up after replacing the document once', async () => {
    let recycles = 0;
    const link = new PortBoundInferenceLink({
      createHost: async () => undefined,
      recycleHost: async () => {
        recycles += 1;
      },
      connectTimeoutMs: 20,
    });

    await expect(link.request('models.installed', {})).rejects.toMatchObject({
      code: 'timeout',
    });
    expect(recycles).toBe(1);
    link.dispose();
  });

  it('does not recycle when there is nothing to recycle', async () => {
    const link = new PortBoundInferenceLink({
      createHost: async () => undefined,
      connectTimeoutMs: 20,
    });

    await expect(link.request('models.installed', {})).rejects.toMatchObject({
      code: 'timeout',
    });
    link.dispose();
  });
});