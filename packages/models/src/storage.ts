/**
 * Small file-system interface used by the model store.
 *
 * The production implementation is OPFS (`navigator.storage.getDirectory()`),
 * which streams large files without loading them into memory. Keeping the
 * interface tiny lets the store run against an in-memory implementation in
 * tests (`src/test/memory-storage.ts`) and in the real-network verification
 * script, with no `navigator` / DOM globals.
 */

import { AppError, isAppError } from '@whatsapp-transcribe/core';

export interface DirEntry {
  readonly name: string;
  readonly kind: 'file' | 'directory';
}

/** Append-only writer. `close` commits; `discard` drops old and new bytes. */
export interface FileSink {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  discard(): Promise<void>;
}

export interface ReadableFile {
  readonly size: number;
  chunks(): AsyncIterable<Uint8Array>;
}

export interface StorageEstimate {
  readonly usageBytes: number;
  readonly quotaBytes: number;
}

export interface ModelFileSystem {
  /** `null` when the file does not exist. */
  size(key: string): Promise<number | null>;
  /**
   * Opens `key` for appending at `offset` bytes, truncating anything after it.
   * With `offset === 0` the existing file is replaced.
   */
  openForAppend(key: string, offset: number): Promise<FileSink>;
  openRead(key: string): Promise<ReadableFile | null>;
  getFile(key: string): Promise<File | null>;
  readText(key: string): Promise<string | null>;
  writeText(key: string, text: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** Removes a directory (or file) and everything below it. Missing is fine. */
  removePrefix(prefix: string): Promise<void>;
  /** Immediate children of `prefix` (`''` for the store root). */
  list(prefix: string): Promise<readonly DirEntry[]>;
  estimate(): Promise<StorageEstimate | null>;
}

const SEGMENT = /^[A-Za-z0-9._-]+$/;

/** Splits and validates a storage key. Throws `invalid_request` on traversal. */
export function splitKey(key: string): readonly string[] {
  if (key === '') return [];
  const segments = key.split('/');
  for (const segment of segments) {
    if (!SEGMENT.test(segment) || segment === '.' || segment === '..') {
      throw new AppError('invalid_request', `Invalid storage key: ${key}`);
    }
  }
  return segments;
}

export function joinKey(...parts: readonly string[]): string {
  return parts.filter((part) => part !== '').join('/');
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'NotFoundError'
  );
}

function isQuotaError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'QuotaExceededError'
  );
}

