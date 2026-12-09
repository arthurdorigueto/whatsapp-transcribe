import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  copyBytes,
  errorMessage,
  isArrayBufferLike,
  isBinary,
  isBlobLike,
  readBlobBytes,
  tagOf,
} from './realm';
import { toBridgeFailure } from './bridge/protocol';
import { readMessageAudio } from './page/messages';
import { installBlobHook, captureAudioForRow } from './page/blob-hook';

/** A Blob-shaped object whose methods and buffers all belong to another realm. */
function foreignBlob(bytes: readonly number[], type: string): Blob {
  return foreign<Blob>(`({
    size: ${bytes.length}, type: ${JSON.stringify(type)}, slice() { return this; },
    arrayBuffer: async () => new Uint8Array([${bytes.join(',')}]).buffer,
  })`);
}

/** A value created in another JS realm: `instanceof` is false against ours. */
function foreign<T>(source: string): T {
  return runInNewContext(source) as T;
}

/**
 * What Firefox hands the isolated world: the object exists, but anything that
 * reads `.constructor` (TypedArray `subarray`/`slice` species lookup, `instanceof`
 * on some paths) throws `Permission denied to access property "constructor"`.
 */
function xrayed<T extends object>(value: T): T {
  Object.defineProperty(value, 'constructor', {
    get() {
      throw new Error('Permission denied to access property "constructor"');
    },
  });
  return value;
}

const BYTES = [79, 103, 103, 83, 1, 2, 3, 4, 5, 6];

describe('cross-realm simulation is faithful', () => {
  it('a foreign ArrayBuffer is not instanceof ours but is recognised', () => {
    const buffer = foreign<ArrayBuffer>('new ArrayBuffer(8)');
    expect(buffer instanceof ArrayBuffer).toBe(false);
    expect(isArrayBufferLike(buffer)).toBe(true);
    expect(isBinary(buffer)).toBe(true);
  });

  it('an xrayed view breaks subarray and slice, like Firefox does', () => {
    const view = xrayed(new Uint8Array(BYTES));
    expect(() => view.subarray(0, 2)).toThrow(/constructor/);
    expect(() => view.slice(0, 2)).toThrow(/constructor/);
  });
});

describe('copyBytes', () => {
  it('copies a foreign ArrayBuffer into this realm', () => {
    const buffer = foreign<ArrayBuffer>(`new Uint8Array([${BYTES.join(',')}]).buffer`);
    const copy = copyBytes(buffer);
    expect(copy instanceof Uint8Array).toBe(true);
    expect([...copy]).toEqual(BYTES);
    expect([...copy.subarray(0, 4)]).toEqual(BYTES.slice(0, 4));
  });

  it('copies a foreign and an xrayed view, honouring offset and length', () => {
    const view = foreign<Uint8Array>(`new Uint8Array([${BYTES.join(',')}]).subarray(2, 6)`);
    expect([...copyBytes(view)]).toEqual(BYTES.slice(2, 6));
    const hostile = xrayed(new Uint8Array(BYTES));
    const copy = copyBytes(hostile);
    expect([...copy.subarray(0, 3)]).toEqual(BYTES.slice(0, 3));
  });

  it('returns memory that is independent of the source', () => {
    const source = new Uint8Array(BYTES);
    const copy = copyBytes(source);
    source[0] = 0;
    expect(copy[0]).toBe(79);
  });
});

describe('readBlobBytes', () => {
  it('survives a Blob whose arrayBuffer() resolves a foreign, xrayed buffer', async () => {
    const hostile = xrayed(foreign<Uint8Array>(`new Uint8Array([${BYTES.join(',')}])`));
    const blob = {
      size: BYTES.length,
      type: 'audio/ogg',
      arrayBuffer: async () => hostile as unknown as ArrayBuffer,
    };
    const bytes = await readBlobBytes(blob);
    expect([...bytes.subarray(0, 4)]).toEqual([79, 103, 103, 83]);
  });

  it('reads a real Blob', async () => {
    const bytes = await readBlobBytes(new Blob([new Uint8Array(BYTES)], { type: 'audio/ogg' }));
    expect([...bytes]).toEqual(BYTES);
  });

  it('rejects a result that is not binary', async () => {
    await expect(
      readBlobBytes({ size: 1, type: 'x', arrayBuffer: async () => 'nope' as unknown as ArrayBuffer }),
    ).rejects.toThrow('blob_read_failed');
  });
});

describe('isBlobLike', () => {
  it('accepts a foreign Blob and rejects look-alikes and hostile objects', () => {
    const other = foreignBlob([1, 2, 3], 'audio/ogg');
    expect(isBlobLike(other)).toBe(true);
    expect(isBlobLike({ size: 3 })).toBe(false);
    const trap = new Proxy(
      {},
      {
        get() {
          throw new Error('Permission denied to access property "constructor"');
        },
      },
    );
    expect(isBlobLike(trap)).toBe(false);
    expect(tagOf(null)).toBe('[object Null]');
  });
});

