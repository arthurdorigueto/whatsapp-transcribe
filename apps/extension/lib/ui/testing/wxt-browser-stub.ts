/**
 * Stand-in for `wxt/browser` when the harness runs under plain Vite. The
 * harness injects a fake transport, so `connectRuntimeUi` is never called.
 */
export const browser = {
  runtime: {
    connect(): never {
      throw new Error('Harness: use the injected fake transport.');
    },
  },
};
