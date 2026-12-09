/**
 * Serialises media reads. WhatsApp downloads must never run in parallel: the
 * research's account-risk section asks for sequential, paced fetches, and a
 * single long-lived queue also keeps memory bounded.
 */
export interface SerialQueue {
  run<T>(task: () => Promise<T>): Promise<T>;
}

export function createSerialQueue(minGapMs = 1_000): SerialQueue {
  let tail: Promise<void> = Promise.resolve();
  let lastFinishedAt = 0;

  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      const previous = tail;
      let release: () => void = () => undefined;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });

      return (async () => {
        await previous;
        const wait = lastFinishedAt + minGapMs - Date.now();
        if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait));
        try {
          return await task();
        } finally {
          lastFinishedAt = Date.now();
          release();
        }
      })();
    },
  };
}
