/**
 * Detects that a content script outlived its extension and stops it quietly.
 *
 * When the extension is reloaded, updated or disabled, Chrome keeps the old
 * isolated world alive in every open WhatsApp tab. The DOM still works (the
 * transcripts already painted stay readable), but every `browser.*` call from
 * that world throws "Extension context invalidated." — usually inside a timer,
 * a port callback or a MutationObserver, so it escapes as an uncaught error and
 * chrome://extensions lists it. This module provides the three pieces needed to
 * make that quiet:
 *
 *  - `extensionAlive()`: is the runtime still there?
 *  - `createContextGuard()`: run extension calls through a guard that tears the
 *    content script down on the first sign of invalidation and never throws;
 *  - `catchInvalidation()`: a last-resort `error`/`unhandledrejection` net for
 *    the invalidation errors thrown by code we do not wrap.
 *
 * Nothing here removes the injected UI: the next content script rebuilds it on
 * the next page load, and until then the user can still read what is painted.
 */

export interface ExtensionRuntimeLike {
  readonly runtime?: { readonly id?: string } | undefined;
}

/** Whether the extension that owns this JS world still exists. */
export function extensionAlive(api: ExtensionRuntimeLike | undefined): boolean {
  if (api === undefined) return false;
  try {
    const id = api.runtime?.id;
    return typeof id === 'string' && id !== '';
  } catch {
    // Reading the namespace itself can throw once it has been invalidated.
    return false;
  }
}

const INVALIDATED =
  /extension context invalidated|invalid extension context|extension context has been invalidated|attempting to use a disconnected port/i;

function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null) {
    const candidate = (error as { message?: unknown }).message;
    if (typeof candidate === 'string') return candidate;
  }
  return '';
}

/**
 * The invalidation errors Chrome (and Firefox) throw from a dead extension
 * context. Deliberately narrow: a closed port or an unreachable background is
 * *not* invalidation and must keep its normal retry path.
 */
export function isContextInvalidated(error: unknown): boolean {
  return INVALIDATED.test(messageOf(error));
}

export interface ContextGuard {
  /** True once the extension context is gone; every `call` becomes a no-op. */
  readonly dead: boolean;
  /** Runs `fn` unless the context is gone; a dead context returns `undefined`. */
  call<T>(fn: () => T): T | undefined;
  /** Promise variant: an invalidation rejection becomes a quiet `undefined`. */
  run<T>(fn: () => Promise<T>): Promise<T | undefined>;
  /** Runs `listener` on the first invalidation (immediately if already dead). */
  onInvalidated(listener: () => void): () => void;
  /** Declares the context gone: runs the teardown exactly once. */
  invalidate(reason?: unknown): void;
  /** Stops the watchdog; the teardown calls it too. */
  stop(): void;
}

export interface ContextGuardOptions {
  readonly api: ExtensionRuntimeLike | undefined;
  /** The teardown: disconnect observers, clear timers, dispose the queue. */
  readonly onInvalidated: (reason: unknown) => void;
  /** Watchdog period; `0` disables polling. Defaults to 2000 ms. */
  readonly pollMs?: number;
  readonly timers?: {
    setInterval(handler: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
  };
  /** Called once when the context dies; a single `console.debug` is expected. */
  readonly debug?: (message: string, detail?: unknown) => void;
}

/**
 * Wraps extension API calls so a reloaded extension never surfaces as an
 * uncaught error: the first invalidation runs `onInvalidated`, and calls made
 * afterwards are dropped instead of throwing.
 */
export function createContextGuard(options: ContextGuardOptions): ContextGuard {
  const { api, onInvalidated } = options;
  const timers = options.timers ?? {
    setInterval: (handler: () => void, ms: number): unknown => globalThis.setInterval(handler, ms),
    clearInterval: (handle: unknown): void => globalThis.clearInterval(handle as number),
  };
  const listeners = new Set<() => void>();
  let dead = false;
  let watchdog: unknown = null;

  const stop = (): void => {
    if (watchdog === null) return;
    timers.clearInterval(watchdog);
    watchdog = null;
  };

  const invalidate = (reason?: unknown): void => {
    if (dead) return;
    dead = true;
    stop();
    const pending = [...listeners];
    listeners.clear();
    options.debug?.('[wts] extension context invalidated; stopping quietly', reason);
    for (const listener of pending) {
      try {
        listener();
      } catch {
        // One failing teardown step must not stop the others.
      }
    }
    try {
      onInvalidated(reason);
    } catch {
      // Teardown is best effort: the context is gone either way.
    }
  };

  const call = <T>(fn: () => T): T | undefined => {
    if (dead) return undefined;
    // Cheaper and earlier than waiting for the call to throw: once the runtime
    // is gone there is nothing worth starting.
    if (!extensionAlive(api)) {
      invalidate('runtime.id is gone');
      return undefined;
    }
    try {
      return fn();
    } catch (error) {
      // A dead runtime is the answer even when the thrown error is generic
      // (Firefox reports some of them as a plain TypeError).
      if (isContextInvalidated(error) || !extensionAlive(api)) {
        invalidate(error);
        return undefined;
      }
      throw error;
    }
  };

  const run = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    if (dead) return undefined;
    if (!extensionAlive(api)) {
      invalidate('runtime.id is gone');
      return undefined;
    }
    try {
      return await fn();
    } catch (error) {
      if (isContextInvalidated(error) || !extensionAlive(api)) {
        invalidate(error);
        return undefined;
      }
      throw error;
    }
  };

  const pollMs = options.pollMs ?? 2_000;
  if (pollMs > 0) {
    watchdog = timers.setInterval(() => {
      if (!extensionAlive(api)) invalidate('runtime.id is gone');
    }, pollMs);
    // A content script must never keep the page's event loop alive because of
    // this timer; browsers ignore it, Node's tests do not.
    (watchdog as { unref?: () => void }).unref?.();
  }

  return {
    get dead(): boolean {
      return dead;
    },
    call,
    run,
    onInvalidated(listener: () => void): () => void {
      if (dead) {
        listener();
        return () => undefined;
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    invalidate,
    stop,
  };
}

/** The slice of `window` the invalidation net needs. */
export interface ErrorEventTargetLike {
  addEventListener(type: 'error' | 'unhandledrejection', listener: (event: Event) => void): void;
  removeEventListener(type: 'error' | 'unhandledrejection', listener: (event: Event) => void): void;
}

function detailOf(event: Event): unknown {
  const candidate = event as Event & { error?: unknown; reason?: unknown; message?: unknown };
  return candidate.error ?? candidate.reason ?? candidate.message;
}

/**
 * Last-resort net: an invalidation error thrown from code we do not guard (an
 * observer inside the adapter, a queue timer) still reaches `window`. Swallow
 * exactly those — `preventDefault` also stops the browser from reporting them —
 * and tear down. Every other error passes through untouched.
 */
export function catchInvalidation(
  guard: ContextGuard,
  target: ErrorEventTargetLike = window,
): () => void {
  const onEvent = (event: Event): void => {
    const detail = detailOf(event);
    if (!isContextInvalidated(detail)) return;
    event.preventDefault();
    guard.invalidate(detail);
  };
  target.addEventListener('error', onEvent);
  target.addEventListener('unhandledrejection', onEvent);
  return () => {
    target.removeEventListener('error', onEvent);
    target.removeEventListener('unhandledrejection', onEvent);
  };
}