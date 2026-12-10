import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  catchInvalidation,
  createContextGuard,
  extensionAlive,
  isContextInvalidated,
  type ContextGuard,
  type ExtensionRuntimeLike,
} from './extension-context';

const alive: ExtensionRuntimeLike = { runtime: { id: 'mgijoacjmcafoegcfobglbaagbefjmoh' } };
const dead: ExtensionRuntimeLike = { runtime: {} };
const invalidated = new Error('Extension context invalidated.');

/** A guard whose watchdog is off, with the teardown spied on. */
function makeGuard(
  api: ExtensionRuntimeLike | undefined = alive,
  overrides: { pollMs?: number } = {},
): { guard: ContextGuard; teardown: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> } {
  const teardown = vi.fn();
  const debug = vi.fn();
  const guard = createContextGuard({
    api,
    onInvalidated: teardown,
    pollMs: 0,
    debug,
    ...overrides,
  });
  return { guard, teardown, debug };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('extensionAlive', () => {
  it('is true only while the runtime id is still there', () => {
    expect(extensionAlive(alive)).toBe(true);
    expect(extensionAlive(dead)).toBe(false);
    expect(extensionAlive({})).toBe(false);
    expect(extensionAlive(undefined)).toBe(false);
  });

  it('treats a throwing namespace as dead', () => {
    const throwing = {
      get runtime(): { id?: string } {
        throw new Error('Extension context invalidated.');
      },
    };
    expect(extensionAlive(throwing)).toBe(false);
  });
});

describe('isContextInvalidated', () => {
  it('recognises the browser messages', () => {
    expect(isContextInvalidated(new Error('Extension context invalidated.'))).toBe(true);
    expect(isContextInvalidated('Uncaught Error: Extension context invalidated.')).toBe(true);
    expect(isContextInvalidated(new Error('Attempting to use a disconnected port object'))).toBe(true);
    expect(isContextInvalidated({ message: 'Extension context invalidated.' })).toBe(true);
  });

  it('leaves everything else alone', () => {
    expect(isContextInvalidated(new Error('Could not establish connection.'))).toBe(false);
    expect(isContextInvalidated(new TypeError('x is not a function'))).toBe(false);
    expect(isContextInvalidated(null)).toBe(false);
    expect(isContextInvalidated(undefined)).toBe(false);
  });
});

describe('createContextGuard', () => {
  it('runs calls while the context lives', () => {
    const { guard, teardown } = makeGuard();
    expect(guard.call(() => 42)).toBe(42);
    expect(guard.dead).toBe(false);
    expect(teardown).not.toHaveBeenCalled();
  });

  it('tears down once on an invalidation error and swallows it', () => {
    const { guard, teardown, debug } = makeGuard();
    expect(
      guard.call(() => {
        throw invalidated;
      }),
    ).toBeUndefined();
    expect(guard.dead).toBe(true);
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledTimes(1);
    // Nothing runs (and nothing throws) afterwards.
    const work = vi.fn();
    expect(guard.call(work)).toBeUndefined();
    expect(work).not.toHaveBeenCalled();
    guard.invalidate(invalidated);
    expect(teardown).toHaveBeenCalledTimes(1);
  });

  it('treats a generic error as invalidation when the runtime is gone', () => {
    const api: { runtime?: { id?: string } } = { runtime: { id: alive.runtime?.id } };
    const { guard, teardown } = makeGuard(api);
    api.runtime = {};
    expect(
      guard.call(() => {
        throw new TypeError('undefined is not an object');
      }),
    ).toBeUndefined();
    expect(guard.dead).toBe(true);
    expect(teardown).toHaveBeenCalledTimes(1);
  });

  it('rethrows real errors while the context lives', () => {
    const { guard } = makeGuard();
    const bug = new TypeError('bad call');
    expect(() => guard.call(() => { throw bug; })).toThrow(bug);
    expect(guard.dead).toBe(false);
  });

  it('never starts a call in a dead context', () => {
    const { guard, teardown } = makeGuard(dead);
    const work = vi.fn();
    expect(guard.call(work)).toBeUndefined();
    expect(work).not.toHaveBeenCalled();
    expect(guard.dead).toBe(true);
    expect(teardown).toHaveBeenCalledTimes(1);
  });

  it('resolves undefined instead of rejecting on invalidation', async () => {
    const { guard, teardown } = makeGuard();
    await expect(
      guard.run(async () => {
        throw invalidated;
      }),
    ).resolves.toBeUndefined();
    expect(teardown).toHaveBeenCalledTimes(1);
    await expect(guard.run(async () => 7)).resolves.toBeUndefined();
  });

  it('propagates a rejection that is not an invalidation', async () => {
    const { guard } = makeGuard();
    await expect(guard.run(async () => { throw new Error('quota'); })).rejects.toThrow('quota');
    expect(guard.dead).toBe(false);
  });

  it('runs listeners on invalidation, and immediately when already dead', () => {
    const { guard } = makeGuard();
    const first = vi.fn();
    const second = vi.fn();
    guard.onInvalidated(first);
    guard.onInvalidated(second);
    guard.invalidate(invalidated);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    const late = vi.fn();
    guard.onInvalidated(late);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('keeps tearing down when one listener throws', () => {
    const { guard, teardown } = makeGuard();
    guard.onInvalidated(() => {
      throw new Error('boom');
    });
    const after = vi.fn();
    guard.onInvalidated(after);
    guard.invalidate(invalidated);
    expect(after).toHaveBeenCalledTimes(1);
    expect(teardown).toHaveBeenCalledTimes(1);
  });

  it('watches runtime.id and stops polling once dead', () => {
    vi.useFakeTimers();
    const api: { runtime?: { id?: string } } = { runtime: { id: alive.runtime?.id } };
    const { guard, teardown } = makeGuard(api, { pollMs: 1_000 });
    vi.advanceTimersByTime(3_000);
    expect(teardown).not.toHaveBeenCalled();

    api.runtime = {};
    vi.advanceTimersByTime(1_000);
    expect(teardown).toHaveBeenCalledTimes(1);

    const ticks = vi.getTimerCount();
    vi.advanceTimersByTime(10_000);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(ticks);
    expect(guard.dead).toBe(true);
  });

  it('stop() silences the watchdog', () => {
    vi.useFakeTimers();
    const api: { runtime?: { id?: string } } = { runtime: { id: alive.runtime?.id } };
    const { guard, teardown } = makeGuard(api, { pollMs: 1_000 });
    guard.stop();
    api.runtime = {};
    vi.advanceTimersByTime(5_000);
    expect(teardown).not.toHaveBeenCalled();
  });
});

describe('catchInvalidation', () => {
  function fakeWindow(): {
    target: {
      addEventListener(type: string, listener: (event: Event) => void): void;
      removeEventListener(type: string, listener: (event: Event) => void): void;
    };
    dispatch(type: string, event: Event): void;
    count(): number;
  } {
    const listeners = new Map<string, Set<(event: Event) => void>>();
    return {
      target: {
        addEventListener(type, listener) {
          const set = listeners.get(type) ?? new Set();
          set.add(listener);
          listeners.set(type, set);
        },
        removeEventListener(type, listener) {
          listeners.get(type)?.delete(listener);
        },
      },
      dispatch(type, event) {
        for (const listener of listeners.get(type) ?? []) listener(event);
      },
      count() {
        return [...listeners.values()].reduce((total, set) => total + set.size, 0);
      },
    };
  }

  function eventOf(detail: { error?: unknown; reason?: unknown; message?: unknown }): Event {
    return Object.assign(new Event('error'), detail) as Event;
  }

  it('swallows an uncaught invalidation and tears down', () => {
    const { guard, teardown } = makeGuard();
    const win = fakeWindow();
    const stop = catchInvalidation(guard, win.target);
    const event = eventOf({ error: invalidated });
    const prevent = vi.spyOn(event, 'preventDefault');
    win.dispatch('error', event);
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(teardown).toHaveBeenCalledTimes(1);
    stop();
    expect(win.count()).toBe(0);
  });

  it('watches unhandled rejections too', () => {
    const { guard, teardown } = makeGuard();
    const win = fakeWindow();
    catchInvalidation(guard, win.target);
    const event = eventOf({ reason: 'Extension context invalidated.' });
    const prevent = vi.spyOn(event, 'preventDefault');
    win.dispatch('unhandledrejection', event);
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(teardown).toHaveBeenCalledTimes(1);
  });

  it('lets ordinary errors through untouched', () => {
    const { guard, teardown } = makeGuard();
    const win = fakeWindow();
    catchInvalidation(guard, win.target);
    const event = eventOf({ error: new TypeError('boom') });
    const prevent = vi.spyOn(event, 'preventDefault');
    win.dispatch('error', event);
    expect(prevent).not.toHaveBeenCalled();
    expect(teardown).not.toHaveBeenCalled();
    expect(guard.dead).toBe(false);
  });
});