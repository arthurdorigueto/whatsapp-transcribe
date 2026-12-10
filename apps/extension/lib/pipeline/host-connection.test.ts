import { describe, expect, it } from 'vitest';
import type { RuntimePortLike } from '@whatsapp-transcribe/core';
import { createHostConnection } from './host-connection';

interface FakePort extends RuntimePortLike {
  readonly killed: boolean;
  kill(): void;
}

function createFakePort(): FakePort {
  const disconnectors = new Set<() => void>();
  let killed = false;
  return {
    get killed() {
      return killed;
    },
    postMessage: () => {
      if (killed) throw new Error('Attempting to use a disconnected port object');
    },
    onMessage: { addListener: () => undefined, removeListener: () => undefined },
    onDisconnect: {
      addListener: (listener) => disconnectors.add(listener),
      removeListener: (listener) => disconnectors.delete(listener),
    },
    kill: () => {
      if (killed) return;
      killed = true;
      for (const listener of [...disconnectors]) listener();
      disconnectors.clear();
    },
  };
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe('createHostConnection', () => {
  it('serves a fresh port after the worker replaces the old one', async () => {
    const ports: FakePort[] = [];
    const served: string[] = [];
    const unbound: string[] = [];
    const connection = createHostConnection({
      connect: () => {
        const port = createFakePort();
        ports.push(port);
        return port;
      },
      serve: (port) => {
        const id = `port-${ports.indexOf(port as FakePort)}`;
        served.push(id);
        return () => unbound.push(id);
      },
      delays: [0],
    });

    connection.start();
    await waitFor(() => connection.connected, 'the first port');
    expect(served).toEqual(['port-0']);

    // The service worker is stopped: its port dies, the document survives.
    ports[0]?.kill();
    await waitFor(() => served.length === 2, 'the reconnect');
    expect(unbound).toEqual(['port-0']);
    expect(connection.connected).toBe(true);

    connection.stop();
    expect(connection.connected).toBe(false);
    expect(unbound).toEqual(['port-0', 'port-1']);
  });

  it('retries a failed connect with backoff', async () => {
    let attempts = 0;
    const connection = createHostConnection({
      connect: () => {
        attempts += 1;
        if (attempts < 3) throw new Error('Could not establish connection. Receiving end does not exist.');
        return createFakePort();
      },
      serve: () => () => undefined,
      delays: [0],
    });

    connection.start();
    await waitFor(() => connection.connected, 'the third attempt');
    expect(attempts).toBe(3);
    connection.stop();
  });

  it('stops quietly when the extension context is gone', async () => {
    let attempts = 0;
    const connection = createHostConnection({
      connect: () => {
        attempts += 1;
        throw new Error('Extension context invalidated.');
      },
      serve: () => () => undefined,
      delays: [0],
    });

    connection.start();
    await waitFor(() => connection.stopped, 'the loop to give up');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(attempts).toBe(1);
    expect(connection.connected).toBe(false);
  });

  it('does not rebind after stop', async () => {
    const ports: FakePort[] = [];
    const connection = createHostConnection({
      connect: () => {
        const port = createFakePort();
        ports.push(port);
        return port;
      },
      serve: () => () => undefined,
      delays: [0],
    });

    connection.start();
    await waitFor(() => connection.connected, 'the first port');
    connection.stop();

    ports[0]?.kill();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ports).toHaveLength(1);
  });
});