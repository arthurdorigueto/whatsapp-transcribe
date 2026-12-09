import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { RuntimePortLike } from '@whatsapp-transcribe/core';
import { PageClient } from './page-client';

/**
 * Firefox hands the isolated content script a `Blob.arrayBuffer()` result from
 * another compartment: slicing a view over it throws
 * `Permission denied to access property "constructor"`.
 */
function hostileBlob(bytes: readonly number[]): Blob {
  const view = runInNewContext(`new Uint8Array([${bytes.join(',')}])`) as Uint8Array;
  Object.defineProperty(view, 'constructor', {
    get() {
      throw new Error('Permission denied to access property "constructor"');
    },
  });
  return {
    size: bytes.length,
    type: 'audio/ogg; codecs=opus',
    arrayBuffer: async () => view as unknown as ArrayBuffer,
  } as unknown as Blob;
}

describe('PageClient.transcribe with a foreign-realm blob', () => {
  it('uploads the bytes of a blob whose buffer cannot be sliced', async () => {
    const bytes = Array.from({ length: 70_000 }, (_, index) => index % 251);
    const received: Array<{ method: string; params: Record<string, unknown> }> = [];
    const listeners = new Set<(message: unknown) => void>();
    const reply = (message: unknown): void => {
      queueMicrotask(() => {
        for (const listener of [...listeners]) listener(message);
      });
    };
    const port: RuntimePortLike = {
      postMessage: (raw: unknown) => {
        const message = raw as { kind: string; id: string; method: string; params: Record<string, unknown> };
        if (message.kind !== 'request') return;
        received.push({ method: message.method, params: message.params });
        const result =
          message.method === 'audio.begin'
            ? { uploadId: 'u1' }
            : message.method === 'audio.chunk'
              ? { receivedBytes: 0 }
              : { jobId: 'j1' };
        reply({ kind: 'response', id: message.id, result });
        if (message.method === 'audio.end') {
          setTimeout(() => {
            reply({
              kind: 'event',
              method: 'transcribe.completed',
              params: { jobId: 'j1', record: { id: 'r1', text: 'ok' } },
            });
          }, 10);
        }
      },
      onMessage: {
        addListener: (listener) => listeners.add(listener),
        removeListener: (listener) => listeners.delete(listener),
      },
    };

    const client = new PageClient(port);
    const record = await client.transcribe({
      audio: hostileBlob(bytes),
      message: {
        chatId: 'c',
        messageId: 'm',
        chatTitle: null,
        senderName: null,
        sentAt: null,
        durationMs: null,
        outgoing: false,
      },
    });
    expect(record.id).toBe('r1');

    const begin = received.find((entry) => entry.method === 'audio.begin');
    expect(begin?.params['byteLength']).toBe(70_000);
    expect(begin?.params['totalChunks']).toBe(2);
    expect(received.filter((entry) => entry.method === 'audio.chunk')).toHaveLength(2);
    client.dispose();
  });
});
