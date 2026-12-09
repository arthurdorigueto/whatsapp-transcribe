/**
 * Transport-agnostic access to the persisted queue.
 *
 * The interface is deliberately plain so the content script, the popup and the
 * options page can share it, and so tests (and the design harness) can inject a
 * memory implementation instead of `browser.storage`.
 */

import {
  AUTO_CONTROL_KEY,
  AUTO_QUEUE_KEY,
  DEFAULT_CONTROL,
  EMPTY_SNAPSHOT,
  parseControl,
  parseSnapshot,
  requestClear,
  requestRetry,
  setPaused,
  type QueueControl,
  type QueueSnapshot,
} from './queue';

export interface QueueStorageArea {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export interface QueueChange {
  readonly snapshot?: QueueSnapshot;
  readonly control?: QueueControl;
}

export interface QueueChannelOptions {
  readonly area: QueueStorageArea;
  /** Subscribes to raw storage changes; `listener` gets the changed key. */
  readonly subscribe?: (listener: (key: string) => void) => () => void;
  readonly now?: () => number;
}

export interface QueueChannel {
  readSnapshot(): Promise<QueueSnapshot>;
  readControl(): Promise<QueueControl>;
  writeSnapshot(snapshot: QueueSnapshot): Promise<void>;
  /** Pauses or resumes the queue for every context (popup, options, page). */
  setPaused(paused: boolean): Promise<QueueControl>;
  /** Asks the content script to drop the pending entries. */
  clear(): Promise<QueueControl>;
  /** Asks the content script to retry the notes that failed. */
  retryFailed(): Promise<QueueControl>;
  subscribe(listener: (change: QueueChange) => void): () => void;
}

export function createQueueChannel(options: QueueChannelOptions): QueueChannel {
  const now = options.now ?? (() => Date.now());

  const readSnapshot = async (): Promise<QueueSnapshot> => {
    try {
      return parseSnapshot(await options.area.get(AUTO_QUEUE_KEY));
    } catch {
      return EMPTY_SNAPSHOT;
    }
  };

  const readControl = async (): Promise<QueueControl> => {
    try {
      return parseControl(await options.area.get(AUTO_CONTROL_KEY));
    } catch {
      return DEFAULT_CONTROL;
    }
  };

  const writeSnapshot = async (snapshot: QueueSnapshot): Promise<void> => {
    await options.area.set(AUTO_QUEUE_KEY, snapshot);
  };

  const writeControl = (control: QueueControl): Promise<void> =>
    options.area.set(AUTO_CONTROL_KEY, control);

  return {
    readSnapshot,
    readControl,
    writeSnapshot,
    async setPaused(paused: boolean): Promise<QueueControl> {
      const next = setPaused(await readControl(), paused, now());
      await writeControl(next);
      return next;
    },
    async clear(): Promise<QueueControl> {
      const next = requestClear(await readControl(), now());
      await writeControl(next);
      return next;
    },
    async retryFailed(): Promise<QueueControl> {
      const next = requestRetry(await readControl(), now());
      await writeControl(next);
      return next;
    },
    subscribe(listener: (change: QueueChange) => void): () => void {
      if (!options.subscribe) return () => undefined;
      return options.subscribe((key) => {
        if (key === AUTO_QUEUE_KEY) {
          void readSnapshot().then((snapshot) => listener({ snapshot }));
          return;
        }
        if (key === AUTO_CONTROL_KEY) {
          void readControl().then((control) => listener({ control }));
        }
      });
    },
  };
}