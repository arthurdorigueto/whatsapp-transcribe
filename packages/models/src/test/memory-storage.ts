/**
 * In-memory `ModelFileSystem` for tests and the offline verification script.
 *
 * It follows OPFS semantics that matter to the store: writes are buffered until
 * `close()` (an aborted download therefore keeps nothing from the current
 * attempt), `discard()` removes the whole file, and keys are plain paths.
 */

import type {
  DirEntry,
  FileSink,
  ModelFileSystem,
  ReadableFile,
  StorageEstimate,
} from '../storage.js';

export interface MemoryFileSystemOptions {
  /** Returned by `estimate()`; `undefined` behaves like an unavailable API. */
  readonly estimate?: StorageEstimate | null;
  /** Called before every write; return an error to simulate quota/failure. */
  readonly writeError?: (key: string, offset: number) => Error | null;
  /** Chunk size used by `readExisting()`; defaults to 64 KiB. */
  readonly readChunkSize?: number;
}

export interface MemoryFileSystem extends ModelFileSystem {
  /** Current committed files, for assertions. */
  snapshot(): ReadonlyMap<string, Uint8Array>;
}

export function createMemoryFileSystem(options: MemoryFileSystemOptions = {}): MemoryFileSystem {
  const files = new Map<string, Uint8Array>();
  const chunkSize = options.readChunkSize ?? 64 * 1024;

  const clone = (bytes: Uint8Array): Uint8Array => bytes.slice();

  return {
    snapshot() {
      return new Map([...files].map(([key, bytes]) => [key, clone(bytes)]));
    },

    async size(key) {
      return files.get(key)?.byteLength ?? null;
    },

    async openForAppend(key, offset): Promise<FileSink> {
      const existing = files.get(key);
      if (existing !== undefined && offset > existing.byteLength) {
        throw new Error(`Resume offset ${offset} is past the end of ${key}`);
      }
      if (existing === undefined && offset > 0) {
        throw new Error(`Cannot resume ${key}: file does not exist`);
      }
      const base = existing === undefined ? new Uint8Array(0) : clone(existing.subarray(0, offset));
      const buffered: Uint8Array[] = [];
      let bufferedBytes = 0;
      let open = true;

      return {
        async write(chunk) {
          if (!open) throw new Error('Write after close');
          const failure = options.writeError?.(key, offset + bufferedBytes);
          if (failure !== undefined && failure !== null) throw failure;
          buffered.push(clone(chunk));
          bufferedBytes += chunk.byteLength;
        },
        async close() {
          if (!open) return;
          open = false;
          const result = new Uint8Array(base.byteLength + bufferedBytes);
          result.set(base, 0);
          let cursor = base.byteLength;
          for (const chunk of buffered) {
            result.set(chunk, cursor);
            cursor += chunk.byteLength;
          }
          files.set(key, result);
        },
        async discard() {
          open = false;
          files.delete(key);
        },
      };
    },

    async openRead(key): Promise<ReadableFile | null> {
      const bytes = files.get(key);
      if (bytes === undefined) return null;
      return {
        size: bytes.byteLength,
        async *chunks() {
          for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
            yield bytes.slice(offset, Math.min(offset + chunkSize, bytes.byteLength));
          }
        },
      };
    },

    async getFile(key) {
      const bytes = files.get(key);
      if (bytes === undefined) return null;
      return new File([bytes.slice()], basename(key), { type: 'application/octet-stream' });
    },

    async readText(key) {
      const bytes = files.get(key);
      return bytes === undefined ? null : new TextDecoder().decode(bytes);
    },

    async writeText(key, text) {
      const failure = options.writeError?.(key, 0);
      if (failure !== undefined && failure !== null) throw failure;
      files.set(key, new TextEncoder().encode(text));
    },

    async remove(key) {
      files.delete(key);
    },

    async removePrefix(prefix) {
      for (const key of [...files.keys()]) {
        if (key === prefix || key.startsWith(`${prefix}/`)) files.delete(key);
      }
    },

    async list(prefix) {
      const result = new Map<string, DirEntry>();
      const base = prefix === '' ? '' : `${prefix}/`;
      for (const key of files.keys()) {
        if (!key.startsWith(base)) continue;
        const rest = key.slice(base.length);
        const slash = rest.indexOf('/');
        if (slash === -1) {
          result.set(rest, { name: rest, kind: 'file' });
        } else {
          const name = rest.slice(0, slash);
          result.set(name, { name, kind: 'directory' });
        }
      }
      return [...result.values()];
    },

    async estimate() {
      return options.estimate === undefined ? null : options.estimate;
    },
  };
}

function basename(key: string): string {
  const slash = key.lastIndexOf('/');
  return slash === -1 ? key : key.slice(slash + 1);
}

/** Small helper for quota tests. */
export function quotaError(): Error {
  return new DOMException('The quota has been exceeded.', 'QuotaExceededError');
}