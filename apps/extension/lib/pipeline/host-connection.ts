/**
 * Keeps the offscreen document's `wts:inference` port alive.
 *
 * A port belongs to the service worker that accepted it: when Chrome stops that
 * worker (idle eviction, crash, update) the port is disconnected, while the
 * offscreen document keeps running. Nothing about a port can be revived, so the
 * document has to open a new one — which also restarts the worker, and with it
 * the `wts:inference` router that binds the host again.
 *
 * Older code connected once at load. After the first restart the document sat
 * on a dead port for the rest of the session, so every `infer.*` call in the
 * new worker waited for a host that would never attach: the queue stalled with
 * "The inference host did not connect in time".
 *
 * This module owns the loop: connect, serve, and on `onDisconnect` serve again
 * on a fresh port with backoff. The engine survives because the state does
 * (`InferenceHostState`), not because the port does.
 */

import type { RuntimePortLike } from '@whatsapp-transcribe/core';
import { isContextInvalidated } from '../extension-context';

/** Backoff for a worker that cannot be reached yet, in milliseconds. */
const RECONNECT_DELAYS_MS = [250, 1_000, 3_000, 10_000];

export interface HostConnectionOptions {
  /**
   * Opens a fresh port. Throws when the runtime refuses (worker starting, or
   * the extension context is gone); a disconnected context stops the loop.
   */
  readonly connect: () => RuntimePortLike;
  /**
   * Serves the inference host on `port` and returns the function that unbinds
   * it. Must not tear down the engine: rebinding is expected to be cheap.
   */
  readonly serve: (port: RuntimePortLike) => () => void;
  /** Defaults to 0 (connect immediately) then the usual backoff. */
  readonly delays?: readonly number[];
  readonly debug?: (message: string, ...details: unknown[]) => void;
}

export interface HostConnection {
  readonly connected: boolean;
  readonly stopped: boolean;
  /** Opens the first port; safe to call more than once. */
  start(): void;
  /** Stops reconnecting and unbinds the current host. */
  stop(): void;
}

export function createHostConnection(options: HostConnectionOptions): HostConnection {
  const { connect, serve } = options;
  const delays = options.delays ?? RECONNECT_DELAYS_MS;

  let unbind: (() => void) | null = null;
  let stopped = false;
  let connecting = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearRetry = (): void => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const unbindNow = (): void => {
    const current = unbind;
    unbind = null;
    if (current !== null) {
      try {
        current();
      } catch {
        // Unbinding an already dropped peer is not fatal.
      }
    }
  };

  const scheduleRetry = (): void => {
    if (stopped || retryTimer !== null) return;
    const delay = attempt === 0 ? 0 : (delays[Math.min(attempt - 1, delays.length - 1)] ?? 10_000);
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      attach();
    }, delay);
  };

  function attach(): void {
    if (stopped || connecting || unbind !== null) return;
    connecting = true;
    let port: RuntimePortLike | null = null;
    try {
      port = connect();
      unbind = serve(port);
      attempt = 0;
      options.debug?.('[wts] inference host attached to a fresh port');
      const disconnect = port.onDisconnect;
      const onDisconnect = (): void => {
        disconnect?.removeListener(onDisconnect);
        options.debug?.('[wts] inference port disconnected; reconnecting');
        unbindNow();
        scheduleRetry();
      };
      disconnect?.addListener(onDisconnect);
    } catch (error) {
      // A dead extension context must not keep retrying for ever; anything else
      // (worker not up yet) is worth another attempt.
      if (isContextInvalidated(error)) {
        options.debug?.('[wts] extension context is gone; host connection stopped', error);
        stopped = true;
        unbindNow();
        return;
      }
      options.debug?.('[wts] inference host connection failed', error);
      unbindNow();
      scheduleRetry();
    } finally {
      connecting = false;
    }
  }

  return {
    get connected() {
      return unbind !== null;
    },
    get stopped() {
      return stopped;
    },
    start() {
      if (stopped || connecting || unbind !== null || retryTimer !== null) return;
      attach();
    },
    stop() {
      stopped = true;
      clearRetry();
      unbindNow();
    },
  };
}