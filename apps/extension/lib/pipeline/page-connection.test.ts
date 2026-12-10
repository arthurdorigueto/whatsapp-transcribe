import { describe, expect, it } from 'vitest';
import { RPC_PROTOCOL_VERSION, type RuntimePortLike } from '@whatsapp-transcribe/core';
import { createPageConnection } from './page-connection';
import type { PageClient } from './page-client';

/** The smallest background that can answer a page handshake. */
function createPagePorts(): { page: RuntimePortLike; background: RuntimePortLike } {
  const listeners: Record<'page' | 'background', Set<(message: unknown) => void>> = {
    page: new Set(),
    background: new Set(),
  };
  const make = (self: 'page' | 'background', other: 'page' | 'background'): RuntimePortLike => ({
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
  const page = make('page', 'background');
  const background = make('background', 'page');
  background.onMessage.addListener((message) => {
    if (typeof message !== 'object' || message === null) return;
    const request = message as { kind?: string; id?: string; method?: string };
    if (request.kind !== 'request' || request.id === undefined) return;
    const result =
      request.method === 'page.ping'
        ? { protocol: RPC_PROTOCOL_VERSION, extensionVersion: 'test' }
        : [];
    background.postMessage({ kind: 'response', id: request.id, result });
  });
  return { page, background };
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe('createPageConnection', () => {
  it('hands out one client once the background answers', async () => {
    let connects = 0;
    const connection = createPageConnection({
      connect: () => {
        connects += 1;
        return createPagePorts().page;
      },
      bind: () => undefined,
      delays: [0],
      heartbeatMs: 60_000,
    });

    connection.start();
    // A second `start` while the first attempt is in flight must not add a port.
    connection.start();
    await waitFor(() => connection.client !== null, 'the connection');
    connection.start();
    await waitFor(() => connection.client !== null, 'the connection again');

    expect(connects).toBe(1);
    expect(connection.client?.isClosed).toBe(false);
    connection.stop();
    expect(connection.client).toBeNull();
  });

  it('retries when the runtime hands over a port that is already dead', async () => {
    let attempts = 0;
    const bound: PageClient[] = [];
    const connection = createPageConnection({
      connect: () => {
        attempts += 1;
        if (attempts === 1) {
          // What Firefox throws when the worker is gone: the port exists but
          // nothing can be posted through it.
          return {
            postMessage: () => {
              throw new Error('Attempting to use a disconnected port object');
            },
            onMessage: { addListener: () => undefined, removeListener: () => undefined },
          };
        }
        return createPagePorts().page;
      },
      bind: (client) => bound.push(client),
      delays: [0],
      heartbeatMs: 60_000,
    });

    connection.start();
    await waitFor(() => connection.client !== null, 'the retry to succeed');

    expect(attempts).toBe(2);
    expect(bound).toHaveLength(1);
    connection.stop();
  });

  it('stops for good when the extension runtime is gone', async () => {
    let connects = 0;
    const connection = createPageConnection({
      connect: () => {
        connects += 1;
        return null;
      },
      bind: () => undefined,
      delays: [0],
    });

    connection.start();
    await waitFor(() => connection.stopped, 'the connection to give up');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(connects).toBe(1);
    expect(connection.client).toBeNull();
  });
});