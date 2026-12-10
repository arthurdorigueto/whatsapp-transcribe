/**
 * Keeps a `wts:page` client alive for as long as the page is.
 *
 * A port to the background is a one-shot object: when the service worker is
 * replaced (idle eviction, crash, extension update) the runtime closes it and it
 * can never be reused. Older code kept the dead client around and only noticed
 * on the next request, so the queue looked connected while every call was
 * answered by nobody — the "3 na fila, a próxima começa em instantes" freeze.
 *
 * This module owns the lifecycle instead: one client at a time, ping before it
 * is handed out, a heartbeat for the cases where no disconnect is reported, and
 * a fresh port (plus a fresh client) after every loss.
 */

import type { RuntimePortLike } from '@whatsapp-transcribe/core';
import { PageClient } from './page-client';

/** Backoff for a background that is not answering yet, in milliseconds. */
const RECONNECT_DELAYS_MS = [250, 1_000, 3_000, 10_000];
/**
 * How often a healthy client is probed. Ports report their own disconnection,
 * so this only has to catch a background that is still reachable but stuck.
 */
const HEARTBEAT_MS = 5_000;

export interface PageConnectionOptions {
  /**
   * Opens a fresh `wts:page` port. Returns `null` when the extension runtime is
   * gone for good (the content script's context was invalidated): reconnecting
   * would only throw on every attempt.
   */
  readonly connect: () => RuntimePortLike | null;
  /** Called once per healthy client, before the heartbeat starts. */
  readonly bind: (client: PageClient) => void;
  readonly heartbeatMs?: number;
  readonly delays?: readonly number[];
  readonly debug?: (message: string, ...details: unknown[]) => void;
}

export interface PageConnection {
  /** The client requests should go through, or `null` while reconnecting. */
  readonly client: PageClient | null;
  readonly stopped: boolean;
  /** Starts the first attempt; safe to call more than once. */
  start(): void;
  /** Stops reconnecting and disposes the current client. */
  stop(): void;
}

export function createPageConnection(options: PageConnectionOptions): PageConnection {
  const { connect, bind } = options;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const delays = options.delays ?? RECONNECT_DELAYS_MS;

  let current: PageClient | null = null;
  let stopped = false;
  let opening = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let unwatch: (() => void) | null = null;

  const clearRetry = (): void => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const clearHeartbeat = (): void => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  /** Forget `client` entirely: stop watching it, stop probing it, dispose it. */
  const drop = (client: PageClient): void => {
    if (unwatch !== null) {
      unwatch();
      unwatch = null;
    }
    clearHeartbeat();
    if (current === client) current = null;
    if (!client.isClosed) client.dispose();
  };

  const scheduleRetry = (): void => {
    if (stopped || retryTimer !== null) return;
    const delay = delays[Math.min(attempt, delays.length - 1)] ?? 10_000;
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void open();
    }, delay);
  };

  const watch = (client: PageClient): void => {
    unwatch = client.onClosed(() => {
      // The background went away; the port is dead and cannot be revived.
      drop(client);
      scheduleRetry();
    });
  };

  const startHeartbeat = (client: PageClient): void => {
    clearHeartbeat();
    heartbeatTimer = setInterval(() => {
      void client.ping().catch((error: unknown) => {
        options.debug?.('page heartbeat failed', error);
        drop(client);
        scheduleRetry();
      });
    }, heartbeatMs);
  };

  const open = async (): Promise<void> => {
    if (stopped || opening || current !== null) return;
    opening = true;
    let client: PageClient | null = null;
    try {
      const port = connect();
      if (port === null) {
        stopped = true;
        return;
      }
      client = new PageClient(port);
      // A port exists as soon as `connect` returns, even when the background is
      // still booting, so the first ping is the actual handshake.
      await client.ping();
      if (stopped) {
        client.dispose();
        return;
      }
      if (client.isClosed) return;
      if (current !== null) {
        // Another attempt won the race; keep the live client.
        client.dispose();
        return;
      }
      current = client;
      attempt = 0;
      watch(client);
      bind(client);
      startHeartbeat(client);
    } catch (error) {
      // Not ready yet (or not reachable): keep the port count at zero and try
      // again with backoff. The queue sees `client === null` meanwhile.
      options.debug?.('page connection failed', error);
      client?.dispose();
      scheduleRetry();
    } finally {
      opening = false;
    }
  };

  return {
    get client() {
      return current;
    },
    get stopped() {
      return stopped;
    },
    start() {
      if (stopped || opening || current !== null || retryTimer !== null) return;
      void open();
    },
    stop() {
      stopped = true;
      clearRetry();
      const client = current;
      if (client !== null) drop(client);
      else {
        clearHeartbeat();
        unwatch?.();
        unwatch = null;
      }
    },
  };
}