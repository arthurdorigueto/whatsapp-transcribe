/**
 * Realm-safe helpers.
 *
 * In Firefox the extension's isolated content script, its MAIN-world script
 * and the page live in different compartments. Values that cross between them
 * (the `ArrayBuffer` returned by `Blob.arrayBuffer()`, errors thrown by DOM
 * APIs, anything WhatsApp hands us) are foreign: `instanceof` is false, and
 * operations that read `.constructor` (`TypedArray.prototype.subarray`/`slice`
 * look up the species constructor) throw
 * `Permission denied to access property "constructor"`.
 *
 * Rules used across this package: never `instanceof` a built-in, identify
 * values with `Object.prototype.toString`, and copy foreign bytes into memory
 * this realm owns before handing them to code that slices them.
 */

/** `Object.prototype.toString` tag, or `''` when even that is denied. */
export function tagOf(value: unknown): string {
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return '';
  }
}

export function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  const tag = tagOf(value);
  return tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]';
}

export function isArrayBufferView(value: unknown): value is ArrayBufferView {
  try {
    return ArrayBuffer.isView(value);
  } catch {
    return false;
  }
}

/** Raw bytes of any `ArrayBuffer`/view, foreign or not. */
export function isBinary(value: unknown): value is ArrayBuffer | ArrayBufferView {
  return isArrayBufferLike(value) || isArrayBufferView(value);
}

/**
 * Copies bytes into a fresh `Uint8Array` of this realm. Reading through a
 * foreign view with `set` never touches `.constructor`, unlike `slice`.
 */
export function copyBytes(source: ArrayBuffer | ArrayBufferView): Uint8Array<ArrayBuffer> {
  const view = isArrayBufferView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source);
  const out = new Uint8Array(view.length);
  out.set(view);
  return out;
}

export interface BlobLike {
  readonly size: number;
  readonly type: string;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

/** Duck-typed `Blob`/`File` check that survives foreign realms. */
export function isBlobLike(value: unknown): value is Blob {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const candidate = value as Blob;
    return (
      typeof candidate.size === 'number' &&
      typeof candidate.type === 'string' &&
      typeof candidate.slice === 'function'
    );
  } catch {
    return false;
  }
}

/** Reads a blob's bytes into memory owned by this realm. */
export async function readBlobBytes(blob: BlobLike, win?: Window): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof blob.arrayBuffer === 'function') {
    const raw: unknown = await blob.arrayBuffer();
    if (!isBinary(raw)) throw new Error('blob_read_failed');
    return copyBytes(raw);
  }
  const Reader = (win as (Window & { FileReader?: typeof FileReader }) | undefined)?.FileReader ?? globalThis.FileReader;
  if (Reader === undefined) throw new Error('blob_reader_unavailable');
  const raw = await new Promise<unknown>((resolve, reject) => {
    const reader = new Reader();
    reader.onerror = () => reject(new Error('blob_read_failed'));
    reader.onload = () => resolve(reader.result);
    reader.readAsArrayBuffer(blob as Blob);
  });
  if (!isBinary(raw)) throw new Error('blob_read_failed');
  return copyBytes(raw);
}

/**
 * Message of anything thrown, whichever realm it came from. `error instanceof
 * Error` is false for errors raised by another compartment.
 */
export function errorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string') return error.length > 0 ? error.slice(0, 300) : fallback;
  try {
    if (typeof error === 'object' && error !== null) {
      const message = (error as { message?: unknown }).message;
      if (typeof message === 'string' && message.length > 0) return message.slice(0, 300);
    }
  } catch {
    // an access-denied wrapper: use the fallback
  }
  return fallback;
}