describe('errorMessage / toBridgeFailure with foreign errors', () => {
  it('reads the message of an error that is not instanceof Error', () => {
    const error = foreign<Error>('new Error("boom from another realm")');
    expect(error instanceof Error).toBe(false);
    expect(errorMessage(error, 'fallback')).toBe('boom from another realm');
    expect(toBridgeFailure(error)).toEqual({ code: 'internal', message: 'boom from another realm' });
  });

  it('falls back when reading the error is denied or it is not an error', () => {
    const denied = new Proxy(
      {},
      {
        get() {
          throw new Error('Permission denied');
        },
      },
    );
    expect(errorMessage(denied, 'fallback')).toBe('fallback');
    expect(errorMessage(undefined, 'fallback')).toBe('fallback');
    expect(errorMessage('plain', 'fallback')).toBe('plain');
    expect(toBridgeFailure(42)).toEqual({ code: 'internal', message: 'Bridge handler failed' });
  });
});

describe('page audio reading across realms', () => {
  const win = { Blob, FileReader: undefined } as unknown as Window;
  const ptt = { id: { id: 'ABC', remote: { user: '1', server: 'c.us' }, fromMe: false }, type: 'ptt' };

  it('reads a foreign ArrayBuffer returned by the download manager', async () => {
    const buffer = foreign<ArrayBuffer>(`new Uint8Array([${BYTES.join(',')}]).buffer`);
    const result = await readMessageAudio(
      win,
      {
        ...ptt,
        mediaData: { filehash: 'FH', directPath: '/v/x', mediaKey: 'k', mimetype: 'audio/ogg' },
        downloadMedia: async () => undefined,
      },
      { timeoutMs: 1_000, media: { downloader: { downloadAndMaybeDecrypt: async () => ({ decrypted: buffer }) } } },
    );
    expect(result.bytes.byteLength).toBe(BYTES.length);
    expect([...new Uint8Array(result.bytes).subarray(0, 4)]).toEqual([79, 103, 103, 83]);
  });

  it('reads a foreign view and a foreign Blob from the media object', async () => {
    const view = foreign<Uint8Array>(`new Uint8Array([${BYTES.join(',')}])`);
    const fromView = await readMessageAudio(
      win,
      { ...ptt, mediaData: { filehash: 'FH', mimetype: 'audio/ogg' }, mediaObject: { mediaBlob: view } },
      { timeoutMs: 1_000 },
    );
    expect(fromView.bytes.byteLength).toBe(BYTES.length);

    const blob = foreignBlob(BYTES, 'audio/ogg');
    const fromBlob = await readMessageAudio(
      win,
      {
        ...ptt,
        mediaData: { filehash: 'FH', mimetype: 'audio/ogg' },
        mediaObject: { mediaBlob: { forceToBlob: () => Promise.resolve(blob) } },
      },
      { timeoutMs: 1_000 },
    );
    expect(fromBlob.bytes.byteLength).toBe(BYTES.length);
  });

  it('survives a model object whose constructor access throws', async () => {
    const model = xrayed({
      ...ptt,
      mediaData: { filehash: 'FH', mimetype: 'audio/ogg' },
      mediaObject: { mediaBlob: xrayed(new Uint8Array(BYTES)) },
    });
    const result = await readMessageAudio(win, model, { timeoutMs: 1_000 });
    expect(result.bytes.byteLength).toBe(BYTES.length);
  });
});

describe('blob hook across realms', () => {
  function setup(onPlay: (win: Window, context: { decodeAudioData(buffer: ArrayBuffer): Promise<unknown> }) => void) {
    class FakeAudioContext {
      decodeAudioData(buffer: ArrayBuffer): Promise<unknown> {
        void buffer;
        return Promise.resolve({});
      }
    }
    const win = {
      AudioContext: FakeAudioContext,
      URL: { createObjectURL: (_object: unknown) => 'blob:fake', revokeObjectURL: () => undefined },
    } as unknown as Window;
    installBlobHook(win);
    const control = {
      click: () => onPlay(win, new FakeAudioContext()),
      getAttribute: (name: string) => (name === 'aria-label' ? 'Reproduzir mensagem de voz' : null),
    };
    const row = { querySelector: () => control, querySelectorAll: () => [control] } as unknown as HTMLElement;
    return { win, row };
  }

  it('captures a foreign ArrayBuffer handed to decodeAudioData', async () => {
    const { win, row } = setup((_win, context) => {
      void context.decodeAudioData(foreign<ArrayBuffer>(`new Uint8Array([${BYTES.join(',')}]).buffer`));
    });
    const result = await captureAudioForRow(win, row, { timeoutMs: 50 });
    expect(result?.source).toBe('decoded');
    expect([...new Uint8Array(result?.bytes ?? new ArrayBuffer(0)).subarray(0, 4)]).toEqual([79, 103, 103, 83]);
  });

  it('captures a foreign Blob handed to URL.createObjectURL', async () => {
    const { win, row } = setup((target) => {
      (target as unknown as { URL: { createObjectURL(object: unknown): string } }).URL.createObjectURL(
        foreignBlob(BYTES, 'audio/ogg; codecs=opus'),
      );
    });
    const result = await captureAudioForRow(win, row, { timeoutMs: 50 });
    expect(result?.source).toBe('object-url');
    expect(result?.bytes.byteLength).toBe(BYTES.length);
  });
});
