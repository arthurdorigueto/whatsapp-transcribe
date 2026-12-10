import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../errors';
import { RpcPeer, createLoopbackChannels } from './rpc';
import type { RpcChannel, RpcMessage } from './rpc';

type TestMethods = {
  'math.add': { params: { a: number; b: number }; result: number };
  'math.fail': { params: Record<string, never>; result: Record<string, never> };
  'math.slow': { params: Record<string, never>; result: string };
};

type TestEvents = {
  'job.progress': { fraction: number };
};

const createPeers = (options: { timeoutMs?: number } = {}) => {
  const [clientChannel, serverChannel] = createLoopbackChannels();
  const client = new RpcPeer<TestMethods, TestEvents>(clientChannel, {
    idPrefix: 'client',
    ...options,
  });
  const server = new RpcPeer<TestMethods, TestEvents>(serverChannel, {
    idPrefix: 'server',
    ...options,
  });
  return { client, server };
};

type ManualChannel = {
  posted: RpcMessage[];
  deliver: (message: unknown) => void;
};

const createManualChannel = (options: { unsubscribeThrows?: boolean } = {}): RpcChannel & ManualChannel => {
  const posted: RpcMessage[] = [];
  const listeners = new Set<(message: unknown) => void>();
  const channel = {
    posted,
    post: (message: RpcMessage) => {
      posted.push(message);
    },
    subscribe: (listener: (message: unknown) => void) => {
      listeners.add(listener);
      return () => {
        if (options.unsubscribeThrows === true) {
          throw new AppError('internal', 'Attempting to use a disconnected port object');
        }
        listeners.delete(listener);
      };
    },
    deliver: (message: unknown) => {
      for (const listener of [...listeners]) listener(message);
    },
  };
  return channel;
};

const request = (id: string, method: string, params: unknown): unknown => ({
  kind: 'request',
  id,
  method,
  params,
});

const collectUnhandledRejections = async (run: () => Promise<void>): Promise<unknown[]> => {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown): void => {
    seen.push(reason);
  };
  process.on('unhandledRejection', onRejection);
  try {
    await run();
    // Node reports an unhandled rejection on a later macrotask.
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    process.off('unhandledRejection', onRejection);
  }
  return seen;
};

describe('RpcPeer', () => {
  it('round-trips a request', async () => {
    const { client, server } = createPeers();
    server.handle('math.add', ({ a, b }) => a + b);

    await expect(client.request('math.add', { a: 2, b: 3 })).resolves.toBe(5);
    expect(client.pendingCount).toBe(0);
  });

  it('supports async handlers', async () => {
    const { client, server } = createPeers();
    server.handle('math.add', async ({ a, b }) => {
      await Promise.resolve();
      return a * b;
    });

    await expect(client.request('math.add', { a: 4, b: 5 })).resolves.toBe(20);
  });

  it('propagates AppError codes across the boundary', async () => {
    const { client, server } = createPeers();
    server.handle('math.fail', () => {
      throw new AppError('model_not_installed', 'no model');
    });

    await expect(client.request('math.fail', {})).rejects.toMatchObject({
      code: 'model_not_installed',
      message: 'no model',
    });
  });

  it('rejects unknown methods', async () => {
    const { client } = createPeers();
    await expect(client.request('math.add', { a: 1, b: 1 })).rejects.toMatchObject({
      code: 'unhandled_method',
    });
  });

  it('dispatches events to both sides', async () => {
    const { client, server } = createPeers();
    const received: number[] = [];
    client.on('job.progress', ({ fraction }) => received.push(fraction));

    server.emit('job.progress', { fraction: 0.5 });
    await Promise.resolve();
    await Promise.resolve();

    expect(received).toEqual([0.5]);
  });

  it('unsubscribes handlers, listeners and the channel', async () => {
    const { client, server } = createPeers();
    const handler = vi.fn(() => 0);
    const off = server.handle('math.add', handler);
    off();
    const listener = vi.fn();
    const offEvent = client.on('job.progress', listener);

    await expect(client.request('math.add', { a: 1, b: 1 })).rejects.toMatchObject({
      code: 'unhandled_method',
    });
    offEvent();
    server.emit('job.progress', { fraction: 1 });
    await Promise.resolve();
    expect(listener).not.toHaveBeenCalled();

    client.dispose();
    server.dispose();
  });

  it('times out slow requests', async () => {
    vi.useFakeTimers();
    try {
      const { client, server } = createPeers({ timeoutMs: 100 });
      server.handle('math.slow', () => new Promise<string>(() => {}));
      const request = client.request('math.slow', {});
      const assertion = expect(request).rejects.toMatchObject({ code: 'timeout' });
      await vi.advanceTimersByTimeAsync(101);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('honours an abort signal', async () => {
    const { client } = createPeers({ timeoutMs: 0 });
    const controller = new AbortController();
    const request = client.request('math.slow', {}, { signal: controller.signal });
    controller.abort();
    await expect(request).rejects.toMatchObject({ code: 'cancelled' });
    expect(client.pendingCount).toBe(0);
  });

  it('rejects in-flight requests when disposed', async () => {
    const { client } = createPeers({ timeoutMs: 0 });
    const request = client.request('math.slow', {});
    client.dispose();
    await expect(request).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('drops requests that are delivered after disposal', async () => {
    const channel = createManualChannel();
    const peer = new RpcPeer<TestMethods>(channel, { idPrefix: 'page' });
    const handler = vi.fn(() => 0);
    peer.handle('math.add', handler);

    peer.dispose();
    channel.deliver(request('page-1', 'math.add', { a: 1, b: 1 }));
    await Promise.resolve();

    expect(handler).not.toHaveBeenCalled();
    expect(channel.posted).toEqual([]);
  });

  it('sends no reply, and raises no unhandled rejection, when a handler outlives the peer', async () => {
    const rejections = await collectUnhandledRejections(async () => {
      const channel = createManualChannel();
      const peer = new RpcPeer<TestMethods>(channel, { idPrefix: 'page' });
      let release = (): void => undefined;
      peer.handle('math.slow', async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        throw new AppError('internal', 'the background went away mid-request');
      });

      channel.deliver(request('page-1', 'math.slow', {}));
      await Promise.resolve();
      peer.dispose();
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(channel.posted).toEqual([]);
    });

    expect(rejections).toEqual([]);
  });

  it('still tears down when the channel throws while unsubscribing', async () => {
    const channel = createManualChannel({ unsubscribeThrows: true });
    const peer = new RpcPeer<TestMethods>(channel, { idPrefix: 'page', timeoutMs: 0 });
    const handler = vi.fn(() => 0);
    peer.handle('math.add', handler);
    const pending = peer.request('math.add', { a: 1, b: 1 });

    expect(() => peer.dispose()).not.toThrow();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });

    channel.deliver(request('page-2', 'math.add', { a: 1, b: 1 }));
    await Promise.resolve();
    expect(handler).not.toHaveBeenCalled();
  });

  it('ignores malformed messages', async () => {
    const [clientChannel, serverChannel] = createLoopbackChannels();
    const client = new RpcPeer<TestMethods>(clientChannel);
    const listener = vi.fn();
    client.on('job.progress', listener);
    serverChannel.post({ kind: 'event' });
    serverChannel.post(null);
    serverChannel.post('nope');
    await Promise.resolve();
    expect(listener).not.toHaveBeenCalled();
  });
});