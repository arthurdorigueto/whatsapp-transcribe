/**
 * `browser.storage` backed queue channel: the only file in `lib/auto-transcribe`
 * that knows about the extension APIs. Tests and the design harness use
 * `createQueueChannel` with a memory area instead.
 */

import { browser } from 'wxt/browser';
import { createQueueChannel, type QueueChannel } from './channel';
import { AUTO_CONTROL_KEY, AUTO_QUEUE_KEY } from './queue';

export function createBrowserQueueChannel(now: () => number = () => Date.now()): QueueChannel {
  return createQueueChannel({
    now,
    area: {
      async get(key: string): Promise<unknown> {
        const stored = await browser.storage.local.get(key);
        return stored[key];
      },
      async set(key: string, value: unknown): Promise<void> {
        await browser.storage.local.set({ [key]: value });
      },
    },
    subscribe(listener: (key: string) => void): () => void {
      const handler = (changes: Record<string, unknown>, areaName: string): void => {
        if (areaName !== 'local') return;
        if (AUTO_QUEUE_KEY in changes) listener(AUTO_QUEUE_KEY);
        if (AUTO_CONTROL_KEY in changes) listener(AUTO_CONTROL_KEY);
      };
      browser.storage.onChanged.addListener(handler);
      return () => {
        browser.storage.onChanged.removeListener(handler);
      };
    },
  });
}