function mapStorageError(error: unknown, action: string): AppError {
  if (isAppError(error)) return error;
  if (isQuotaError(error)) {
    return new AppError('storage_error', 'Not enough storage space for the model', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  return new AppError('storage_error', `Could not ${action}`, {
    cause: error instanceof Error ? error.message : String(error),
  });
}

type AsyncIterableDirectoryHandle = FileSystemDirectoryHandle & {
  values(): AsyncIterable<FileSystemHandle>;
};

/**
 * OPFS implementation rooted at `<origin>/<directoryName>`.
 *
 * The root is resolved lazily so constructing a store never touches the DOM;
 * an environment without OPFS fails with `storage_error` on the first file
 * operation instead of at import time.
 */
export function createOpfsFileSystem(directoryName = 'models'): ModelFileSystem {
  const directorySegments = splitKey(directoryName);
  if (directorySegments.length !== 1) {
    throw new AppError('invalid_request', `Invalid OPFS directory name: ${directoryName}`);
  }
  const rootName = directorySegments[0] ?? 'models';

  let rootPromise: Promise<FileSystemDirectoryHandle> | undefined;

  const getRoot = (): Promise<FileSystemDirectoryHandle> => {
    if (rootPromise === undefined) {
      rootPromise = (async () => {
        const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
        if (storage === undefined || typeof storage.getDirectory !== 'function') {
          throw new AppError('storage_error', 'This browser does not expose the OPFS storage API');
        }
        try {
          const origin = await storage.getDirectory();
          return await origin.getDirectoryHandle(rootName, { create: true });
        } catch (error) {
          throw mapStorageError(error, 'open the model storage directory');
        }
      })();
      // A failed root resolution should be retried on the next call.
      void rootPromise.catch(() => {
        rootPromise = undefined;
      });
    }
    return rootPromise;
  };

  const resolveDirectory = async (
    segments: readonly string[],
    create: boolean,
  ): Promise<FileSystemDirectoryHandle> => {
    let directory = await getRoot();
    for (const segment of segments) {
      directory = await directory.getDirectoryHandle(segment, { create });
    }
    return directory;
  };

  const resolveFileHandle = async (key: string, create: boolean): Promise<FileSystemFileHandle> => {
    const segments = splitKey(key);
    const name = segments[segments.length - 1];
    if (name === undefined) {
      throw new AppError('invalid_request', 'Storage key must name a file');
    }
    const directory = await resolveDirectory(segments.slice(0, -1), create);
    return directory.getFileHandle(name, { create });
  };

  const fileSystem: ModelFileSystem = {
    async size(key) {
      try {
        const handle = await resolveFileHandle(key, false);
        return (await handle.getFile()).size;
      } catch (error) {
        if (isNotFound(error)) return null;
        throw mapStorageError(error, 'read the model file size');
      }
    },

    async openForAppend(key, offset) {
      try {
        const handle = await resolveFileHandle(key, true);
        const existing = (await handle.getFile()).size;
        if (offset > existing) {
          throw new AppError('storage_error', 'Partial model file is smaller than the resume offset', {
            details: { key, offset, existing },
          });
        }
        const writable = await handle.createWritable(
          offset > 0 ? { keepExistingData: true } : { keepExistingData: false },
        );
        if (offset > 0) {
          await writable.seek(offset);
        }
        let open = true;
        return {
          async write(chunk) {
            try {
              await writable.write(Uint8Array.from(chunk));
            } catch (error) {
              throw mapStorageError(error, 'write the model file');
            }
          },
          async close() {
            if (!open) return;
            open = false;
            try {
              await writable.close();
            } catch (error) {
              throw mapStorageError(error, 'finish writing the model file');
            }
          },
          async discard() {
            if (open) {
              open = false;
              await writable.abort().catch(() => undefined);
            }
            await fileSystem.remove(key);
          },
        };
      } catch (error) {
        if (isAppError(error)) throw error;
        throw mapStorageError(error, 'open the model file for writing');
      }
    },

    async openRead(key) {
      try {
        const handle = await resolveFileHandle(key, false);
        const file = await handle.getFile();
        return {
          size: file.size,
          async *chunks() {
            const reader = file.stream().getReader();
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value !== undefined) yield value;
              }
            } finally {
              reader.releaseLock();
            }
          },
        };
      } catch (error) {
        if (isNotFound(error)) return null;
        throw mapStorageError(error, 'read the model file');
      }
    },

    async getFile(key) {
      try {
        const handle = await resolveFileHandle(key, false);
        return await handle.getFile();
      } catch (error) {
        if (isNotFound(error)) return null;
        throw mapStorageError(error, 'open the model file');
      }
    },

    async readText(key) {
      const file = await fileSystem.getFile(key);
      if (file === null) return null;
      return file.text();
    },

    async writeText(key, text) {
      const handle = await resolveFileHandle(key, true).catch((error: unknown) => {
        throw mapStorageError(error, 'create the metadata file');
      });
      try {
        const writable = await handle.createWritable();
        await writable.write(new TextEncoder().encode(text));
        await writable.close();
      } catch (error) {
        throw mapStorageError(error, 'write the metadata file');
      }
    },

    async remove(key) {
      try {
        const segments = splitKey(key);
        const name = segments[segments.length - 1];
        if (name === undefined) return;
        const directory = await resolveDirectory(segments.slice(0, -1), false);
        await directory.removeEntry(name);
      } catch (error) {
        if (isNotFound(error)) return;
        throw mapStorageError(error, 'remove the model file');
      }
    },

    async removePrefix(prefix) {
      if (prefix === '') {
        const root = await getRoot();
        for await (const handle of (root as AsyncIterableDirectoryHandle).values()) {
          await root.removeEntry(handle.name, { recursive: true }).catch(() => undefined);
        }
        return;
      }
      try {
        const segments = splitKey(prefix);
        const name = segments[segments.length - 1];
        if (name === undefined) return;
        const directory = await resolveDirectory(segments.slice(0, -1), false);
        await directory.removeEntry(name, { recursive: true });
      } catch (error) {
        if (isNotFound(error)) return;
        throw mapStorageError(error, 'remove the model');
      }
    },

    async list(prefix) {
      try {
        const directory = await resolveDirectory(splitKey(prefix), false);
        const entries: DirEntry[] = [];
        for await (const handle of (directory as AsyncIterableDirectoryHandle).values()) {
          entries.push({ name: handle.name, kind: handle.kind });
        }
        return entries;
      } catch (error) {
        if (isNotFound(error)) return [];
        throw mapStorageError(error, 'list the model storage');
      }
    },

    async estimate() {
      const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
      if (storage === undefined || typeof storage.estimate !== 'function') return null;
      try {
        const estimate = await storage.estimate();
        if (typeof estimate.usage !== 'number' || typeof estimate.quota !== 'number') {
          return null;
        }
        return { usageBytes: estimate.usage, quotaBytes: estimate.quota };
      } catch {
        return null;
      }
    },
  };
  return fileSystem;
}